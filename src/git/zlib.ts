/** Whole-buffer zlib through the runtime's compression streams. */

import { concatBytes } from "./sha1.ts";
import { GitResourceLimitError, MAX_GIT_RAW_OBJECT_BYTES } from "./limits.ts";

export class GitObjectTooLargeError extends GitResourceLimitError {
  constructor(readonly maxBytes: number) {
    super(`Git object exceeds the ${maxBytes}-byte read limit`);
    this.name = "GitObjectTooLargeError";
  }
}

const WRITE_BYTES = 1024 * 1024;

/** Feed `data` in pieces, so that a stream never copies all of a large object. */
async function writeAll(
  writable: WritableStream<BufferSource>,
  data: Uint8Array,
): Promise<void> {
  const writer = writable.getWriter();
  const bytes = data as Uint8Array<ArrayBuffer>;
  for (let offset = 0; offset < bytes.length; offset += WRITE_BYTES) {
    await writer.write(bytes.subarray(offset, offset + WRITE_BYTES));
  }
  await writer.close();
}

export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate");
  const write = writeAll(cs.writable, data);

  const chunks: Uint8Array[] = [];
  const reader = cs.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await write;
  return concatBytes(...chunks);
}

export async function inflate(
  data: Uint8Array,
  maxOutputBytes = MAX_GIT_RAW_OBJECT_BYTES,
): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate");
  const write = writeAll(ds.writable, data);

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = ds.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxOutputBytes) {
      await reader.cancel();
      await write.catch(() => undefined);
      throw new GitObjectTooLargeError(maxOutputBytes);
    }
    chunks.push(value);
  }
  await write;
  return concatBytes(...chunks);
}
