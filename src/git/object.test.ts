import { describe, expect, test } from "bun:test";

import {
  assertCanonicalTree,
  decodeObject,
  decodeTree,
  hashObject,
  ObjectHasher,
  scanCanonicalTree,
} from "./object.ts";
import { bytesToHex, concatBytes, Sha1 } from "./sha1.ts";

const encode = (value: string) => new TextEncoder().encode(value);

describe("git loose object decoder", () => {
  test("rejects an unknown object type", () => {
    expect(() => decodeObject(encode("unknown 3\0abc"))).toThrow(
      "Invalid git object header type",
    );
  });

  test("rejects a declared size that differs from the payload", () => {
    expect(() => decodeObject(encode("blob 5\0abc"))).toThrow(
      "declared size does not match content",
    );
  });

  test("accepts an exact object payload", () => {
    expect(decodeObject(encode("blob 3\0abc"))).toEqual({
      type: "blob",
      content: encode("abc"),
    });
  });
});

describe("scanCanonicalTree", () => {
  const id = new Uint8Array(20).fill(7);
  const raw = (...entries: Array<[string, string]>): Uint8Array =>
    concatBytes(
      ...entries.flatMap(([mode, name]) => [new TextEncoder().encode(`${mode} ${name}\0`), id]),
    );
  const scan = (content: Uint8Array): boolean => scanCanonicalTree(content, () => {});

  test("accepts what a push usually has", () => {
    const content = raw(
      ["100644", ".gitignore"], ["100755", "a"], ["100644", "a.b"], ["40000", "a0"],
      ["160000", "module"], ["120000", "z"],
    );
    // A file and a directory may begin the same, and names need not be ASCII.
    expect(scan(raw(["100644", "src"], ["100644", "src.ts"], ["40000", "srcs"]))).toBe(true);
    expect(scan(raw(["100644", "src-b"], ["100644", "src.ts"], ["40000", "src"]))).toBe(true);
    expect(scan(raw(["100644", "src"], ["100644", "src.ts"], ["40000", "src"]))).toBe(false);
    expect(scan(raw(["100644", "src"], ["40000", "src"]))).toBe(false);
    expect(scan(raw(["100664", "a~"], ["040000", "\u2026"], ["100644", "\u65e5\u672c"]))).toBe(true);
    const found: Array<[boolean, number]> = [];
    expect(scanCanonicalTree(content, (directory, _, at) => found.push([directory, at]))).toBe(true);
    expect(found.map(([directory]) => directory)).toEqual([false, false, false, true, false]);
    for (const [, at] of found) expect(content.subarray(at, at + 20)).toEqual(id);
    expect(scan(new Uint8Array())).toBe(true);
  });

  test("never accepts what the full check refuses", () => {
    const names = [
      "a", "a-b", "a.b", "a0", "A", "b", ".git", ".GIT", ".git.", ".git ", ".github", ".gi", "git~1",
      "..", ".", "", "a/b", "a\\b", "é", "\u{1f600}", ".git:x", ".g\u200cit", "ab", "abc",
      "a\\.git", "GIT~1", "git~2", "\ufeff.git", "a~1",
    ];
    const modes = ["100644", "40000", "040000", "100755", "100664", "120000", "160000", "1", "", "99"];
    let seed = 11;
    const random = (below: number): number =>
      ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) % below;
    let accepted = 0;
    for (let round = 0; round < 20_000; round++) {
      const entries = Array.from({ length: random(5) }, (): [string, string] => [
        modes[random(3) === 0 ? random(modes.length) : random(2)], names[random(names.length)],
      ]);
      if (random(2)) entries.sort(([, a], [, b]) => (a < b ? -1 : 1));
      let content = raw(...entries);
      if (random(8) === 0) content = content.subarray(0, random(content.length + 1));
      if (!scan(content)) continue;
      accepted += 1;
      assertCanonicalTree(content);
      const ids: number[] = [];
      scanCanonicalTree(content, (_, __, at) => ids.push(at));
      expect(ids.length).toBe(decodeTree(content).filter(({ mode }) => mode !== "160000").length);
    }
    expect(accepted).toBeGreaterThan(1000);
  });
});

describe("object ids", () => {
  test("are the same however they are calculated", async () => {
    const hasher = new ObjectHasher();
    for (const length of [0, 1, 54, 55, 56, 63, 64, 65, 1023, 1024, 1025, 4095, 4096, 4097, 70_000, 5000, 4 * 1024 * 1024 + 1]) {
      const content = new Uint8Array(length).map((_, i) => i * 31 + length);
      const expected = await hashObject("blob", content);
      expect(bytesToHex(await hasher.id("blob", content))).toBe(expected);
      const buffer = new Uint8Array(40 + length).fill(0xff);
      buffer.set(content, 40);
      expect(bytesToHex(await hasher.id("blob", buffer.subarray(40), true))).toBe(expected);
      expect(buffer.subarray(0, 8).every((byte) => byte === 0xff)).toBe(true);
      const pieces = new Sha1().update(new TextEncoder().encode(`blob ${length}\0`));
      for (let at = 0; at < length; at += 1009) pieces.update(content.subarray(at, at + 1009));
      expect(bytesToHex(pieces.digest())).toBe(expected);
    }
  });
});
