/**
 * Tree operations — navigate, flatten, build, and apply changes.
 *
 * Adapted from git-store/tree.ts for native git tree format.
 */

import type { ObjectStoreBinding } from "./types.ts";
import type { TreeEntry } from "./git-objects.ts";
import { FILE_MODES } from "./git-objects.ts";
import { decodeTree, MalformedTreeError } from "./object.ts";
import { MAX_REACHABLE_OBJECTS } from "./limits.ts";
import { getBlob, getObject, getTreeEntries, putBlob, putTree } from "./object-store.ts";

const DEFAULT_MAX_FLATTEN_DEPTH = 50;
const DEFAULT_MAX_FLATTEN_ENTRIES = 100000;
const MAX_GIT_PATH_LENGTH = 4096;
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) return true;
  }
  return false;
}

function isValidGitPathSegment(segment: string): boolean {
  return !(
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.includes("\0") ||
    hasControlChars(segment)
  );
}

export function isValidGitPath(path: string): boolean {
  if (typeof path !== "string") return false;
  if (path.length === 0 || path.length > MAX_GIT_PATH_LENGTH) return false;
  if (path.includes("\0") || hasControlChars(path)) return false;
  if (
    path.startsWith("/") ||
    path.endsWith("/") ||
    path.includes("\\") ||
    path.includes("//")
  )
    return false;
  const segments = path.split("/");
  return segments.length > 0 && segments.every(isValidGitPathSegment);
}

/** Never trims: `a` and `a ` are different files. */
export function assertValidGitPath(path: string): string {
  if (!isValidGitPath(path)) throw new Error(`Invalid git path: ${path}`);
  return path;
}

export async function createTree(
  bucket: ObjectStoreBinding,
  entries: TreeEntry[],
): Promise<string> {
  return putTree(bucket, entries);
}

export async function getTree(
  bucket: ObjectStoreBinding,
  sha: string,
): Promise<{ sha: string; entries: TreeEntry[] } | null> {
  const entries = await getTreeEntries(bucket, sha);
  if (!entries) return null;
  return { sha, entries };
}

export async function getEntryAtPath(
  bucket: ObjectStoreBinding,
  rootTreeSha: string,
  path: string,
  options?: { maxTreeBytes?: number },
): Promise<(TreeEntry & { type: "blob" | "tree" }) | null> {
  const normalizedPath = path.replace(/^\/+|\/+$/g, "");
  if (!normalizedPath) {
    return {
      mode: FILE_MODES.DIRECTORY,
      name: "",
      sha: rootTreeSha,
      type: "tree",
    } as TreeEntry & { type: "blob" | "tree" };
  }

  const parts = normalizedPath.split("/");
  let currentTreeSha = rootTreeSha;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const isLast = i === parts.length - 1;

    const entries = await getTreeEntries(
      bucket,
      currentTreeSha,
      options?.maxTreeBytes,
    );
    if (!entries) return null;

    const matches = entries.filter((e) => e.name === part);
    if (matches.length > 1) throw new MalformedTreeError("ambiguous entry name");
    const entry = matches[0];
    if (!entry) return null;

    const isDir = entry.mode === "040000" || entry.mode === "40000";
    const entryType: "blob" | "tree" = isDir ? "tree" : "blob";

    if (isLast) return { ...entry, type: entryType };
    if (!isDir) return null;

    currentTreeSha = entry.sha;
  }

  return null;
}

export async function listDirectory(
  bucket: ObjectStoreBinding,
  rootTreeSha: string,
  path = "",
  options?: { maxTreeBytes?: number },
): Promise<TreeEntry[] | null> {
  const entry = await getEntryAtPath(bucket, rootTreeSha, path, options);
  if (!entry || entry.type !== "tree") return null;
  return getTreeEntries(bucket, entry.sha, options?.maxTreeBytes);
}

export async function getBlobAtPath(
  bucket: ObjectStoreBinding,
  rootTreeSha: string,
  path: string,
): Promise<Uint8Array | null> {
  const entry = await getEntryAtPath(bucket, rootTreeSha, path);
  if (!entry || entry.type !== "blob" || entry.mode === FILE_MODES.SYMLINK) {
    return null;
  }
  return getBlob(bucket, entry.sha);
}

export async function buildTreeFromPaths(
  bucket: ObjectStoreBinding,
  files: Array<{ path: string; sha: string; mode?: string }>,
): Promise<string> {
  interface TreeNode {
    entries: Map<string, TreeEntry | TreeNode>;
  }

  const root: TreeNode = { entries: new Map() };

  for (const file of files) {
    const validPath = assertValidGitPath(file.path);
    const parts = validPath.split("/");
    let current = root;

    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!current.entries.has(part)) {
        current.entries.set(part, { entries: new Map() });
      }
      const next = current.entries.get(part);
      if (!next || !("entries" in next)) {
        throw new Error(`Path conflict at ${parts.slice(0, i + 1).join("/")}`);
      }
      current = next;
    }

    const fileName = parts[parts.length - 1];
    if (current.entries.has(fileName)) {
      throw new Error(`Path conflict at ${validPath}`);
    }
    current.entries.set(fileName, {
      mode: file.mode || FILE_MODES.REGULAR_FILE,
      name: fileName,
      sha: file.sha,
    });
  }

  async function createTreeFromNode(node: TreeNode): Promise<string> {
    const entries: TreeEntry[] = [];

    for (const [name, child] of node.entries) {
      if ("entries" in child && child.entries instanceof Map) {
        const subtreeSha = await createTreeFromNode(child as TreeNode);
        entries.push({ mode: FILE_MODES.DIRECTORY, name, sha: subtreeSha });
      } else {
        entries.push(child as TreeEntry);
      }
    }

    return createTree(bucket, entries);
  }

  return createTreeFromNode(root);
}

export async function applyTreeChanges(
  bucket: ObjectStoreBinding,
  baseTreeSha: string,
  changes: Array<{
    path: string;
    operation: "add" | "modify" | "delete";
    sha?: string;
    mode?: string;
  }>,
): Promise<string> {
  const files = await flattenTree(bucket, baseTreeSha);
  const fileMap = new Map(files.map((f) => [f.path, f]));

  for (const change of changes) {
    if (change.operation === "delete") {
      fileMap.delete(change.path);
    } else {
      if (!change.sha) {
        throw new Error(`SHA required for ${change.operation} operation`);
      }
      fileMap.set(change.path, {
        path: change.path,
        sha: change.sha,
        mode: change.mode || FILE_MODES.REGULAR_FILE,
      });
    }
  }

  return buildTreeFromPaths(bucket, Array.from(fileMap.values()));
}

export async function flattenTree(
  bucket: ObjectStoreBinding,
  treeSha: string,
  basePath = "",
  options?: {
    maxDepth?: number;
    maxEntries?: number;
    /**
     * Symlinks are refused unless the caller decides: "include" when paths are
     * compared or reviewed, "skip" when files are materialized.
     */
    symlinks?: "error" | "include" | "skip";
  },
): Promise<Array<{ path: string; sha: string; mode: string }>> {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_FLATTEN_DEPTH;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_FLATTEN_ENTRIES;
  const symlinks = options?.symlinks ?? "error";

  const files: Array<{ path: string; sha: string; mode: string }> = [];
  const counters = { entries: 0 };
  const visited = new Set<string>();

  async function walk(
    currentTreeSha: string,
    currentBasePath: string,
    depth: number,
  ): Promise<void> {
    if (depth > maxDepth) {
      throw new Error(`Tree flatten depth limit exceeded (max ${maxDepth})`);
    }
    // Path-scoped cycle guard: a tree SHA is only treated as "seen" while it is
    // an active ancestor on the current walk path. Trees are content-addressed,
    // so two distinct directories can share a tree SHA (byte-identical content);
    // a walk-global guard would skip the second occurrence and silently drop its
    // files. We add before recursing into children and delete on return so that
    // sibling/disjoint subtrees with the same SHA are still flattened, while a
    // genuine self-referential cycle (the same SHA re-entered along its own
    // ancestor chain) is still short-circuited.
    if (visited.has(currentTreeSha)) return;
    visited.add(currentTreeSha);

    const entries = await getTreeEntries(bucket, currentTreeSha);
    if (!entries) throw new Error(`tree object is missing: ${currentTreeSha}`);

    const names = new Set<string>();
    for (const entry of entries) {
      // Callers key these entries by path, so a repeated path would hide one.
      if (names.has(entry.name)) {
        throw new MalformedTreeError("ambiguous entry name");
      }
      names.add(entry.name);
      counters.entries++;
      if (counters.entries > maxEntries) {
        throw new Error(
          `Tree flatten entry limit exceeded (max ${maxEntries})`,
        );
      }

      const fullPath = currentBasePath
        ? `${currentBasePath}/${entry.name}`
        : entry.name;
      const isDir = entry.mode === "040000" || entry.mode === "40000";

      if (isDir) {
        await walk(entry.sha, fullPath, depth + 1);
      } else {
        if (entry.mode === FILE_MODES.SYMLINK && symlinks !== "include") {
          if (symlinks === "skip") continue;
          throw new Error(
            `Symlink blob entries are not supported: ${fullPath}`,
          );
        }
        files.push({ path: fullPath, sha: entry.sha, mode: entry.mode });
      }
    }

    visited.delete(currentTreeSha);
  }

  await walk(treeSha, basePath, 0);
  return files;
}

/**
 * Refuse `headTreeSha` when a subtree it changes relative to `baseTreeSha` is
 * malformed. A fast-forward lands the pushed tree as is, without the checks
 * that rebuilding it in a merge would make.
 */
export async function assertChangedTreesWellFormed(
  bucket: ObjectStoreBinding,
  baseTreeSha: string,
  headTreeSha: string,
): Promise<void> {
  const checked = new Set<string>();
  const queue: Array<{ head: string; base: string | null }> = [
    { head: headTreeSha, base: baseTreeSha },
  ];
  while (queue.length > 0) {
    const { head, base } = queue.pop()!;
    if (head === base || checked.has(head)) continue;
    checked.add(head);
    if (checked.size > MAX_REACHABLE_OBJECTS) {
      throw new Error("tree graph too large");
    }
    const entries = await getTreeEntries(bucket, head);
    if (!entries) throw new Error(`tree object is missing: ${head}`);
    const directories = entries.filter((e) => e.mode === FILE_MODES.DIRECTORY);
    if (directories.length === 0) continue;
    const baseObject = base ? await getObject(bucket, base) : null;
    const baseDirectories = new Map(
      (baseObject?.type === "tree" ? decodeTree(baseObject.content) : [])
        .filter((e) => e.mode === FILE_MODES.DIRECTORY)
        .map((e) => [e.name, e.sha]),
    );
    for (const entry of directories) {
      queue.push({ head: entry.sha, base: baseDirectories.get(entry.name) ?? null });
    }
  }
}

export async function createEmptyTree(
  bucket: ObjectStoreBinding,
): Promise<string> {
  return createTree(bucket, []);
}

export async function createSingleFileTree(
  bucket: ObjectStoreBinding,
  fileName: string,
  content: Uint8Array,
): Promise<string> {
  const blobSha = await putBlob(bucket, content);
  return createTree(bucket, [
    {
      mode: FILE_MODES.REGULAR_FILE,
      name: fileName,
      sha: blobSha,
    },
  ]);
}
