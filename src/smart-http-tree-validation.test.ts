import { describe, expect, test } from "bun:test";

import { handleReceivePack } from "./smart-http.ts";
import { MemoryBucket } from "./test-bucket.ts";
import { seedRepo } from "./seed.ts";
import { bytesToHex, concatBytes, hexToBytes } from "./git/sha1.ts";
import { assertCanonicalTree, encodeCommitContent, encodeTreeContent, hashObject } from "./git/object.ts";
import { PKT_FLUSH, pktLineString } from "./git/pack-common.ts";
import { writePack, type PackInputObject } from "./git/pack.ts";
import { readRepoRefs, writeRepoRefs } from "./git/refs-store.ts";
import { objectExists, putBlob, putCommit, putObject, putTree } from "./git/object-store.ts";
import { flattenTree } from "./git/tree-ops.ts";
import { repositoryObjectStore } from "./git/repo-object-store.ts";
import type { ObjectStoreBinding } from "./git/types.ts";

const REPO = "acme/trees";
const ZERO = "0".repeat(40);
const WHO = { name: "T", email: "t@example", timestamp: 1_700_000_000, tzOffset: "+0000" };
const bytes = (value: string) => new TextEncoder().encode(value);
type Entry = readonly [mode: string, name: string | Uint8Array, sha: string];

/** Tree content exactly as given: no sorting, no validation. */
function raw(entries: readonly Entry[]): Uint8Array {
  return concatBytes(...entries.flatMap(([mode, name, sha]) => [
    bytes(`${mode} `), typeof name === "string" ? bytes(name) : name, new Uint8Array(1), hexToBytes(sha),
  ]));
}

async function setup() {
  const bucket = new MemoryBucket();
  const { commitSha } = await seedRepo(bucket, { repo: REPO, content: "main\n" });
  const objects = repositoryObjectStore(bucket, REPO);
  const blob = await putBlob(objects, bytes("A"));
  const dir = await putTree(objects, [{ mode: "100644", name: "f", sha: blob }]);
  return { bucket, objects, main: commitSha, blob, dir };
}

async function push(bucket: ObjectStoreBinding, ref: string, oldSha: string, newSha: string, objects: PackInputObject[]) {
  const response = await handleReceivePack(bucket, REPO, concatBytes(
    pktLineString(`${oldSha} ${newSha} ${ref}\0report-status atomic\n`),
    PKT_FLUSH,
    await writePack(objects),
  ));
  return response.text();
}

async function pushTree(fx: Awaited<ReturnType<typeof setup>>, content: Uint8Array, ref = "refs/heads/topic") {
  const tree = await hashObject("tree", content);
  const commit = encodeCommitContent({ tree, parents: [fx.main], author: WHO, committer: WHO, message: "m\n" });
  const sha = await hashObject("commit", commit);
  const status = await push(fx.bucket, ref, ZERO, sha, [{ type: "tree", content }, { type: "commit", content: commit }]);
  return { status, tree, sha };
}

describe("receive-pack refuses malformed trees", () => {
  const refused: Record<string, (blob: string, dir: string) => Uint8Array> = {
    "duplicate files": (b) => raw([["100644", "a", b], ["100644", "a", b]]),
    "a file and an adjacent directory of one name": (b, d) => raw([["100644", "a", b], ["40000", "a", d]]),
    "a file and a distant directory of one name": (b, d) => raw([["100644", "a", b], ["100644", "a.b", b], ["40000", "a", d]]),
    "wrong order": (b) => raw([["100644", "b", b], ["100644", "a", b]]),
    "a directory sorted as a file": (b, d) => raw([["40000", "a", d], ["100644", "a.b", b]]),
    "empty name": (b) => raw([["100644", "", b]]),
    "slash in a name": (b) => raw([["100644", "a/b", b]]),
    "dot": (b) => raw([["100644", ".", b]]),
    "dot dot": (_b, d) => raw([["40000", "..", d]]),
    ".git": (_b, d) => raw([["40000", ".git", d]]),
    ".GIT": (_b, d) => raw([["40000", ".GIT", d]]),
    "git~1": (_b, d) => raw([["40000", "git~1", d]]),
    ".git with an ignored character": (_b, d) => raw([["40000", ".g\u200cit", d]]),
    "unknown mode": (b) => raw([["644", "a", b]]),
    "directory mode with permission bits": (_b, d) => raw([["40755", "a", d]]),
    "symlink mode with permission bits": (b) => raw([["120777", "a", b]]),
    "truncated id": (b) => raw([["100644", "a", b]]).slice(0, -1),
    "trailing bytes": (b) => concatBytes(raw([["100644", "a", b]]), bytes("100644 b")),
  };
  for (const [name, build] of Object.entries(refused)) {
    for (const ref of ["refs/heads/topic", "refs/tags/v1"]) {
      test(`${name} (${ref})`, async () => {
        const fx = await setup();
        const before = await readRepoRefs(fx.bucket, REPO);
        const { status, tree, sha } = await pushTree(fx, build(fx.blob, fx.dir), ref);
        expect(status).toContain("malformed tree");
        expect(status).not.toContain(`ok ${ref}`);
        expect(await readRepoRefs(fx.bucket, REPO)).toEqual(before);
        // Nothing of a refused pack is kept for a later push to refer to.
        expect(await objectExists(fx.objects, tree)).toBe(false);
        expect(await objectExists(fx.objects, sha)).toBe(false);
      });
    }
  }

  const accepted: Record<string, (blob: string, dir: string) => Uint8Array> = {
    "directory sorting": (b, d) => raw([["100644", "a.b", b], ["40000", "a", d], ["100644", "a0", b]]),
    "zero-padded modes": (b, d) => raw([["040000", "a", d], ["0100644", "b", b]]),
    "old permission bits": (b) => raw([["100600", "a", b], ["100664", "b", b], ["100775", "c", b]]),
    "symlink, executable and submodule": (b) => raw([["120000", "a", b], ["100755", "b", b], ["160000", "c", "a".repeat(40)]]),
    "names that are not UTF-8": (b) => raw([["100644", new Uint8Array([0x83, 0x65]), b], ["100644", new Uint8Array([0x83, 0x67]), b]]),
    "names beyond the basic plane": (b) => raw([["100644", "\uFF01", b], ["100644", "\u{1F600}", b]]),
    "names near .git": (b) => raw([["100644", ".gita", b], ["100644", ".gitignore", b], ["100644", ".gitmodules", b], ["100644", "git~10", b]]),
    "spaces, backslashes and control characters": (b) => raw([["100644", " a", b], ["100644", "a\tb", b], ["100644", "a\\b", b], ["100644", "a ", b]].sort((x, y) => (x[1] < y[1] ? -1 : 1)) as Entry[]),
    "an empty tree": () => new Uint8Array(),
  };
  for (const [name, build] of Object.entries(accepted)) {
    test(`accepts ${name}`, async () => {
      const fx = await setup();
      const { status, sha } = await pushTree(fx, build(fx.blob, fx.dir));
      expect(status).toContain("ok refs/heads/topic");
      expect((await readRepoRefs(fx.bucket, REPO)).refs).toContainEqual({ name: "refs/heads/topic", sha });
    });
  }

  test("a zero-padded directory is still read as a directory", async () => {
    const fx = await setup();
    const { tree } = await pushTree(fx, raw([["0040000", "a", fx.dir]]));
    expect(await flattenTree(fx.objects, tree)).toEqual([{ path: "a/f", sha: fx.blob, mode: "100644" }]);
  });

  test("a malformed tree left behind by an earlier refused push cannot be referenced", async () => {
    const fx = await setup();
    const content = raw([["100644", "a", fx.blob], ["100644", "a", fx.blob]]);
    await putObject(fx.objects, "tree", content);
    expect((await pushTree(fx, content)).status).toContain("malformed tree: duplicate entry name");
  });

  test("published history with a malformed tree still takes pushes that repair it", async () => {
    const fx = await setup();
    const content = raw([["100644", "a", fx.blob], ["100644", "a", fx.blob]]);
    const old = await putCommit(fx.objects, { tree: await putObject(fx.objects, "tree", content), parents: [fx.main], author: WHO, committer: WHO, message: "old\n" });
    const doc = await readRepoRefs(fx.bucket, REPO);
    await writeRepoRefs(fx.bucket, REPO, { ...doc, refs: [...doc.refs, { name: "refs/heads/old", sha: old }] });

    const commit = encodeCommitContent({ tree: fx.dir, parents: [old], author: WHO, committer: WHO, message: "repair\n" });
    const sha = await hashObject("commit", commit);
    expect(await push(fx.bucket, "refs/heads/old", old, sha, [{ type: "commit", content: commit }])).toContain("ok refs/heads/old");
  });
});

describe("trees written by the service", () => {
  test("are ordered by byte, including names beyond the basic plane", async () => {
    const sha = "a".repeat(40);
    const content = encodeTreeContent([{ mode: "100644", name: "\u{1F600}", sha }, { mode: "100644", name: "\uFF01", sha }]);
    expect(() => assertCanonicalTree(content)).not.toThrow();
    expect(bytesToHex(content)).toBe(bytesToHex(raw([["100644", "\uFF01", sha], ["100644", "\u{1F600}", sha]])));
  });

  test("the order written before v0.6.4 stays readable, any other order does not", async () => {
    const fx = await setup();
    const legacy = await putObject(fx.objects, "tree", raw([["100644", "\u{1F600}", fx.blob], ["100644", "\uFF01", fx.blob]]));
    expect(await flattenTree(fx.objects, legacy)).toHaveLength(2);
    const wrong = await putObject(fx.objects, "tree", raw([["100644", "b", fx.blob], ["100644", "a", fx.blob]]));
    await expect(flattenTree(fx.objects, wrong)).rejects.toThrow("not sorted");
  });

  test("duplicates and reserved names are refused before anything is stored", async () => {
    const fx = await setup();
    const size = fx.bucket.store.size;
    const entry = { mode: "100644", sha: fx.blob };
    await expect(putTree(fx.objects, [{ ...entry, name: "a" }, { ...entry, name: "a" }])).rejects.toThrow("duplicate entry name");
    await expect(putTree(fx.objects, [{ ...entry, name: ".git" }])).rejects.toThrow("reserved entry name");
    expect(fx.bucket.store.size).toBe(size);
  });

  test("undecodable names that would look alike are not flattened into one path", async () => {
    const fx = await setup();
    const tree = await putObject(fx.objects, "tree", raw([["100644", new Uint8Array([0xe8]), fx.blob], ["100644", new Uint8Array([0xe9]), fx.blob]]));
    await expect(flattenTree(fx.objects, tree)).rejects.toThrow("ambiguous entry name");
  });
});
