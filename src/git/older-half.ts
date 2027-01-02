/**
 * Finds where to split a push that is too large for one request, so that the
 * answer can name a command that works.
 */

import { inflateZlibAt } from "./inflate-raw.ts";
import { MAX_PACK_OBJECTS } from "./limits.ts";
import { ObjectHasher } from "./object.ts";
import { PACK_OBJ } from "./pack-common.ts";
import { applyDelta, readObjectHeader, readOffsetVarint } from "./pack-reader.ts";
import { bytesToHex } from "./sha1.ts";

/** Commits are small: these are about 30,000 of them. */
const MAX_COMMIT_BYTES = 8 * 1024 * 1024;
const TEXT_DECODER = new TextDecoder();

/**
 * The commit in the middle of the longest line of first parents that the pack
 * has below one of the `tips`; null if no tip has a parent there. Git puts the
 * commits first, so the beginning of a pack is enough.
 */
export async function findOlderHalf(
  pack: Uint8Array,
  tips: readonly string[],
): Promise<{ readonly tip: string; readonly commit: string } | null> {
  const parents = await readFirstParents(pack);
  let longest: string[] = [];
  for (const tip of tips) {
    const line: string[] = [];
    for (
      let commit: string | undefined = tip;
      commit !== undefined && parents.has(commit);
      commit = parents.get(commit)
    ) line.push(commit);
    if (line.length > longest.length) longest = line;
  }
  return longest.length < 2
    ? null
    : { tip: longest[0], commit: longest[longest.length >> 1] };
}

/** First parents of the commits before the first tree or file of the pack. */
async function readFirstParents(
  pack: Uint8Array,
): Promise<Map<string, string | undefined>> {
  const parents = new Map<string, string | undefined>();
  const hasher = new ObjectHasher();
  const commits = new Map<number, Uint8Array>();
  let total = 0;
  try {
    for (
      let offset = 12, entry = 0;
      total < MAX_COMMIT_BYTES && entry < MAX_PACK_OBJECTS;
      entry++
    ) {
      const start = offset;
      const { typeNum, size, next } = readObjectHeader(pack, offset);
      offset = next;
      total += size;
      let base: Uint8Array | undefined;
      if (typeNum === PACK_OBJ.OFS_DELTA) {
        const distance = readOffsetVarint(pack, offset);
        offset = distance.next;
        base = commits.get(start - distance.value);
      }
      if (typeNum !== PACK_OBJ.COMMIT && typeNum !== PACK_OBJ.TAG && !base) break;
      const { output, bytesConsumed } = inflateZlibAt(
        pack, offset, Math.min(size, MAX_COMMIT_BYTES),
      );
      offset += bytesConsumed;
      if (typeNum === PACK_OBJ.TAG) continue;
      const content = base ? applyDelta(base, output, MAX_COMMIT_BYTES) : output;
      if (base) total += content.length;
      commits.set(start, content);
      // "tree <id>\n", and then "parent <id>\n" for each parent.
      const text = TEXT_DECODER.decode(content.subarray(46, 46 + 47));
      parents.set(
        bytesToHex(await hasher.id("commit", content)),
        /^parent ([0-9a-f]{40})$/.exec(text)?.[1],
      );
    }
  } catch {
    // The pack is cut off or damaged here. It is refused anyway.
  }
  return parents;
}
