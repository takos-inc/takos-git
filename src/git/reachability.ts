/**
 * What the objects of a repository reach: the one walk behind pushes, clones,
 * fetches and forks.
 *
 * The pack index already knows what every packed object refers to, so the walk
 * reads nothing for those. Loose objects are read on the way: those that the
 * service made itself since the last push, and history from versions that had no
 * packs. The next push puts them into packs.
 *
 * The walk is iterative and has one budget for the number of objects, so no
 * repository can make it recurse or run without an end.
 */

import { eachWithLimit } from "./byte-cache.ts";
import {
  GitResourceLimitError,
  LOOSE_CACHE_BYTES,
  MAX_GIT_COMPRESSED_OBJECT_BYTES,
  MAX_REACHABLE_OBJECTS,
  MAX_TAG_PEEL_DEPTH,
  MAX_TREE_DEPTH,
} from "./limits.ts";
import { decodeObject, ObjectHasher } from "./object.ts";
import { getObjectKey, inflate, readLooseBody } from "./object-store.ts";
import { encodePackEntry } from "./pack.ts";
import { PACK_OBJ } from "./pack-common.ts";
import { PackIndex } from "./pack-index.ts";
import { packsOf } from "./packed-objects.ts";
import { bytesToHex } from "./sha1.ts";
import type { ObjectStoreBinding } from "./types.ts";

/** A bucket runs 16 calls of one request side by side. */
const PARALLEL_READS = 16;
/** A loose object over this size is read by itself. */
const LARGE_OBJECT_BYTES = 1024 * 1024;
/**
 * A history of loose commits takes one round of reads for each. After this many
 * rounds everything that is loose is read at once.
 */
const MAX_ROUNDS = 4;
const LOOSE_PREFIX = "objects/";

/** A set of object numbers. */
export class Marks {
  #marks = new Uint8Array(4096);

  has(ordinal: number): boolean {
    return this.#marks[ordinal] === 1;
  }

  add(ordinal: number): void {
    if (ordinal >= this.#marks.length) {
      const next = new Uint8Array((ordinal + 1) * 2);
      next.set(this.#marks);
      this.#marks = next;
    }
    this.#marks[ordinal] = 1;
  }
}

export interface WalkOptions {
  /** For a commit, tree or tag that exists nowhere. Throws unless given. */
  readonly onMissing?: (ordinal: number) => void;
  /** History that is already published is not judged again. */
  readonly limitDepth?: boolean;
  /** May only tighten the engine-wide object cap. */
  readonly maxObjects?: number;
}

export class ObjectGraph {
  /** Why loose objects read by this walk must not be taken in, by number. */
  readonly problems = new Map<number, Error>();
  /** Pack entries of loose objects already read. */
  readonly #entries = new Map<number, Uint8Array>();
  /** Loose objects as stored, read before anything asked for them. */
  readonly #prefetched = new Map<string, Uint8Array>();
  readonly #hasher = new ObjectHasher();
  #heldBytes = 0;
  #rounds = 0;

  constructor(
    readonly store: ObjectStoreBinding,
    readonly index: PackIndex,
  ) {}

  static async open(store: ObjectStoreBinding): Promise<ObjectGraph> {
    const index = await packsOf(store)?.index();
    return new ObjectGraph(store, index ?? new PackIndex());
  }

  /**
   * Everything that `roots` reach and that `seen` does not have yet, in no
   * particular order. Adds it to `seen`. Files that are in no pack are included
   * without looking for them.
   */
  async walk(
    roots: Iterable<number>,
    seen: Marks,
    options: WalkOptions = {},
  ): Promise<number[]> {
    const { index } = this;
    const { limitDepth = true } = options;
    const maxObjects = Math.min(
      MAX_REACHABLE_OBJECTS,
      Math.max(0, Math.floor(options.maxObjects ?? MAX_REACHABLE_OBJECTS)),
    );
    const found: number[] = [];
    // Pairs of number and depth: trees count up from 0, tags down from 0.
    const pending: number[] = [];
    for (const root of roots) pending.push(root, 0);
    const isSeen = (ordinal: number): boolean => seen.has(ordinal);

    for (;;) {
      const absent = new Map<number, number>();
      while (pending.length > 0) {
        const depth = pending.pop() as number;
        const ordinal = pending.pop() as number;
        if (seen.has(ordinal)) continue;
        const type = index.typeNumber(ordinal);
        if (!index.isAvailable(ordinal) && type !== PACK_OBJ.BLOB) {
          if (!absent.has(ordinal)) absent.set(ordinal, depth);
          continue;
        }
        if (found.length >= maxObjects) {
          throw new GitResourceLimitError(
            `reachability exceeds the ${maxObjects}-object limit`,
          );
        }
        seen.add(ordinal);
        found.push(ordinal);
        if (type === PACK_OBJ.BLOB) continue;

        const level = type === PACK_OBJ.TREE ? Math.max(0, depth) : 0;
        const tags = type === PACK_OBJ.TAG ? -depth : 0;
        if (limitDepth && level > MAX_TREE_DEPTH) {
          throw new GitResourceLimitError(
            `tree depth exceeds the ${MAX_TREE_DEPTH}-level limit`,
          );
        }
        if (limitDepth && tags >= MAX_TAG_PEEL_DEPTH) {
          throw new GitResourceLimitError(
            `tag chain exceeds the ${MAX_TAG_PEEL_DEPTH}-object depth limit`,
          );
        }
        const below = type === PACK_OBJ.TAG ? -(tags + 1) : 0;
        index.forEachReference(
          ordinal,
          (target, directory) => {
            if (!seen.has(target)) pending.push(target, directory ? level + 1 : below);
          },
          isSeen,
        );
      }
      if (absent.size === 0) return found;

      await this.load([...absent.keys()]);
      for (const [ordinal, depth] of absent) {
        if (index.isAvailable(ordinal)) pending.push(ordinal, depth);
        else if (options.onMissing) options.onMissing(ordinal);
        else throw this.missing(ordinal);
      }
    }
  }

  missing(ordinal: number): Error {
    return new Error(`reachable object is missing: ${this.index.id(ordinal)}`);
  }

  // --- Loose objects -------------------------------------------------------------

  /** Whether more loose objects can be held. */
  get hasRoom(): boolean {
    return this.#heldBytes < LOOSE_CACHE_BYTES;
  }

  /** Read loose objects. Those that exist are available in the index afterwards. */
  async load(ordinals: readonly number[]): Promise<void> {
    this.#rounds += 1;
    if (this.#rounds === MAX_ROUNDS) await this.#prefetch();
    for await (const [ordinal, body] of this.#read(ordinals)) {
      if (!body) continue;
      const entry = await this.#describe(ordinal, body);
      if (this.hasRoom) {
        this.#entries.set(ordinal, entry);
        this.#heldBytes += entry.byteLength;
      } else {
        this.index.releaseLoose(ordinal);
      }
    }
  }

  /** Numbers of the loose objects held, for a push that packs them. */
  held(): number[] {
    return [...this.#entries.keys()];
  }

  /**
   * Loose objects as pack entries, in the order given; null for one that does not
   * exist. What is not held is read again or for the first time.
   */
  async *entries(
    ordinals: readonly number[],
  ): AsyncGenerator<readonly [number, Uint8Array | null]> {
    for (let start = 0; start < ordinals.length; start += PARALLEL_READS) {
      const window = ordinals.slice(start, start + PARALLEL_READS);
      const bodies = this.#read(window.filter((n) => !this.#entries.has(n)));
      for (const ordinal of window) {
        const held = this.#entries.get(ordinal);
        if (held) {
          yield [ordinal, held];
          continue;
        }
        const { value } = await bodies.next();
        const body = value?.[1];
        yield [ordinal, body ? await this.#describe(ordinal, body) : null];
      }
    }
  }

  async #describe(ordinal: number, body: Uint8Array): Promise<Uint8Array> {
    const { type, content } = decodeObject(await inflate(body));
    const id = this.index.id(ordinal);
    if (bytesToHex(await this.#hasher.id(type, content)) !== id) {
      throw new Error(`stored object is damaged: ${id}`);
    }
    const problem = this.index.describe(ordinal, type, content);
    if (problem) this.problems.set(ordinal, problem);
    return encodePackEntry(type, content);
  }

  async *#read(
    ordinals: readonly number[],
  ): AsyncGenerator<readonly [number, Uint8Array | null]> {
    for (let start = 0; start < ordinals.length; start += PARALLEL_READS) {
      const window = ordinals.slice(start, start + PARALLEL_READS);
      const bodies = await Promise.all(
        window.map((n) => this.#body(this.index.id(n), LARGE_OBJECT_BYTES)),
      );
      for (const [i, ordinal] of window.entries()) {
        const body = bodies[i];
        bodies[i] = null;
        yield [
          ordinal,
          body === undefined
            ? ((await this.#body(this.index.id(ordinal))) ?? null)
            : body,
        ];
      }
    }
  }

  /** A loose object as stored: null if missing, undefined if over `maxBytes`. */
  async #body(
    id: string,
    maxBytes = MAX_GIT_COMPRESSED_OBJECT_BYTES,
  ): Promise<Uint8Array | null | undefined> {
    const prefetched = this.#prefetched.get(id);
    if (prefetched) {
      this.#prefetched.delete(id);
      this.#heldBytes -= prefetched.byteLength;
      return prefetched;
    }
    const object = await this.store.get(getObjectKey(id));
    if (!object) return null;
    if (object.size !== undefined && object.size > maxBytes) {
      await object.body?.cancel();
      if (maxBytes < MAX_GIT_COMPRESSED_OBJECT_BYTES) return undefined;
    }
    return readLooseBody(object);
  }

  async #prefetch(): Promise<void> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.store.list({
        prefix: LOOSE_PREFIX,
        limit: 1000,
        ...(cursor ? { cursor } : {}),
      });
      for (const { key } of page.objects) {
        const id = key.slice(LOOSE_PREFIX.length).replace("/", "");
        if (!/^[0-9a-f]{40}$/u.test(id)) continue;
        const ordinal = this.index.ordinal(id);
        if (ordinal < 0 || !this.index.isAvailable(ordinal)) ids.push(id);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor && ids.length < MAX_REACHABLE_OBJECTS);

    await eachWithLimit(ids, PARALLEL_READS, async (id) => {
      if (!this.hasRoom || this.#prefetched.has(id)) return;
      const body = await this.#body(id, LARGE_OBJECT_BYTES);
      if (!body) return;
      this.#prefetched.set(id, body);
      this.#heldBytes += body.byteLength;
    });
  }
}

/** The ids of everything that `wants` reach without going through `haves`. */
export async function collectReachableObjects(
  bucket: ObjectStoreBinding,
  wants: readonly string[],
  haves: ReadonlySet<string>,
  limits: Pick<WalkOptions, "maxObjects"> = {},
): Promise<string[]> {
  const graph = await ObjectGraph.open(bucket);
  const { index } = graph;
  const seen = new Marks();
  for (const have of haves) seen.add(index.internId(have));
  const roots = wants.map((want) => index.internId(want));
  const found = await graph.walk(roots, seen, limits);
  const files = found.filter((ordinal) => !index.isAvailable(ordinal));
  await graph.load(files);
  for (const ordinal of files) {
    if (!index.isAvailable(ordinal)) throw graph.missing(ordinal);
  }
  return found.map((ordinal) => index.id(ordinal));
}
