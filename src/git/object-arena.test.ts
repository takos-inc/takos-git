import { expect, test } from "bun:test";

import { PACK_READER_CACHE_BYTES } from "./limits.ts";
import { ObjectArena } from "./object-arena.ts";

test("an object at hand is always the one that was written", () => {
  const arena = new ObjectArena();
  let seed = 3;
  const random = (below: number): number =>
    ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 4) % below;
  const entries = 4000;
  const size = Array.from({ length: entries }, () =>
    random(500) === 0
      ? PACK_READER_CACHE_BYTES / 4 + 1
      : random(20) === 0 ? random(200_000) : random(4000),
  );
  const mark = (entry: number): number => (entry * 7) & 255;
  let found = 0;
  for (let i = 0; i < 20_000; i++) {
    const entry = random(entries);
    const other = random(entries);
    const base = arena.get(other);
    const { content, kept } = arena.reserve(entry, size[entry], base);
    expect(content.length).toBe(size[entry]);
    // The bytes in front of the content belong to it as well.
    new Uint8Array(content.buffer, content.byteOffset - 32, content.length + 32)
      .fill(mark(entry));
    if (base) {
      // What a delta applies to has to survive while the result is written.
      expect(kept!.length).toBe(size[other]);
      expect(kept!.every((byte) => byte === mark(other))).toBe(true);
      found += 1;
    }

    const read = random(entries);
    const known = arena.get(read);
    if (!known) continue;
    found += 1;
    expect(known.length).toBe(size[read]);
    expect(known.every((byte) => byte === mark(read))).toBe(true);
  }
  expect(found).toBeGreaterThan(1000);
  expect(arena.get(entries)).toBeUndefined();
});
