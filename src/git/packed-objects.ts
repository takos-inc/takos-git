/**
 * Reads one repository's packs from the bucket, and replaces its pack index.
 *
 *   packs/index       every pack and every object in them (`pack-index.ts`)
 *   packs/<name>.pack a Git pack. Never changed once written.
 *
 * ## What is committed when
 *
 * The refs document is the commit point of a push, as it always was. A push
 * writes its packs, then adds them to the index, then moves the refs, each step
 * only after the one before. What an interrupted push leaves is a pack that
 * nothing names, or objects that no ref reaches; neither counts as complete.
 * Readers take the refs first and the index after that, so the index they see has
 * everything the refs need.
 *
 * The index is replaced with a compare-and-swap on its ETag, once in a push.
 * Objects are only ever added to it, so a push that loses the race adds its packs
 * to the newer index and tries again. Merging small packs moves objects to
 * another pack; the old one stays in the bucket for a day, for readers that hold
 * the older index.
 *
 * All of this is plain whole-object get, put, delete and list: no lane has to
 * offer ranged reads.
 */

import type { GitObjectType } from "./git-objects.ts";
import { isValidSha } from "./git-objects.ts";
import { ByteCache, eachWithLimit } from "./byte-cache.ts";
import { inflateZlibAt } from "./inflate-raw.ts";
import { PACK_CACHE_BYTES } from "./limits.ts";
import { PACK_OBJ } from "./pack-common.ts";
import { PackIndex } from "./pack-index.ts";
import { applyDelta, readObjectHeader } from "./pack-reader.ts";
import type { ObjectStoreBinding } from "./types.ts";
import { GitObjectTooLargeError, inflate } from "./zlib.ts";

export const PACK_PREFIX = "packs/";
const INDEX_KEY = `${PACK_PREFIX}index`;
const PACK_SUFFIX = ".pack";
const MAX_INDEX_ATTEMPTS = 10;
const MAX_INDEX_FAILURES = 3;
const PARALLEL_LOOKUPS = 16;
const CONTENT_CACHE_BYTES = 4 * 1024 * 1024;
/** From here on the runtime's own zlib is faster than the one in this service. */
const NATIVE_INFLATE_BYTES = 64 * 1024;

export function packKey(name: string): string {
  return `${PACK_PREFIX}${name}${PACK_SUFFIX}`;
}

export function packNameFromKey(key: string): string | null {
  return key.startsWith(PACK_PREFIX) && key.endsWith(PACK_SUFFIX)
    ? key.slice(PACK_PREFIX.length, -PACK_SUFFIX.length)
    : null;
}

/** Wait a little before a lost write is tried again, each writer differently. */
export function pause(attempt: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.random() * Math.min(1000, 100 * 2 ** attempt));
  });
}

interface LoadedIndex {
  readonly index: PackIndex;
  readonly etag: string | null;
}

export interface PackedObject {
  readonly index: PackIndex;
  readonly ordinal: number;
}

export class PackedObjects {
  #loaded: Promise<LoadedIndex> | undefined;
  #refreshed = false;
  readonly #packs = new ByteCache<string, Promise<Uint8Array>>(PACK_CACHE_BYTES);
  readonly #contents = new ByteCache<string, Uint8Array>(CONTENT_CACHE_BYTES);

  constructor(private readonly bucket: ObjectStoreBinding) {}

  // --- Index -------------------------------------------------------------------

  async #read(): Promise<LoadedIndex> {
    const object = await this.bucket.get(INDEX_KEY);
    if (!object) return { index: new PackIndex(), etag: null };
    const file = new Uint8Array(await object.arrayBuffer());
    return { index: await PackIndex.parse(file), etag: object.etag };
  }

  async #load(): Promise<LoadedIndex> {
    const loading = (this.#loaded ??= this.#read());
    try {
      return await loading;
    } catch (error) {
      if (this.#loaded === loading) this.#loaded = undefined;
      throw error;
    }
  }

  /** The repository's index; empty when nothing was ever packed. */
  async index(): Promise<PackIndex> {
    return (await this.#load()).index;
  }

  /** Read the index again. */
  async reload(): Promise<PackIndex> {
    this.#loaded = undefined;
    return this.index();
  }

  /**
   * For a repository without refs. A push that was under way while a repository
   * of this name was deleted can have written an index of packs that are gone.
   * Nothing depends on such an index, so the next write replaces it.
   */
  async forgetLostPacks(): Promise<void> {
    const { index, etag } = await this.#load();
    let isLost = false;
    await eachWithLimit(index.packs, PARALLEL_LOOKUPS, async ({ name }) => {
      if (!(await this.bucket.head(packKey(name)))) isLost = true;
    });
    if (isLost) this.#loaded = Promise.resolve({ index: new PackIndex(), etag });
  }

  /**
   * Write the index with the packs `added` to it. When another writer was
   * faster, its index is taken and the same packs are added to that. Objects
   * that only changed their pack then stay where they were.
   */
  async save(added: ReadonlySet<number>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const { index, etag } = await this.#load();
      try {
        if (await this.#write(index, etag)) return;
        if (attempt === MAX_INDEX_ATTEMPTS) {
          throw new Error("concurrent pack index update");
        }
      } catch (error) {
        // Buckets refuse writes that follow each other too fast. It may also have
        // been written after all; then the next round finds nothing to add.
        if (attempt >= MAX_INDEX_FAILURES) throw error;
      }
      await pause(attempt);
      const latest = await this.reload();
      added = latest.adopt(index, added);
    }
  }

  async #write(index: PackIndex, etag: string | null): Promise<boolean> {
    const written = await this.bucket.put(INDEX_KEY, await index.serialize(), {
      onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
    });
    if (!written) return false;
    this.#loaded = Promise.resolve({ index, etag: written.etag });
    return true;
  }

  // --- Objects by id -------------------------------------------------------------

  /** A packed object by its id, or null. */
  async find(id: string): Promise<PackedObject | null> {
    if (!isValidSha(id)) return null;
    const index = await this.index();
    const ordinal = index.ordinal(id);
    return index.isStored(ordinal) ? { index, ordinal } : null;
  }

  /**
   * Look once more after an object was found nowhere: a push may have added it
   * since this request read the index.
   */
  async findAgain(id: string): Promise<PackedObject | null> {
    if (this.#refreshed || !isValidSha(id)) return null;
    this.#refreshed = true;
    await this.reload();
    return this.find(id);
  }

  async read(
    { index, ordinal }: PackedObject,
    maxBytes: number,
  ): Promise<{ type: GitObjectType; content: Uint8Array }> {
    if (index.objectSize(ordinal) > maxBytes) {
      throw new GitObjectTooLargeError(maxBytes);
    }
    return {
      type: index.type(ordinal),
      content: await this.content(index, ordinal),
    };
  }

  /** Parents of a packed commit, without reading it. Null for anything else. */
  async parents(id: string): Promise<string[] | null> {
    const found = await this.find(id);
    if (!found) return null;
    const { index, ordinal } = found;
    if (
      index.isMalformed(ordinal) ||
      index.typeNumber(ordinal) !== PACK_OBJ.COMMIT
    ) {
      return null;
    }
    return index.parents(ordinal).map((parent) => index.id(parent));
  }

  // --- Objects by number -----------------------------------------------------------
  // A number belongs to one index, so these take the index along.

  /** Bytes of a stored pack, by its number. */
  async pack(index: PackIndex, number: number): Promise<Uint8Array> {
    const { name, bytes } = index.packs[number];
    const cached = this.#packs.get(name);
    if (cached) return cached;
    const loading = (async () => {
      const object = await this.bucket.get(packKey(name));
      if (!object) throw new Error(`stored pack is missing: ${name}`);
      const pack = new Uint8Array(await object.arrayBuffer());
      if (pack.byteLength !== bytes) {
        throw new Error(`stored pack is damaged: ${name}`);
      }
      return pack;
    })();
    this.#packs.set(name, loading, bytes);
    try {
      return await loading;
    } catch (error) {
      this.#packs.delete(name);
      throw error;
    }
  }

  /** Load the packs of these objects side by side, if they fit in memory. */
  async preload(index: PackIndex, ordinals: Iterable<number>): Promise<void> {
    const numbers = new Set<number>();
    for (const ordinal of ordinals) {
      if (index.isStored(ordinal)) numbers.add(index.pack(ordinal));
    }
    let bytes = 0;
    for (const number of numbers) bytes += index.packs[number].bytes;
    if (numbers.size < 2 || bytes > PACK_CACHE_BYTES) return;
    await Promise.all([...numbers].map((number) => this.pack(index, number)));
  }

  /** The pack entry of a stored object, exactly as it is in the pack. */
  async entry(index: PackIndex, ordinal: number): Promise<Uint8Array> {
    const pack = await this.pack(index, index.pack(ordinal));
    const offset = index.offset(ordinal);
    return pack.subarray(offset, offset + index.length(ordinal));
  }

  async content(index: PackIndex, ordinal: number): Promise<Uint8Array> {
    const chain: number[] = [];
    let content: Uint8Array | undefined;
    for (let next = ordinal; next >= 0; next = index.base(next)) {
      content = this.#contents.get(index.id(next));
      if (content) break;
      chain.push(next);
    }
    await this.preload(index, chain);
    while (chain.length > 0) {
      const payload = await this.#payload(index, chain.pop() as number);
      content = content ? applyDelta(content, payload) : payload;
    }
    if (!content) throw new Error("no such packed object");
    this.#contents.set(index.id(ordinal), content, content.byteLength);
    return content;
  }

  async #payload(index: PackIndex, ordinal: number): Promise<Uint8Array> {
    const entry = await this.entry(index, ordinal);
    const { typeNum, size, next } = readObjectHeader(entry, 0);
    const start = typeNum === PACK_OBJ.REF_DELTA ? next + 20 : next;
    return size < NATIVE_INFLATE_BYTES
      ? inflateZlibAt(entry, start, size).output
      : inflate(entry.subarray(start), size);
  }
}

/** A view of the bucket limited to one repository. */
export interface RepositoryObjectStore extends ObjectStoreBinding {
  readonly packs: PackedObjects;
}

/** The packs behind a store, or undefined for a plain set of loose objects. */
export function packsOf(store: ObjectStoreBinding): PackedObjects | undefined {
  return (store as Partial<RepositoryObjectStore>).packs;
}
