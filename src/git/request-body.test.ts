import { describe, expect, test } from "bun:test";

import { readGitRequestBody } from "./request-body.ts";

const TEXT = new TextEncoder().encode("0032want ".repeat(200));

function post(body: Uint8Array, encoding?: string): Request {
  return new Request("https://git.example/git/a/b.git/git-upload-pack", {
    method: "POST",
    body,
    ...(encoding ? { headers: { "content-encoding": encoding } } : {}),
  });
}

describe("Git request body", () => {
  test("a plain and a gzipped body decode to the same bytes", async () => {
    for (const request of [post(TEXT), post(Bun.gzipSync(TEXT), "gzip")]) {
      const read = await readGitRequestBody(request, 1 << 20, { allowGzip: true });
      expect(read.ok && Buffer.from(read.bytes).equals(Buffer.from(TEXT))).toBe(true);
    }
  });

  test("the limit counts decoded bytes", async () => {
    const zeros = Bun.gzipSync(new Uint8Array(1 << 20));
    expect(zeros.byteLength).toBeLessThan(4096);
    expect(
      await readGitRequestBody(post(zeros, "gzip"), 4096, { allowGzip: true }),
    ).toEqual({ ok: false, reason: "too_large" });
    expect(
      await readGitRequestBody(post(TEXT), 16, { allowGzip: true }),
    ).toEqual({ ok: false, reason: "too_large" });
  });

  test("a damaged body and an unknown encoding are refused", async () => {
    expect(
      await readGitRequestBody(post(TEXT, "gzip"), 1 << 20, { allowGzip: true }),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      await readGitRequestBody(post(TEXT, "br"), 1 << 20, { allowGzip: true }),
    ).toEqual({ ok: false, reason: "unsupported_encoding" });
    expect(
      await readGitRequestBody(post(Bun.gzipSync(TEXT), "gzip"), 1 << 20, {
        allowGzip: false,
      }),
    ).toEqual({ ok: false, reason: "unsupported_encoding" });
  });
});
