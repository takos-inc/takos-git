import { describe, expect, test } from "bun:test";

import { inflateZlibAt } from "./inflate-raw.ts";
import { deflate } from "./object-store.ts";
import { hashObject } from "./object.ts";
import { encodePackEntry, packDeltaHeader, packHeader } from "./pack.ts";
import { encodePackObjectHeader, PACK_OBJ } from "./pack-common.ts";
import { PackReader, type RestoredObject } from "./pack-reader.ts";
import { bytesToHex, concatBytes, hexToBytes, sha1 } from "./sha1.ts";

const MiB = 1024 * 1024;

async function packOf(...entries: Uint8Array[]): Promise<Uint8Array> {
  const body = concatBytes(packHeader(entries.length), ...entries);
  return concatBytes(body, hexToBytes(await sha1(body)));
}

function size(value: number): number[] {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value & 127) | 128);
  return [...bytes, value];
}

/** Everything of the base, in copies of at most 64 KiB, then `text`. */
function appendDelta(baseSize: number, text: string): Uint8Array {
  const added = new TextEncoder().encode(text);
  const copies: number[] = [];
  for (let offset = 0; offset < baseSize; offset += 65536) {
    const length = Math.min(65536, baseSize - offset);
    copies.push(
      0x80 | 0x0f | (length === 65536 ? 0 : 0x30),
      offset & 255, (offset >> 8) & 255, (offset >> 16) & 255, offset >>> 24,
      ...(length === 65536 ? [] : [length & 255, length >> 8]),
    );
  }
  return new Uint8Array([
    ...size(baseSize), ...size(baseSize + added.length), ...copies,
    ...(added.length ? [added.length, ...added] : []),
  ]);
}

async function deltaEntry(baseId: string, delta: Uint8Array): Promise<Uint8Array> {
  return concatBytes(packDeltaHeader(delta.length, hexToBytes(baseId)), await deflate(delta));
}

async function readAll(pack: Uint8Array): Promise<string[]> {
  const ids: string[] = [];
  await new PackReader(pack).read(({ entry, id }) => {
    ids[entry] = bytesToHex(id);
  });
  return ids;
}

describe("PackReader", () => {
  test("restores again what no longer fits in its cache", async () => {
    // Three files of 7 MiB, each with a chain of versions and a second branch.
    const entries: Uint8Array[] = [];
    const ids: string[] = [];
    for (let file = 0; file < 3; file++) {
      const content = new Uint8Array(7 * MiB).fill(file + 1);
      const root = await hashObject("blob", content);
      entries.push(await encodePackEntry("blob", content));
      ids.push(root);
      for (const branch of ["a", "b"]) {
        let base = root;
        let version = content;
        for (let i = 0; i < 2; i++) {
          const text = `${branch}${i}`;
          entries.push(await deltaEntry(base, appendDelta(version.length, text)));
          version = concatBytes(version, new TextEncoder().encode(text));
          base = await hashObject("blob", version);
          ids.push(base);
        }
      }
    }
    const pack = await packOf(...entries);
    expect(await readAll(pack)).toEqual(ids);

    const reader = new PackReader(pack);
    await reader.read(() => {});
    for (const entry of [2, 14, 7]) {
      expect(await hashObject("blob", await reader.content(entry))).toBe(ids[entry]);
    }
  });

  test("asks once for each base outside the pack, in the order given", async () => {
    const bases = ["one", "two", "three"].map((text) => new TextEncoder().encode(text));
    const baseIds = await Promise.all(bases.map((base) => hashObject("blob", base)));
    const pack = await packOf(
      ...(await Promise.all(
        [0, 1, 2, 0].map((n, i) =>
          deltaEntry(baseIds[n], appendDelta(bases[n].length, `-${i}`)),
        ),
      )),
    );
    const asked: string[] = [];
    const found: RestoredObject[] = [];
    await new PackReader(pack).read((object) => void found.push({ ...object, content: object.content.slice() }), {
      orderBases: async (ids) => ids.sort().reverse(),
      externalBase: async (id) => {
        asked.push(id);
        return { type: "blob", content: bases[baseIds.indexOf(id)] };
      },
    });
    expect(asked).toEqual([...baseIds].sort().reverse());
    expect(found).toHaveLength(4);
    for (const { entry, content, base } of found) {
      const n = [0, 1, 2, 0][entry];
      expect(base).toEqual({ id: baseIds[n] });
      expect(new TextDecoder().decode(content)).toBe(`${["one", "two", "three"][n]}-${entry}`);
    }
    await expect(readAll(pack)).rejects.toThrow("could not be resolved");
  });

  test("finds what each delta applies to, in whatever order they come", async () => {
    let seed = 11;
    const random = (below: number): number =>
      ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 4) % below;
    // 60 files with 1 to 9 versions that do not fit in the cache together.
    type Version = { entry: number; id: string; content: Uint8Array; at: number };
    const files: Version[][] = Array.from({ length: 60 }, () => []);
    const entries: Uint8Array[] = [];
    const expected: Version[] = [];
    let at = 12;
    for (let entry = 0; entry < 300; entry++) {
      const versions = files[random(files.length)];
      const base = versions[random(versions.length)];
      let content: Uint8Array;
      let encoded: Uint8Array;
      if (!base) {
        content = new Uint8Array(1 + random(300_000)).fill(entry);
        encoded = await encodePackEntry("blob", content);
      } else {
        const text = `version ${entry}`;
        content = concatBytes(base.content, new TextEncoder().encode(text));
        const delta = appendDelta(base.content.length, text);
        const distance: number[] = [(at - base.at) & 127];
        for (let rest = (at - base.at) >> 7; rest > 0; rest >>= 7) {
          distance.unshift((--rest & 127) | 128);
        }
        encoded = random(3) === 0
          ? await deltaEntry(base.id, delta)
          : concatBytes(
              encodePackObjectHeader(PACK_OBJ.OFS_DELTA, delta.length),
              new Uint8Array(distance), await deflate(delta),
            );
      }
      const version = { entry, id: await hashObject("blob", content), content, at };
      versions.push(version);
      expected.push(version);
      entries.push(encoded);
      at += encoded.length;
    }
    expect(expected.reduce((sum, { content }) => sum + content.length, 0))
      .toBeGreaterThan(30 * MiB);

    const reader = new PackReader(await packOf(...entries));
    const order: number[] = [];
    await reader.read(({ entry, id, content, base }) => {
      order.push(entry);
      expect(bytesToHex(id)).toBe(expected[entry].id);
      expect(Buffer.compare(content, expected[entry].content)).toBe(0);
      if (base) expect("entry" in base && order.includes(base.entry)).toBe(true);
    });
    expect([...order].sort((a, b) => a - b)).toEqual(expected.map(({ entry }) => entry));
    // Some had to wait for a file that was no longer at hand.
    expect(order).not.toEqual(expected.map(({ entry }) => entry));
    for (const entry of [299, 0, 150, 299]) {
      expect(Buffer.compare(await reader.content(entry), expected[entry].content)).toBe(0);
    }
  });

  test("limits the work that a small pack can cause", async () => {
    const content = new Uint8Array(4 * MiB);
    const id = await hashObject("blob", content);
    const entry = await encodePackEntry("blob", content);
    const delta = await deltaEntry(id, appendDelta(content.length, ""));
    const pack = await packOf(entry, ...Array.from({ length: 900 }, () => delta));
    expect(pack.length).toBeLessThan(MiB);
    await expect(readAll(pack)).rejects.toThrow("too much work for one request");
  }, 60_000);

  test("refuses a delta that does not fit in memory next to the pack", async () => {
    const noise = new Uint8Array(25 * MiB);
    for (let at = 0; at < noise.length; at += 65536) {
      crypto.getRandomValues(noise.subarray(at, at + 65536));
    }
    const content = new Uint8Array(31 * MiB + MiB / 2);
    const delta = await deltaEntry(
      await hashObject("blob", content), appendDelta(content.length, "x"),
    );
    const small = await packOf(await encodePackEntry("blob", content), delta);
    expect(await readAll(small)).toHaveLength(2);
    const large = await packOf(
      await encodePackEntry("blob", noise), await encodePackEntry("blob", content), delta,
    );
    await expect(readAll(large)).rejects.toThrow("delta: target exceeds");
  });

  test("refuses streams that Git would not read", async () => {
    const content = new TextEncoder().encode("some text");
    const stream = await deflate(content);
    const header = encodePackObjectHeader(PACK_OBJ.BLOB, content.length);
    expect(await readAll(await packOf(concatBytes(header, stream)))).toHaveLength(1);

    // Shorter or longer than announced, whole or as a delta.
    const id = await hashObject("blob", content);
    const delta = appendDelta(content.length, "!");
    for (const difference of [1, -1]) {
      const whole = concatBytes(
        encodePackObjectHeader(PACK_OBJ.BLOB, content.length + difference), stream,
      );
      await expect(readAll(await packOf(whole))).rejects.toThrow("inflate");
      const part = concatBytes(
        packDeltaHeader(delta.length + difference, hexToBytes(id)), await deflate(delta),
      );
      await expect(readAll(await packOf(concatBytes(header, stream), part)))
        .rejects.toThrow("inflate");
    }

    const damaged = stream.slice();
    damaged[damaged.length - 1] ^= 1;
    await expect(readAll(await packOf(concatBytes(header, damaged))))
      .rejects.toThrow("adler32 mismatch");
    const dictionary = concatBytes(
      new Uint8Array([0x78, 0xbb, 0, 0, 0, 1]), stream.subarray(2),
    );
    expect(() => inflateZlibAt(dictionary, 0)).toThrow("preset dictionaries");
    expect(() => inflateZlibAt(new Uint8Array([0x88, 0x1c, 3, 0]), 0)).toThrow("window size");
  });
});
