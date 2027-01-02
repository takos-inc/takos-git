/**
 * Raw-DEFLATE (RFC 1951) and zlib (RFC 1950) inflater that reports how many
 * **compressed input bytes** it consumed.
 *
 * A Git packfile is a sequence of zlib streams without length prefixes, so after
 * inflating one object the reader must know exactly where the next one starts.
 * The runtime's own `DecompressionStream` does not tell, and one asynchronous
 * stream for each of many thousand small objects would take longer than this.
 *
 * It decodes with lookup tables, as zlib does, and refuses what zlib refuses:
 * packs keep the streams of a push and send them to every client as they are.
 *
 * The input consumed goes up to and including the byte that held the final
 * block's end-of-block bits; any unused high bits of that last byte are padding
 * and belong to the stream.
 */

import { MAX_GIT_RAW_OBJECT_BYTES } from "./limits.ts";

const MAX_BITS = 15;
/** Codes up to this length are found with one lookup, longer ones with two. */
const TABLE_BITS = 10;
/** Enough for the second tables of every complete code (1,334 entries). */
const TABLE_ENTRIES = 2048;
/** From here on the runtime's own copy is faster than a loop. */
const LONG_COPY = 48;

/*
 * A table is indexed with the next bits of the input. An entry is
 *   bits  0-3   length of the code; 0 if it is longer than the table's index, and
 *               then the rest is the place and the index bits of a second table
 *   bits  4-7   number of extra bits that follow the code
 *   bits  8-9   what it is: a literal, a length or distance, the end, or nothing
 *   bits 16-30  the literal, or the value that the extra bits are added to
 */
const LITERAL = 0 << 8;
const VALUE = 1 << 8;
const END = 2 << 8;
const INVALID = 3 << 8;
const KIND = 3 << 8;

function valueEntries(bases: readonly number[], extras: readonly number[]): number[] {
  return bases.map((base, i) => (base << 16) | VALUE | (extras[i] << 4));
}

/** Entries of literals, the end of a block, and lengths, by symbol. */
const LITERAL_ENTRIES = Int32Array.from([
  ...Array.from({ length: 256 }, (_, byte) => (byte << 16) | LITERAL),
  END,
  ...valueEntries(
    [
      3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
      83, 99, 115, 131, 163, 195, 227, 258,
    ],
    [
      0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5,
      5, 5, 5, 0,
    ],
  ),
  INVALID,
  INVALID,
]);

const DISTANCE_ENTRIES = Int32Array.from([
  ...valueEntries(
    [
      1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
      769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ],
    [
      0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
      11, 11, 12, 12, 13, 13,
    ],
  ),
  INVALID,
  INVALID,
]);

/** Code-length codes stand for themselves. */
const LENGTH_ENTRIES = Int32Array.from({ length: 19 }, (_, i) => (i << 16) | VALUE);

// Order in which dynamic-block code-length code lengths are stored.
const CLEN_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

const counts = new Uint16Array(MAX_BITS + 1);
const places = new Uint16Array(MAX_BITS + 2);
const sorted = new Uint16Array(288);

/** Lookup table of one Huffman code. Filled again for every block that has one. */
class Table {
  readonly entries: Int32Array = new Int32Array(TABLE_ENTRIES);
  /** Number of index bits in use, as a mask. */
  mask = 0;

  /**
   * Take the code whose `count` lengths start at `from`. Refuses what zlib does:
   * too many codes, and too few unless there is at most one of one bit.
   */
  fill(
    lengths: Uint8Array,
    from: number,
    count: number,
    symbols: Int32Array,
    allowSingle: boolean,
  ): void {
    counts.fill(0);
    for (let i = 0; i < count; i++) counts[lengths[from + i]] += 1;
    let max = MAX_BITS;
    while (max > 0 && counts[max] === 0) max -= 1;
    let left = 1;
    for (let length = 1; length <= MAX_BITS; length++) {
      left = left * 2 - counts[length];
      if (left < 0) throw new Error("inflate: over-subscribed Huffman code");
    }
    const entries = this.entries;
    if (left > 0) {
      if (!allowSingle || max > 1) {
        throw new Error("inflate: incomplete Huffman code");
      }
      entries.fill(INVALID | 1, 0, 2);
    }

    places[1] = 0;
    for (let length = 1; length <= MAX_BITS; length++) {
      places[length + 1] = places[length] + counts[length];
    }
    for (let i = 0; i < count; i++) {
      const length = lengths[from + i];
      if (length !== 0) sorted[places[length]++] = i;
    }

    const bits = Math.min(Math.max(max, 1), TABLE_BITS);
    const size = 1 << bits;
    this.mask = size - 1;
    // Codes come with their first bit lowest, so they count up from the top bit.
    let code = 0;
    let index = 0;
    // The second table in use, and where the next one goes.
    let prefix = -1;
    let second = 0;
    let secondSize = 0;
    let free = size;
    for (let length = 1; length <= max; length++) {
      for (let n = counts[length]; n > 0; n--) {
        const entry = symbols[sorted[index++]] | length;
        if (length <= bits) {
          for (let at = code; at < size; at += 1 << length) entries[at] = entry;
        } else {
          if ((code & (size - 1)) !== prefix) {
            // As many more bits as the codes that begin like this one need.
            prefix = code & (size - 1);
            let more = length - bits;
            for (
              let room = (1 << more) - n;
              room > 0 && more + bits < max;
              room = room * 2 - counts[more + bits]
            ) more += 1;
            second = free;
            secondSize = 1 << more;
            free += secondSize;
            entries[prefix] = (second << 16) | (more << 4);
          }
          for (let at = code >> bits; at < secondSize; at += 1 << (length - bits)) {
            entries[second + at] = entry;
          }
        }
        let bit = 1 << (length - 1);
        while (code & bit) bit >>= 1;
        code = bit === 0 ? 0 : (code & (bit - 1)) + bit;
      }
    }
  }
}

const dynamicLiterals = new Table();
const dynamicDistances = new Table();
const codeLengths = new Table();
const lengthBuffer = new Uint8Array(286 + 30);

// The code of blocks that do not bring their own (RFC 1951 §3.2.6), built once.
const FIXED_LENGTHS = new Uint8Array(288 + 32).fill(8, 0, 144).fill(9, 144, 256)
  .fill(7, 256, 280).fill(8, 280, 288).fill(5, 288);
const fixedLiterals = new Table();
fixedLiterals.fill(FIXED_LENGTHS, 0, 288, LITERAL_ENTRIES, false);
const fixedDistances = new Table();
fixedDistances.fill(FIXED_LENGTHS, 288, 32, DISTANCE_ENTRIES, false);

class OutputLimitError extends Error {
  constructor(size: number) {
    super(`inflate: output exceeds the ${size}-byte limit`);
  }
}

/** How long the output is, and how many bytes of input it took. */
interface Inflated {
  readonly length: number;
  readonly bytesConsumed: number;
}

/** Inflate the raw DEFLATE stream that begins at `offset` within `buf`. */
function inflateRaw(buf: Uint8Array, offset: number, out: Uint8Array): Inflated {
  const limit = buf.length;
  const size = out.length;
  let at = 0;
  let pos = offset;
  // `bits` bits of input wait in `hold`, the next one lowest. Past the end of the
  // input they are zeros; the end of the stream notices that.
  let hold = 0;
  let bits = 0;

  let final = 0;
  while (final === 0) {
    while (bits < 3) {
      hold |= buf[pos++] << bits;
      bits += 8;
    }
    final = hold & 1;
    const type = (hold >>> 1) & 3;
    hold >>>= 3;
    bits -= 3;

    if (type === 0) {
      // Stored: drop the rest of the byte, and give back whole ones.
      pos -= bits >> 3;
      hold = 0;
      bits = 0;
      if (pos + 4 > limit) throw new Error("inflate: unexpected end of input");
      const length = buf[pos] | (buf[pos + 1] << 8);
      if ((length ^ 0xffff) !== (buf[pos + 2] | (buf[pos + 3] << 8))) {
        throw new Error("inflate: stored block length check failed");
      }
      pos += 4;
      if (pos + length > limit) throw new Error("inflate: unexpected end of input");
      if (at + length > size) throw new OutputLimitError(size);
      out.set(buf.subarray(pos, pos + length), at);
      at += length;
      pos += length;
      continue;
    }

    let literals = fixedLiterals;
    let distances = fixedDistances;
    if (type === 2) {
      while (bits < 14) {
        hold |= buf[pos++] << bits;
        bits += 8;
      }
      const literalCount = (hold & 31) + 257;
      const distanceCount = ((hold >>> 5) & 31) + 1;
      const lengthCount = ((hold >>> 10) & 15) + 4;
      hold >>>= 14;
      bits -= 14;
      if (literalCount > 286 || distanceCount > 30) {
        throw new Error("inflate: dynamic block header out of range");
      }
      const lengths = lengthBuffer;
      lengths.fill(0, 0, 19);
      for (let i = 0; i < lengthCount; i++) {
        while (bits < 3) {
          hold |= buf[pos++] << bits;
          bits += 8;
        }
        lengths[CLEN_ORDER[i]] = hold & 7;
        hold >>>= 3;
        bits -= 3;
      }
      codeLengths.fill(lengths, 0, 19, LENGTH_ENTRIES, false);
      const total = literalCount + distanceCount;
      for (let i = 0; i < total; ) {
        // A code has up to 7 bits here, and a repetition up to 7 more.
        while (bits < 14) {
          hold |= buf[pos++] << bits;
          bits += 8;
        }
        const entry = codeLengths.entries[hold & codeLengths.mask];
        hold >>>= entry & 15;
        bits -= entry & 15;
        const symbol = entry >>> 16;
        if (symbol < 16) {
          lengths[i++] = symbol;
          continue;
        }
        let repeat: number;
        let value = 0;
        if (symbol === 16) {
          if (i === 0) throw new Error("inflate: repeat with no previous length");
          value = lengths[i - 1];
          repeat = 3 + (hold & 3);
          hold >>>= 2;
          bits -= 2;
        } else if (symbol === 17) {
          repeat = 3 + (hold & 7);
          hold >>>= 3;
          bits -= 3;
        } else {
          repeat = 11 + (hold & 127);
          hold >>>= 7;
          bits -= 7;
        }
        if (i + repeat > total) throw new Error("inflate: too many code lengths");
        while (repeat-- > 0) lengths[i++] = value;
      }
      if (lengths[256] === 0) throw new Error("inflate: block without an end code");
      literals = dynamicLiterals;
      distances = dynamicDistances;
      literals.fill(lengths, 0, literalCount, LITERAL_ENTRIES, true);
      distances.fill(lengths, literalCount, distanceCount, DISTANCE_ENTRIES, true);
    } else if (type !== 1) {
      throw new Error("inflate: reserved block type 3");
    }

    const literalTable = literals.entries;
    const literalMask = literals.mask;
    const distanceTable = distances.entries;
    const distanceMask = distances.mask;
    for (;;) {
      if (bits < 16) {
        hold |= (buf[pos] | (buf[pos + 1] << 8)) << bits;
        pos += 2;
        bits += 16;
        if (pos > limit + 8) throw new Error("inflate: unexpected end of input");
      }
      let entry = literalTable[hold & literalMask];
      if ((entry & 15) === 0) {
        entry = literalTable[
          (entry >>> 16) + ((hold >>> TABLE_BITS) & ((1 << ((entry >>> 4) & 15)) - 1))
        ];
      }
      hold >>>= entry & 15;
      bits -= entry & 15;
      if ((entry & KIND) === LITERAL) {
        if (at === size) throw new OutputLimitError(size);
        out[at++] = entry >>> 16;
        continue;
      }
      if ((entry & KIND) !== VALUE) {
        if ((entry & KIND) === END) break;
        throw new Error("inflate: invalid length code");
      }

      if (bits < 16) {
        hold |= (buf[pos] | (buf[pos + 1] << 8)) << bits;
        pos += 2;
        bits += 16;
      }
      let extra = (entry >>> 4) & 15;
      const length = (entry >>> 16) + (hold & ((1 << extra) - 1));
      hold >>>= extra;
      bits -= extra;
      if (bits < 16) {
        hold |= (buf[pos] | (buf[pos + 1] << 8)) << bits;
        pos += 2;
        bits += 16;
      }
      entry = distanceTable[hold & distanceMask];
      if ((entry & 15) === 0) {
        entry = distanceTable[
          (entry >>> 16) + ((hold >>> TABLE_BITS) & ((1 << ((entry >>> 4) & 15)) - 1))
        ];
      }
      if ((entry & KIND) !== VALUE) throw new Error("inflate: invalid distance code");
      hold >>>= entry & 15;
      bits -= entry & 15;
      if (bits < 16) {
        hold |= (buf[pos] | (buf[pos + 1] << 8)) << bits;
        pos += 2;
        bits += 16;
      }
      extra = (entry >>> 4) & 15;
      const distance = (entry >>> 16) + (hold & ((1 << extra) - 1));
      hold >>>= extra;
      bits -= extra;

      if (distance > at) {
        throw new Error("inflate: invalid back-reference distance");
      }
      const end = at + length;
      if (end > size) throw new OutputLimitError(size);
      let from = at - distance;
      if (length >= LONG_COPY && distance >= length) {
        out.copyWithin(at, from, from + length);
        at = end;
      } else if (length >= LONG_COPY && distance === 1) {
        out.fill(out[from], at, end);
        at = end;
      } else {
        while (at < end) out[at++] = out[from++];
      }
    }
  }

  pos -= bits >> 3;
  if (pos > limit) throw new Error("inflate: unexpected end of input");
  return { length: at, bytesConsumed: pos - offset };
}

function adler32(data: Uint8Array, length: number): number {
  let a = 1;
  let b = 0;
  for (let offset = 0; offset < length; ) {
    // The most bytes for which neither sum leaves 31 bits.
    const end = Math.min(offset + 3800, length);
    while (offset < end) {
      a = (a + data[offset++]) | 0;
      b = (b + a) | 0;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Inflate the zlib stream that begins at `offset` within `buf` to the start of
 * `out`, which is also the limit. Counts the 2-byte header and the 4-byte adler32
 * trailer of the stream as consumed.
 */
export function inflateZlibInto(
  buf: Uint8Array,
  offset: number,
  out: Uint8Array,
): Inflated {
  if (offset < 0 || offset + 2 > buf.length) {
    throw new Error("inflate: zlib header out of range");
  }
  const cmf = buf[offset];
  const flg = buf[offset + 1];
  if ((cmf & 0x0f) !== 8) {
    throw new Error("inflate: unsupported zlib compression method");
  }
  if (((cmf << 8) | flg) % 31 !== 0) {
    throw new Error("inflate: zlib header checksum failed");
  }
  if (cmf >> 4 > 7) throw new Error("inflate: invalid zlib window size");
  if (flg & 0x20) {
    throw new Error("inflate: zlib preset dictionaries are not supported");
  }

  const { length, bytesConsumed } = inflateRaw(buf, offset + 2, out);
  const trailer = offset + 2 + bytesConsumed;
  if (trailer + 4 > buf.length) {
    throw new Error("inflate: truncated zlib adler32 trailer");
  }
  const checksum =
    ((buf[trailer] << 24) |
      (buf[trailer + 1] << 16) |
      (buf[trailer + 2] << 8) |
      buf[trailer + 3]) >>> 0;
  if (adler32(out, length) !== checksum) {
    throw new Error("inflate: zlib adler32 mismatch");
  }
  return { length, bytesConsumed: trailer + 4 - offset };
}

/** The same with memory of its own, for streams of up to `maxOutputBytes`. */
export function inflateZlibAt(
  buf: Uint8Array,
  offset: number,
  maxOutputBytes: number = MAX_GIT_RAW_OBJECT_BYTES,
): { readonly output: Uint8Array; readonly bytesConsumed: number } {
  const out = new Uint8Array(maxOutputBytes);
  const { length, bytesConsumed } = inflateZlibInto(buf, offset, out);
  return {
    output: length === out.length ? out : out.slice(0, length),
    bytesConsumed,
  };
}
