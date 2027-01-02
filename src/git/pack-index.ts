/**
 * The index of one repository's packs: where each object is stored, and which
 * objects it refers to.
 *
 * One bucket object (`packs/index`) holds it for the whole repository, so a
 * request needs one read to find anything, however many packs there are. The
 * references make reachability a walk over numbers in memory: a push, a clone
 * or a fetch does not have to read commits and trees to learn what they name.
 *
 * Objects are numbered in the order they were first seen. A number may also
 * stand for an object that something refers to but no pack holds; it can still
 * exist as a loose object. Nothing here says that an object is complete: an
 * interrupted push may have added it. Only the refs document decides that.
 *
 * File layout, in 32-bit little-endian words unless noted:
 *   magic, version, object count, reference words, metadata bytes, 0, 0, 0
 *   ids (5 words each, most significant byte first), offsets, lengths, sizes,
 *   delta bases, reference starts, references,
 *   pack numbers (16 bits), types (8 bits), delta depths (8 bits),
 *   metadata (JSON: pack names), SHA-1 of everything before it.
 * The packs carry object ids for every delta base, so they can be indexed again
 * without this file.
 */

import type { GitObjectType } from "./git-objects.ts";
import {
  annotatedTagTarget,
  assertCanonicalTree,
  decodeCommit,
  decodeStoredTree,
  decodeTree,
  scanCanonicalTree,
} from "./object.ts";
import { GitResourceLimitError, MAX_INDEXED_OBJECTS } from "./limits.ts";
import { numberToGitType, gitTypeToNumber, PACK_OBJ } from "./pack-common.ts";
import { bytesToHex, hexToBytes, sha1 } from "./sha1.ts";

const MAGIC = 0x58494754; // "TGIX"
const VERSION = 1;
const HEADER_WORDS = 8;
const CHECKSUM_BYTES = 20;

const NONE = 0xffffffff;
const ORDINAL = 0x3fffffff;
/** A tree entry that must name another tree. */
const DIRECTORY = 0x40000000;
/**
 * The next word is a start: repeat that many references of the delta base. In the
 * length of a list: the list has such words.
 */
const COPY = 0x80000000;
const MIN_COPY = 3;
const RESYNC = 32;

const MALFORMED = 0x80;
const TYPE = 0x7f;

/** Values of the pack number that are not a pack. */
const ABSENT = 0xffff;
/** Found as a loose object; its content is not held in memory. */
const LOOSE = 0xfffe;
/** Held in memory by this request, not written yet. */
const HELD = 0xfffd;
const MAX_PACKS = 0xfff0;

export interface IndexedPack {
  readonly name: string;
  readonly bytes: number;
}

export interface RetiredPack {
  readonly name: string;
  /** When another pack took over its objects, in epoch milliseconds. */
  readonly at: number;
}

function grown<T extends Uint8Array | Uint16Array | Uint32Array>(
  array: T,
  length: number,
): T {
  const next = new (array.constructor as new (length: number) => T)(length);
  next.set(array);
  return next;
}

function wordAt(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] << 24) |
      (bytes[at + 1] << 16) |
      (bytes[at + 2] << 8) |
      bytes[at + 3]) >>> 0
  );
}

function isStoredTree(content: Uint8Array): boolean {
  try {
    decodeStoredTree(content);
    return true;
  } catch {
    return false;
  }
}

export class PackIndex {
  packs: IndexedPack[] = [];
  retired: RetiredPack[] = [];

  #count = 0;
  #ids: Uint32Array = new Uint32Array(0);
  #offsets: Uint32Array = new Uint32Array(0);
  #lengths: Uint32Array = new Uint32Array(0);
  #sizes: Uint32Array = new Uint32Array(0);
  #bases: Uint32Array = new Uint32Array(0);
  #starts: Uint32Array = new Uint32Array(0);
  #packNumbers: Uint16Array = new Uint16Array(0);
  #types: Uint8Array = new Uint8Array(0);
  #depths: Uint8Array = new Uint8Array(0);

  #references: Uint32Array = new Uint32Array(0);
  #referencesLength = 0;

  // Random odd factors: nobody can choose object ids that share a hash slot. A
  // Worker may not ask for random values before there is a request.
  readonly #factors = crypto.getRandomValues(new Uint32Array(5)).map((n) => n | 1);
  /** Open addressing over `ordinal + 1`; 0 is free. */
  #slots: Uint32Array = new Uint32Array(0);
  #shift = 32;

  constructor(capacity = 1024) {
    this.#resize(capacity);
  }

  get count(): number {
    return this.#count;
  }

  // --- Ids -----------------------------------------------------------------

  #resize(capacity: number): void {
    this.#ids = grown(this.#ids, capacity * 5);
    this.#offsets = grown(this.#offsets, capacity);
    this.#lengths = grown(this.#lengths, capacity);
    this.#sizes = grown(this.#sizes, capacity);
    this.#bases = grown(this.#bases, capacity);
    this.#starts = grown(this.#starts, capacity);
    this.#packNumbers = grown(this.#packNumbers, capacity);
    this.#types = grown(this.#types, capacity);
    this.#depths = grown(this.#depths, capacity);
    let bits = 4;
    while (2 ** bits < capacity * 2) bits += 1;
    this.#slots = new Uint32Array(2 ** bits);
    this.#shift = 32 - bits;
    const ids = this.#ids;
    for (let ordinal = 0, at = 0; ordinal < this.#count; ordinal++, at += 5) {
      const slot = this.#probe(
        ids[at], ids[at + 1], ids[at + 2], ids[at + 3], ids[at + 4],
      );
      this.#slots[slot] = ordinal + 1;
    }
  }

  /** The slot that holds this id, or the free slot where it belongs. */
  #probe(a: number, b: number, c: number, d: number, e: number): number {
    const slots = this.#slots;
    const ids = this.#ids;
    const factors = this.#factors;
    const mask = slots.length - 1;
    let slot =
      ((Math.imul(a, factors[0]) +
        Math.imul(b, factors[1]) +
        Math.imul(c, factors[2]) +
        Math.imul(d, factors[3]) +
        Math.imul(e, factors[4])) >>> 0) >>> this.#shift;
    for (;;) {
      const found = slots[slot];
      if (found === 0) return slot;
      const at = (found - 1) * 5;
      if (
        ids[at] === a && ids[at + 1] === b && ids[at + 2] === c &&
        ids[at + 3] === d && ids[at + 4] === e
      ) {
        return slot;
      }
      slot = (slot + 1) & mask;
    }
  }

  #internWords(
    a: number, b: number, c: number, d: number, e: number, type: number,
  ): number {
    let slot = this.#probe(a, b, c, d, e);
    const found = this.#slots[slot];
    if (found !== 0) return found - 1;
    const ordinal = this.#count;
    if (ordinal >= MAX_INDEXED_OBJECTS) {
      throw new GitResourceLimitError(
        `repository exceeds the ${MAX_INDEXED_OBJECTS}-object limit`,
      );
    }
    if (ordinal >= this.#types.length) {
      this.#resize(ordinal * 2);
      slot = this.#probe(a, b, c, d, e);
    }
    const at = ordinal * 5;
    this.#ids[at] = a;
    this.#ids[at + 1] = b;
    this.#ids[at + 2] = c;
    this.#ids[at + 3] = d;
    this.#ids[at + 4] = e;
    this.#bases[ordinal] = NONE;
    this.#starts[ordinal] = NONE;
    this.#packNumbers[ordinal] = ABSENT;
    this.#types[ordinal] = type;
    this.#count = ordinal + 1;
    this.#slots[slot] = ordinal + 1;
    return ordinal;
  }

  /** Number of a 20-byte id, adding it if new. `type` is what a referrer expects. */
  intern(bytes: Uint8Array, offset = 0, type = 0): number {
    return this.#internWords(
      wordAt(bytes, offset),
      wordAt(bytes, offset + 4),
      wordAt(bytes, offset + 8),
      wordAt(bytes, offset + 12),
      wordAt(bytes, offset + 16),
      type,
    );
  }

  internId(id: string, type = 0): number {
    return this.intern(hexToBytes(id), 0, type);
  }

  /** Number of an id, or -1 when the index has never seen it. */
  ordinal(id: string): number {
    const word = (i: number): number =>
      Number.parseInt(id.slice(i * 8, i * 8 + 8), 16);
    const slot = this.#probe(word(0), word(1), word(2), word(3), word(4));
    return this.#slots[slot] - 1;
  }

  id(ordinal: number): string {
    let id = "";
    for (let i = ordinal * 5; i < ordinal * 5 + 5; i++) {
      id += this.#ids[i].toString(16).padStart(8, "0");
    }
    return id;
  }

  idBytes(ordinal: number): Uint8Array {
    const bytes = new Uint8Array(20);
    for (let i = 0; i < 20; i++) {
      bytes[i] = this.#ids[ordinal * 5 + (i >> 2)] >>> (24 - (i & 3) * 8);
    }
    return bytes;
  }

  // --- Objects ---------------------------------------------------------------

  /** Held by a pack in the bucket. */
  isStored(ordinal: number): boolean {
    return this.#packNumbers[ordinal] < MAX_PACKS;
  }

  /** In a pack, loose, or held by this request. */
  isAvailable(ordinal: number): boolean {
    return ordinal >= 0 && this.#packNumbers[ordinal] !== ABSENT;
  }

  isHeld(ordinal: number): boolean {
    return this.#packNumbers[ordinal] === HELD;
  }

  /** Pack type number; for an absent object, the type its referrer expects. */
  typeNumber(ordinal: number): number {
    return this.#types[ordinal] & TYPE;
  }

  type(ordinal: number): GitObjectType {
    return numberToGitType(this.typeNumber(ordinal));
  }

  /** A commit, tag or tree that this service refuses to take in. */
  isMalformed(ordinal: number): boolean {
    return (this.#types[ordinal] & MALFORMED) !== 0;
  }

  /** Size of the object itself, not of what is stored. */
  objectSize(ordinal: number): number {
    return this.#sizes[ordinal];
  }

  pack(ordinal: number): number {
    return this.#packNumbers[ordinal];
  }

  offset(ordinal: number): number {
    return this.#offsets[ordinal];
  }

  length(ordinal: number): number {
    return this.#lengths[ordinal];
  }

  /** The object that the stored delta applies to, or -1. */
  base(ordinal: number): number {
    const base = this.#bases[ordinal];
    return base === NONE ? -1 : base;
  }

  depth(ordinal: number): number {
    return this.#depths[ordinal];
  }

  /**
   * Record an object whose content is at hand. With `base`, it will be stored as
   * a delta against that object. Returns why the object must not be taken in from
   * a client, or null. For a tree that is stricter than `isMalformed`: trees of
   * the repository may have the order that versions before v0.6.4 wrote.
   */
  describe(
    ordinal: number,
    type: GitObjectType,
    content: Uint8Array,
    base = -1,
  ): Error | null {
    let problem: Error | null = null;
    let malformed = false;
    let references: Uint32Array | null = null;
    if (type === "commit") {
      try {
        references = this.#commitReferences(content);
      } catch (error) {
        problem = error as Error;
        malformed = true;
      }
    } else if (type === "tree") {
      references = this.#canonicalTreeReferences(content);
      if (!references) {
        try {
          assertCanonicalTree(content);
        } catch (error) {
          problem = error as Error;
          malformed = !isStoredTree(content);
        }
        references = this.#treeReferences(content);
      }
    } else if (type === "tag") {
      const target = annotatedTagTarget(content);
      if (target) references = Uint32Array.of(this.internId(target));
      else {
        problem = new Error("annotated tag has an invalid target");
        malformed = true;
      }
    }
    this.#types[ordinal] = gitTypeToNumber(type) | (malformed ? MALFORMED : 0);
    this.#sizes[ordinal] = content.byteLength;
    this.#bases[ordinal] = base < 0 ? NONE : base;
    this.#depths[ordinal] = base < 0 ? 0 : Math.min(255, this.#depths[base] + 1);
    this.#packNumbers[ordinal] = HELD;
    this.#starts[ordinal] = NONE;
    if (references && references.length > 0) {
      this.#setReferences(ordinal, references, type === "tree" ? base : -1);
    }
    return problem;
  }

  /** Only the structure of this loose object is known; its bytes are not held. */
  releaseLoose(ordinal: number): void {
    this.#packNumbers[ordinal] = LOOSE;
  }

  addPack(pack: IndexedPack): number {
    if (this.packs.length >= MAX_PACKS) {
      throw new GitResourceLimitError("repository has too many packs");
    }
    return this.packs.push(pack) - 1;
  }

  place(ordinal: number, pack: number, offset: number, length: number): void {
    this.#packNumbers[ordinal] = pack;
    this.#offsets[ordinal] = offset;
    this.#lengths[ordinal] = length;
  }

  // --- References ------------------------------------------------------------

  #commitReferences(content: Uint8Array): Uint32Array {
    const commit = decodeCommit(content);
    const ids = [commit.tree, ...commit.parents];
    if (!ids.every((id) => /^[0-9a-f]{40}$/u.test(id))) {
      throw new Error("invalid commit object");
    }
    return Uint32Array.from(ids, (id, i) =>
      this.internId(id, i === 0 ? PACK_OBJ.TREE : PACK_OBJ.COMMIT),
    );
  }

  /** References of a tree that the fast scan accepts; null for any other. */
  #canonicalTreeReferences(content: Uint8Array): Uint32Array | null {
    // An entry takes at least 28 bytes: mode, space, name, NUL and id.
    const found = new Uint32Array(Math.ceil(content.length / 28));
    let length = 0;
    const canonical = scanCanonicalTree(content, (directory, bytes, offset) => {
      found[length++] = directory
        ? this.intern(bytes, offset, PACK_OBJ.TREE) | DIRECTORY
        : this.intern(bytes, offset, PACK_OBJ.BLOB);
    });
    return canonical ? found.subarray(0, length) : null;
  }

  #treeReferences(content: Uint8Array): Uint32Array {
    const found: number[] = [];
    for (const entry of decodeTree(content)) {
      if (entry.mode === "160000") continue;
      const id = hexToBytes(entry.sha);
      found.push(
        entry.mode === "040000"
          ? (this.intern(id, 0, PACK_OBJ.TREE) | DIRECTORY) >>> 0
          : this.intern(id, 0, PACK_OBJ.BLOB),
      );
    }
    return Uint32Array.from(found);
  }

  /**
   * Versions of a tree differ in few entries, so a tree stored as a delta keeps
   * its references the same way: runs of the base's list, and what is new.
   */
  #setReferences(ordinal: number, list: Uint32Array, base: number): void {
    let words = list;
    if (base >= 0 && list.length > MIN_COPY) {
      const from: number[] = [];
      this.#visit(base, 0, NONE, (target, directory) => {
        from.push(directory ? (target | DIRECTORY) >>> 0 : target);
      });
      const packed: number[] = [];
      let i = 0;
      let j = 0;
      // Long lists of short runs would be slow to read back.
      const limit = list.length / 2;
      while (i < list.length && packed.length < limit) {
        let run = 0;
        while (i + run < list.length && list[i + run] === from[j + run]) run += 1;
        if (run >= MIN_COPY) packed.push((COPY | run) >>> 0, j);
        else for (let k = 0; k < run; k++) packed.push(list[i + k]);
        i += run;
        j += run;
        if (i >= list.length) break;
        // Find where the lists agree again: after entries that the base had, that
        // are new here, or that changed.
        let gone = 0;
        let added = 1;
        let changed = 1;
        for (let k = 1; k <= RESYNC; k++) {
          if (list[i] === from[j + k]) {
            gone = k;
            added = 0;
            changed = 0;
            break;
          }
          if (i + k >= list.length) continue;
          if (list[i + k] === from[j]) {
            added = k;
            changed = 0;
            break;
          }
          if (list[i + k] === from[j + k]) {
            added = k;
            changed = k;
            break;
          }
        }
        for (let k = 0; k < added; k++) packed.push(list[i + k]);
        i += added;
        j += gone + changed;
      }
      if (i >= list.length && packed.length < limit) {
        words = Uint32Array.from(packed);
      }
    }
    const start = this.#referencesLength;
    const end = start + 1 + words.length;
    if (end > this.#references.length) {
      this.#references = grown(this.#references, Math.max(1024, end * 2));
    }
    this.#references[start] =
      words === list ? words.length : (COPY | words.length) >>> 0;
    this.#references.set(words, start + 1);
    this.#referencesLength = end;
    this.#starts[ordinal] = start;
  }

  #visit(
    ordinal: number,
    from: number,
    to: number,
    visit: (target: number, directory: boolean) => void,
    skip?: (base: number) => boolean,
  ): void {
    const start = this.#starts[ordinal];
    if (start === NONE) return;
    const words = this.#references;
    const first = start + 1;
    if (words[start] < COPY) {
      const last = first + Math.min(to, words[start]);
      for (let at = first + from; at < last; at++) {
        visit(words[at] & ORDINAL, words[at] >= DIRECTORY);
      }
      return;
    }
    const end = first + (words[start] - COPY);
    let position = 0;
    for (let at = first; at < end && position < to; at++) {
      const word = words[at];
      if (word < COPY) {
        if (position >= from) visit(word & ORDINAL, word >= DIRECTORY);
        position += 1;
        continue;
      }
      const run = word - COPY;
      at += 1;
      const base = this.#bases[ordinal];
      const low = Math.max(from, position);
      const high = Math.min(to, position + run);
      if (low < high && !skip?.(base)) {
        const shift = words[at] - position;
        this.#visit(base, low + shift, high + shift, visit, skip);
      }
      position += run;
    }
  }

  /**
   * Every object that `ordinal` refers to, in order: a commit's tree and then its
   * parents, a tree's entries without submodules, a tag's target. `skip` may
   * leave out runs that are the same as in a base already visited.
   */
  forEachReference(
    ordinal: number,
    visit: (target: number, directory: boolean) => void,
    skip?: (base: number) => boolean,
  ): void {
    this.#visit(ordinal, 0, NONE, visit, skip);
  }

  parents(commit: number): number[] {
    const references: number[] = [];
    this.forEachReference(commit, (target) => references.push(target));
    return references.slice(1);
  }

  // --- Combining and storing ---------------------------------------------------

  #translate(source: PackIndex, ordinal: number): number {
    const at = ordinal * 5;
    const ids = source.#ids;
    return this.#internWords(
      ids[at], ids[at + 1], ids[at + 2], ids[at + 3], ids[at + 4],
      source.#types[ordinal] & TYPE,
    );
  }

  /**
   * Take over what `source` knows about one object, without a place in a pack.
   * Returns its number here. With `delta`, the base must be available here.
   */
  copyFrom(source: PackIndex, ordinal: number, delta: boolean): number {
    const target = this.#translate(source, ordinal);
    const base = delta ? source.base(ordinal) : -1;
    this.#types[target] = source.#types[ordinal];
    this.#sizes[target] = source.#sizes[ordinal];
    this.#packNumbers[target] = HELD;
    this.#bases[target] = base < 0 ? NONE : this.#translate(source, base);
    this.#depths[target] =
      base < 0 ? 0 : Math.min(255, this.#depths[this.#bases[target]] + 1);
    this.#starts[target] = NONE;
    const references: number[] = [];
    source.forEachReference(ordinal, (child, directory) => {
      const mine = this.#translate(source, child);
      references.push(directory ? (mine | DIRECTORY) >>> 0 : mine);
    });
    if (references.length > 0) {
      const tree = source.typeNumber(ordinal) === PACK_OBJ.TREE;
      this.#setReferences(
        target,
        Uint32Array.from(references),
        tree && base >= 0 ? this.#bases[target] : -1,
      );
    }
    return target;
  }

  /**
   * Add the packs `numbers` of `source`, which this index does not have yet.
   * Returns their numbers here.
   */
  adopt(source: PackIndex, numbers: ReadonlySet<number>): Set<number> {
    const added = new Map<number, number>();
    for (const number of numbers) {
      added.set(number, this.addPack(source.packs[number]));
    }
    const visit = (ordinal: number): void => {
      // Bases first: a delta's depth and references build on them.
      const pending: number[] = [];
      for (
        let next = ordinal;
        next >= 0 && numbers.has(source.pack(next)) &&
        !this.isStored(this.#translate(source, next));
        next = source.base(next)
      ) pending.push(next);
      while (pending.length > 0) {
        const next = pending.pop() as number;
        const target = this.copyFrom(source, next, true);
        this.place(
          target,
          added.get(source.pack(next)) as number,
          source.offset(next),
          source.length(next),
        );
      }
    };
    for (let ordinal = 0; ordinal < source.count; ordinal++) visit(ordinal);
    return new Set(added.values());
  }

  /** Numbers of the objects in each pack, ordered by their place in it. */
  objectsByPack(include: (ordinal: number) => boolean): Map<number, number[]> {
    const result = new Map<number, number[]>();
    for (let ordinal = 0; ordinal < this.#count; ordinal++) {
      if (!this.isStored(ordinal) || !include(ordinal)) continue;
      const number = this.#packNumbers[ordinal];
      const list = result.get(number);
      if (list) list.push(ordinal);
      else result.set(number, [ordinal]);
    }
    for (const list of result.values()) {
      list.sort((a, b) => this.#offsets[a] - this.#offsets[b]);
    }
    return new Map([...result].sort(([a], [b]) => a - b));
  }

  async serialize(): Promise<Uint8Array> {
    const count = this.#count;
    // Leave out packs that no longer hold anything.
    const numbers = new Uint16Array(this.packs.length).fill(ABSENT);
    const packs: IndexedPack[] = [];
    for (let ordinal = 0; ordinal < count; ordinal++) {
      const number = this.#packNumbers[ordinal];
      if (number === HELD) throw new Error("pack index has unwritten objects");
      if (number >= MAX_PACKS || numbers[number] !== ABSENT) continue;
      numbers[number] = packs.push(this.packs[number]) - 1;
    }
    const metadata = new TextEncoder().encode(
      JSON.stringify({ packs, retired: this.retired }),
    );
    const words = HEADER_WORDS + count * 10 + this.#referencesLength;
    const size = words * 4 + count * 4 + metadata.length + CHECKSUM_BYTES;
    const file = new Uint8Array(size);
    const wide = new Uint32Array(file.buffer, 0, words);
    wide.set([MAGIC, VERSION, count, this.#referencesLength, metadata.length]);
    let at = HEADER_WORDS;
    wide.set(this.#ids.subarray(0, count * 5), at);
    at += count * 5;
    for (const column of [
      this.#offsets, this.#lengths, this.#sizes, this.#bases, this.#starts,
    ]) {
      wide.set(column.subarray(0, count), at);
      at += count;
    }
    wide.set(this.#references.subarray(0, this.#referencesLength), at);
    const narrow = new Uint16Array(file.buffer, words * 4, count);
    for (let ordinal = 0; ordinal < count; ordinal++) {
      const number = this.#packNumbers[ordinal];
      narrow[ordinal] = number >= MAX_PACKS ? ABSENT : numbers[number];
    }
    let byte = words * 4 + count * 2;
    file.set(this.#types.subarray(0, count), byte);
    file.set(this.#depths.subarray(0, count), (byte += count));
    file.set(metadata, (byte += count));
    const checksum = await sha1(file.subarray(0, size - CHECKSUM_BYTES));
    file.set(hexToBytes(checksum), size - CHECKSUM_BYTES);
    return file;
  }

  static async parse(file: Uint8Array): Promise<PackIndex> {
    const body = file.byteLength - CHECKSUM_BYTES;
    if (body < HEADER_WORDS * 4) throw new Error("pack index is truncated");
    if (file.byteOffset % 4 !== 0) file = file.slice();
    const header = new Uint32Array(file.buffer, file.byteOffset, HEADER_WORDS);
    const [magic, version, count, references, metadataLength] = header;
    if (magic !== MAGIC) throw new Error("not a pack index");
    if (version !== VERSION) {
      throw new Error(
        `pack index version ${version} needs a newer version of this service`,
      );
    }
    const words = HEADER_WORDS + count * 10 + references;
    if (
      words * 4 + count * 4 + metadataLength !== body ||
      (await sha1(file.subarray(0, body))) !==
        bytesToHex(file.subarray(body))
    ) {
      throw new Error("pack index is damaged");
    }

    const index = new PackIndex(0);
    index.#count = count;
    const wide = new Uint32Array(file.buffer, file.byteOffset, words);
    let at = HEADER_WORDS + count * 5;
    const column = () => wide.subarray(at, (at += count));
    index.#ids = wide.subarray(HEADER_WORDS, at);
    index.#offsets = column();
    index.#lengths = column();
    index.#sizes = column();
    index.#bases = column();
    index.#starts = column();
    index.#references = wide.slice(at, at + references);
    index.#referencesLength = references;
    let byte = file.byteOffset + words * 4;
    index.#packNumbers = new Uint16Array(file.buffer, byte, count);
    index.#types = new Uint8Array(file.buffer, (byte += count * 2), count);
    index.#depths = new Uint8Array(file.buffer, (byte += count), count);
    const metadata = JSON.parse(
      new TextDecoder().decode(
        new Uint8Array(file.buffer, byte + count, metadataLength),
      ),
    ) as { packs: IndexedPack[]; retired: RetiredPack[] };
    index.packs = metadata.packs;
    index.retired = metadata.retired;
    // Copies the columns out of the file, with room for a small push.
    index.#resize(count + Math.max(1024, count >> 3));
    return index;
  }
}
