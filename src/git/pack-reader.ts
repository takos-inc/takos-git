/**
 * Git packfile **reader** (format v2).
 *
 * Parses a packfile received from a Git client, inflating each entry and
 * restoring OFS_DELTA / REF_DELTA objects — including delta-on-delta chains and
 * thin packs whose delta bases live outside the pack.
 *
 * This module is deliberately self-contained: it keeps its own copy of the pack
 * object-type numbers rather than importing `pack-common.ts`, so it can be read
 * and audited in isolation. Keep the numbers in sync with `pack-common.ts` if
 * the git object model ever changes.
 */

import type { GitObjectType } from "./git-objects.ts";
import { ByteCache } from "./byte-cache.ts";
import { inflateZlibInto } from "./inflate-raw.ts";
import { hashObject, ObjectHasher } from "./object.ts";
import { ObjectArena } from "./object-arena.ts";
import {
  GitResourceLimitError,
  MAX_DELTA_DEPTH,
  MAX_GIT_COMPRESSED_OBJECT_BYTES,
  MAX_GIT_OBJECT_BYTES,
  MAX_PACK_BYTES,
  MAX_PACK_OBJECTS,
  MAX_PACK_WORKING_BYTES,
  MAX_PUSH_COST,
  MAX_TAG_OBJECT_BYTES,
  PACK_READER_CACHE_BYTES,
  PUSH_COST,
  PushTooLargeError,
} from "./limits.ts";
import { bytesToHex, sha1 } from "./sha1.ts";

// Packfile object type numbers (git pack format v2).
const OBJ_COMMIT = 1;
const OBJ_TREE = 2;
const OBJ_BLOB = 3;
const OBJ_TAG = 4;
const OBJ_OFS_DELTA = 6;
const OBJ_REF_DELTA = 7;

const BASE_TYPE_BY_NUMBER: Record<number, GitObjectType> = {
  [OBJ_COMMIT]: "commit",
  [OBJ_TREE]: "tree",
  [OBJ_BLOB]: "blob",
  [OBJ_TAG]: "tag",
};

const ALL_TYPES: readonly GitObjectType[] = ["blob", "tree", "commit", "tag"];

const PACK_HEADER_BYTES = 12;
const TEXT_DECODER = new TextDecoder();

export interface UnpackedObject {
  readonly type: GitObjectType;
  readonly content: Uint8Array;
  readonly sha: string;
}

export interface ReadPackOptions {
  /**
   * Resolve a delta base that is not present in this pack (thin pack). Returns
   * the base object's **content** bytes (no `"<type> <size>\0"` header), or
   * `null` if the base cannot be provided. The base type is recovered by
   * matching the requested sha against the four git object-id encodings.
   */
  resolveExternalBase?: (sha: string) => Promise<Uint8Array | null>;
}

/**
 * Read the packfile object header at `offset`: a 3-bit type plus a base-128
 * size varint whose first byte carries the low 4 size bits. Size uses
 * multiplication (not `<<`) so it stays exact past 2^31 for large objects.
 */
export function readObjectHeader(
  pack: Uint8Array,
  offset: number,
): { typeNum: number; size: number; next: number } {
  if (offset >= pack.length) {
    throw new Error("pack: truncated object header");
  }
  let byte = pack[offset++];
  const typeNum = (byte >> 4) & 0x07;
  let size = byte & 0x0f;
  let shift = 4;
  while (byte & 0x80) {
    if (offset >= pack.length) throw new Error("pack: truncated object header");
    byte = pack[offset++];
    size += (byte & 0x7f) * 2 ** shift;
    if (size > MAX_GIT_OBJECT_BYTES) {
      throw new GitResourceLimitError(
        `pack: object exceeds the ${MAX_GIT_OBJECT_BYTES}-byte limit`,
      );
    }
    shift += 7;
    if (shift > 46) {
      throw new Error("pack: object size varint exceeds safe bounds");
    }
  }
  return { typeNum, size, next: offset };
}

/**
 * Read a git OFS_DELTA negative base offset: big-endian base-128 with the +1
 * continuation convention. Returns the positive distance to subtract from the
 * delta object's start offset.
 */
export function readOffsetVarint(
  pack: Uint8Array,
  offset: number,
): { value: number; next: number } {
  if (offset >= pack.length) throw new Error("pack: truncated ofs-delta offset");
  let byte = pack[offset++];
  let value = byte & 0x7f;
  while (byte & 0x80) {
    if (offset >= pack.length) {
      throw new Error("pack: truncated ofs-delta offset");
    }
    value += 1;
    byte = pack[offset++];
    value = value * 128 + (byte & 0x7f);
    if (!Number.isSafeInteger(value) || value > MAX_PACK_BYTES) {
      throw new Error("pack: ofs-delta offset exceeds pack bounds");
    }
  }
  return { value, next: offset };
}

/** Read a delta size varint (little-endian base-128). */
function readDeltaSize(
  delta: Uint8Array,
  offset: number,
): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let byte: number;
  do {
    if (offset >= delta.length) throw new Error("delta: truncated size varint");
    byte = delta[offset++];
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (!Number.isSafeInteger(value) || shift > 49) {
      throw new Error("delta: size varint exceeds safe integer range");
    }
  } while (byte & 0x80);
  return { value, next: offset };
}

/** Sizes that a delta begins with, checked, and where its instructions start. */
function readDeltaHeader(
  delta: Uint8Array,
  baseSize: number,
  maxTargetBytes: number,
): { targetSize: number; start: number } {
  const source = readDeltaSize(delta, 0);
  if (source.value !== baseSize) {
    throw new Error("delta: source size mismatch");
  }
  const target = readDeltaSize(delta, source.next);
  if (target.value > maxTargetBytes) {
    throw new GitResourceLimitError(
      `delta: target exceeds the ${maxTargetBytes}-byte limit`,
    );
  }
  return { targetSize: target.value, start: target.next };
}

/**
 * Write what the instructions of `delta` from `p` on make of `base` to `out`,
 * which they have to fill exactly. Copy ops (high bit set) reference ranges of
 * `base`; insert ops (high bit clear) carry 1..127 literal bytes.
 */
function runDelta(
  base: Uint8Array,
  delta: Uint8Array,
  p: number,
  out: Uint8Array,
): void {
  const targetSize = out.length;
  let outPos = 0;
  while (p < delta.length) {
    const op = delta[p++];
    if (op & 0x80) {
      // Copy from base: offset/size assembled from the flagged following bytes.
      let copyOffset = 0;
      let copySize = 0;
      if (op & 0x01) copyOffset = delta[p++];
      if (op & 0x02) copyOffset += (delta[p++] ?? 0) << 8;
      if (op & 0x04) copyOffset += (delta[p++] ?? 0) << 16;
      if (op & 0x08) copyOffset += (delta[p++] ?? 0) * 0x1000000;
      if (op & 0x10) copySize = delta[p++];
      if (op & 0x20) copySize += (delta[p++] ?? 0) << 8;
      if (op & 0x40) copySize += (delta[p++] ?? 0) << 16;
      if (copySize === 0) copySize = 0x10000;
      if (p > delta.length) throw new Error("delta: truncated copy op");
      if (copyOffset + copySize > base.length) {
        throw new Error("delta: copy out of base bounds");
      }
      if (outPos + copySize > targetSize) {
        throw new Error("delta: copy overflows target");
      }
      if (copySize > 256) {
        out.set(base.subarray(copyOffset, copyOffset + copySize), outPos);
        outPos += copySize;
      } else {
        for (const end = copyOffset + copySize; copyOffset < end; ) {
          out[outPos++] = base[copyOffset++];
        }
      }
    } else if (op !== 0) {
      // Insert `op` literal bytes.
      const end = p + op;
      if (end > delta.length) throw new Error("delta: truncated insert op");
      if (outPos + op > targetSize) {
        throw new Error("delta: insert overflows target");
      }
      while (p < end) out[outPos++] = delta[p++];
    } else {
      throw new Error("delta: opcode 0x00 is reserved");
    }
  }

  if (outPos !== targetSize) {
    throw new Error("delta: reconstructed size mismatch");
  }
}

/** Apply a git delta against `base`, returning the reconstructed target. */
export function applyDelta(
  base: Uint8Array,
  delta: Uint8Array,
  maxTargetBytes: number = MAX_GIT_OBJECT_BYTES,
): Uint8Array {
  const { targetSize, start } = readDeltaHeader(
    delta, base.length, maxTargetBytes,
  );
  const out = new Uint8Array(targetSize);
  runDelta(base, delta, start, out);
  return out;
}

function validateHeader(pack: Uint8Array): number {
  if (pack.length < 12) throw new Error("pack: shorter than 12-byte header");
  if (
    pack[0] !== 0x50 || // 'P'
    pack[1] !== 0x41 || // 'A'
    pack[2] !== 0x43 || // 'C'
    pack[3] !== 0x4b // 'K'
  ) {
    throw new Error("pack: bad magic (expected 'PACK')");
  }
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  const version = view.getUint32(4, false);
  if (version !== 2) {
    throw new Error(`pack: unsupported version ${version} (expected 2)`);
  }
  return view.getUint32(8, false);
}

/** What a delta in a pack applies to: another entry, or an object outside it. */
export type DeltaBase =
  | { readonly entry: number }
  | { readonly id: string };

/** One object of a pack, restored to its full content. */
export interface RestoredObject {
  /** Position in the pack, counted from 0. */
  readonly entry: number;
  readonly type: GitObjectType;
  /** Valid until the call that got it returns; its memory is used again. */
  readonly content: Uint8Array;
  readonly id: Uint8Array;
  readonly base: DeltaBase | null;
}

export interface ExternalBase {
  readonly type: GitObjectType;
  readonly content: Uint8Array;
}

export type ExternalBaseReader = (id: string) => Promise<ExternalBase | null>;

export interface ReadOptions {
  /** Provides the delta bases that a thin pack leaves out. */
  readonly externalBase?: ExternalBaseReader;
  /** Called once with all ids outside the pack; returns the best order to read. */
  readonly orderBases?: (ids: string[]) => Promise<string[]>;
}

/**
 * Reads a pack without keeping all of its objects in memory.
 *
 * Every object is restored, hashed and reported once. Only a bounded number of
 * bytes stays at hand to apply the next deltas to; what was dropped is restored
 * again when needed. All of this counts towards one limit for processor time.
 */
export class PackReader {
  readonly count: number;
  readonly #pack: Uint8Array;
  readonly #types: Uint8Array;
  readonly #sizes: Uint32Array;
  /** Where the compressed bytes of each entry start and end. */
  readonly #starts: Uint32Array;
  readonly #ends: Uint32Array;
  readonly #baseEntries: Int32Array;
  readonly #depths: Uint8Array;
  readonly #ids: Uint8Array;
  readonly #hasher = new ObjectHasher();
  readonly #externalBases = new Map<number, string>();
  readonly #contents = new ObjectArena();
  /** Instructions of deltas that wait for what they apply to. */
  readonly #deltas = new ByteCache<number, Uint8Array>(PACK_READER_CACHE_BYTES / 2);
  #scratch = new Uint8Array(64 * 1024);
  readonly #externalContents = new ByteCache<string, ExternalBase>(
    PACK_READER_CACHE_BYTES / 2,
  );
  #cost: number = PUSH_COST.request;
  #readExternalBase: ExternalBaseReader = async () => null;

  constructor(pack: Uint8Array) {
    if (pack.byteLength > MAX_PACK_BYTES) {
      throw new PushTooLargeError(
        `this push is larger than ${MAX_PACK_BYTES / 1024 / 1024} MiB`,
      );
    }
    this.count = validateHeader(pack);
    if (this.count > MAX_PACK_OBJECTS) {
      throw new PushTooLargeError(
        `pack: object count exceeds the ${MAX_PACK_OBJECTS}-entry limit`,
      );
    }
    this.#spend(
      this.count * PUSH_COST.object + pack.byteLength * PUSH_COST.packByte,
    );
    this.#pack = pack;
    this.#types = new Uint8Array(this.count);
    this.#sizes = new Uint32Array(this.count);
    this.#starts = new Uint32Array(this.count);
    this.#ends = new Uint32Array(this.count);
    this.#baseEntries = new Int32Array(this.count).fill(-1);
    this.#depths = new Uint8Array(this.count);
    this.#ids = new Uint8Array(this.count * 20);
  }

  /** The stored form of an entry: a zlib stream of `size` bytes once inflated. */
  compressed(entry: number): { readonly bytes: Uint8Array; readonly size: number } {
    return {
      bytes: this.#pack.subarray(this.#starts[entry], this.#ends[entry]),
      size: this.#sizes[entry],
    };
  }

  /**
   * Full content of an entry already reported by {@link read}. Valid until the
   * reader restores another one.
   */
  async content(entry: number): Promise<Uint8Array> {
    const deltas: number[] = [];
    let current = entry;
    let content = this.#contents.get(current);
    while (!content) {
      const type = this.#types[current];
      if (type !== OBJ_OFS_DELTA && type !== OBJ_REF_DELTA) {
        const size = this.#sizes[current];
        ({ content } = this.#contents.reserve(current, size));
        this.#spend(size * PUSH_COST.wholeByte);
        inflateZlibInto(this.#pack, this.#starts[current], content);
        break;
      }
      deltas.push(current);
      const base = this.#baseEntries[current];
      if (base >= 0) {
        current = base;
        content = this.#contents.get(current);
        continue;
      }
      const id = this.#externalBases.get(current) as string;
      content = (await this.#requireExternal(id)).content;
    }
    while (deltas.length > 0) {
      const delta = deltas.pop() as number;
      content = this.#restore(delta, content, this.#instructions(delta));
    }
    return content;
  }

  async read(
    visit: (object: RestoredObject) => void | Promise<void>,
    options: ReadOptions = {},
  ): Promise<void> {
    if (options.externalBase) this.#readExternalBase = options.externalBase;
    const typeOf = new Array<GitObjectType | undefined>(this.count);
    // Deltas left for later by the entry they apply to, as linked lists.
    const firstDelta = new Int32Array(this.count).fill(-1);
    const nextDelta = new Int32Array(this.count).fill(-1);
    // Deltas by the id they apply to, until that object turns up.
    const waiting = new Map<string, number[]>();

    const settle = async (
      entry: number,
      type: GitObjectType,
      content: Uint8Array,
      base: DeltaBase | null,
    ): Promise<void> => {
      assertObjectSize(type, content.byteLength);
      typeOf[entry] = type;
      if (type === "tree") this.#spend(content.byteLength * PUSH_COST.treeByte);
      // Waiting for what is there already would add up over all objects.
      const hash = this.#hasher.id(type, content, true);
      const id = hash instanceof Uint8Array ? hash : await hash;
      this.#ids.set(id, entry * 20);
      const visited = visit({ entry, type, content, id, base });
      if (visited) await visited;
    };
    const setDepth = (entry: number, depth: number): void => {
      if (depth > MAX_DELTA_DEPTH) {
        throw new GitResourceLimitError(
          `pack: delta chain exceeds the ${MAX_DELTA_DEPTH}-object depth limit`,
        );
      }
      this.#depths[entry] = depth;
    };

    // --- First pass: find every entry, and report it if what it applies to is at
    // hand. Git puts the versions of a file together, so that is nearly always so.
    let cursor = PACK_HEADER_BYTES;
    for (let entry = 0; entry < this.count; entry++) {
      const start = cursor;
      const header = readObjectHeader(this.#pack, cursor);
      const { typeNum, size } = header;
      cursor = header.next;
      const type = BASE_TYPE_BY_NUMBER[typeNum];
      assertObjectSize(type, size);
      if (typeNum === OBJ_OFS_DELTA) {
        const distance = readOffsetVarint(this.#pack, cursor);
        cursor = distance.next;
        this.#baseEntries[entry] = this.#entryAt(start - distance.value, entry);
      } else if (typeNum === OBJ_REF_DELTA) {
        if (cursor + 20 > this.#pack.length) {
          throw new Error("pack: truncated ref-delta base id");
        }
        const id = bytesToHex(this.#pack.subarray(cursor, cursor + 20));
        cursor += 20;
        const others = waiting.get(id);
        if (others) others.push(entry);
        else waiting.set(id, [entry]);
      } else if (type === undefined) {
        throw new Error(`pack: unknown object type ${typeNum}`);
      }
      this.#types[entry] = typeNum;
      this.#sizes[entry] = size;
      this.#starts[entry] = cursor;

      const output = type
        ? this.#contents.reserve(entry, size).content
        : this.#scratchOf(size);
      const { length, bytesConsumed } = inflateZlibInto(this.#pack, cursor, output);
      if (length !== size) {
        throw new Error(`pack: inflated size ${length} != header size ${size}`);
      }
      this.#spend(size * (type ? PUSH_COST.wholeByte : PUSH_COST.deltaByte));
      cursor += bytesConsumed;
      this.#ends[entry] = cursor;
      if (bytesConsumed > MAX_GIT_COMPRESSED_OBJECT_BYTES) {
        throw new GitResourceLimitError(
          `pack: stored object exceeds the ${MAX_GIT_COMPRESSED_OBJECT_BYTES}-byte limit`,
        );
      }
      if (type) {
        await settle(entry, type, output, null);
        continue;
      }
      const base = this.#baseEntries[entry];
      const baseType = base >= 0 ? typeOf[base] : undefined;
      const content = baseType && this.#contents.get(base);
      if (baseType && content) {
        setDepth(entry, this.#depths[base] + 1);
        await settle(
          entry, baseType, this.#restore(entry, content, output), { entry: base },
        );
        continue;
      }
      this.#deltas.set(entry, output.slice(), size);
      if (base < 0) continue;
      nextDelta[entry] = firstDelta[base];
      firstDelta[base] = entry;
    }

    // A 20-byte SHA-1 trailer follows the last object.
    if (cursor + 20 > this.#pack.length) {
      throw new Error("pack: truncated trailer");
    }
    if (cursor + 20 !== this.#pack.length) {
      throw new Error("pack: trailing bytes after checksum");
    }
    const expected = bytesToHex(this.#pack.subarray(cursor));
    if (expected !== (await sha1(this.#pack.subarray(0, cursor)))) {
      throw new Error("pack: checksum mismatch");
    }

    // --- Second pass: the deltas left over, each chain from its base outwards. ---
    const ready: number[] = [];
    const release = (entry: number): void => {
      for (let delta = firstDelta[entry]; delta >= 0; delta = nextDelta[delta]) {
        ready.push(delta);
      }
      if (waiting.size === 0) return;
      const id = bytesToHex(this.#ids.subarray(entry * 20, entry * 20 + 20));
      for (const delta of waiting.get(id) ?? []) {
        this.#baseEntries[delta] = entry;
        ready.push(delta);
      }
      waiting.delete(id);
    };
    const restoreReady = async (): Promise<void> => {
      while (ready.length > 0) {
        const entry = ready.pop() as number;
        const baseEntry = this.#baseEntries[entry];
        setDepth(entry, baseEntry >= 0 ? this.#depths[baseEntry] + 1 : 1);
        if (baseEntry >= 0) {
          const base = await this.content(baseEntry);
          const content = this.#restore(entry, base, this.#instructions(entry));
          const type = typeOf[baseEntry] as GitObjectType;
          await settle(entry, type, content, { entry: baseEntry });
        } else {
          const id = this.#externalBases.get(entry) as string;
          const base = await this.#requireExternal(id);
          const content = this.#restore(
            entry, base.content, this.#instructions(entry),
          );
          await settle(entry, base.type, content, { id });
        }
        release(entry);
      }
    };
    const isSettled = Uint8Array.from(typeOf, (type) => (type ? 1 : 0));
    for (let entry = 0; entry < this.count; entry++) {
      if (isSettled[entry] === 0) continue;
      release(entry);
      await restoreReady();
    }
    let outside = [...waiting.keys()];
    if (outside.length > 1 && options.orderBases) {
      outside = await options.orderBases(outside);
    }
    for (let progress = true; progress && waiting.size > 0; ) {
      progress = false;
      for (const id of outside) {
        const deltas = waiting.get(id);
        if (!deltas || !(await this.#external(id))) continue;
        waiting.delete(id);
        progress = true;
        for (const delta of deltas) {
          this.#externalBases.set(delta, id);
          ready.push(delta);
        }
        await restoreReady();
      }
    }
    for (const id of waiting.keys()) {
      throw new Error(`pack: ref-delta base ${id} could not be resolved`);
    }
  }

  /** The entry before `limit` whose header is at this place in the pack. */
  #entryAt(offset: number, limit: number): number {
    let low = 0;
    let high = limit;
    while (low < high) {
      const middle = (low + high) >> 1;
      const start = middle === 0 ? PACK_HEADER_BYTES : this.#ends[middle - 1];
      if (start === offset) return middle;
      if (start < offset) low = middle + 1;
      else high = middle;
    }
    throw new Error("pack: ofs-delta base offset not found");
  }

  #spend(cost: number): void {
    this.#cost += cost;
    if (this.#cost > MAX_PUSH_COST) {
      throw new PushTooLargeError("this push is too much work for one request");
    }
  }

  /** Memory for the instructions of one delta, until the next call. */
  #scratchOf(size: number): Uint8Array {
    if (size > PACK_READER_CACHE_BYTES / 4) return new Uint8Array(size);
    if (size > this.#scratch.length) this.#scratch = new Uint8Array(size * 2);
    return this.#scratch.subarray(0, size);
  }

  #instructions(entry: number): Uint8Array {
    const known = this.#deltas.get(entry);
    if (known) return known;
    const delta = this.#scratchOf(this.#sizes[entry]);
    this.#spend(delta.length * PUSH_COST.deltaByte);
    inflateZlibInto(this.#pack, this.#starts[entry], delta);
    return delta;
  }

  /** Apply `delta`, which makes `entry` of `base`. */
  #restore(entry: number, base: Uint8Array, delta: Uint8Array): Uint8Array {
    const room =
      MAX_PACK_WORKING_BYTES - this.#pack.byteLength - base.byteLength;
    const { targetSize, start } = readDeltaHeader(
      delta,
      base.length,
      Math.max(0, Math.min(MAX_GIT_OBJECT_BYTES, room)),
    );
    this.#spend(targetSize * PUSH_COST.restoredByte);
    const { content, kept } = this.#contents.reserve(entry, targetSize, base);
    runDelta(kept as Uint8Array, delta, start, content);
    return content;
  }

  async #external(id: string): Promise<ExternalBase | null> {
    const cached = this.#externalContents.get(id);
    if (cached) return cached;
    const base = await this.#readExternalBase(id);
    if (base) {
      const size = base.content.byteLength;
      this.#spend(size * PUSH_COST.externalByte);
      this.#externalContents.set(id, base, size);
    }
    return base;
  }

  async #requireExternal(id: string): Promise<ExternalBase> {
    const base = await this.#external(id);
    if (!base) throw new Error(`pack: ref-delta base ${id} could not be resolved`);
    return base;
  }
}

function assertObjectSize(type: GitObjectType | undefined, size: number): void {
  if (size > MAX_GIT_OBJECT_BYTES) {
    throw new GitResourceLimitError(
      `pack: object exceeds the ${MAX_GIT_OBJECT_BYTES}-byte limit`,
    );
  }
  if (type === "tag" && size > MAX_TAG_OBJECT_BYTES) {
    throw new GitResourceLimitError(
      `pack: tag object exceeds the ${MAX_TAG_OBJECT_BYTES}-byte limit`,
    );
  }
}

/**
 * Read a whole pack into memory: each object once, in the order of the pack.
 * `resolveExternalBase` provides the content of delta bases that a thin pack
 * leaves out; their type follows from the id.
 */
export async function readPack(
  pack: Uint8Array,
  opts?: ReadPackOptions,
): Promise<UnpackedObject[]> {
  const objects: UnpackedObject[] = [];
  await new PackReader(pack).read(
    ({ entry, type, content, id }) => {
      objects[entry] = { type, content: content.slice(), sha: bytesToHex(id) };
    },
    {
      externalBase: async (id) => {
        const content = await opts?.resolveExternalBase?.(id);
        if (!content) return null;
        for (const type of ALL_TYPES) {
          if ((await hashObject(type, content)) === id) {
            return { type, content };
          }
        }
        throw new Error(`pack: external base content does not match sha ${id}`);
      },
    },
  );
  return objects;
}

/** Decode a raw git object's `"<type> <size>\0"` header (test/debug helper). */
export function peekObjectType(raw: Uint8Array): string {
  const space = raw.indexOf(0x20);
  const nul = raw.indexOf(0x00);
  if (space === -1 || nul === -1 || space > nul) {
    throw new Error("object: malformed header");
  }
  return TEXT_DECODER.decode(raw.subarray(0, space));
}
