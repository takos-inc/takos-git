import { describe, expect, test } from "bun:test";

import { MAX_PACK_OBJECTS } from "./limits.ts";
import { deflate } from "./object-store.ts";
import { encodeCommitContent, hashObject } from "./object.ts";
import { findOlderHalf } from "./older-half.ts";
import { encodePackObjectHeader, PACK_OBJ } from "./pack-common.ts";
import { encodePackEntry, packHeader } from "./pack.ts";
import { concatBytes } from "./sha1.ts";

const WHO = { name: "T", email: "t@example", timestamp: 1_700_000_000, tzOffset: "+0000" };
const TREE = "1".repeat(40);

async function commits(
  count: number,
  message: string,
  first: readonly string[] = [],
): Promise<{ ids: string[]; contents: Uint8Array[] }> {
  const ids: string[] = [];
  const contents: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const content = encodeCommitContent({
      tree: TREE, parents: i === 0 ? [...first] : [ids[i - 1]],
      author: WHO, committer: WHO, message: `${message} ${i}`,
    });
    contents.push(content);
    ids.push(await hashObject("commit", content));
  }
  return { ids, contents };
}

describe("findOlderHalf", () => {
  test("names the middle of the longest line of first parents", async () => {
    const main = await commits(11, "main", ["2".repeat(40)]);
    const side = await commits(4, "side", [main.ids[3]]);
    const merge = encodeCommitContent({
      tree: TREE, parents: [main.ids[10], side.ids[3]],
      author: WHO, committer: WHO, message: "merge",
    });
    const mergeId = await hashObject("commit", merge);
    const entries = await Promise.all([
      encodePackEntry("commit", merge),
      encodePackEntry("tag", new TextEncoder().encode("any tag")),
      ...[...main.contents, ...side.contents].reverse()
        .map((content) => encodePackEntry("commit", content)),
      encodePackEntry("blob", new Uint8Array(10)),
    ]);
    const pack = concatBytes(packHeader(entries.length), ...entries);
    // merge, 10, 9 … 0: the seventh of twelve.
    expect(await findOlderHalf(pack, [side.ids[3], mergeId]))
      .toEqual({ tip: mergeId, commit: main.ids[5] });
    expect(await findOlderHalf(pack, [side.ids[1]]))
      .toEqual({ tip: side.ids[1], commit: main.ids[2] });
    expect(await findOlderHalf(pack, [main.ids[1]]))
      .toEqual({ tip: main.ids[1], commit: main.ids[0] });
    // The oldest one has nothing below it, and the other is not there.
    expect(await findOlderHalf(pack, [main.ids[0], "2".repeat(40)])).toBeNull();
    expect(await findOlderHalf(pack, [])).toBeNull();
    // It reads as far as the pack goes.
    const short = pack.subarray(0, 12 + concatBytes(...entries.slice(0, 7)).length + 20);
    expect(await findOlderHalf(short, [mergeId]))
      .toEqual({ tip: mergeId, commit: main.ids[10] });
    expect(await findOlderHalf(pack.subarray(0, 5), [mergeId])).toBeNull();
  });

  test("follows commits that are stored as deltas", async () => {
    const words = Array.from({ length: 40 }, (_, i) => (i * i * 7919).toString(36));
    const { ids, contents } = await commits(3, words.join(" "));
    const newest = await encodePackEntry("commit", contents[2]);
    const delta = new Uint8Array([
      contents[2].length & 127 | 128, contents[2].length >> 7,
      contents[1].length & 127 | 128, contents[1].length >> 7,
      // All of it as it is, from pieces that are given literally.
      ...Array.from({ length: Math.ceil(contents[1].length / 100) }, (_, i) => {
        const piece = contents[1].subarray(i * 100, i * 100 + 100);
        return [piece.length, ...piece];
      }).flat(),
    ]);
    const distance = newest.length;
    const second = concatBytes(
      encodePackObjectHeader(PACK_OBJ.OFS_DELTA, delta.length),
      new Uint8Array([((distance >> 7) - 1) | 128, distance & 127]),
      await deflate(delta),
    );
    const pack = concatBytes(
      packHeader(3), newest, second, await encodePackEntry("commit", contents[0]),
    );
    expect(distance).toBeGreaterThan(127);
    expect(await findOlderHalf(pack, [ids[2]]))
      .toEqual({ tip: ids[2], commit: ids[1] });
    expect(await findOlderHalf(pack, [ids[1]]))
      .toEqual({ tip: ids[1], commit: ids[0] });
  });

  test("goes by the newest 8 MiB of commits", async () => {
    const { ids, contents } = await commits(20, "long ".repeat(200_000));
    const entries = await Promise.all(
      contents.reverse().map((content) => encodePackEntry("commit", content)),
    );
    // Nine of a little under 1 MiB.
    expect(await findOlderHalf(concatBytes(packHeader(20), ...entries), [ids[19]]))
      .toEqual({ tip: ids[19], commit: ids[15] });
  });

  test("does not read a pack of empty commits to its end", async () => {
    const entry = await encodePackEntry("commit", new Uint8Array(0));
    const entries = new Uint8Array(entry.length * MAX_PACK_OBJECTS * 20);
    for (let at = 0; at < entries.length; at += entry.length) entries.set(entry, at);
    const started = performance.now();
    expect(await findOlderHalf(concatBytes(packHeader(1), entries), [TREE])).toBeNull();
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
