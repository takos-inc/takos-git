/**
 * Memory for the objects of a push while their deltas are applied.
 *
 * A push restores every object once, often a gigabyte in all. One buffer used
 * over and over costs less than asking the runtime for new memory each time and
 * leaving it all to its garbage collector.
 */

import { ByteCache } from "./byte-cache.ts";
import { PACK_READER_CACHE_BYTES } from "./limits.ts";
import { OBJECT_HEADER_ROOM } from "./object.ts";

/** Larger objects get memory of their own. */
const LARGE_BYTES = PACK_READER_CACHE_BYTES / 4;

interface Block {
  readonly entry: number;
  readonly start: number;
  readonly end: number;
}

/**
 * Keeps the most recent objects by their number, which always stands for the same
 * content. What `get` returns is valid until the next call of `reserve`, except for
 * what that is told to keep.
 */
export class ObjectArena {
  readonly #memory = new Uint8Array(PACK_READER_CACHE_BYTES);
  /** Blocks in the order they were reserved; those before `#head` are gone. */
  #blocks: Block[] = [];
  #head = 0;
  #next = 0;
  readonly #contents = new Map<number, Uint8Array>();
  readonly #large = new ByteCache<number, Uint8Array>(PACK_READER_CACHE_BYTES);

  get(entry: number): Uint8Array | undefined {
    return this.#contents.get(entry) ?? this.#large.get(entry);
  }

  /**
   * Room for `size` bytes of object `entry`, with `OBJECT_HEADER_ROOM` before it.
   * The bytes are not cleared. `keep` is moved away if it is in the way; the
   * caller goes on with the one returned.
   */
  reserve(
    entry: number,
    size: number,
    keep?: Uint8Array,
  ): { readonly content: Uint8Array; readonly kept: Uint8Array | undefined } {
    if (size > LARGE_BYTES) {
      const content = new Uint8Array(OBJECT_HEADER_ROOM + size).subarray(
        OBJECT_HEADER_ROOM,
      );
      this.#large.set(entry, content, size);
      return { content, kept: keep };
    }
    const length = OBJECT_HEADER_ROOM + size;
    let start = this.#next;
    if (start + length > this.#memory.length) {
      // Start again from the front. What is left at the end goes first.
      while (this.#oldest && this.#oldest.start >= start) this.#drop();
      start = 0;
    }
    const end = start + length;
    while (
      this.#oldest && this.#oldest.start >= start && this.#oldest.start < end
    ) this.#drop();
    this.#next = end;

    let kept = keep;
    if (
      keep && keep.buffer === this.#memory.buffer &&
      keep.byteOffset < end && keep.byteOffset + keep.length > start
    ) kept = keep.slice();
    const content = this.#memory.subarray(start + OBJECT_HEADER_ROOM, end);
    this.#blocks.push({ entry, start, end });
    this.#contents.set(entry, content);
    return { content, kept };
  }

  get #oldest(): Block | undefined {
    return this.#blocks[this.#head];
  }

  #drop(): void {
    const { entry, start } = this.#blocks[this.#head++];
    // It may have been restored again since, in another place.
    const content = this.#contents.get(entry);
    if (content?.byteOffset === start + OBJECT_HEADER_ROOM) {
      this.#contents.delete(entry);
    }
    if (this.#head > 4096 && this.#head * 2 > this.#blocks.length) {
      this.#blocks = this.#blocks.slice(this.#head);
      this.#head = 0;
    }
  }
}
