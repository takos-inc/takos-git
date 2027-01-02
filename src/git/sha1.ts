/**
 * SHA-1 hashing for standard Git object ids and pack checksums.
 *
 * Web Crypto does the work wherever the whole input is at hand. It has no
 * incremental form, so `Sha1` covers streamed packs, and also small objects,
 * where one asynchronous call costs more than the hash itself.
 */

const HEX = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0"),
);

/** Convert a Uint8Array to a lowercase hex string. */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += HEX[bytes[i]];
  return hex;
}

/** Convert a hex string to a Uint8Array. */
export function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function toBufferSource(
  bytes: Uint8Array,
): ArrayBuffer | Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return bytes.slice().buffer as ArrayBuffer;
}

export async function sha1(data: Uint8Array): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-1", toBufferSource(data));
  return hexFromBuffer(hashBuffer);
}

export function hexFromBuffer(buffer: ArrayBuffer): string {
  return bytesToHex(new Uint8Array(buffer));
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  if (arrays.length === 1) return arrays[0];
  let totalLength = 0;
  for (const arr of arrays) totalLength += arr.length;
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

const INITIAL_STATE = Int32Array.of(
  0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0,
);
const words = new Int32Array(80);

/**
 * Add the blocks of `data` from `start` to `end` to `state`. Five steps are
 * written out, because after five each variable has its own place again.
 */
function addBlocks(
  state: Int32Array,
  data: Uint8Array,
  start: number,
  end: number,
): void {
  const w = words;
  let h0 = state[0];
  let h1 = state[1];
  let h2 = state[2];
  let h3 = state[3];
  let h4 = state[4];
  for (let block = start; block < end; block += 64) {
    for (let i = 0, p = block; i < 16; i++, p += 4) {
      w[i] =
        (data[p] << 24) | (data[p + 1] << 16) | (data[p + 2] << 8) | data[p + 3];
    }
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 20; i += 5) {
      e = (((a << 5) | (a >>> 27)) + (d ^ (b & (c ^ d))) + e + w[i] + 0x5a827999) | 0;
      b = (b << 30) | (b >>> 2);
      d = (((e << 5) | (e >>> 27)) + (c ^ (a & (b ^ c))) + d + w[i + 1] + 0x5a827999) | 0;
      a = (a << 30) | (a >>> 2);
      c = (((d << 5) | (d >>> 27)) + (b ^ (e & (a ^ b))) + c + w[i + 2] + 0x5a827999) | 0;
      e = (e << 30) | (e >>> 2);
      b = (((c << 5) | (c >>> 27)) + (a ^ (d & (e ^ a))) + b + w[i + 3] + 0x5a827999) | 0;
      d = (d << 30) | (d >>> 2);
      a = (((b << 5) | (b >>> 27)) + (e ^ (c & (d ^ e))) + a + w[i + 4] + 0x5a827999) | 0;
      c = (c << 30) | (c >>> 2);
    }
    for (let i = 20; i < 40; i += 5) {
      e = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + w[i] + 0x6ed9eba1) | 0;
      b = (b << 30) | (b >>> 2);
      d = (((e << 5) | (e >>> 27)) + (a ^ b ^ c) + d + w[i + 1] + 0x6ed9eba1) | 0;
      a = (a << 30) | (a >>> 2);
      c = (((d << 5) | (d >>> 27)) + (e ^ a ^ b) + c + w[i + 2] + 0x6ed9eba1) | 0;
      e = (e << 30) | (e >>> 2);
      b = (((c << 5) | (c >>> 27)) + (d ^ e ^ a) + b + w[i + 3] + 0x6ed9eba1) | 0;
      d = (d << 30) | (d >>> 2);
      a = (((b << 5) | (b >>> 27)) + (c ^ d ^ e) + a + w[i + 4] + 0x6ed9eba1) | 0;
      c = (c << 30) | (c >>> 2);
    }
    for (let i = 40; i < 60; i += 5) {
      e = (((a << 5) | (a >>> 27)) + ((b & c) | (d & (b | c))) + e + w[i] - 0x70e44324) | 0;
      b = (b << 30) | (b >>> 2);
      d = (((e << 5) | (e >>> 27)) + ((a & b) | (c & (a | b))) + d + w[i + 1] - 0x70e44324) | 0;
      a = (a << 30) | (a >>> 2);
      c = (((d << 5) | (d >>> 27)) + ((e & a) | (b & (e | a))) + c + w[i + 2] - 0x70e44324) | 0;
      e = (e << 30) | (e >>> 2);
      b = (((c << 5) | (c >>> 27)) + ((d & e) | (a & (d | e))) + b + w[i + 3] - 0x70e44324) | 0;
      d = (d << 30) | (d >>> 2);
      a = (((b << 5) | (b >>> 27)) + ((c & d) | (e & (c | d))) + a + w[i + 4] - 0x70e44324) | 0;
      c = (c << 30) | (c >>> 2);
    }
    for (let i = 60; i < 80; i += 5) {
      e = (((a << 5) | (a >>> 27)) + (b ^ c ^ d) + e + w[i] - 0x359d3e2a) | 0;
      b = (b << 30) | (b >>> 2);
      d = (((e << 5) | (e >>> 27)) + (a ^ b ^ c) + d + w[i + 1] - 0x359d3e2a) | 0;
      a = (a << 30) | (a >>> 2);
      c = (((d << 5) | (d >>> 27)) + (e ^ a ^ b) + c + w[i + 2] - 0x359d3e2a) | 0;
      e = (e << 30) | (e >>> 2);
      b = (((c << 5) | (c >>> 27)) + (d ^ e ^ a) + b + w[i + 3] - 0x359d3e2a) | 0;
      d = (d << 30) | (d >>> 2);
      a = (((b << 5) | (b >>> 27)) + (c ^ d ^ e) + a + w[i + 4] - 0x359d3e2a) | 0;
      c = (c << 30) | (c >>> 2);
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }
  state[0] = h0;
  state[1] = h1;
  state[2] = h2;
  state[3] = h3;
  state[4] = h4;
}

/** A hash that is fed piece by piece. */
export class Sha1 {
  readonly #state = INITIAL_STATE.slice();
  // The last piece may leave room for the end mark and the length.
  readonly #tail = new Uint8Array(128);
  #tailLength = 0;
  #length = 0;

  /** Forget everything, for the next input. */
  reset(): this {
    this.#state.set(INITIAL_STATE);
    this.#tailLength = 0;
    this.#length = 0;
    return this;
  }

  update(data: Uint8Array): this {
    this.#length += data.length;
    let offset = 0;
    if (this.#tailLength > 0) {
      offset = Math.min(64 - this.#tailLength, data.length);
      this.#keep(data, 0, offset);
      if (this.#tailLength < 64) return this;
      addBlocks(this.#state, this.#tail, 0, 64);
      this.#tailLength = 0;
    }
    const end = offset + ((data.length - offset) & ~63);
    addBlocks(this.#state, data, offset, end);
    this.#keep(data, end, data.length);
    return this;
  }

  /** The 20-byte hash. Ends the calculation. */
  digest(): Uint8Array {
    const tail = this.#tail;
    const end = this.#tailLength < 56 ? 64 : 128;
    tail.fill(0, this.#tailLength, end);
    tail[this.#tailLength] = 0x80;
    for (let i = 1, bits = this.#length * 8; bits > 0; i++) {
      tail[end - i] = bits % 256;
      bits = Math.floor(bits / 256);
    }
    addBlocks(this.#state, tail, 0, end);
    const hash = new Uint8Array(20);
    for (let i = 0; i < 20; i++) {
      hash[i] = this.#state[i >> 2] >>> (24 - (i & 3) * 8);
    }
    return hash;
  }

  #keep(data: Uint8Array, from: number, to: number): void {
    const tail = this.#tail;
    let length = this.#tailLength;
    while (from < to) tail[length++] = data[from++];
    this.#tailLength = length;
  }
}
