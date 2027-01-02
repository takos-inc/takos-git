/**
 * Git object encode/decode — native git format.
 *
 * Git object layout: "<type> <size>\0<content>"
 * - blob: raw bytes
 * - tree: binary entries "<mode> <name>\0<20-byte-sha>"
 * - commit: text format "tree <sha>\nparent <sha>\nauthor ...\ncommitter ...\n\n<message>"
 */

import { bytesToHex, concatBytes, hexToBytes, Sha1, sha1 } from "./sha1.ts";
import type {
  GitCommit,
  GitObjectType,
  GitSignature,
  TreeEntry,
} from "./git-objects.ts";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
// Names must decode one-to-one: the default decoder drops a leading byte-order mark.
const NAME_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });
// windows-1252 maps all 256 bytes to distinct characters: a byte string as a Set key.
const BYTE_DECODER = new TextDecoder("windows-1252");
const SLASH = TEXT_ENCODER.encode("/");

// --- Encoding ---

export function encodeBlob(content: Uint8Array): Uint8Array {
  const header = TEXT_ENCODER.encode(`blob ${content.length}\0`);
  return concatBytes(header, content);
}

export function encodeTree(entries: TreeEntry[]): Uint8Array {
  const content = encodeTreeContent(entries);
  const header = TEXT_ENCODER.encode(`tree ${content.length}\0`);
  return concatBytes(header, content);
}

export function encodeTreeContent(entries: TreeEntry[]): Uint8Array {
  const parts = entries.map((entry) => {
    // Git stores mode without leading zeros for trees (e.g., "40000" not "040000")
    const mode = entry.mode.replace(/^0+/, "");
    return {
      // Git orders names by byte, treating directory names as if they end with '/'.
      key: TEXT_ENCODER.encode(mode === "40000" ? `${entry.name}/` : entry.name),
      bytes: concatBytes(
        TEXT_ENCODER.encode(`${mode} ${entry.name}\0`),
        hexToBytes(entry.sha),
      ),
    };
  });
  parts.sort((a, b) => compareBytes(a.key, b.key));
  return concatBytes(...parts.map((part) => part.bytes));
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function formatSignature(prefix: string, sig: GitSignature): string {
  return `${prefix} ${sig.name} <${sig.email}> ${sig.timestamp} ${sig.tzOffset}`;
}

export function encodeCommit(commit: {
  tree: string;
  parents: string[];
  author: GitSignature;
  committer: GitSignature;
  message: string;
}): Uint8Array {
  const lines: string[] = [];
  lines.push(`tree ${commit.tree}`);
  for (const parent of commit.parents) {
    lines.push(`parent ${parent}`);
  }
  lines.push(formatSignature("author", commit.author));
  lines.push(formatSignature("committer", commit.committer));
  lines.push("");
  lines.push(commit.message);

  const content = TEXT_ENCODER.encode(lines.join("\n"));
  const header = TEXT_ENCODER.encode(`commit ${content.length}\0`);
  return concatBytes(header, content);
}

export function encodeCommitContent(commit: {
  tree: string;
  parents: string[];
  author: GitSignature;
  committer: GitSignature;
  message: string;
}): Uint8Array {
  const lines: string[] = [];
  lines.push(`tree ${commit.tree}`);
  for (const parent of commit.parents) {
    lines.push(`parent ${parent}`);
  }
  lines.push(formatSignature("author", commit.author));
  lines.push(formatSignature("committer", commit.committer));
  lines.push("");
  lines.push(commit.message);

  return TEXT_ENCODER.encode(lines.join("\n"));
}

// --- Hashing ---

export async function hashObject(
  type: GitObjectType,
  content: Uint8Array,
): Promise<string> {
  const header = TEXT_ENCODER.encode(`${type} ${content.length}\0`);
  const full = concatBytes(header, content);
  return sha1(full);
}

/** Above this, a second copy of the object costs more than slower hashing. */
const LARGE_OBJECT_BYTES = 4 * 1024 * 1024;
/** Up to this, an asynchronous call costs more than the hash. */
const SMALL_OBJECT_BYTES = 4 * 1024;

/**
 * Object ids for thousands of objects, one after the other. Web Crypto needs the
 * header and the content in one piece, so this keeps one buffer for that.
 */
export class ObjectHasher {
  #buffer: Uint8Array<ArrayBuffer> = new Uint8Array(64 * 1024);

  async id(type: GitObjectType, content: Uint8Array): Promise<Uint8Array> {
    const header = TEXT_ENCODER.encode(`${type} ${content.length}\0`);
    if (
      content.length <= SMALL_OBJECT_BYTES ||
      content.length > LARGE_OBJECT_BYTES
    ) {
      return new Sha1().update(header).update(content).digest();
    }
    const length = header.length + content.length;
    if (length > this.#buffer.length) this.#buffer = new Uint8Array(length * 2);
    this.#buffer.set(header);
    this.#buffer.set(content, header.length);
    const hash = await crypto.subtle.digest(
      "SHA-1",
      this.#buffer.subarray(0, length),
    );
    return new Uint8Array(hash);
  }
}

export async function hashBlob(content: Uint8Array): Promise<string> {
  return hashObject("blob", content);
}

export async function hashTree(entries: TreeEntry[]): Promise<string> {
  const content = encodeTreeContent(entries);
  return hashObject("tree", content);
}

export async function hashCommit(commit: {
  tree: string;
  parents: string[];
  author: GitSignature;
  committer: GitSignature;
  message: string;
}): Promise<string> {
  const content = encodeCommitContent(commit);
  return hashObject("commit", content);
}

// --- Decoding ---

export function decodeObjectHeader(raw: Uint8Array): {
  type: GitObjectType;
  size: number;
  contentOffset: number;
} {
  const nullIdx = raw.indexOf(0);
  if (nullIdx === -1) {
    throw new Error("Invalid git object: no null byte in header");
  }

  const headerStr = TEXT_DECODER.decode(raw.subarray(0, nullIdx));
  const spaceIdx = headerStr.indexOf(" ");
  if (spaceIdx === -1) throw new Error("Invalid git object header");

  const typeValue = headerStr.substring(0, spaceIdx);
  if (
    typeValue !== "blob" &&
    typeValue !== "tree" &&
    typeValue !== "commit" &&
    typeValue !== "tag"
  ) {
    throw new Error("Invalid git object header type");
  }
  const type = typeValue as GitObjectType;
  const sizeText = headerStr.substring(spaceIdx + 1);
  if (!/^(0|[1-9][0-9]*)$/u.test(sizeText)) {
    throw new Error("Invalid git object header size");
  }
  const size = Number.parseInt(sizeText, 10);
  if (!Number.isSafeInteger(size)) {
    throw new Error("Invalid git object header size");
  }

  return { type, size, contentOffset: nullIdx + 1 };
}

export function decodeObject(raw: Uint8Array): {
  type: GitObjectType;
  content: Uint8Array;
} {
  const { type, size, contentOffset } = decodeObjectHeader(raw);
  const content = raw.subarray(contentOffset);
  if (content.byteLength !== size) {
    throw new Error("Invalid git object: declared size does not match content");
  }
  return { type, content };
}

/** A tree whose entries do not name each path exactly once. */
export class MalformedTreeError extends Error {
  constructor(problem: string) {
    super(`malformed tree: ${problem}`);
    this.name = "MalformedTreeError";
  }
}

export interface ParsedTree {
  readonly entries: TreeEntry[];
  /** Why the tree is refused, or null when it is well formed. */
  readonly problem: string | null;
  /** Names are not in Git's byte order. */
  readonly misordered: boolean;
}

/** Any permission bits of a regular file are accepted, as Git does by default. */
const TREE_ENTRY_MODE = /^(?:40000|100[0-7]{3}|120000|160000)$/u;
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/** Spellings that Git, HFS+ or NTFS resolve to the repository's own `.git`. */
function isDotGit(name: string): boolean {
  if (name.replace(HFS_IGNORED, "").toLowerCase() === ".git") return true;
  return name
    .split("\\")
    .some((part) => /^(?:\.git|git~1)[ .]*(?::|$)/iu.test(part));
}

function nameProblem(name: string): string | null {
  if (name === "") return "empty entry name";
  if (name.includes("/")) return "entry name contains a slash";
  if (name === "." || name === ".." || isDotGit(name)) {
    return "reserved entry name";
  }
  return null;
}

/**
 * Read every entry and report the first reason the tree is not well formed.
 * The checks are those of `git fsck` that decide which file a path names.
 * Zero-padded modes and names that are not UTF-8 exist in old repositories,
 * are accepted by Git and are not a problem here.
 */
export function parseTree(content: Uint8Array): ParsedTree {
  const entries: TreeEntry[] = [];
  const names = new Set<string>();
  let problem: string | null = null;
  let misordered = false;
  let previousKey: Uint8Array | null = null;
  let offset = 0;

  while (offset < content.length) {
    const spaceIdx = content.indexOf(0x20, offset);
    const nullIdx = spaceIdx === -1 ? -1 : content.indexOf(0x00, spaceIdx + 1);
    if (nullIdx === -1 || nullIdx + 21 > content.length) {
      problem ??= "truncated entry";
      break;
    }

    const mode = TEXT_DECODER.decode(content.subarray(offset, spaceIdx)).replace(
      /^0+/u,
      "",
    );
    if (!TREE_ENTRY_MODE.test(mode)) problem ??= "invalid entry mode";

    const nameBytes = content.subarray(spaceIdx + 1, nullIdx);
    const name = NAME_DECODER.decode(nameBytes);
    problem ??= nameProblem(name);
    // Compare names by byte: distinct undecodable names are distinct files.
    const byteName = BYTE_DECODER.decode(nameBytes);
    if (names.has(byteName)) problem ??= "duplicate entry name";
    names.add(byteName);

    const key =
      mode === "40000" ? concatBytes(nameBytes, SLASH) : nameBytes;
    if (previousKey && compareBytes(previousKey, key) > 0) misordered = true;
    previousKey = key;

    const shaBytes = content.subarray(nullIdx + 1, nullIdx + 21);
    const sha = bytesToHex(shaBytes);
    entries.push({ mode: mode.padStart(6, "0"), name, sha });
    offset = nullIdx + 21;
  }

  return { entries, problem, misordered };
}

const DOT_GIT_END = new Set([0x20, 0x2e, 0x3a]); // space, dot, colon

/**
 * Report the entries of a tree that is certainly canonical, without decoding any
 * text: a push reads every tree of its history. `visit` gets the place of each
 * object id, submodules left out. Returns false for everything that needs a
 * closer look, which `parseTree` then takes; it may have reported entries.
 */
export function scanCanonicalTree(
  content: Uint8Array,
  visit: (directory: boolean, content: Uint8Array, idOffset: number) => void,
): boolean {
  let previousStart = 0;
  let previousEnd = 0;
  let previousDirectory = false;
  let offset = 0;
  while (offset < content.length) {
    // Modes: 40000, 100644, 100755, 120000 and 160000.
    let mode = 0;
    while (content[offset] !== 0x20) {
      const digit = content[offset++] - 0x30;
      if (!(digit >= 0 && digit <= 7) || (mode === 0 && digit === 0)) return false;
      mode = mode * 8 + digit;
      if (mode > 0o160000) return false;
    }
    const directory = mode === 0o40000;
    if (
      !directory && mode !== 0o100644 && mode !== 0o100755 &&
      mode !== 0o120000 && mode !== 0o160000
    ) return false;

    const start = offset + 1;
    let end = start;
    for (; content[end] !== 0; end++) {
      const byte = content[end];
      // Past the end; or `/`, `\`, `~`, or a byte that is not ASCII.
      if (
        byte === undefined || byte === 0x2f || byte === 0x5c || byte === 0x7e ||
        byte >= 0x80
      ) return false;
    }
    const length = end - start;
    if (length === 0 || end + 21 > content.length) return false;
    if (content[start] === 0x2e) {
      if (length === 1 || (length === 2 && content[start + 1] === 0x2e)) return false;
      if (
        (content[start + 1] | 0x20) === 0x67 && // g
        (content[start + 2] | 0x20) === 0x69 && // i
        (content[start + 3] | 0x20) === 0x74 && // t
        (length === 4 || DOT_GIT_END.has(content[start + 4]))
      ) return false;
    }

    if (previousEnd > 0) {
      const previousLength = previousEnd - previousStart;
      let i = 0;
      while (
        i < length && i < previousLength &&
        content[start + i] === content[previousStart + i]
      ) i += 1;
      // A file and a directory of one name can stand apart, but only with names
      // in between that begin the same.
      if (i === length) return false;
      const before =
        i < previousLength ? content[previousStart + i] : previousDirectory ? 0x2f : 0;
      if (before >= content[start + i]) return false;
    }
    previousStart = start;
    previousEnd = end;
    previousDirectory = directory;
    if (mode !== 0o160000) visit(directory, content, end + 1);
    offset = end + 21;
  }
  return true;
}

/** Entries as stored, without judging them. Serves clones of what already exists. */
export function decodeTree(content: Uint8Array): TreeEntry[] {
  return parseTree(content).entries;
}

/** Refuse a tree that `git fsck` reports as an error. For objects entering a repository. */
export function assertCanonicalTree(content: Uint8Array): void {
  const { problem, misordered } = parseTree(content);
  if (problem) throw new MalformedTreeError(problem);
  if (misordered) throw new MalformedTreeError("entries are not sorted");
}

/** Whether misordered entries follow the UTF-16 order this service wrote before v0.6.4. */
function isLegacyOrder(entries: readonly TreeEntry[]): boolean {
  const key = (entry: TreeEntry) =>
    entry.mode === "040000" ? `${entry.name}/` : entry.name;
  return entries.every((entry, i) => i === 0 || key(entries[i - 1]) < key(entry));
}

/**
 * Entries of a stored tree, refused when malformed. Merges made here before
 * v0.6.4 could store another order; that order alone is still readable.
 */
export function decodeStoredTree(content: Uint8Array): TreeEntry[] {
  const { entries, problem, misordered } = parseTree(content);
  if (problem) throw new MalformedTreeError(problem);
  if (misordered && !isLegacyOrder(entries)) {
    throw new MalformedTreeError("entries are not sorted");
  }
  return entries;
}

export function decodeCommit(content: Uint8Array): GitCommit {
  const text = TEXT_DECODER.decode(content);
  const blankLineIdx = text.indexOf("\n\n");
  const headerSection =
    blankLineIdx !== -1 ? text.substring(0, blankLineIdx) : text;
  const message = blankLineIdx !== -1 ? text.substring(blankLineIdx + 2) : "";

  let tree = "";
  const parents: string[] = [];
  let author: GitSignature | null = null;
  let committer: GitSignature | null = null;

  for (const line of headerSection.split("\n")) {
    if (line.startsWith("tree ")) {
      tree = line.substring(5);
    } else if (line.startsWith("parent ")) {
      parents.push(line.substring(7));
    } else if (line.startsWith("author ")) {
      author = parseSignature(line.substring(7));
    } else if (line.startsWith("committer ")) {
      committer = parseSignature(line.substring(10));
    }
  }

  if (!tree || !author || !committer) {
    throw new Error("Invalid commit object: missing required fields");
  }

  return { sha: "", tree, parents, author, committer, message };
}

/** The object that an annotated tag names, or null when it names none. */
export function annotatedTagTarget(content: Uint8Array): string | null {
  const text = TEXT_DECODER.decode(content);
  const separator = text.indexOf("\n\n");
  const header = separator === -1 ? text : text.slice(0, separator);
  for (const line of header.split("\n")) {
    if (!line.startsWith("object ")) continue;
    const sha = line.slice("object ".length).trim();
    return /^[0-9a-f]{40}$/u.test(sha) ? sha : null;
  }
  return null;
}

function parseSignature(raw: string): GitSignature {
  // Format: "Name <email> timestamp tzoffset"
  const emailEnd = raw.lastIndexOf(">");
  if (emailEnd === -1) throw new Error("Invalid signature: no email");

  const emailStart = raw.lastIndexOf("<", emailEnd);
  if (emailStart === -1) throw new Error("Invalid signature: no email start");

  const name = raw.substring(0, emailStart).trim();
  const email = raw.substring(emailStart + 1, emailEnd);
  const rest = raw
    .substring(emailEnd + 1)
    .trim()
    .split(" ");
  const timestamp = parseInt(rest[0], 10);
  const tzOffset = rest[1] || "+0000";

  return { name, email, timestamp, tzOffset };
}
