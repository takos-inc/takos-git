import { describe, expect, test } from "bun:test";

import { MemoryBucket } from "../test-bucket.ts";
import { computeChangedFiles } from "../features/actions/discovery.ts";
import { putBlob, putCommit } from "./object-store.ts";
import { buildTreeFromPaths } from "./tree-ops.ts";
import { diffTrees, summarizeTreeDiff } from "./tree-diff.ts";
import type { ObjectStoreBinding } from "./types.ts";

async function tree(
  store: ObjectStoreBinding,
  files: Record<string, string>,
): Promise<string> {
  const entries: Array<{ path: string; sha: string }> = [];
  for (const [path, content] of Object.entries(files)) {
    const sha = await putBlob(store, new TextEncoder().encode(content));
    entries.push({ path, sha });
  }
  return buildTreeFromPaths(store, entries);
}

describe("diffTrees", () => {
  test("classifies added / modified / deleted, ignores unchanged", async () => {
    const store = new MemoryBucket();
    const base = await tree(store, {
      "a.txt": "A",
      "b.txt": "B",
      "del.txt": "gone",
    });
    const head = await tree(store, {
      "a.txt": "A2",
      "b.txt": "B",
      "add.txt": "new",
    });

    const entries = await diffTrees(store, base, head);
    const byPath = Object.fromEntries(entries.map((e) => [e.path, e.status]));
    expect(byPath).toEqual({
      "a.txt": "modified",
      "add.txt": "added",
      "del.txt": "deleted",
    });
    // b.txt is unchanged and must not appear.
    expect(entries.find((e) => e.path === "b.txt")).toBeUndefined();

    const stats = summarizeTreeDiff(entries);
    expect(stats).toEqual({
      filesChanged: 3,
      added: 1,
      modified: 1,
      deleted: 1,
      renamed: 0,
    });
  });

  test("detects an exact-content rename", async () => {
    const store = new MemoryBucket();
    const base = await tree(store, { "old/name.txt": "MOVED", "keep.txt": "k" });
    const head = await tree(store, { "new/name.txt": "MOVED", "keep.txt": "k" });

    const entries = await diffTrees(store, base, head);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: "renamed",
      path: "new/name.txt",
      oldPath: "old/name.txt",
    });
  });

  test("detectRenames:false leaves the pair as delete + add", async () => {
    const store = new MemoryBucket();
    const base = await tree(store, { "old.txt": "MOVED" });
    const head = await tree(store, { "new.txt": "MOVED" });

    const entries = await diffTrees(store, base, head, {
      detectRenames: false,
    });
    const statuses = entries.map((e) => e.status).sort();
    expect(statuses).toEqual(["added", "deleted"]);
  });

  test("null base treats every head file as added", async () => {
    const store = new MemoryBucket();
    const head = await tree(store, { "x.txt": "x", "dir/y.txt": "y" });
    const entries = await diffTrees(store, null, head);
    expect(entries.every((e) => e.status === "added")).toBe(true);
    expect(entries.map((e) => e.path).sort()).toEqual(["dir/y.txt", "x.txt"]);
  });
});

describe("push path filters", () => {
  test("computeChangedFiles reports symlink, gitlink and mode-only changes", async () => {
    const store = new MemoryBucket();
    const who = { name: "T", email: "t@example", timestamp: 1_700_000_000, tzOffset: "+0000" };
    const blob = await putBlob(store, new TextEncoder().encode("x"));
    const other = await putBlob(store, new TextEncoder().encode("y"));
    const commit = async (entries: Array<{ path: string; sha: string; mode: string }>, parents: string[]) =>
      putCommit(store, { tree: await buildTreeFromPaths(store, entries), parents, author: who, committer: who, message: "m" });
    const before = await commit([
      { path: "keep", sha: blob, mode: "100644" },
      { path: "link", sha: blob, mode: "120000" },
      { path: "module", sha: "a".repeat(40), mode: "160000" },
      { path: "run.sh", sha: blob, mode: "100644" },
    ], []);
    const after = await commit([
      { path: "keep", sha: blob, mode: "100644" },
      { path: "link", sha: other, mode: "120000" },
      { path: "module", sha: "b".repeat(40), mode: "160000" },
      { path: "run.sh", sha: blob, mode: "100755" },
    ], [before]);
    expect(await computeChangedFiles(store, after, before)).toEqual(["link", "module", "run.sh"]);
    expect(await computeChangedFiles(store, after, null)).toEqual(["keep", "link", "module", "run.sh"]);
  });
});
