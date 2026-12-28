/**
 * Runner container entrypoint — the HTTP step server the image runs.
 *
 * `Bun.serve` listens on `$PORT` (8080). The job-runner Durable Object POSTs an
 * {@link ActionsJobDispatch} to `/runs/:jobId`; this program checks out the
 * run-pinned tree, runs the step loop ({@link executeJob}) with a real shell,
 * cleans up `/work/<jobId>` on completion, and returns the {@link ActionsJobResult}.
 *
 * Isolation posture:
 *   - Mutual exclusion prevents concurrent jobs inside one container instance.
 *   - `RUNNER_SINGLE_JOB` (default `"1"`) consumes the instance on its first
 *     job, marks `/healthz` draining (`503`), refuses any second dispatch
 *     (`503`), and stops the server after the response so container platforms
 *     recycle into a fresh rootfs/process (paired with Edge v2
 *     `ephemeral_instance = true`).
 *   - Checkout/artifact paths reject traversal and symlink escapes out of the
 *     job workspace.
 */

import { lstat, mkdir, realpath, rm, stat } from "node:fs/promises";
import type {
  ActionsJobDispatch,
  ActionsJobResult,
} from "../../../src/features/actions/runner/contract.ts";
import { readTar } from "../../../src/features/actions/runner/tar.ts";
import {
  executeJob,
  joinPath,
  type ArtifactClient,
  type CheckoutClient,
  type LogSink,
} from "./step-executor.ts";
import { spawnShell } from "./spawn-shell.ts";

const DEFAULT_PORT = 8080;
const SAFE_JOB_ID = /^[A-Za-z0-9._-]{1,128}$/u;

export function assertValidJobId(jobId: string): string {
  if (!SAFE_JOB_ID.test(jobId) || jobId === "." || jobId === "..") {
    throw new Error(`invalid jobId: ${jobId}`);
  }
  return jobId;
}

function isWithinRoot(candidate: string, realRoot: string): boolean {
  return candidate === realRoot || candidate.startsWith(`${realRoot}/`);
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx <= 0 ? "/" : path.slice(0, idx);
}

/**
 * Verify every existing path component from `realRoot` down to `targetPath` is
 * not a symlink, create missing parent directories, and verify the canonical
 * parent directory remains inside `realRoot`.
 */
async function prepareContainedWrite(realRoot: string, targetPath: string): Promise<string> {
  if (!isWithinRoot(targetPath, realRoot) || targetPath === realRoot) {
    throw new Error(`write target escapes workspace: ${targetPath}`);
  }
  const rel = targetPath.slice(realRoot.length + 1);
  const segments = rel.split("/");
  let current = realRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    current = `${current}/${segments[i]}`;
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`refusing to traverse non-directory or symlink: ${segments[i]}`);
      }
    } catch (error) {
      if ((error as { code?: string })?.code === "ENOENT") {
        await mkdir(current, { mode: 0o700 });
      } else {
        throw error;
      }
    }
  }
  const realParent = await realpath(parentDir(targetPath));
  if (!isWithinRoot(realParent, realRoot)) {
    throw new Error(`write parent escapes workspace: ${targetPath}`);
  }
  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink()) {
      throw new Error(`refusing to write through symlink: ${targetPath}`);
    }
  } catch (error) {
    if ((error as { code?: string })?.code !== "ENOENT") {
      throw error;
    }
  }
  return targetPath;
}

/**
 * Resolve `sourcePath` and confirm it is a regular file whose canonical realpath
 * stays strictly within `realRoot` (blocking symlink escapes).
 */
async function resolveContainedFileRead(realRoot: string, sourcePath: string): Promise<string> {
  if (!isWithinRoot(sourcePath, realRoot)) {
    throw new Error(`artifact path escapes workspace: ${sourcePath}`);
  }
  try {
    await lstat(sourcePath);
  } catch (error) {
    if ((error as { code?: string })?.code === "ENOENT") {
      throw new Error(`artifact path not found: ${sourcePath}`);
    }
    throw error;
  }
  const resolved = await realpath(sourcePath);
  if (!isWithinRoot(resolved, realRoot)) {
    throw new Error(`artifact path escapes workspace via symlink: ${sourcePath}`);
  }
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error(`artifact path is not a regular file: ${sourcePath}`);
  }
  return resolved;
}

function callbackHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...(extra ?? {}) };
}

/** Fetch + extract the run-pinned tree tar into the workspace. */
export function makeCheckoutClient(
  dispatch: ActionsJobDispatch,
  realWorkspace: string,
  fetchImpl: typeof fetch = fetch,
): CheckoutClient {
  return {
    async checkout(dest: string): Promise<void> {
      const targetRoot = await realpath(dest);
      if (!isWithinRoot(targetRoot, realWorkspace)) {
        throw new Error(`checkout destination escapes workspace: ${dest}`);
      }
      const url = `${dispatch.callbackBaseUrl}/internal/actions/checkout?runId=${encodeURIComponent(dispatch.runId)}`;
      const response = await fetchImpl(url, { headers: callbackHeaders(dispatch.callbackToken) });
      if (!response.ok) throw new Error(`checkout failed: ${response.status}`);
      const archive = new Uint8Array(await response.arrayBuffer());
      for (const member of readTar(archive)) {
        const target = joinPath(targetRoot, member.path);
        const safeTarget = await prepareContainedWrite(realWorkspace, target);
        await Bun.write(safeTarget, member.bytes);
      }
    },
  };
}

/** Upload / download artifacts with strict workspace + symlink containment. */
export function makeArtifactClient(
  dispatch: ActionsJobDispatch,
  realWorkspace: string,
  fetchImpl: typeof fetch = fetch,
): ArtifactClient {
  return {
    async upload(name: string, sourcePath: string): Promise<void> {
      const safeSource = await resolveContainedFileRead(realWorkspace, sourcePath);
      const file = Bun.file(safeSource);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const url =
        `${dispatch.callbackBaseUrl}/internal/actions/artifacts` +
        `?runId=${encodeURIComponent(dispatch.runId)}` +
        `&jobId=${encodeURIComponent(dispatch.jobId)}` +
        `&name=${encodeURIComponent(name)}`;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: callbackHeaders(dispatch.callbackToken, { "content-type": "application/octet-stream" }),
        body: bytes,
      });
      if (!response.ok) throw new Error(`artifact upload failed: ${response.status}`);
    },
    async download(name: string, destPath: string): Promise<void> {
      if (!isWithinRoot(destPath, realWorkspace)) {
        throw new Error(`artifact download destination escapes workspace: ${destPath}`);
      }
      await mkdir(destPath, { recursive: true, mode: 0o700 });
      const targetRoot = await realpath(destPath);
      if (!isWithinRoot(targetRoot, realWorkspace)) {
        throw new Error(`artifact download destination escapes workspace via symlink: ${destPath}`);
      }
      const url =
        `${dispatch.callbackBaseUrl}/internal/actions/artifacts` +
        `?runId=${encodeURIComponent(dispatch.runId)}` +
        `&jobId=${encodeURIComponent(dispatch.jobId)}` +
        `&name=${encodeURIComponent(name)}`;
      const response = await fetchImpl(url, { headers: callbackHeaders(dispatch.callbackToken) });
      if (!response.ok) throw new Error(`artifact download failed: ${response.status}`);
      const archive = new Uint8Array(await response.arrayBuffer());
      for (const member of readTar(archive)) {
        const target = joinPath(targetRoot, member.path);
        const safeTarget = await prepareContainedWrite(realWorkspace, target);
        await Bun.write(safeTarget, member.bytes);
      }
    },
  };
}

/** A serialized log sink: appends stream in order, and the sealed R2 key is captured. */
function makeLogSink(
  dispatch: ActionsJobDispatch,
  fetchImpl: typeof fetch = fetch,
): LogSink & { logsR2Key(): string | null } {
  let chain: Promise<void> = Promise.resolve();
  let key: string | null = null;
  const sink: LogSink & { logsR2Key(): string | null } = {
    append(text: string, stepId?: string): Promise<void> {
      chain = chain.then(async () => {
        const response = await fetchImpl(`${dispatch.callbackBaseUrl}/internal/actions/logs`, {
          method: "POST",
          headers: callbackHeaders(dispatch.callbackToken, { "content-type": "application/json" }),
          body: JSON.stringify({ runId: dispatch.runId, jobId: dispatch.jobId, stepId, chunk: text }),
        });
        if (response.ok) {
          const body = (await response.json().catch(() => null)) as { logsR2Key?: string } | null;
          if (body?.logsR2Key) key = body.logsR2Key;
        }
      });
      return chain;
    },
    logsR2Key: () => key,
  };
  return sink;
}

export interface RunDispatchOptions {
  readonly workspaceRoot?: string;
  readonly fetchImpl?: typeof fetch;
}

/** Run one dispatched job to completion in an isolated workspace, then delete the workspace. */
export async function runDispatch(
  dispatch: ActionsJobDispatch,
  options: RunDispatchOptions = {},
): Promise<ActionsJobResult> {
  const jobId = assertValidJobId(dispatch.jobId);
  const workspaceRoot = options.workspaceRoot ?? Bun.env.RUNNER_WORKSPACE ?? "/work";
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(workspaceRoot);
  const workspaceDir = joinPath(realRoot, jobId);
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
  const realWorkspace = await realpath(workspaceDir);
  if (!isWithinRoot(realWorkspace, realRoot) || realWorkspace === realRoot) {
    throw new Error(`workspace escapes root: ${workspaceDir}`);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const logs = makeLogSink(dispatch, fetchImpl);

  try {
    const execution = await executeJob(dispatch, {
      spawn: spawnShell,
      checkout: makeCheckoutClient(dispatch, realWorkspace, fetchImpl),
      artifacts: makeArtifactClient(dispatch, realWorkspace, fetchImpl),
      logs,
      workspaceDir: realWorkspace,
      baseEnv: { PATH: Bun.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: realWorkspace },
      defaultShell: "bash",
    });

    return {
      runId: dispatch.runId,
      jobId: dispatch.jobId,
      conclusion: execution.conclusion,
      steps: execution.steps,
      logsR2Key: logs.logsR2Key(),
    };
  } finally {
    await rm(realWorkspace, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface RunnerHandlerOptions {
  readonly singleJob?: boolean;
  readonly runJob?: (dispatch: ActionsJobDispatch) => Promise<ActionsJobResult>;
  readonly onExhausted?: () => void;
}

/**
 * Create the HTTP request handler for the runner server. Enforces single-job
 * mutual exclusion and (by default) single-use instance exhaustion so a runner
 * container never serves jobs from multiple repositories.
 */
export function createRunnerFetchHandler(
  options: RunnerHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const singleJob = options.singleJob ?? (Bun.env.RUNNER_SINGLE_JOB ?? "1") !== "0";
  const runJob = options.runJob ?? ((dispatch) => runDispatch(dispatch));
  let inFlight = false;
  let consumed = false;

  return async function fetchHandler(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      if (singleJob && consumed) {
        return Response.json(
          { status: "draining", service: "takos-git-actions-runner" },
          { status: 503 },
        );
      }
      return Response.json({ status: "ok", service: "takos-git-actions-runner" });
    }
    if (request.method === "POST" && /^\/runs\/[^/]+$/u.test(url.pathname)) {
      if (inFlight) {
        return Response.json({ error: "runner_busy" }, { status: 503 });
      }
      if (singleJob && consumed) {
        return Response.json({ error: "runner_ephemeral_exhausted" }, { status: 503 });
      }
      let pathJobId: string;
      try {
        pathJobId = assertValidJobId(decodeURIComponent(url.pathname.slice("/runs/".length)));
      } catch {
        return Response.json({ error: "invalid_job_id" }, { status: 400 });
      }

      // Reserve synchronously before awaiting request body so two concurrent
      // requests cannot both pass the in-flight guard across an await boundary.
      inFlight = true;
      try {
        let dispatch: ActionsJobDispatch;
        try {
          dispatch = (await request.json()) as ActionsJobDispatch;
        } catch {
          return Response.json({ error: "invalid_body" }, { status: 400 });
        }
        if (!dispatch || typeof dispatch.jobId !== "string" || dispatch.jobId !== pathJobId) {
          return Response.json({ error: "job_id_mismatch" }, { status: 400 });
        }
        if (singleJob) consumed = true;
        const result = await runJob(dispatch);
        return Response.json(result);
      } finally {
        inFlight = false;
        if (singleJob && consumed) options.onExhausted?.();
      }
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
}

function startServer(): void {
  const port = Number(Bun.env.PORT ?? DEFAULT_PORT) || DEFAULT_PORT;
  let server: ReturnType<typeof Bun.serve> | null = null;
  const fetchHandler = createRunnerFetchHandler({
    onExhausted: () => {
      // Allow the HTTP response to flush before terminating so the container
      // platform recycles this single-job instance cleanly.
      setTimeout(() => {
        server?.stop(false);
        process.exit(0);
      }, 50);
    },
  });
  server = Bun.serve({
    port,
    fetch: fetchHandler,
  });
  console.log(`takos-git actions runner listening on :${port}`);
}

if (import.meta.main) startServer();
