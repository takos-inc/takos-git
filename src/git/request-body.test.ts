import { describe, expect, test } from "bun:test";

import { readGitRequestBody, readPushBody } from "./request-body.ts";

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

describe("the body of a push", () => {
  const MiB = 1024 * 1024;
  let sent = 0;
  /** In pieces, as a push over 1 MiB arrives. */
  function inPieces(bytes: Uint8Array, headers: Record<string, string> = {}): Request {
    let at = 0;
    return new Request("https://git.example/git/a/b.git/git-receive-pack", {
      method: "POST",
      headers,
      body: new ReadableStream({
        pull(controller) {
          sent = at;
          if (at >= bytes.length) return controller.close();
          controller.enqueue(bytes.slice(at, (at += 300_001)));
        },
      }),
    });
  }

  test("is the same whether its length is known or not", async () => {
    for (const length of [0, 1, 8 * MiB, 8 * MiB + 1, 20 * MiB]) {
      const bytes = new Uint8Array(length).map((_, i) => i % 251);
      for (const request of [
        inPieces(bytes), inPieces(bytes, { "content-length": String(length) }),
      ]) {
        const read = await readPushBody(request, 20 * MiB);
        expect(read.ok && Buffer.compare(read.bytes, bytes)).toBe(0);
      }
    }
  });

  test("comes back in part when it is too long", async () => {
    const bytes = new Uint8Array(21 * MiB).map((_, i) => i % 251);
    for (const request of [
      inPieces(bytes), inPieces(bytes, { "content-length": String(bytes.length) }),
    ]) {
      const read = await readPushBody(request, 20 * MiB);
      if (read.ok || !read.beginning) throw new Error("expected the beginning");
      expect(read.reason).toBe("too_large");
      expect(read.beginning.length).toBeGreaterThan(19 * MiB);
      expect(Buffer.compare(
        read.beginning, bytes.subarray(0, read.beginning.length),
      )).toBe(0);
      // A client that is still sending would not read the answer.
      expect(sent).toBeGreaterThanOrEqual(bytes.length);
    }
  });

  test("is not taken compressed", async () => {
    expect(await readPushBody(inPieces(TEXT, { "content-encoding": "gzip" }), MiB))
      .toEqual({ ok: false, reason: "unsupported_encoding" });
  });
});
