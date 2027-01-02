/** Copies objects between repositories, for forks and for syncing them. */

import { encodePackEntry } from "./pack.ts";
import { PackWriter } from "./pack-writer.ts";
import type { RepositoryObjectStore } from "./packed-objects.ts";
import { Marks, ObjectGraph } from "./reachability.ts";

/**
 * Store in `target` what `tips` reach in `source`, without what `haves` reach.
 * Nothing else of the source gets there: a stored delta is copied as it is only
 * if its base goes along or is there already. Returns how many objects were new.
 */
export async function copyReachable(
  source: RepositoryObjectStore,
  target: RepositoryObjectStore,
  tips: Iterable<string>,
  haves: Iterable<string>,
): Promise<number> {
  const from = await source.packs.index();
  const graph = new ObjectGraph(source, from);
  const seen = new Marks();
  await graph.walk(
    [...haves].map((id) => from.internId(id)),
    seen,
    { onMissing: () => undefined, limitDepth: false },
  );
  const wanted = await graph.walk(
    [...tips].map((id) => from.internId(id)),
    seen,
  );
  const included = new Marks();
  for (const ordinal of wanted) included.add(ordinal);

  const to = await target.packs.index();
  const isNew = (ordinal: number): boolean => {
    const known = to.ordinal(from.id(ordinal));
    return known < 0 || !to.isAvailable(known);
  };
  const writer = new PackWriter(target, to);
  let copied = 0;
  const packed = from.objectsByPack((ordinal) => included.has(ordinal));
  for (const ordinals of packed.values()) {
    for (const ordinal of ordinals) {
      // Bases go before their deltas, wherever they are stored.
      const chain: number[] = [];
      let next = ordinal;
      while (next >= 0 && included.has(next) && isNew(next)) {
        chain.push(next);
        next = from.base(next);
      }
      while (chain.length > 0) {
        const object = chain.pop() as number;
        const base = from.base(object);
        const isDelta = base >= 0 && !isNew(base);
        const entry =
          isDelta || base < 0
            ? await source.packs.entry(from, object)
            : await encodePackEntry(
                from.type(object),
                await source.packs.content(from, object),
              );
        await writer.add(to.copyFrom(from, object, isDelta), [entry]);
        copied += 1;
      }
    }
  }
  const loose = wanted.filter((n) => !from.isStored(n) && isNew(n));
  for await (const [ordinal, entry] of graph.entries(loose)) {
    if (!entry) throw graph.missing(ordinal);
    await writer.add(to.copyFrom(from, ordinal, false), [entry]);
    copied += 1;
  }
  await writer.finish();
  if (writer.added.size > 0) await target.packs.save(writer.added);
  return copied;
}
