/**
 * Reads Git request bodies under a hard byte limit.
 *
 * The Git client gzips fetch negotiations over 1 KiB, and neither the Worker
 * runtime nor the edge decodes a request body, so this does. The limit counts
 * decoded bytes, which is what the protocol parser keeps in memory.
 */

import { concatBytes } from "./sha1.ts";

/** Room for a push whose length is not known. Most fit; for others it is moved once. */
const USUAL_PUSH_BYTES = 8 * 1024 * 1024;

/** ES2024, newer than the library that this project compiles against. */
interface TransferableBuffer extends ArrayBuffer {
  transfer(byteLength: number): ArrayBuffer;
}

export type GitRequestBody =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | {
      readonly ok: false;
      readonly reason: "too_large" | "unsupported_encoding" | "malformed";
      /** Of a push that is too large. */
      readonly beginning?: Uint8Array;
    };

/**
 * Reads a push. Of one that is too long this returns the beginning and throws the
 * rest away: a Git client looks at the answer only after it has sent everything.
 */
export async function readPushBody(
  request: Request,
  maxBytes: number,
): Promise<GitRequestBody> {
  const declared = Number(request.headers.get("content-length") ?? "NaN");
  const isPlain = !request.headers.has("content-encoding");
  // Git tells the length of small pushes. They need not be put together.
  if (declared <= maxBytes || !isPlain || !request.body) {
    return readGitRequestBody(request, maxBytes, { allowGzip: false });
  }
  let bytes = new Uint8Array(Math.min(maxBytes, USUAL_PUSH_BYTES));
  let length = 0;
  let isTooLong = false;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const end = length + value.byteLength;
    if (end > maxBytes) isTooLong = true;
    if (isTooLong) continue;
    if (end > bytes.byteLength) {
      const buffer = bytes.buffer as TransferableBuffer;
      bytes = new Uint8Array(buffer.transfer(maxBytes)); // Frees the old one.
    }
    bytes.set(value, length);
    length = end;
  }
  const received = bytes.subarray(0, length);
  return isTooLong
    ? { ok: false, reason: "too_large", beginning: received }
    : { ok: true, bytes: received };
}

export async function readGitRequestBody(
  request: Request,
  maxBytes: number,
  options: { readonly allowGzip: boolean },
): Promise<GitRequestBody> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return { ok: false, reason: "too_large" };

  const encoding =
    request.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
  if (encoding === "" || encoding === "identity") {
    const bytes = new Uint8Array(await request.arrayBuffer());
    return bytes.byteLength > maxBytes
      ? { ok: false, reason: "too_large" }
      : { ok: true, bytes };
  }
  if (!options.allowGzip || (encoding !== "gzip" && encoding !== "x-gzip")) {
    return { ok: false, reason: "unsupported_encoding" };
  }

  const compressed = await request.arrayBuffer();
  if (compressed.byteLength > maxBytes) {
    return { ok: false, reason: "too_large" };
  }
  const reader = new Blob([compressed])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { ok: true, bytes: concatBytes(...chunks) };
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "malformed" };
  }
}
