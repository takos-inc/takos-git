/**
 * Reads a Git request body under a hard byte limit.
 *
 * The Git client gzips fetch negotiations over 1 KiB, and neither the Worker
 * runtime nor the edge decodes a request body, so this does. The limit counts
 * decoded bytes, which is what the protocol parser keeps in memory.
 */

import { concatBytes } from "./sha1.ts";

export type GitRequestBody =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | {
      readonly ok: false;
      readonly reason: "too_large" | "unsupported_encoding" | "malformed";
    };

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
