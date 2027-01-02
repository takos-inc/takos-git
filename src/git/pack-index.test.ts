import { describe, expect, test } from "bun:test";

import { encodeCommitContent, encodeTreeContent, hashObject } from "./object.ts";
import type { GitObjectType, TreeEntry } from "./git-objects.ts";
import { PACK_OBJ } from "./pack-common.ts";
import { PackIndex } from "./pack-index.ts";
import { hexToBytes } from "./sha1.ts";

const PERSON = { name: "Ada", email: "ada@example.com", timestamp: 1, tzOffset: "+0000" };
const fakeId = (n: number): string => n.toString(16).padStart(40, "0");

function references(index: PackIndex, ordinal: number): Array<[string, boolean]> {
  const found: Array<[string, boolean]> = [];
  index.forEachReference(ordinal, (target, directory) => {
    found.push([index.id(target), directory]);
  });
  return found;
}

/** Adds a tree that is stored in a pack, as a delta if a base is given. */
function addTree(index: PackIndex, entries: TreeEntry[], id: string, base = -1): number {
  const ordinal = index.internId(id);
  expect(index.describe(ordinal, "tree", encodeTreeContent(entries), base)).toBeNull();
  return ordinal;
}

function expected(entries: TreeEntry[]): Array<[string, boolean]> {
  return entries
    .filter((entry) => entry.mode !== "160000")
    .map((entry) => [entry.sha, entry.mode === "040000"]);
}

describe("PackIndex", () => {
  test("keeps the references of versions of a tree, however they differ", () => {
    let seed = 3;
    const random = (below: number): number =>
      ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 8) % below;
    const index = new PackIndex();
    let entries: TreeEntry[] = Array.from({ length: 300 }, (_, i) => ({
      mode: i % 7 === 0 ? "040000" : i % 31 === 0 ? "160000" : "100644",
      name: `entry-${String(i * 10).padStart(6, "0")}`,
      sha: fakeId(i + 1),
    }));
    let base = -1;
    const versions: Array<[number, TreeEntry[]]> = [];
    for (let version = 0; version < 60; version++) {
      entries = [...entries];
      for (let change = 0; change < 1 + random(6); change++) {
        const at = random(entries.length);
        const kind = random(4);
        if (kind === 0 && entries.length > 150) entries.splice(at, 1 + random(40));
        else if (kind === 1) {
          const entry = entries[at];
          const added = Array.from({ length: 1 + random(40) }, (_, i) => ({
            mode: "100644",
            name: `${entry.name}-${version}-${String(i).padStart(3, "0")}`,
            sha: fakeId(100_000 + version * 1000 + i),
          }));
          entries.splice(at + 1, 0, ...added);
          entries.sort((a, b) => (`${a.name}${a.mode === "040000" ? "/" : ""}` < `${b.name}${b.mode === "040000" ? "/" : ""}` ? -1 : 1));
        } else entries[at] = { ...entries[at], sha: fakeId(200_000 + version * 10 + change) };
      }
      const ordinal = addTree(index, entries, fakeId(900_000 + version), base);
      versions.push([ordinal, entries]);
      base = ordinal;
    }
    for (const [ordinal, content] of versions) {
      expect(references(index, ordinal)).toEqual(expected(content));
    }
    expect(index.depth(base)).toBe(59);

    // A walk may leave out what a version shares with one that it has seen.
    const [last, lastEntries] = versions.at(-1)!;
    const seen = new Set(expected(versions.at(-2)![1]).map(([id]) => id));
    const rest: string[] = [];
    index.forEachReference(last, (target) => rest.push(index.id(target)), (n) => n === versions.at(-2)![0]);
    expect(rest.length).toBeLessThan(lastEntries.length);
    for (const [id] of expected(lastEntries)) {
      expect(seen.has(id) || rest.includes(id)).toBe(true);
    }
  });

  async function smallIndex(): Promise<{ index: PackIndex; ids: string[] }> {
    const index = new PackIndex();
    const pack = index.addPack({ name: "first", bytes: 1000 });
    const ids: string[] = [];
    const add = async (type: GitObjectType, content: Uint8Array, base = -1) => {
      const id = await hashObject(type, content);
      const ordinal = index.internId(id);
      index.describe(ordinal, type, content, base);
      index.place(ordinal, pack, 12 + ids.length * 100, 100);
      ids.push(id);
      return ordinal;
    };
    const blob = new TextEncoder().encode("text");
    await add("blob", blob);
    const tree = encodeTreeContent([{ mode: "100644", name: "a", sha: ids[0] }]);
    await add("tree", tree);
    await add("commit", encodeCommitContent({
      tree: ids[1], parents: [fakeId(7)], author: PERSON, committer: PERSON, message: "m",
    }));
    return { index, ids };
  }

  test("survives being stored, and refuses a damaged file", async () => {
    const { index, ids } = await smallIndex();
    index.retired = [{ name: "old", at: 5 }];
    const file = await index.serialize();
    const read = await PackIndex.parse(file);
    expect(read.count).toBe(index.count);
    expect(read.packs).toEqual(index.packs);
    expect(read.retired).toEqual(index.retired);
    for (const id of ids) {
      const [a, b] = [index.ordinal(id), read.ordinal(id)];
      expect(read.isStored(b)).toBe(true);
      expect(read.type(b)).toBe(index.type(a));
      expect([read.offset(b), read.length(b), read.objectSize(b)])
        .toEqual([index.offset(a), index.length(a), index.objectSize(a)]);
      expect(references(read, b)).toEqual(references(index, a));
    }
    // The parent is only known by name.
    const parent = read.ordinal(fakeId(7));
    expect(read.isAvailable(parent)).toBe(false);
    expect(read.typeNumber(parent)).toBe(PACK_OBJ.COMMIT);
    expect(read.ordinal(fakeId(8))).toBe(-1);

    for (const at of [0, 40, file.length >> 1, file.length - 1]) {
      const damaged = file.slice();
      damaged[at] ^= 1;
      await expect(PackIndex.parse(damaged)).rejects.toThrow();
    }
    await expect(PackIndex.parse(file.slice(0, -4))).rejects.toThrow("damaged");
    const later = file.slice();
    later[4] = 2;
    await expect(PackIndex.parse(later)).rejects.toThrow("newer version");
  });

  test("takes over the packs of another index, without what it has", async () => {
    const { index: mine, ids } = await smallIndex();
    const { index: theirs } = await smallIndex();
    const extra = new TextEncoder().encode("more text");
    const id = await hashObject("blob", extra);
    const number = mine.addPack({ name: "second", bytes: 500 });
    const ordinal = mine.internId(id);
    mine.describe(ordinal, "blob", extra, mine.ordinal(ids[0]));
    mine.place(ordinal, number, 12, 40);

    const added = theirs.adopt(mine, new Set([number]));
    expect(theirs.packs.map(({ name }) => name)).toEqual(["first", "second"]);
    const copied = theirs.ordinal(id);
    expect(added).toEqual(new Set([theirs.pack(copied)]));
    expect(theirs.id(theirs.base(copied))).toBe(ids[0]);
    expect([theirs.offset(copied), theirs.length(copied), theirs.depth(copied)]).toEqual([12, 40, 1]);

    // Both have everything now; an empty pack does not stay in the file.
    const again = theirs.adopt(mine, new Set([number]));
    expect(again.size).toBe(1);
    const stored = await PackIndex.parse(await theirs.serialize());
    expect(stored.packs.map(({ name }) => name)).toEqual(["first", "second"]);
  });

  test("finds every id among many", () => {
    const index = new PackIndex();
    const ids = Array.from({ length: 5000 }, (_, i) => {
      const bytes = new Uint8Array(20);
      new DataView(bytes.buffer).setUint32(16, i);
      bytes[0] = i;
      return bytes;
    });
    const ordinals = ids.map((id) => index.intern(id));
    expect(new Set(ordinals).size).toBe(ids.length);
    for (const [i, id] of ids.entries()) expect(index.intern(id)).toBe(ordinals[i]);
    expect(hexToBytes(index.id(ordinals[4321]))).toEqual(ids[4321]);
  });
});
