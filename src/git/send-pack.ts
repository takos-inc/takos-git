/**
 * Builds the pack for a clone or a fetch. Entries go out as they are stored, so
 * this is mostly copying ranges of stored packs, and it never holds more than a
 * few of them.
 */

import { STORED_PACK_BYTES } from "./limits.ts";
import { encodePackEntry, packHeader } from "./pack.ts";
import type { RepositoryObjectStore } from "./packed-objects.ts";
import { Marks, ObjectGraph } from "./reachability.ts";
import { concatBytes, Sha1 } from "./sha1.ts";

/** Stored packs that are read before they are needed. */
const PACKS_AHEAD = 2;
/** Many entries are small, so they are sent together. */
const CHUNK_BYTES = 64 * 1024;
const MAX_PIECES = 1024;

/**
 * Everything that `wants` reach and the client does not have, as the pieces of a
 * pack. `common` are commits that the client has, and with them everything they
 * reach. With `thin`, it accepts deltas against objects that it has. A missing
 * file shows only when its turn comes.
 */
export async function packToSend(
  store: RepositoryObjectStore,
  wants: readonly string[],
  common: readonly string[],
  thin: boolean,
): Promise<AsyncGenerator<Uint8Array>> {
  const index = await store.packs.index();
  const graph = new ObjectGraph(store, index);
  const seen = new Marks();
  // Some of it may be missing here: a push that stopped half way left commits
  // behind, and the client has them from elsewhere.
  const clientHas = new Marks();
  const known = await graph.walk(
    common.map((id) => index.internId(id)),
    seen,
    { onMissing: () => undefined, limitDepth: false },
  );
  for (const ordinal of known) clientHas.add(ordinal);
  const wanted = await graph.walk(
    wants.map((id) => index.internId(id)),
    seen,
  );

  const sent = new Marks();
  for (const ordinal of wanted) sent.add(ordinal);
  const packed = index.objectsByPack((ordinal) => sent.has(ordinal));
  const loose = wanted.filter((ordinal) => !index.isStored(ordinal));
  const canCopy = (ordinal: number): boolean => {
    const base = index.base(ordinal);
    return base < 0 || sent.has(base) || (thin && clientHas.has(base));
  };

  async function* body(): AsyncGenerator<Uint8Array> {
    yield packHeader(wanted.length);
    const numbers = [...packed.keys()];
    for (const [i, number] of numbers.entries()) {
      for (const next of numbers.slice(i + 1, i + 1 + PACKS_AHEAD)) {
        // A failure shows when its turn comes.
        if (index.packs[next].bytes <= STORED_PACK_BYTES * 1.5) {
          store.packs.pack(index, next).catch(() => undefined);
        }
      }
      const pack = await store.packs.pack(index, number);
      // Neighbours in the stored pack go out as one piece.
      let start = 0;
      let end = 0;
      for (const ordinal of packed.get(number) as number[]) {
        const offset = index.offset(ordinal);
        if (canCopy(ordinal)) {
          if (offset !== end) {
            if (end > start) yield pack.subarray(start, end);
            start = offset;
          }
          end = offset + index.length(ordinal);
          continue;
        }
        if (end > start) yield pack.subarray(start, end);
        start = end = 0;
        yield await encodePackEntry(
          index.type(ordinal),
          await store.packs.content(index, ordinal),
        );
      }
      if (end > start) yield pack.subarray(start, end);
    }
    for await (const [ordinal, entry] of graph.entries(loose)) {
      if (!entry) throw graph.missing(ordinal);
      yield entry;
    }
  }

  async function* withChecksum(): AsyncGenerator<Uint8Array> {
    const checksum = new Sha1();
    let pieces: Uint8Array[] = [];
    let bytes = 0;
    for await (const piece of body()) {
      checksum.update(piece);
      pieces.push(piece);
      bytes += piece.byteLength;
      if (bytes < CHUNK_BYTES && pieces.length < MAX_PIECES) continue;
      yield concatBytes(...pieces);
      pieces = [];
      bytes = 0;
    }
    yield concatBytes(...pieces, checksum.digest());
  }
  return withChecksum();
}
