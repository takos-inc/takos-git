import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ActionsJobDispatch, DispatchStep } from "../../../src/features/actions/runner/contract.ts";
import type { StepExecContract } from "../../../src/features/actions/dto.ts";
import { assertSafeTarPath, readTar, writeTar } from "../../../src/features/actions/runner/tar.ts";
import {
  assertValidJobId,
  createRunnerFetchHandler,
  makeArtifactClient,
  makeCheckoutClient,
  runDispatch,
} from "./executor-main.ts";
import { executeJob, joinPath } from "./step-executor.ts";
import { spawnShell } from "./spawn-shell.ts";

function makeStep(partial: Partial<StepExecContract> & { stepId: string; number: number }): DispatchStep {
  const { stepId, number, ...contract } = partial;
  return {
    stepId,
    number,
    contract: {
      run: null,
      uses: null,
      with: null,
      env: {},
      name: `step ${number}`,
      shell: null,
      "working-directory": null,
      "continue-on-error": false,
      "timeout-minutes": null,
      ...contract,
    },
  };
}

function makeDispatch(steps: DispatchStep[], extra: Partial<ActionsJobDispatch> = {}): ActionsJobDispatch {
  return {
    kind: "takos-git.actions-job@v1",
    runId: "run_1",
    jobId: "job_1",
    repoId: "repo_1",
    repo: "acme/web",
    attempt: 1,
    checkout: { commit: "a".repeat(40), ref: "refs/takos-actions/run_1" },
    job: { matrix: null },
    secrets: [],
    steps,
    timeoutMs: 30_000,
    callbackBaseUrl: "https://git.example",
    callbackToken: "token_1",
    ...extra,
  };
}

/** Craft a raw USTAR archive bypassing writeTar's path validation (attack payload). */
function craftRawTar(path: string, content: string): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  const data = enc.encode(content);
  header.set(enc.encode(path).subarray(0, 100), 0);
  header.set(enc.encode("0000644\0"), 100);
  header.set(enc.encode("0000000\0"), 108);
  header.set(enc.encode("0000000\0"), 116);
  header.set(enc.encode(data.byteLength.toString(8).padStart(11, "0") + "\0"), 124);
  header.set(enc.encode("00000000000\0"), 136);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.set(enc.encode("ustar\0"), 257);
  header.set(enc.encode("00"), 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
  const padded = Math.ceil(data.byteLength / 512) * 512;
  const out = new Uint8Array(512 + padded + 1024);
  out.set(header, 0);
  out.set(data, 512);
  return out;
}

describe("runner path containment and tar traversal protection", () => {
  test("joinPath rejects traversal, absolute, backslash, NUL, and drive paths; allows relative subpaths", () => {
    expect(joinPath("/work/job1", null)).toBe("/work/job1");
    expect(joinPath("/work/job1/", "sub/file.txt")).toBe("/work/job1/sub/file.txt");
    expect(joinPath("/work/job1", "./nested/dir")).toBe("/work/job1/nested/dir");

    for (const bad of [
      "../other-job/secret",
      "sub/../../escape",
      "/etc/passwd",
      "a\\b",
      "foo\0bar",
      "C:/windows/system32",
    ]) {
      expect(() => joinPath("/work/job1", bad)).toThrow();
    }
  });

  test("readTar and writeTar reject traversal and absolute member paths while keeping valid paths", () => {
    const valid = writeTar([
      { path: "README.md", bytes: new TextEncoder().encode("ok"), gitMode: "100644" },
      { path: "src/app.ts", bytes: new TextEncoder().encode("export {}"), gitMode: "100644" },
    ]);
    expect(readTar(valid).map((m) => m.path)).toEqual(["README.md", "src/app.ts"]);

    for (const bad of ["../escape.txt", "a/../../escape.txt", "/etc/passwd", "a\\b", "./dot", "a//b"]) {
      expect(() => assertSafeTarPath(bad)).toThrow();
      expect(() => readTar(craftRawTar(bad, "pwn"))).toThrow();
      expect(() =>
        writeTar([{ path: bad, bytes: new Uint8Array([1]), gitMode: "100644" }]),
      ).toThrow();
    }
  });

  test("executeJob fails cleanly when working-directory or upload/download paths traverse outside workspace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-traversal-"));
    try {
      const logs: string[] = [];
      const out = await executeJob(
        makeDispatch([
          makeStep({ stepId: "s1", number: 1, run: "pwd", "working-directory": "../outside" }),
        ]),
        {
          spawn: spawnShell,
          checkout: { async checkout() {} },
          artifacts: { async upload() {}, async download() {} },
          logs: { async append(t) { logs.push(t); } },
          workspaceDir: dir,
        },
      );
      expect(out.conclusion).toBe("failure");
      expect(out.steps[0]?.errorMessage).toContain("escapes workspace");

      const uploadOut = await executeJob(
        makeDispatch([
          makeStep({
            stepId: "s2",
            number: 1,
            uses: "actions/upload-artifact@v4",
            with: { name: "loot", path: "../../etc/passwd" },
          }),
        ]),
        {
          spawn: spawnShell,
          checkout: { async checkout() {} },
          artifacts: { async upload() {}, async download() {} },
          logs: { async append(t) { logs.push(t); } },
          workspaceDir: dir,
        },
      );
      expect(uploadOut.conclusion).toBe("failure");
      expect(uploadOut.steps[0]?.errorMessage).toContain("escapes workspace");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("runner workspace cleanup, symlink containment, and process-group teardown", () => {
  test("spawnShell terminates background child processes when a step exits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-pgid-"));
    try {
      let output = "";
      const result = await spawnShell({
        argv: ["sh", "-c", "sleep 30 & echo $!; exit 0"],
        cwd: dir,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        timeoutMs: 5_000,
        onOutput: (chunk) => {
          output += chunk;
        },
      });
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      const bgPid = Number(output.trim().split(/\s+/u)[0]);
      expect(Number.isInteger(bgPid) && bgPid > 0).toBe(true);
      await Bun.sleep(50);
      let alive = true;
      try {
        process.kill(bgPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runDispatch creates an isolated job workspace and removes it on completion and failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "tg-workroot-"));
    try {
      const mockFetch = (async () =>
        Response.json({ logsR2Key: "logs/job_1.log" })) as unknown as typeof fetch;

      const ok = await runDispatch(
        makeDispatch([
          makeStep({ stepId: "s1", number: 1, run: "echo secret-code > repo-file.txt" }),
        ]),
        { workspaceRoot: root, fetchImpl: mockFetch },
      );
      expect(ok.conclusion).toBe("success");
      expect(await Bun.file(join(root, "job_1", "repo-file.txt")).exists()).toBe(false);

      const failed = await runDispatch(
        makeDispatch(
          [makeStep({ stepId: "s1", number: 1, run: "echo leak > left.txt; exit 2" })],
          { jobId: "job_fail" },
        ),
        { workspaceRoot: root, fetchImpl: mockFetch },
      );
      expect(failed.conclusion).toBe("failure");
      expect(await Bun.file(join(root, "job_fail", "left.txt")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("artifact upload and checkout reject symlink escapes outside workspaceDir", async () => {
    const root = await mkdtemp(join(tmpdir(), "tg-sym-"));
    const ws = join(root, "job_1");
    await Bun.write(join(root, "outside-secret.txt"), "OTHER_REPO_SECRET");
    await Bun.write(join(ws, ".keep"), "");
    await symlink(join(root, "outside-secret.txt"), join(ws, "loot.txt"));
    await symlink(root, join(ws, "escape-dir"));

    try {
      let uploaded = 0;
      const uploadFetch = (async () => {
        uploaded += 1;
        return new Response("ok", { status: 200 });
      }) as unknown as typeof fetch;
      const artifacts = makeArtifactClient(makeDispatch([]), ws, uploadFetch);
      await expect(artifacts.upload("loot", join(ws, "loot.txt"))).rejects.toThrow("symlink");
      expect(uploaded).toBe(0);

      // Positive control: a real file inside ws uploads cleanly.
      await writeFile(join(ws, "ok.txt"), "legit");
      await artifacts.upload("ok", join(ws, "ok.txt"));
      expect(uploaded).toBe(1);

      // Checkout tar attempting to write through a symlinked directory is rejected.
      const maliciousTar = writeTar([
        { path: "escape-dir/pwned.txt", bytes: new TextEncoder().encode("pwn"), gitMode: "100644" },
      ]);
      const checkoutFetch = (async () => new Response(maliciousTar, { status: 200 })) as unknown as typeof fetch;
      const checkout = makeCheckoutClient(makeDispatch([]), ws, checkoutFetch);
      await expect(checkout.checkout(ws)).rejects.toThrow();
      expect(await Bun.file(join(root, "pwned.txt")).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("runner HTTP handler enforces single-job exhaustion, mutual exclusion, and jobId validation", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let exhaustedCalls = 0;
    const handler = createRunnerFetchHandler({
      singleJob: true,
      onExhausted: () => {
        exhaustedCalls += 1;
      },
      runJob: async (dispatch) => {
        await firstGate;
        return {
          runId: dispatch.runId,
          jobId: dispatch.jobId,
          conclusion: "success",
          steps: [],
          logsR2Key: null,
        };
      },
    });

    // Rejects invalid / mismatched jobId before accepting.
    expect(() => assertValidJobId("../escape")).toThrow();
    const badId = await handler(
      new Request("http://runner.internal/runs/..%2Fescape", {
        method: "POST",
        body: JSON.stringify(makeDispatch([], { jobId: "../escape" })),
      }),
    );
    expect(badId.status).toBe(400);

    const mismatch = await handler(
      new Request("http://runner.internal/runs/job_1", {
        method: "POST",
        body: JSON.stringify(makeDispatch([], { jobId: "job_other" })),
      }),
    );
    expect(mismatch.status).toBe(400);

    // Healthz is 200 before the first job.
    expect((await handler(new Request("http://runner.internal/healthz"))).status).toBe(200);

    // Start first job; while in-flight, a concurrent second job is refused 503 runner_busy.
    const firstPromise = handler(
      new Request("http://runner.internal/runs/job_1", {
        method: "POST",
        body: JSON.stringify(makeDispatch([], { jobId: "job_1" })),
      }),
    );
    const concurrent = await handler(
      new Request("http://runner.internal/runs/job_2", {
        method: "POST",
        body: JSON.stringify(makeDispatch([], { jobId: "job_2" })),
      }),
    );
    expect(concurrent.status).toBe(503);
    expect(await concurrent.json()).toEqual({ error: "runner_busy" });

    releaseFirst();
    expect((await firstPromise).status).toBe(200);
    expect(exhaustedCalls).toBe(1);

    // After completing one job, healthz drains (503) and any second job is refused (503).
    expect((await handler(new Request("http://runner.internal/healthz"))).status).toBe(503);
    const second = await handler(
      new Request("http://runner.internal/runs/job_2", {
        method: "POST",
        body: JSON.stringify(makeDispatch([], { jobId: "job_2" })),
      }),
    );
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({ error: "runner_ephemeral_exhausted" });
  });

  test("runner Dockerfile keeps /app root-owned read-only and enables single-job mode", async () => {
    const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
    expect(dockerfile).not.toContain("--chown=runner:runner");
    expect(dockerfile).toContain("COPY --chown=root:root containers/runner/");
    expect(dockerfile).toContain("COPY --chown=root:root src/features/actions/");
    expect(dockerfile).toContain("chmod -R a-w ./containers/runner ./src/features/actions");
    expect(dockerfile).toContain("USER runner");
    expect(dockerfile).toContain("RUNNER_SINGLE_JOB=1");
  });
});
