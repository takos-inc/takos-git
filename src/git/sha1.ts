/**
 * SHA-1 hashing for standard Git object ids and pack checksums.
 *
 * Web Crypto does the work wherever the whole input is at hand. It has no
 * incremental form, so `Sha1` covers streamed packs, and also small objects,
 * where one asynchronous call costs more than the hash itself.
 */

/** Convert a Uint8Array to a lowercase hex string. */
export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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

export class Sha1 {
  readonly #state = new Uint32Array([
    0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0,
  ]);
  readonly #words = new Int32Array(80);
  readonly #tail = new Uint8Array(64);
  #tailLength = 0;
  #length = 0;

  update(data: Uint8Array): this {
    this.#length += data.length;
    let offset = 0;
    if (this.#tailLength > 0) {
      offset = Math.min(64 - this.#tailLength, data.length);
      this.#tail.set(data.subarray(0, offset), this.#tailLength);
      this.#tailLength += offset;
      if (this.#tailLength < 64) return this;
      this.#blocks(this.#tail, 0, 64);
      this.#tailLength = 0;
    }
    const end = offset + ((data.length - offset) & ~63);
    this.#blocks(data, offset, end);
    if (end < data.length) {
      this.#tail.set(data.subarray(end));
      this.#tailLength = data.length - end;
    }
    return this;
  }

  /** The 20-byte hash. Ends the calculation. */
  digest(): Uint8Array {
    const length = this.#length;
    const padding = new Uint8Array(
      (this.#tailLength < 56 ? 64 : 128) - this.#tailLength,
    );
    padding[0] = 0x80;
    const view = new DataView(padding.buffer);
    view.setUint32(padding.length - 8, Math.floor(length / 2 ** 29));
    view.setUint32(padding.length - 4, (length * 8) % 2 ** 32);
    this.update(padding);
    const result = new Uint8Array(20);
    const out = new DataView(result.buffer);
    for (let i = 0; i < 5; i++) out.setUint32(i * 4, this.#state[i]);
    return result;
  }

  #blocks(data: Uint8Array, start: number, end: number): void {
    const w = this.#words;
    const state = this.#state;
    let h0 = state[0] | 0;
    let h1 = state[1] | 0;
    let h2 = state[2] | 0;
    let h3 = state[3] | 0;
    let h4 = state[4] | 0;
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
      for (let i = 0; i < 80; i++) {
        const mix =
          i < 20
            ? (d ^ (b & (c ^ d))) + 0x5a827999
            : i < 40
              ? (b ^ c ^ d) + 0x6ed9eba1
              : i < 60
                ? ((b & c) | (d & (b | c))) + 0x8f1bbcdc
                : (b ^ c ^ d) + 0xca62c1d6;
        const next = (((a << 5) | (a >>> 27)) + mix + e + w[i]) | 0;
        e = d;
        d = c;
        c = (b << 30) | (b >>> 2);
        b = a;
        a = next;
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
}
