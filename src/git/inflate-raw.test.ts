import { describe, expect, test } from "bun:test";
import { constants, deflateSync, inflateSync } from "node:zlib";

import { inflateZlibAt, inflateZlibInto } from "./inflate-raw.ts";
import { concatBytes } from "./sha1.ts";

let seed = 5;
const random = (below: number): number =>
  ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 4) % below;

/** From noise to text that repeats itself, so that blocks of every kind occur. */
function sample(length: number): Uint8Array {
  const kind = random(5);
  const letters = 1 + random(256);
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    data[i] =
      kind === 0
        ? random(256)
        : kind === 1
          ? random(letters)
          : kind === 2
            ? Math.min(255, -Math.log((random(1e6) + 1) / 1e6) * 12)
            : kind === 3 && i > 40 && random(3) > 0
              ? data[i - 1 - random(40)]
              : 97 + ((i * i) % 23);
  }
  return data;
}

function compress(data: Uint8Array): Uint8Array {
  return new Uint8Array(
    deflateSync(data, {
      level: random(10),
      strategy: [
        constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED,
        constants.Z_HUFFMAN_ONLY, constants.Z_RLE, constants.Z_FIXED,
      ][random(5)],
      memLevel: 1 + random(9),
      windowBits: 9 + random(7),
    }),
  );
}

/** The stream of one block whose bits are given as [value, count], lowest first. */
function stream(...fields: [number, number][]): Uint8Array {
  const bits = fields.flatMap(([value, count]) =>
    Array.from({ length: count }, (_, i) => (value >> i) & 1),
  );
  const bytes = new Uint8Array(Math.ceil(bits.length / 8) + 8);
  bits.forEach((bit, i) => (bytes[i >> 3] |= bit << (i & 7)));
  return concatBytes(new Uint8Array([0x78, 0x9c]), bytes);
}

describe("inflateZlibAt", () => {
  test("gives what was compressed, and where the next stream begins", () => {
    for (let i = 0; i < 3000; i++) {
      const data = sample(random(50) === 0 ? random(200_000) : random(2000));
      const compressed = compress(data);
      const before = random(3);
      const input = concatBytes(
        new Uint8Array(before), compressed, new Uint8Array(random(20)).fill(0xff),
      );
      const { output, bytesConsumed } = inflateZlibAt(input, before, data.length);
      expect(bytesConsumed).toBe(compressed.length);
      expect(Buffer.compare(output, data)).toBe(0);
      if (data.length > 0) {
        expect(() => inflateZlibAt(input, before, data.length - 1))
          .toThrow(`output exceeds the ${data.length - 1}-byte limit`);
      }
    }
  });

  test("accepts of damaged streams exactly those that zlib accepts", () => {
    let refused = 0;
    for (let i = 0; i < 6000; i++) {
      const data = sample(random(600));
      let input = compress(data);
      if (random(2) === 0) {
        for (let n = 1 + random(3); n > 0; n--) {
          input[random(input.length)] ^= 1 << random(8);
        }
      } else {
        input = input.subarray(0, random(input.length + 1));
      }
      let expected: Uint8Array | null = null;
      try {
        expected = inflateSync(input, { maxOutputLength: 100_000 });
      } catch {
        refused += 1;
      }
      let output: Uint8Array | null = null;
      try {
        output = inflateZlibAt(input, 0, 100_000).output;
      } catch {
        // Compared below.
      }
      expect(output === null).toBe(expected === null);
      if (output && expected) expect(Buffer.compare(output, expected)).toBe(0);
    }
    expect(refused).toBeGreaterThan(4000);
  });

  test("names what is wrong with a stream", () => {
    const dynamic: [number, number][] = [[1, 1], [2, 2]];
    const cases: [Uint8Array, string][] = [
      [stream([1, 1], [3, 2]), "reserved block type"],
      [stream([1, 1], [0, 2], [0, 5], [5, 16], [5, 16]), "stored block length check"],
      [stream(...dynamic, [30, 5], [0, 5], [0, 4]), "dynamic block header out of range"],
      // Four code length codes of one bit each, where two would fit.
      [stream(...dynamic, [0, 5], [0, 5], [0, 4], [1, 3], [1, 3], [1, 3], [1, 3]),
        "over-subscribed"],
      // A single one, which leaves half of the codes without a meaning.
      [stream(...dynamic, [0, 5], [0, 5], [0, 4], [1, 3], [0, 3], [0, 3], [0, 3]),
        "incomplete"],
      // `repeat the previous length`, first of all.
      [stream(...dynamic, [0, 5], [0, 5], [0, 4], [1, 3], [1, 3], [0, 3], [0, 3], [0, 1]),
        "repeat with no previous length"],
      // Distance 1 before there is any output, in a block with the fixed code.
      [stream([1, 1], [1, 2], [0b1000000, 7], [0, 5]), "back-reference distance"],
      [new Uint8Array([0x78, 0x9c, 3]), "unexpected end of input"],
      [new Uint8Array([0x78, 0x9c, 3, 0, 0]), "truncated zlib adler32"],
      [new Uint8Array([0x78, 0x9c, 3, 0, 0, 0, 0, 2]), "adler32 mismatch"],
      [new Uint8Array([0x88, 0x1c, 3, 0, 0, 0, 0, 1]), "window size"],
      [new Uint8Array([0x77, 0x9c]), "compression method"],
      [new Uint8Array([0x78, 0x9d]), "header checksum"],
      [new Uint8Array([0x78]), "header out of range"],
    ];
    for (const [input, message] of cases) {
      expect(() => inflateZlibAt(input, 0, 1000)).toThrow(message);
      expect(() => inflateSync(input)).toThrow();
    }
  });

  test("writes into memory that is used again", () => {
    const out = new Uint8Array(100).fill(1);
    const compressed = compress(new Uint8Array(10).fill(9));
    expect(inflateZlibInto(compressed, 0, out))
      .toEqual({ length: 10, bytesConsumed: compressed.length });
    expect([...out.subarray(8, 12)]).toEqual([9, 9, 1, 1]);
  });
});
