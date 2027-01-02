/** Writes packs, and merges small ones into larger ones. */

import { eachWithLimit } from "./byte-cache.ts";
import { STORED_PACK_BYTES } from "./limits.ts";
import { assemblePack, PACK_HEADER_BYTES } from "./pack.ts";
import type { PackIndex } from "./pack-index.ts";
import {
  PACK_PREFIX,
  packKey,
  packNameFromKey,
  type RepositoryObjectStore,
} from "./packed-objects.ts";

const PARALLEL_UPLOADS = 3;
const PARALLEL_READS = 8;
/** With this many packs under half the usual size, the next push merges them. */
const MAX_SMALL_PACKS = 7;
/** Packs merged at one time are all in memory. */
const MERGE_BYTES = 4 * STORED_PACK_BYTES;
/** Nothing that a request could still be using is deleted. */
const RETENTION_MS = 24 * 60 * 60 * 1000;

/** Splits entries into packs of the usual size and gives each object its place. */
export class PackWriter {
  /** Numbers of the packs written, in the index given. */
  readonly added = new Set<number>();
  #entries: Uint8Array[] = [];
  #ordinals: number[] = [];
  #bytes = 0;
  readonly #uploads = new Set<Promise<unknown>>();

  constructor(
    private readonly store: RepositoryObjectStore,
    private readonly index: PackIndex,
  ) {}

  get isEmpty(): boolean {
    return this.#bytes === 0 && this.added.size === 0;
  }

  /** `parts` together are one pack entry. They must not change until `finish`. */
  async add(ordinal: number, parts: readonly Uint8Array[]): Promise<void> {
    let length = 0;
    for (const part of parts) length += part.byteLength;
    if (this.#bytes > 0 && this.#bytes + length > STORED_PACK_BYTES) {
      await this.#flush();
    }
    this.#entries.push(...parts);
    this.#ordinals.push(ordinal, length);
    this.#bytes += length;
  }

  async finish(): Promise<void> {
    if (this.#bytes > 0) await this.#flush();
    await Promise.all(this.#uploads);
  }

  async #flush(): Promise<void> {
    const pack = await assemblePack(this.#entries, this.#ordinals.length / 2);
    const name = `${Date.now().toString(36)}-${crypto.randomUUID()}`;
    const number = this.index.addPack({ name, bytes: pack.byteLength });
    this.added.add(number);
    let offset = PACK_HEADER_BYTES;
    for (let i = 0; i < this.#ordinals.length; i += 2) {
      const length = this.#ordinals[i + 1];
      this.index.place(this.#ordinals[i], number, offset, length);
      offset += length;
    }
    this.#entries = [];
    this.#ordinals = [];
    this.#bytes = 0;

    if (this.#uploads.size >= PARALLEL_UPLOADS) await Promise.race(this.#uploads);
    const upload = this.store.put(packKey(name), pack).then(() => {
      this.#uploads.delete(upload);
    });
    // `finish` or the race above reports a failure; this only marks it as seen.
    upload.catch(() => undefined);
    this.#uploads.add(upload);
  }
}

/**
 * Keep the number of packs small: once there are many small ones, add their
 * objects to what a push writes anyway. It takes effect with the same write of
 * the index. Returns whether it did something.
 */
export async function mergeSmallPacks(
  store: RepositoryObjectStore,
  index: PackIndex,
  writer: PackWriter,
  now = Date.now(),
): Promise<boolean> {
  const small = [...index.packs.entries()]
    .filter(([n, { bytes }]) => bytes < STORED_PACK_BYTES / 2 && !writer.added.has(n))
    .sort(([, a], [, b]) => a.bytes - b.bytes);
  if (small.length < MAX_SMALL_PACKS) return false;
  const merged = new Map<number, Uint8Array>();
  let bytes = 0;
  for (const [number, pack] of small) {
    bytes += pack.bytes;
    if (bytes > MERGE_BYTES) break;
    merged.set(number, new Uint8Array());
  }
  try {
    await eachWithLimit([...merged.keys()], PARALLEL_READS, async (number) => {
      merged.set(number, await store.packs.pack(index, number));
    });
  } catch {
    return false; // The push does not depend on it, and a later one can do it.
  }

  const moved = index.objectsByPack((ordinal) => merged.has(index.pack(ordinal)));
  for (const [number, ordinals] of moved) {
    const pack = merged.get(number) as Uint8Array;
    for (const ordinal of ordinals) {
      const offset = index.offset(ordinal);
      const entry = pack.subarray(offset, offset + index.length(ordinal));
      await writer.add(ordinal, [entry]);
    }
  }
  index.retired = [
    ...index.retired.filter(({ at }) => at >= now - RETENTION_MS),
    ...[...merged.keys()].map((n) => ({ name: index.packs[n].name, at: now })),
  ];
  return true;
}

/**
 * Remove files that no request can need: packs merged more than a day ago, and
 * packs of that age which never came into the index.
 */
export async function removeUnusedPacks(
  store: RepositoryObjectStore,
  now = Date.now(),
): Promise<void> {
  const index = await store.packs.index();
  const used = new Set(
    [...index.packs, ...index.retired].map(({ name }) => name),
  );
  const page = await store.list({ prefix: PACK_PREFIX, limit: 1000 });
  const unused = page.objects.flatMap(({ key }) => {
    const name = packNameFromKey(key);
    if (name === null || used.has(name)) return [];
    const written = Number.parseInt(name.split("-", 1)[0], 36);
    return written < now - RETENTION_MS ? [key] : [];
  });
  if (unused.length > 0) await store.delete(unused);
}
