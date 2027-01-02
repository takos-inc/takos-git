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
  return concatBytes(packDeltaHeader(delta.length, baseId), await deflate(delta));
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
    await new PackReader(pack).read((object) => void found.push(object), {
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

  test("limits the work that a small pack can cause", async () => {
    const content = new Uint8Array(4 * MiB);
    const id = await hashObject("blob", content);
    const entry = await encodePackEntry("blob", content);
    const delta = await deltaEntry(id, appendDelta(content.length, ""));
    const pack = await packOf(entry, ...Array.from({ length: 520 }, () => delta));
    expect(pack.length).toBeLessThan(MiB);
    await expect(readAll(pack)).rejects.toThrow("restored objects exceed");
  });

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
