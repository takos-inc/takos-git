/**
 * Git objects of one repository.
 *
 * What a push brings is stored in packs (`packed-objects.ts`). What the service
 * makes itself, a merge commit or a tag, is stored as loose objects, and so is
 * everything from versions that had no packs. Reads look in the packs and then
 * for a loose object.
 *
 * Loose key inside a repository-scoped binding: objects/<sha1[0:2]>/<sha1[2:]>
 * Content: zlib-deflated git loose object (type size\0content)
 */

import type { ObjectStoreBinding, ObjectStoreObjectBody } from "./types.ts";
import type {
  GitCommit,
  GitObjectType,
  GitSignature,
  TreeEntry,
} from "./git-objects.ts";
import { isValidSha } from "./git-objects.ts";
import { packsOf } from "./packed-objects.ts";
import { concatBytes, sha1 } from "./sha1.ts";
import { deflate, GitObjectTooLargeError, inflate } from "./zlib.ts";
import {
  assertCanonicalTree,
  decodeCommit,
  decodeObject,
  decodeStoredTree,
  encodeBlob,
  encodeCommit,
  encodeCommitContent,
  encodeTree,
  encodeTreeContent,
  hashObject,
} from "./object.ts";
import {
  GitResourceLimitError,
  MAX_GIT_COMPRESSED_OBJECT_BYTES,
  MAX_GIT_OBJECT_BYTES,
  MAX_GIT_RAW_OBJECT_BYTES,
  MAX_TAG_OBJECT_BYTES,
} from "./limits.ts";

const OBJECT_PREFIX = "objects";

function assertCompressedSize(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_GIT_COMPRESSED_OBJECT_BYTES) {
    throw new GitResourceLimitError(
      `Compressed Git object exceeds the ${MAX_GIT_COMPRESSED_OBJECT_BYTES}-byte limit`,
    );
  }
}

function getObjectKey(sha: string): string {
  return `${OBJECT_PREFIX}/${sha.substring(0, 2)}/${sha.substring(2)}`;
}

// --- Write operations ---

export async function putBlob(
  bucket: ObjectStoreBinding,
  content: Uint8Array,
): Promise<string> {
  if (content.byteLength > MAX_GIT_OBJECT_BYTES) {
    throw new GitResourceLimitError(
      `Git object exceeds the ${MAX_GIT_OBJECT_BYTES}-byte limit`,
    );
  }
  const sha = await hashObject("blob", content);
  const key = getObjectKey(sha);

  if (await isStored(bucket, sha)) return sha;

  const raw = encodeBlob(content);
  const compressed = await deflate(raw);
  assertCompressedSize(compressed);
  await bucket.put(key, compressed);

  return sha;
}

export async function putTree(
  bucket: ObjectStoreBinding,
  entries: TreeEntry[],
): Promise<string> {
  const treeContent = encodeTreeContent(entries);
  assertCanonicalTree(treeContent);
  if (treeContent.byteLength > MAX_GIT_OBJECT_BYTES) {
    throw new GitResourceLimitError(
      `Git object exceeds the ${MAX_GIT_OBJECT_BYTES}-byte limit`,
    );
  }
  const sha = await hashObject("tree", treeContent);
  const key = getObjectKey(sha);

  if (await isStored(bucket, sha)) return sha;

  const raw = encodeTree(entries);
  const compressed = await deflate(raw);
  assertCompressedSize(compressed);
  await bucket.put(key, compressed);

  return sha;
}

export async function putCommit(
  bucket: ObjectStoreBinding,
  commit: {
    tree: string;
    parents: string[];
    author: GitSignature;
    committer: GitSignature;
    message: string;
  },
): Promise<string> {
  const commitContent = encodeCommitContent(commit);
  if (commitContent.byteLength > MAX_GIT_OBJECT_BYTES) {
    throw new GitResourceLimitError(
      `Git object exceeds the ${MAX_GIT_OBJECT_BYTES}-byte limit`,
    );
  }
  const sha = await hashObject("commit", commitContent);
  const key = getObjectKey(sha);

  if (await isStored(bucket, sha)) return sha;

  const raw = encodeCommit(commit);
  const compressed = await deflate(raw);
  assertCompressedSize(compressed);
  await bucket.put(key, compressed);

  return sha;
}

/**
 * Store a raw git object (already includes type+size header) by computing SHA and storing compressed.
 */
export async function putRawObject(
  bucket: ObjectStoreBinding,
  raw: Uint8Array,
): Promise<string> {
  if (raw.byteLength > MAX_GIT_RAW_OBJECT_BYTES) {
    throw new GitResourceLimitError(
      `Raw Git object exceeds the ${MAX_GIT_RAW_OBJECT_BYTES}-byte limit`,
    );
  }
  const sha = await sha1(raw);
  const key = getObjectKey(sha);

  if (await isStored(bucket, sha)) return sha;

  const compressed = await deflate(raw);
  assertCompressedSize(compressed);
  await bucket.put(key, compressed);

  return sha;
}

/** Store a fully materialized pack object after independently validating its id. */
export async function putObject(
  bucket: ObjectStoreBinding,
  type: GitObjectType,
  content: Uint8Array,
): Promise<string> {
  const maxBytes =
    type === "tag" ? MAX_TAG_OBJECT_BYTES : MAX_GIT_OBJECT_BYTES;
  if (content.byteLength > maxBytes) {
    throw new GitResourceLimitError(
      `Git object exceeds the ${maxBytes}-byte limit`,
    );
  }
  const header = new TextEncoder().encode(`${type} ${content.length}\0`);
  return putRawObject(bucket, concatBytes(header, content));
}

// --- Read operations ---

async function readPacked(
  bucket: ObjectStoreBinding,
  sha: string,
  maxBytes: number,
): Promise<{ type: GitObjectType; content: Uint8Array } | null> {
  const packs = packsOf(bucket);
  const found = await packs?.find(sha);
  return packs && found ? packs.read(found, maxBytes) : null;
}

/** An object in its loose form: header and content, without compression. */
export async function getRawObject(
  bucket: ObjectStoreBinding,
  sha: string,
  maxBytes = MAX_GIT_RAW_OBJECT_BYTES,
): Promise<Uint8Array | null> {
  if (!isValidSha(sha)) return null;
  const packed = await readPacked(bucket, sha, maxBytes);
  if (!packed) return getLooseObject(bucket, sha, maxBytes);
  const { type, content } = packed;
  const header = new TextEncoder().encode(`${type} ${content.length}\0`);
  return concatBytes(header, content);
}

/** The same, only for an object stored by itself. */
export async function getLooseObject(
  bucket: ObjectStoreBinding,
  sha: string,
  maxBytes = MAX_GIT_RAW_OBJECT_BYTES,
): Promise<Uint8Array | null> {
  const object = await bucket.get(getObjectKey(sha));
  if (!object) return null;
  return inflate(
    await readLooseBody(object),
    Math.min(maxBytes, MAX_GIT_RAW_OBJECT_BYTES),
  );
}

/** The zlib stream of a loose object that was found in the bucket. */
export async function readLooseBody(
  object: ObjectStoreObjectBody,
): Promise<Uint8Array> {
  if (
    object.size !== undefined &&
    (!Number.isSafeInteger(object.size) ||
      object.size < 0 ||
      object.size > MAX_GIT_COMPRESSED_OBJECT_BYTES)
  ) {
    throw new GitResourceLimitError(
      `Compressed Git object exceeds the ${MAX_GIT_COMPRESSED_OBJECT_BYTES}-byte limit`,
    );
  }
  const compressed = new Uint8Array(await object.arrayBuffer());
  assertCompressedSize(compressed);
  return compressed;
}

export async function getObject(
  bucket: ObjectStoreBinding,
  sha: string,
  maxContentBytes = MAX_GIT_OBJECT_BYTES,
): Promise<{ type: GitObjectType; content: Uint8Array } | null> {
  const effectiveMaxContentBytes = Math.min(
    maxContentBytes,
    MAX_GIT_OBJECT_BYTES,
  );
  const packed = await readPacked(bucket, sha, effectiveMaxContentBytes);
  if (packed) return packed;
  if (!isValidSha(sha)) return null;
  const raw = await getLooseObject(bucket, sha, effectiveMaxContentBytes + 128);
  if (!raw) {
    const packs = packsOf(bucket);
    const found = await packs?.findAgain(sha);
    return packs && found ? packs.read(found, effectiveMaxContentBytes) : null;
  }
  const object = decodeObject(raw);
  if (object.content.byteLength > effectiveMaxContentBytes) {
    throw new GitObjectTooLargeError(effectiveMaxContentBytes);
  }
  return object;
}

export async function getBlob(
  bucket: ObjectStoreBinding,
  sha: string,
  maxBytes = MAX_GIT_OBJECT_BYTES,
): Promise<Uint8Array | null> {
  const obj = await getObject(bucket, sha, maxBytes);
  if (!obj || obj.type !== "blob") return null;
  return obj.content;
}

/** Entries of a stored tree. Throws `MalformedTreeError` instead of guessing. */
export async function getTreeEntries(
  bucket: ObjectStoreBinding,
  sha: string,
  maxBytes = MAX_GIT_OBJECT_BYTES,
): Promise<TreeEntry[] | null> {
  const obj = await getObject(bucket, sha, maxBytes);
  if (!obj || obj.type !== "tree") return null;
  return decodeStoredTree(obj.content);
}

export async function getCommitData(
  bucket: ObjectStoreBinding,
  sha: string,
  maxBytes = MAX_GIT_OBJECT_BYTES,
): Promise<GitCommit | null> {
  const obj = await getObject(bucket, sha, maxBytes);
  if (!obj || obj.type !== "commit") return null;
  const commit = decodeCommit(obj.content);
  commit.sha = sha;
  return commit;
}

/** Parents of a commit, or null when it is missing or not a commit. */
export async function getCommitParents(
  bucket: ObjectStoreBinding,
  sha: string,
): Promise<readonly string[] | null> {
  const packed = await packsOf(bucket)?.parents(sha);
  return packed ?? (await getCommitData(bucket, sha))?.parents ?? null;
}

export async function looseObjectExists(
  bucket: ObjectStoreBinding,
  sha: string,
): Promise<boolean> {
  return (await bucket.head(getObjectKey(sha))) !== null;
}

async function isStored(
  bucket: ObjectStoreBinding,
  sha: string,
): Promise<boolean> {
  if (await packsOf(bucket)?.find(sha)) return true;
  return looseObjectExists(bucket, sha);
}

export async function objectExists(
  bucket: ObjectStoreBinding,
  sha: string,
): Promise<boolean> {
  if (!isValidSha(sha)) return false;
  if (await isStored(bucket, sha)) return true;
  return Boolean(await packsOf(bucket)?.findAgain(sha));
}

export async function deleteObject(
  bucket: ObjectStoreBinding,
  sha: string,
): Promise<void> {
  if (!isValidSha(sha)) return;
  const key = getObjectKey(sha);
  await bucket.delete(key);
}

export { deflate, getObjectKey, GitObjectTooLargeError, inflate };
