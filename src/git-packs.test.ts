// takos-secret-scan: synthetic — fixed test-only bearers.
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { copyReachable } from "./git/copy-objects.ts";
import type { GitObjectType } from "./git/git-objects.ts";
import {
  deflate,
  getCommitData,
  getObject,
  objectExists,
  putCommit,
  putObject,
} from "./git/object-store.ts";
import { encodeCommitContent, hashObject } from "./git/object.ts";
import { encodePackEntry, packDeltaHeader, packHeader } from "./git/pack.ts";
import { createRepo, deleteRepo, readRepoRefs, writeRepoRefs } from "./git/refs-store.ts";
import { repositoryObjectStore } from "./git/repo-object-store.ts";
import { concatBytes, hexToBytes, sha1 } from "./git/sha1.ts";
import type { ObjectStorePutOptions } from "./git/types.ts";
import {
  handleInfoRefs,
  handleReceivePack,
  handleUploadPack,
  type GitService,
  type ReceivePackHooks,
} from "./smart-http.ts";
import { MemoryBucket } from "./test-bucket.ts";
import { createGitWorker, type Env } from "./worker.ts";

const REPO = "acme/widgets";
const PACKS = `git/v3/repos/${REPO}/packs/`;
const DAY = 24 * 60 * 60 * 1000;

const workspace = mkdtempSync(join(tmpdir(), "git-packs-"));
const servers: Array<{ stop(force: boolean): unknown }> = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
  rmSync(workspace, { recursive: true, force: true });
});
let directories = 0;
const newDirectory = (): string => join(workspace, `d${++directories}`);

/** Counts calls, and can do something before or after each of them. */
class WatchedBucket extends MemoryBucket {
  calls = 0;
  before: (call: string, key: string) => void | Promise<void> = () => {};
  after: (call: string, key: string) => void | Promise<void> = () => {};

  async #watch<T>(call: string, key: string, run: () => Promise<T>): Promise<T> {
    this.calls += 1;
    await this.before(call, key);
    const result = await run();
    await this.after(call, key);
    return result;
  }
  override get(key: string) {
    return this.#watch("get", key, () => super.get(key));
  }
  override head(key: string) {
    return this.#watch("head", key, () => super.head(key));
  }
  override put(
    key: string,
    value: Uint8Array | ArrayBuffer | ReadableStream | string,
    options?: ObjectStorePutOptions,
  ) {
    return this.#watch("put", key, () => super.put(key, value, options));
  }
  override delete(key: string | string[]) {
    return this.#watch("delete", String(key), () => super.delete(key));
  }
  override list(options?: { prefix?: string; cursor?: string; limit?: number }) {
    return this.#watch("list", options?.prefix ?? "", () => super.list(options));
  }

  packNames(): string[] {
    return [...this.store.keys()].filter(
      (key) => key.startsWith(PACKS) && key.endsWith(".pack"),
    );
  }
  looseCount(): number {
    return [...this.store.keys()].filter((key) => key.includes("/objects/")).length;
  }
}

async function newBucket(): Promise<WatchedBucket> {
  const bucket = new WatchedBucket();
  await createRepo(bucket, REPO);
  return bucket;
}

// --- Real Git --------------------------------------------------------------------

async function tryGit(
  args: string[],
  options: { cwd?: string; input?: string | Uint8Array; token?: string } = {},
): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
  const child = Bun.spawn(
    [
      "git",
      "-c", "user.name=Ada", "-c", "user.email=ada@example.com",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
      "-c", "protocol.file.allow=always", "-c", "gc.auto=0",
      ...(options.token
        ? ["-c", `http.extraHeader=Authorization: Bearer ${options.token}`]
        : []),
      ...args,
    ],
    {
      cwd: options.cwd ?? workspace,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: workspace,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
      },
      stdin: options.input === undefined ? "ignore" : new Blob([options.input as BlobPart]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).arrayBuffer().then((buffer) => new Uint8Array(buffer)),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function git(
  args: string[],
  options: Parameters<typeof tryGit>[1] = {},
): Promise<string> {
  const { exitCode, stdout, stderr } = await tryGit(args, options);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return new TextDecoder().decode(stdout).trim();
}

/** A work tree with `commits` commits that each change two of `files` files. */
async function generateRepository(commits: number, files = 200): Promise<string> {
  const directory = newDirectory();
  await git(["init", "-q", "-b", "main", directory]);
  let seed = 7;
  const random = (below: number): number =>
    (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % below;
  const line = (): string =>
    Array.from({ length: 8 }, () => random(1e6).toString(36)).join(" ");
  const names = Array.from(
    { length: files },
    (_, i) => `dir${i % 20}/part${i % 4}/file${i}.txt`,
  );
  const contents = new Map(
    names.map((name) => [name, Array.from({ length: 30 }, line)]),
  );
  const stream: string[] = [];
  for (let commit = 0; commit < commits; commit++) {
    const changed = commit === 0
      ? names
      : [names[random(files)], names[random(files)]];
    stream.push(
      `commit refs/heads/main\ncommitter Ada <ada@example.com> ${1700000000 + commit * 60} +0000\ndata 4\nwork\n`,
    );
    for (const name of new Set(changed)) {
      const lines = contents.get(name)!;
      if (commit > 0) lines[random(lines.length)] = line();
      const text = `${lines.join("\n")}\n`;
      stream.push(`M 100644 inline ${name}\ndata ${text.length}\n${text}\n`);
    }
  }
  await git(["fast-import", "--quiet"], { cwd: directory, input: stream.join("") });
  await git(["reset", "-q", "--hard", "main"], { cwd: directory });
  return directory;
}

async function commitFile(cwd: string, name: string, text: string): Promise<string> {
  writeFileSync(join(cwd, name), text);
  await git(["add", name], { cwd });
  await git(["commit", "-q", "-m", `change ${name}`], { cwd });
  return git(["rev-parse", "HEAD"], { cwd });
}

async function clone(url: string, ...args: string[]): Promise<string> {
  const directory = newDirectory();
  await git(["clone", "-q", ...args, url, directory], { token: "read" });
  return directory;
}

async function expectSound(directory: string, head: string): Promise<void> {
  expect(await git(["rev-parse", "HEAD"], { cwd: directory })).toBe(head);
  await git(["fsck", "--full", "--strict"], { cwd: directory });
  expect(await git(["status", "--porcelain"], { cwd: directory })).toBe("");
}

interface Served {
  readonly url: string;
  /** Object counts of the packs sent, newest last. */
  readonly sent: number[];
}

function countObjects(body: Uint8Array): number | null {
  const at = Buffer.from(body).indexOf("PACK");
  return at < 0 ? null : new DataView(body.buffer, body.byteOffset).getUint32(at + 8);
}

/** The protocol handlers, without the sign-in of the Worker. */
function serve(bucket: MemoryBucket, hooks?: ReceivePackHooks): Served {
  const sent: number[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/info/refs")) {
        return handleInfoRefs(
          bucket, REPO, url.searchParams.get("service") as GitService,
        );
      }
      const body = new Uint8Array(await request.arrayBuffer());
      if (url.pathname.endsWith("/git-receive-pack")) {
        return handleReceivePack(bucket, REPO, body, hooks);
      }
      const gzip = request.headers.get("content-encoding") === "gzip";
      const response = await handleUploadPack(
        bucket, REPO, gzip ? Bun.gunzipSync(body) : body,
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      const count = countObjects(bytes);
      if (count !== null) sent.push(count);
      return new Response(bytes, response);
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/${REPO}.git`, sent };
}

/** Everything `revisions` name in a real repository, as loose objects. */
async function storeLoose(
  bucket: MemoryBucket,
  directory: string,
  revisions: string[],
): Promise<void> {
  const store = repositoryObjectStore(bucket, REPO);
  const list = await git(["rev-list", "--objects", ...revisions], { cwd: directory });
  const ids = list.split("\n").map((line) => line.slice(0, 40));
  const { stdout } = await tryGit(["cat-file", "--batch"], {
    cwd: directory,
    input: `${ids.join("\n")}\n`,
  });
  let offset = 0;
  while (offset < stdout.length) {
    const end = stdout.indexOf(10, offset);
    const [id, type, size] = new TextDecoder()
      .decode(stdout.subarray(offset, end))
      .split(" ");
    const content = stdout.slice(end + 1, end + 1 + Number(size));
    expect(await putObject(store, type as GitObjectType, content)).toBe(id);
    offset = end + 1 + Number(size) + 1;
  }
}

async function setRefs(
  bucket: MemoryBucket,
  refs: Record<string, string>,
  repo = REPO,
): Promise<void> {
  const current = await readRepoRefs(bucket, repo);
  await writeRepoRefs(bucket, repo, {
    ...current,
    refs: Object.entries(refs).map(([name, sha]) => ({ name, sha })),
    defaultBranch: "main",
  });
}

// --- Requests without Git ------------------------------------------------------------

function pktLine(text: string): string {
  return (text.length + 4).toString(16).padStart(4, "0") + text;
}

async function pushBody(
  directory: string,
  ref: string,
  oldId: string | null,
  newId: string,
): Promise<Uint8Array> {
  const { stdout: pack } = await tryGit(
    ["pack-objects", "--revs", "--thin", "--delta-base-offset", "--stdout", "-q"],
    { cwd: directory, input: `${newId}\n${oldId ? `^${oldId}\n` : ""}` },
  );
  const command = `${oldId ?? "0".repeat(40)} ${newId} ${ref}\0report-status`;
  return Buffer.concat([Buffer.from(`${pktLine(command)}0000`), pack]);
}

async function push(bucket: MemoryBucket, body: Uint8Array): Promise<string> {
  return (await handleReceivePack(bucket, REPO, body)).text();
}

/** Objects that a full clone of one branch tip gets, as real Git reads them. */
async function cloneIds(
  bucket: MemoryBucket,
  tip: string,
  repo = REPO,
): Promise<string[]> {
  const request = `${pktLine(`want ${tip}\n`)}0000${pktLine("done\n")}`;
  const response = await handleUploadPack(bucket, repo, new TextEncoder().encode(request));
  expect(response.status).toBe(200);
  const body = new Uint8Array(await response.arrayBuffer());
  const directory = newDirectory();
  await git(["init", "-q", "--bare", directory]);
  await git(["index-pack", "--stdin", "--strict"], {
    cwd: directory,
    input: body.subarray(Buffer.from(body).indexOf("PACK")),
  });
  await git(["fsck", "--strict", tip], { cwd: directory });
  const objects = await git(
    ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"],
    { cwd: directory },
  );
  return objects.split("\n").sort();
}

async function reachableIds(directory: string, tip: string): Promise<string[]> {
  const list = await git(["rev-list", "--objects", tip], { cwd: directory });
  return list.split("\n").map((line) => line.slice(0, 40)).sort();
}

// -----------------------------------------------------------------------------------

const worker = createGitWorker(async (_input, init) => {
  const write = new Headers(init?.headers).get("authorization")?.includes("write");
  return Response.json({
    token_use: "interface_oauth",
    sub: "principal_git",
    aud: "https://git.example/git",
    scope: `source.git.smart_http.${write ? "write" : "read"}`,
    takosumi: {
      workspace_id: "workspace",
      capsule_id: "capsule",
      interface_id: "interface",
      interface_binding_id: "binding",
      interface_resolved_revision: 1,
    },
  });
});
const read = { token: "taksrv_packs_read" };
const write = { token: "taksrv_packs_write" };

/** The whole Worker, with its authentication. */
function serveWorker(bucket: MemoryBucket): string {
  const env = {
    BUCKET: bucket,
    APP_URL: "https://git.example",
    OIDC_ISSUER_URL: "https://accounts.example",
    APP_WORKSPACE_ID: "workspace",
    APP_CAPSULE_ID: "capsule",
  } as Env;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      return worker.fetch(
        new Request(`https://git.example${pathname}${search}`, request), env,
      );
    },
  });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/git/${REPO}.git`;
}

describe("bucket calls through the Worker", () => {
  async function measured(commits: number) {
    const bucket = await newBucket();
    const url = serveWorker(bucket);
    const calls = async (run: () => Promise<unknown>): Promise<number> => {
      bucket.calls = 0;
      await run();
      return bucket.calls;
    };

    const source = await generateRepository(commits);
    const copy = newDirectory();
    const objects = Number(
      await git(["rev-list", "--objects", "--count", "main"], { cwd: source }),
    );
    const firstPush = await calls(() =>
      git(["push", "-q", url, "main"], { cwd: source, ...write }),
    );
    const clone = await calls(() => git(["clone", "-q", url, copy], read));
    await expectSound(copy, await git(["rev-parse", "main"], { cwd: source }));
    const head = await commitFile(source, "dir1/part1/file1.txt", "changed\n");
    const nextPush = await calls(() =>
      git(["push", "-q", url, "main"], { cwd: source, ...write }),
    );
    const pull = await calls(() => git(["pull", "-q"], { cwd: copy, ...read }));
    await expectSound(copy, head);
    return { objects, firstPush, clone, nextPush, pull };
  }

  test("stay a handful, however long the history is", async () => {
    const [short, long] = await Promise.all([measured(20), measured(300)]);

    expect(long.objects).toBeGreaterThan(2400);
    expect(long.firstPush).toBeLessThanOrEqual(10);
    expect(long.clone).toBeLessThanOrEqual(8);
    expect(long.nextPush).toBeLessThanOrEqual(10);
    expect(long.pull).toBeLessThanOrEqual(10);

    expect(short.objects).toBeLessThan(500);
    expect({ ...long, objects: 0 }).toEqual({ ...short, objects: 0 });
  });
});

describe("a push that is too large for one request", () => {
  /** The reason that Git shows, and the command in it. */
  const command = (stderr: string): string[] => {
    const found = /! \[remote rejected\] .* \((.*); push the older half first: git (push <remote> \S+), then push again\)/
      .exec(stderr);
    if (!found) throw new Error(stderr);
    return [found[1], ...found[2].split(" ")];
  };

  test("names a command that pushes a part of it", async () => {
    const bucket = await newBucket();
    const url = serveWorker(bucket);
    const source = newDirectory();
    const cwd = { cwd: source };
    await git(["init", "-q", "-b", "main", source]);
    await git(["config", "core.compression", "0"], cwd);
    const commits: string[] = [];
    for (const name of ["a", "b", "c", "d"]) {
      // Bytes that cannot be compressed; 54 MiB with the fourth commit.
      for (let i = 0; i < 3; i++) {
        writeFileSync(join(source, `${name}${i}.bin`), randomBytes(4.5 * 1024 * 1024));
      }
      await git(["add", "."], cwd);
      await git(["commit", "-q", "-m", name], cwd);
      commits.push(await git(["rev-parse", "HEAD"], cwd));
    }
    bucket.before = (call) => {
      if (call === "put") throw new Error("nothing may be written");
    };
    const refused = await tryGit(["push", url, "main"], { ...cwd, ...write });
    expect(refused.exitCode).toBe(1);
    expect(command(refused.stderr)).toEqual([
      "this push is larger than 48 MiB",
      "push", "<remote>", `${commits[1].slice(0, 12)}:refs/heads/main`,
    ]);
    bucket.before = () => {};
    await git(["push", "-q", url, `${commits[1].slice(0, 12)}:refs/heads/main`], {
      ...cwd, ...write,
    });
    await git(["push", "-q", url, "main"], { ...cwd, ...write });
    const copy = newDirectory();
    await git(["clone", "-q", url, copy], read);
    await expectSound(copy, commits[3]);
  }, 60_000);

  test("is refused before it has taken too long", async () => {
    const who = { name: "T", email: "t@example", timestamp: 1_700_000_000, tzOffset: "+0000" };
    // A file of 4 MiB, and many times the same small delta that makes another of it.
    const file = new Uint8Array(4 * 1024 * 1024);
    const size = [0x80, 0x80, 0x80, 0x02];
    const copies = Array.from({ length: 64 }, (_, i) => [0x84, i]); // 64 KiB each
    const instructions = Uint8Array.from([...size, ...size, ...copies.flat()]);
    const entry = concatBytes(
      packDeltaHeader(instructions.length, hexToBytes(await hashObject("blob", file))),
      await deflate(instructions),
    );
    for (const { count, objects, reason } of [
      { count: 4, objects: 905, reason: "this push is too much work for one request" },
      { count: 1, objects: 100_001, reason: "pack: object count exceeds the 100000-entry limit" },
    ]) {
      const commits: string[] = [];
      const entries: Uint8Array[] = [];
      for (let i = 0; i < count; i++) {
        const content = encodeCommitContent({
          tree: "1".repeat(40), parents: commits.slice(-1),
          author: who, committer: who, message: String(i),
        });
        commits.push(await hashObject("commit", content));
        entries.unshift(await encodePackEntry("commit", content));
      }
      entries.push(await encodePackEntry("blob", file), ...Array(900).fill(entry));
      const pack = concatBytes(packHeader(objects), ...entries);
      const line = `${"0".repeat(40)} ${commits.at(-1)} refs/heads/main\0 report-status`;
      const body = concatBytes(
        new TextEncoder().encode(`${pktLine(line)}0000`),
        pack, hexToBytes(await sha1(pack)),
      );
      expect(body.length).toBeLessThan(1024 * 1024);

      const bucket = await newBucket();
      bucket.before = (call) => {
        if (call === "put") throw new Error("nothing may be written");
      };
      const answer = await (await handleReceivePack(bucket, REPO, body)).text();
      expect(answer).toContain(
        `ng refs/heads/main ${reason}; ` +
          (count === 1
            ? "push fewer commits, or fewer files in one commit, at a time\n"
            : `push the older half first: git push <remote> ${commits[1].slice(0, 12)}` +
              ":refs/heads/main, then push again\n"),
      );
      expect((await readRepoRefs(bucket, REPO))?.refs).toEqual([]);
    }
  }, 60_000);
});

describe("with the real Git client", () => {
  test("a fetch gets only the objects that the client does not have", async () => {
    const bucket = await newBucket();
    const { url, sent } = serve(bucket);
    const source = await generateRepository(30);
    await git(["push", "-q", url, "main"], { cwd: source });
    const copy = await clone(url);
    const old = await git(["rev-parse", "main"], { cwd: source });
    const head = await commitFile(source, "dir2/part2/file2.txt", "new text\n");
    await git(["push", "-q", url, "main"], { cwd: source });

    await git(["pull", "-q"], { cwd: copy });
    // A commit, three trees and a file.
    expect(sent.at(-1)).toBe(5);
    expect(
      await git(["rev-list", "--objects", "--count", head, `^${old}`], { cwd: source }),
    ).toBe("5");
    await expectSound(copy, head);

    // A client with commits of its own still gets only what it lacks.
    await commitFile(copy, "mine.txt", "mine\n");
    const next = await commitFile(source, "theirs.txt", "theirs\n");
    await git(["push", "-q", url, "main"], { cwd: source });
    await git(["pull", "-q", "--no-rebase", "--no-edit"], { cwd: copy });
    expect(sent.at(-1)).toBe(3);
    await git(["merge-base", "--is-ancestor", next, "HEAD"], { cwd: copy });
    await git(["fsck", "--full", "--strict"], { cwd: copy });
  });

  test("tags, new branches, deletions and forced pushes", async () => {
    const bucket = await newBucket();
    const denied = serve(bucket);
    const allowed = serve(bucket, {
      authorizeRef: () => ({ allow: true, allowNonFastForward: true }),
    });
    const source = await generateRepository(12);
    const cwd = { cwd: source };
    await git(["remote", "add", "origin", denied.url], cwd);
    await git(["push", "-q", "origin", "main"], cwd);
    await git(["tag", "-a", "v1", "-m", "first"], cwd);
    await git(["tag", "light", "HEAD~3"], cwd);
    await git(["push", "-q", "origin", "v1", "light", "HEAD~5:refs/heads/old"], cwd);
    const refs = async () =>
      (await git(["ls-remote", "origin"], cwd)).split("\n").map((line) => line.split("\t")[1]);
    expect(await refs()).toEqual([
      "HEAD", "refs/heads/main", "refs/heads/old", "refs/tags/light", "refs/tags/v1",
    ]);
    const tagged = await clone(denied.url, "--branch", "v1");
    await git(["fsck", "--full", "--strict"], { cwd: tagged });
    await git(["push", "-q", "origin", ":v1", ":light", ":old"], cwd);
    expect(await refs()).toEqual(["HEAD", "refs/heads/main"]);

    const replaced = await git(["rev-parse", "HEAD"], cwd);
    await git(["reset", "-q", "--hard", "HEAD~2"], cwd);
    const head = await commitFile(source, "other.txt", "another way\n");
    const refused = await tryGit(["push", "--force", "origin", "main"], cwd);
    expect(refused.stderr).toContain("non-fast-forward branch update");
    await git(["push", "-q", "--force", allowed.url, "main"], cwd);
    const copy = await clone(denied.url);
    await expectSound(copy, head);
    expect((await tryGit(["cat-file", "-e", replaced], { cwd: copy })).exitCode).not.toBe(0);
  });

  test("pushes to different branches at the same time all succeed", async () => {
    const bucket = await newBucket();
    const { url } = serve(bucket);
    const source = await generateRepository(10);
    await git(["push", "-q", url, "main"], { cwd: source });
    const copies = await Promise.all(Array.from({ length: 5 }, () => clone(url)));
    const heads = await Promise.all(
      copies.map((cwd, i) => commitFile(cwd, `file-${i}.txt`, `text ${i}\n`)),
    );
    // Hold every index write until all of them are on their way.
    let waiting = 0;
    let open: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    bucket.before = async (call, key) => {
      if (call !== "put" || !key.endsWith("packs/index")) return;
      if (++waiting >= copies.length) open();
      await gate;
    };
    await Promise.all(
      copies.map((cwd, i) => git(["push", "-q", url, `HEAD:refs/heads/b${i}`], { cwd })),
    );
    bucket.before = () => {};

    const all = await clone(url);
    for (const [i, head] of heads.entries()) {
      expect(await git(["rev-parse", `origin/b${i}`], { cwd: all })).toBe(head);
    }
    await git(["fsck", "--full", "--strict"], { cwd: all });
    expect(waiting).toBeGreaterThan(copies.length);
  });

  test("of two pushes to one branch at the same time, one is told to fetch", async () => {
    const bucket = await newBucket();
    const source = await generateRepository(4, 20);
    const old = await git(["rev-parse", "main"], { cwd: source });
    await push(bucket, await pushBody(source, "refs/heads/main", null, old));
    const first = await commitFile(source, "a.txt", "first\n");
    const firstBody = await pushBody(source, "refs/heads/main", old, first);
    await git(["reset", "-q", "--hard", old], { cwd: source });
    const second = await commitFile(source, "a.txt", "second\n");
    const secondBody = await pushBody(source, "refs/heads/main", old, second);

    let raced = false;
    bucket.before = async (call, key) => {
      if (raced || call !== "put" || !key.startsWith("git/v2/refs/")) return;
      raced = true;
      expect(await push(bucket, secondBody)).toContain("ok refs/heads/main");
    };
    expect(await push(bucket, firstBody)).toContain("ng refs/heads/main stale ref value");
    bucket.before = () => {};
    expect((await readRepoRefs(bucket, REPO)).refs[0].sha).toBe(second);
    expect(await cloneIds(bucket, second)).toEqual(await reachableIds(source, second));
  });

  test("a shallow clone can push what the repository has the parents of", async () => {
    const source = await generateRepository(12);
    const shallow = await clone(`file://${source}`, "--depth", "2");
    expect(await git(["rev-list", "--count", "HEAD"], { cwd: shallow })).toBe("2");
    const head = await commitFile(shallow, "shallow.txt", "from a shallow clone\n");

    const full = await newBucket();
    const complete = serve(full);
    await git(["push", "-q", complete.url, "main"], { cwd: source });
    await git(["push", "-q", complete.url, "main"], { cwd: shallow });
    const copy = await clone(complete.url);
    await expectSound(copy, head);
    expect(await git(["rev-list", "--count", "HEAD"], { cwd: copy })).toBe("13");

    const empty = await newBucket();
    const refused = await tryGit(["push", serve(empty).url, "main"], { cwd: shallow });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("shallow update not allowed");
    expect((await readRepoRefs(empty, REPO)).refs).toEqual([]);
    expect(empty.packNames()).toEqual([]);
  });

  test("large changes to many files at once stay readable", async () => {
    const bucket = await newBucket();
    const { url } = serve(bucket);
    const source = newDirectory();
    await git(["init", "-q", "-b", "main", source]);
    const names = Array.from({ length: 90 }, (_, i) => `data-${i}.bin`);
    for (const name of names) writeFileSync(join(source, name), randomBytes(200_000));
    let head = "";
    // The third version would be a delta of a delta in another pack.
    for (const version of ["one", "two", "three", "four"]) {
      for (const name of names) appendFileSync(join(source, name), version);
      await git(["add", "-A"], { cwd: source });
      await git(["commit", "-q", "-m", version], { cwd: source });
      head = await git(["rev-parse", "HEAD"], { cwd: source });
      await git(["push", "-q", url, "main"], { cwd: source });
    }
    const store = repositoryObjectStore(bucket, REPO);
    for (const line of (await git(["ls-tree", "HEAD"], { cwd: source })).split("\n")) {
      const object = await getObject(store, line.slice(12, 52));
      expect(await hashObject("blob", object!.content)).toBe(line.slice(12, 52));
    }
    await expectSound(await clone(url), head);
  }, 60_000);

  test("a clone over the size that is collected first is streamed", async () => {
    const bucket = await newBucket();
    const { url } = serve(bucket);
    const source = newDirectory();
    await git(["init", "-q", "-b", "main", source]);
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(source, `large-${i}.bin`), randomBytes(3_000_000));
    }
    const head = await commitFile(source, "small.txt", "small\n")
      .then(() => git(["add", "-A"], { cwd: source }))
      .then(() => git(["commit", "-q", "-m", "large"], { cwd: source }))
      .then(() => git(["rev-parse", "HEAD"], { cwd: source }));
    await git(["push", "-q", url, "main"], { cwd: source });
    expect(bucket.packNames().length).toBeGreaterThan(2);
    await expectSound(await clone(url), head);
  });
});

describe("a repository from before there were packs", () => {
  test("clones, fetches, takes pushes and moves into packs", async () => {
    const source = await generateRepository(60);
    const bucket = await newBucket();
    await storeLoose(bucket, source, ["main"]);
    const old = await git(["rev-parse", "main"], { cwd: source });
    await setRefs(bucket, { "refs/heads/main": old });
    const loose = bucket.looseCount();
    const { url, sent } = serve(bucket);

    bucket.calls = 0;
    const copy = await clone(url);
    await expectSound(copy, old);
    expect(sent).toEqual([loose]);
    expect(bucket.calls).toBeLessThan(loose * 1.1);
    expect(bucket.packNames()).toEqual([]);

    // The first push takes the old objects along, and the next one is small.
    const middle = await commitFile(source, "dir3/part3/file3.txt", "first\n");
    await git(["push", "-q", url, "main"], { cwd: source });
    const head = await commitFile(source, "dir3/part3/file3.txt", "second\n");
    bucket.calls = 0;
    await git(["push", "-q", url, "main"], { cwd: source });
    expect(bucket.calls).toBeLessThanOrEqual(8);
    expect(bucket.looseCount()).toBe(loose);

    bucket.calls = 0;
    await git(["pull", "-q"], { cwd: copy });
    expect(sent.at(-1)).toBe(10);
    await expectSound(copy, head);
    await expectSound(await clone(url), head);
    expect(bucket.calls).toBeLessThanOrEqual(16);

    const store = repositoryObjectStore(bucket, REPO);
    expect((await getCommitData(store, middle))?.parents).toEqual([old]);
    await bucket.delete([...bucket.store.keys()].filter((key) => key.includes("/objects/")));
    await expectSound(await clone(url), head);
  });

  test("moves a part with each push when it is too much for one", async () => {
    const source = await generateRepository(1, 2400);
    const bucket = await newBucket();
    await storeLoose(bucket, source, ["main"]);
    await setRefs(bucket, {
      "refs/heads/main": await git(["rev-parse", "main"], { cwd: source }),
    });
    const { url } = serve(bucket);
    const left = async (): Promise<number> => {
      const index = await repositoryObjectStore(bucket, REPO).packs.index();
      const ids = await git(["rev-list", "--objects", "main"], { cwd: source });
      return ids.split("\n").filter(
        (line) => !index.isStored(index.ordinal(line.slice(0, 40))),
      ).length;
    };
    await commitFile(source, "a.txt", "a\n");
    await git(["push", "-q", url, "main"], { cwd: source });
    expect(await left()).toBe(1400);

    // Git sends new versions as deltas, some of them against files that stay loose.
    const names = (await git(["ls-files"], { cwd: source })).split("\n");
    for (const name of names) appendFileSync(join(source, name), "one more line\n");
    await git(["commit", "-q", "-a", "-m", "all files"], { cwd: source });
    await git(["push", "-q", url, "main"], { cwd: source });
    expect(await left()).toBe(400);
    const store = repositoryObjectStore(bucket, REPO);
    for (const line of (await git(["ls-tree", "-r", "HEAD"], { cwd: source })).split("\n")) {
      const id = line.slice(12, 52);
      const object = await getObject(store, id);
      expect(await hashObject("blob", object!.content)).toBe(id);
    }
    await expectSound(await clone(url), await git(["rev-parse", "HEAD"], { cwd: source }));

    const head = await commitFile(source, "b.txt", "b\n");
    await git(["push", "-q", url, "main"], { cwd: source });
    expect(await left()).toBe(0);
    await expectSound(await clone(url), head);
  });

  test("commits that the service makes itself stay usable in between", async () => {
    const source = await generateRepository(5);
    const bucket = await newBucket();
    const { url, sent } = serve(bucket);
    await git(["push", "-q", url, "main"], { cwd: source });
    const copy = await clone(url);
    const store = repositoryObjectStore(bucket, REPO);
    let head = await git(["rev-parse", "main"], { cwd: source });
    const person = { name: "Ada", email: "ada@example.com", timestamp: 1700100000, tzOffset: "+0000" };
    for (let i = 0; i < 12; i++) {
      const { tree } = (await getCommitData(store, head))!;
      head = await putCommit(store, {
        tree, parents: [head], message: `web ${i}\n`, author: person, committer: person,
      });
      await setRefs(bucket, { "refs/heads/main": head });
    }
    expect(bucket.looseCount()).toBe(12);
    await git(["pull", "-q"], { cwd: copy });
    expect(sent.at(-1)).toBe(12);
    await expectSound(copy, head);

    const next = await commitFile(copy, "more.txt", "more\n");
    await git(["push", "-q", url, "main"], { cwd: copy });
    bucket.calls = 0;
    await expectSound(await clone(url), next);
    expect(bucket.calls).toBeLessThanOrEqual(6);
  });
});

describe("an interrupted push", () => {
  async function prepared(withPacks: number) {
    const source = await generateRepository(8, 20);
    const bucket = await newBucket();
    let old = await git(["rev-parse", "main"], { cwd: source });
    expect(await push(bucket, await pushBody(source, "refs/heads/main", null, old)))
      .toContain("ok refs/heads/main");
    for (let i = 1; i < withPacks; i++) {
      const next = await commitFile(source, "counter.txt", `${i}\n`);
      await push(bucket, await pushBody(source, "refs/heads/main", old, next));
      old = next;
    }
    expect(bucket.packNames()).toHaveLength(withPacks);
    const head = await commitFile(source, "dir1/part1/file1.txt", "the next one\n");
    const body = await pushBody(source, "refs/heads/main", old, head);
    return { source, bucket, old, head, body };
  }

  function copyOf(bucket: WatchedBucket): WatchedBucket {
    const copy = new WatchedBucket();
    for (const [key, value] of bucket.store) copy.store.set(key, value);
    for (const [key, etag] of bucket.etags) copy.etags.set(key, `copy-${etag}`);
    return copy;
  }

  // With seven small packs, the next push is the one that merges them.
  for (const [name, packs] of [["a plain one", 1], ["one that merges packs", 7]] as const) {
    for (const moment of ["before", "after"] as const) {
      test(`${name}, ${moment} each bucket call`, async () => {
        const { source, bucket, old, head, body } = await prepared(packs);
        const before = await reachableIds(source, old);
        const after = await reachableIds(source, head);
        let failures = 0;
        for (let n = 1; ; n++) {
          const trial = copyOf(bucket);
          let calls = 0;
          trial[moment] = () => {
            if (++calls === n) throw new Error("bucket unavailable");
          };
          const answer = await push(trial, body).catch((error: Error) => error.message);
          trial[moment] = () => {};
          const reached = calls >= n;
          if (reached) failures += 1;

          const main = (await readRepoRefs(trial, REPO)).refs[0].sha;
          if (answer.includes("ok refs/heads/main")) expect(main).toBe(head);
          else expect(answer).toContain("bucket unavailable");
          expect(await cloneIds(trial, main)).toEqual(main === head ? after : before);

          if (main === old) {
            expect(await push(trial, body)).toContain("ok refs/heads/main");
            expect(await cloneIds(trial, head)).toEqual(after);
          }
          if (!reached) break;
        }
        expect(failures).toBe(packs === 1 ? 6 : 13);
      });
    }
  }

  test("is refused when the index cannot be written at all", async () => {
    const { source, bucket, old, head, body } = await prepared(7);
    bucket.before = (call, key) => {
      if (call === "put" && key.endsWith("packs/index")) throw new Error("bucket unavailable");
    };
    expect(await push(bucket, body)).toContain("ng refs/heads/main bucket unavailable");
    bucket.before = () => {};
    expect((await readRepoRefs(bucket, REPO)).refs[0].sha).toBe(old);
    expect(await cloneIds(bucket, old)).toEqual(await reachableIds(source, old));
    expect(await push(bucket, body)).toContain("ok refs/heads/main");
    expect(await cloneIds(bucket, head)).toEqual(await reachableIds(source, head));
  });

  test("leaves objects that prove nothing about what they refer to", async () => {
    const { source, bucket, old, head } = await prepared(1);
    // The commit alone, as if the rest of that push had been lost.
    const store = repositoryObjectStore(bucket, REPO);
    const { stdout } = await tryGit(["cat-file", "commit", head], { cwd: source });
    await putObject(store, "commit", stdout);
    const empty = await pushBody(source, "refs/heads/main", head, head);
    const text = Buffer.from(empty).toString("latin1").replace(head, old);
    const answer = await push(bucket, Buffer.from(text, "latin1"));
    expect(answer).toContain("reachable object is missing");
    expect((await readRepoRefs(bucket, REPO)).refs[0].sha).toBe(old);

    expect(bucket.packNames()).toHaveLength(1);
  });

  async function packOf(cwd: string, ids: string[]): Promise<Uint8Array> {
    const input = `${ids.join("\n")}\n`;
    return (await tryGit(["pack-objects", "--stdout", "-q"], { cwd, input })).stdout;
  }
  const create = (ref: string, id: string): Buffer =>
    Buffer.from(`${pktLine(`${"0".repeat(40)} ${id} ${ref}\0report-status`)}0000`);

  test("an index without its packs does not harm a new repository of that name", async () => {
    const { source, bucket, old } = await prepared(1);
    const key = `git/v3/repos/${REPO}/packs/index`;
    const index = bucket.store.get(key) as Uint8Array;
    expect(await deleteRepo(bucket, REPO)).toBe(true);
    expect([...bucket.store.keys()]).toEqual([]);
    await bucket.put(key, index);
    await createRepo(bucket, REPO);
    expect(await push(bucket, await pushBody(source, "refs/heads/main", null, old)))
      .toContain("ok refs/heads/main");
    expect(await cloneIds(bucket, old)).toEqual(await reachableIds(source, old));
  });

  test("a push does not go on into a new repository of the same name", async () => {
    const { source, bucket, old, head } = await prepared(1);
    const body = await pushBody(source, "refs/heads/other", null, head);
    let replaced = false;
    bucket.before = async (call, key) => {
      if (replaced || call !== "put" || !key.startsWith("git/v2/refs/")) return;
      replaced = true;
      await deleteRepo(bucket, REPO);
      await createRepo(bucket, REPO);
    };
    const answer = await push(bucket, body);
    expect(replaced).toBe(true);
    expect(answer).toContain("ng refs/heads/other concurrent ref update");
    expect((await readRepoRefs(bucket, REPO)).refs).toEqual([]);
    expect(await objectExists(repositoryObjectStore(bucket, REPO), old)).toBe(false);
  });

  test("or a pack with more than it should have, leaves such objects too", async () => {
    const { source, bucket, old, head } = await prepared(1);
    const text = await git(["rev-parse", `${old}:dir1/part1/file1.txt`], { cwd: source });
    const extra = await packOf(source, [text, head]);
    const body = Buffer.concat([create("refs/heads/same", old), extra]);
    expect(await push(bucket, body)).toContain("ok refs/heads/same");
    expect(await objectExists(repositoryObjectStore(bucket, REPO), head)).toBe(true);
    expect(await push(bucket, create("refs/heads/x", head)))
      .toContain("ng refs/heads/x reachable object is missing");
    expect((await readRepoRefs(bucket, REPO)).refs).toHaveLength(2);
  });

  test("every kind of object that is left out is noticed", async () => {
    const { source, bucket, old, head } = await prepared(1);
    const list = await git(["rev-list", "--objects", head, `^${old}`], { cwd: source });
    const ids = list.split("\n").map((line) => line.slice(0, 40));
    expect(ids).toHaveLength(5);
    const before = [...bucket.store.keys()];
    for (const missing of ids) {
      const pack = await packOf(source, ids.filter((id) => id !== missing));
      const answer = await push(bucket, Buffer.concat([create("refs/heads/x", head), pack]));
      expect(answer).toContain(
        missing === head ? "new ref target is missing" : `reachable object is missing: ${missing}`,
      );
    }
    expect([...bucket.store.keys()]).toEqual(before);
    const body = Buffer.concat([create("refs/heads/x", head), await packOf(source, ids)]);
    expect(await push(bucket, body)).toContain("ok refs/heads/x");
  });
});

describe("copying to another repository", () => {
  const FORK = "acme/fork";
  const text = (...lines: string[]): string =>
    `${Array.from({ length: 200 }, (_, i) => `line ${i} ${i * 7919}`).join("\n")}\n${lines.join("\n")}\n`;

  async function storedIds(bucket: MemoryBucket): Promise<string[]> {
    const index = await repositoryObjectStore(bucket, FORK).packs.index();
    return Array.from({ length: index.count }, (_, ordinal) => ordinal)
      .filter((ordinal) => index.isStored(ordinal))
      .map((ordinal) => index.id(ordinal))
      .sort();
  }

  for (const kind of ["packed", "loose"] as const) {
    test(`takes only what was asked for from ${kind} objects`, async () => {
      const source = await generateRepository(3, 20);
      const bucket = await newBucket();
      await createRepo(bucket, FORK);
      const cwd = { cwd: source };
      await git(["checkout", "-q", "-b", "private"], cwd);
      const hidden = await commitFile(source, "notes.txt", text("private"));
      await git(["checkout", "-q", "main"], cwd);
      const main = await commitFile(source, "notes.txt", text("public", "one"));
      if (kind === "packed") {
        await push(bucket, await pushBody(source, "refs/heads/private", null, hidden));
        // Git makes the public file a delta of the private one.
        const { stdout } = await tryGit(
          ["pack-objects", "--revs", "--thin", "--stdout", "-q"],
          { ...cwd, input: `${main}\n${hidden}\n^${hidden}~1\n` },
        );
        const line = pktLine(`${"0".repeat(40)} ${main} refs/heads/main\0report-status`);
        const body = Buffer.concat([Buffer.from(`${line}0000`), stdout]);
        expect(await push(bucket, body)).toContain("ok refs/heads/main");
      } else {
        await storeLoose(bucket, source, ["main", "private"]);
        await setRefs(bucket, { "refs/heads/main": main, "refs/heads/private": hidden });
      }

      const store = (repo: string) => repositoryObjectStore(bucket, repo);
      const wanted = await reachableIds(source, main);
      expect(await cloneIds(bucket, main)).toEqual(wanted);
      expect(await copyReachable(store(REPO), store(FORK), [main], [])).toBe(wanted.length);
      expect(await storedIds(bucket)).toEqual(wanted);
      await setRefs(bucket, { "refs/heads/main": main }, FORK);
      expect(await cloneIds(bucket, main, FORK)).toEqual(wanted);
      expect(await copyReachable(store(REPO), store(FORK), [main], [])).toBe(0);

      const next = await commitFile(source, "notes.txt", text("public", "two"));
      await push(bucket, await pushBody(source, "refs/heads/main", main, next));
      expect(await copyReachable(store(REPO), store(FORK), [next], [main])).toBe(3);
      await setRefs(bucket, { "refs/heads/main": next }, FORK);
      expect(await storedIds(bucket)).toEqual(await reachableIds(source, next));
      expect(await cloneIds(bucket, next, FORK)).toEqual(await reachableIds(source, next));
    });
  }

  test("fails without storing anything when an object is missing", async () => {
    const source = await generateRepository(3, 20);
    const bucket = await newBucket();
    await createRepo(bucket, FORK);
    await storeLoose(bucket, source, ["main"]);
    const main = await git(["rev-parse", "main"], { cwd: source });
    const blob = await git(["rev-parse", "main:dir1/part1/file1.txt"], { cwd: source });
    await bucket.delete(
      `git/v3/repos/${REPO}/objects/${blob.slice(0, 2)}/${blob.slice(2)}`,
    );
    const store = (repo: string) => repositoryObjectStore(bucket, repo);
    await expect(copyReachable(store(REPO), store(FORK), [main], []))
      .rejects.toThrow(`reachable object is missing: ${blob}`);
    expect(await storedIds(bucket)).toEqual([]);
  });
});

describe("the number of packs", () => {
  test("stays bounded, and a request with an older index is not disturbed", async () => {
    const source = await generateRepository(3, 20);
    const bucket = await newBucket();
    let old: string | null = null;
    let most = 0;
    let calls = 0;
    const early = repositoryObjectStore(bucket, REPO);
    let heldHead = "";
    for (let i = 0; i < 40; i++) {
      const head = await commitFile(source, "counter.txt", `${i}\n`);
      const body = await pushBody(source, "refs/heads/main", old, head);
      bucket.calls = 0;
      expect(await push(bucket, body)).toContain("ok refs/heads/main");
      calls += bucket.calls;
      old = head;
      if (i === 5) {
        heldHead = head;
        expect((await early.packs.index()).packs).toHaveLength(6);
      }
      const current = await repositoryObjectStore(bucket, REPO).packs.index();
      most = Math.max(most, current.packs.length);
    }
    expect(most).toBe(7);
    expect(calls / 40).toBeLessThan(9);
    expect(await cloneIds(bucket, old!)).toEqual(await reachableIds(source, old!));

    for (const id of await reachableIds(source, heldHead)) {
      expect(await getObject(early, id)).not.toBeNull();
    }

    // A day later, what was merged and what was never used is removed.
    const unused = `${PACKS}${Date.now().toString(36)}-never-finished.pack`;
    await bucket.put(unused, "PACK");
    expect(bucket.packNames().length).toBeGreaterThan(30);
    const now = Date.now;
    Date.now = () => now() + 2 * DAY;
    try {
      for (let i = 0; i < 8; i++) {
        const head = await commitFile(source, "counter.txt", `late ${i}\n`);
        const body = await pushBody(source, "refs/heads/main", old, head);
        expect(await push(bucket, body)).toContain("ok refs/heads/main");
        old = head;
      }
    } finally {
      Date.now = now;
    }
    expect(bucket.packNames().length).toBeLessThanOrEqual(20);
    expect(bucket.packNames()).not.toContain(unused);
    expect(await cloneIds(bucket, old!)).toEqual(await reachableIds(source, old!));
  });

  test("a merge that loses the index to another push leaves no files behind", async () => {
    const source = await generateRepository(3, 20);
    const bucket = await newBucket();
    let old: string | null = null;
    for (let i = 0; i < 7; i++) {
      const head = await commitFile(source, "counter.txt", `${i}\n`);
      await push(bucket, await pushBody(source, "refs/heads/main", old, head));
      old = head;
    }
    const last = await commitFile(source, "counter.txt", "last\n");
    const other = await pushBody(source, "refs/heads/other", null, last);
    const head = await commitFile(source, "counter.txt", "main again\n");
    const body = await pushBody(source, "refs/heads/main", old, head);
    let raced = false;
    bucket.before = async (call, key) => {
      if (raced || call !== "put" || !key.endsWith("packs/index")) return;
      raced = true;
      expect(await push(bucket, other)).toContain("ok refs/heads/other");
    };
    expect(await push(bucket, body)).toContain("ok refs/heads/main");
    bucket.before = () => {};
    expect(raced).toBe(true);
    const index = await repositoryObjectStore(bucket, REPO).packs.index();
    const named = [...index.packs, ...index.retired].map(({ name }) => `${PACKS}${name}.pack`);
    expect(bucket.packNames().sort()).toEqual(named.sort());
    for (const tip of [head, last]) {
      expect(await cloneIds(bucket, tip)).toEqual(await reachableIds(source, tip));
    }
    expect(await objectExists(repositoryObjectStore(bucket, REPO), last)).toBe(true);
  });
});
