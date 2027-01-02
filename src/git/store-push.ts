/**
 * Takes in the objects of a push: reads the pack, checks that every new tip is
 * complete, and stores what is new. Refs are not touched here; until they move,
 * nothing that was stored counts.
 */

import {
  GitResourceLimitError,
  MAX_DELTA_DEPTH,
  MAX_GIT_OBJECT_BYTES,
  MAX_REACHABLE_OBJECTS,
} from "./limits.ts";
import { decodeObject } from "./object.ts";
import { getLooseObject, looseObjectExists } from "./object-store.ts";
import { encodePackEntry, packDeltaHeader } from "./pack.ts";
import {
  encodePackObjectHeader,
  numberToGitType,
  PACK_OBJ,
} from "./pack-common.ts";
import type { PackIndex } from "./pack-index.ts";
import { type ExternalBase, PackReader } from "./pack-reader.ts";
import { mergeSmallPacks, PackWriter } from "./pack-writer.ts";
import type { RepositoryObjectStore } from "./packed-objects.ts";
import { Marks, ObjectGraph } from "./reachability.ts";

/** Files of an older repository that one push moves into packs on the side. */
const MAX_MOVED_FILES = 1000;
const LARGE_FILE_BYTES = 1024 * 1024;
/** Full copies of new objects that one push keeps until it writes them. */
const MAX_ENCODED_BYTES = 8 * 1024 * 1024;

export interface PushedRef {
  readonly name: string;
  /** What the ref points at now; null for a new ref. */
  readonly oldId: string | null;
  readonly newId: string;
  /** The ref may leave history behind. */
  readonly mayRewrite: boolean;
}

export interface Push {
  readonly pack: Uint8Array;
  readonly refs: readonly PushedRef[];
  /** Commits that the client has without their parents. */
  readonly shallow: ReadonlySet<string>;
  /** What the refs of the repository point at now. */
  readonly currentTips: readonly string[];
}

/** The objects of a received pack that the repository did not have. */
interface ReceivedObjects {
  /** Trees that Git would not accept from a client, and why. */
  readonly suspects: ReadonlyMap<number, Error>;
  /** Number and stored form of each object, in the order of the pack. */
  entries(): Generator<readonly [number, readonly Uint8Array[]]>;
}

const NOTHING_RECEIVED: ReceivedObjects = {
  suspects: new Map(),
  *entries() {},
};

/**
 * Throws with the reason, in words for the person who pushes, if refused.
 * Returns whether packs were merged, so that there may be files to remove.
 */
export async function storePush(
  store: RepositoryObjectStore,
  push: Push,
): Promise<boolean> {
  if (push.currentTips.length === 0) await store.packs.forgetLostPacks();
  const index = await store.packs.index();
  const graph = new ObjectGraph(store, index);
  const received =
    push.pack.length > 0
      ? await receiveObjects(store, index, push.pack)
      : NOTHING_RECEIVED;

  // Git's rule: what the current refs reach is complete, and the new tips have to
  // be complete down to there. Being in the store alone proves nothing, because
  // an earlier push may have stopped half way.
  const seen = new Marks();
  const published = await graph.walk(
    push.currentTips.map((id) => index.internId(id)),
    seen,
    { onMissing: () => undefined, limitDepth: false },
  );
  for (const [ordinal, problem] of received.suspects) {
    graph.problems.set(ordinal, problem);
    // A tree that the repository had already may be sent again.
    if (!seen.has(ordinal) && !(await looseObjectExists(store, index.id(ordinal)))) {
      throw problem;
    }
  }

  const tips = push.refs.map((ref) => index.internId(ref.newId));
  await graph.load([...new Set(tips)].filter((tip) => !index.isAvailable(tip)));
  if (!tips.every((tip) => index.isAvailable(tip))) {
    throw new Error("new ref target is missing");
  }
  const fresh = await graph.walk(tips, seen, {
    onMissing: (ordinal) => {
      const isParent = index.typeNumber(ordinal) === PACK_OBJ.COMMIT;
      throw push.shallow.size > 0 && isParent
        ? new Error("shallow update not allowed")
        : graph.missing(ordinal);
    },
  });
  await checkNewObjects(graph, fresh);
  if (published.length + fresh.length > MAX_REACHABLE_OBJECTS) {
    throw new GitResourceLimitError(
      `repository exceeds the ${MAX_REACHABLE_OBJECTS}-object limit`,
    );
  }
  push.refs.forEach((ref, i) => checkBranch(index, ref, tips[i]));

  const writer = new PackWriter(store, index);
  for (const [ordinal, parts] of received.entries()) {
    await writer.add(ordinal, parts);
  }
  await moveLooseObjects(graph, [...published, ...fresh], writer);
  if (writer.isEmpty) return false;
  const merged = await mergeSmallPacks(store, index, writer);
  await writer.finish();
  await store.packs.save(writer.added);
  return merged;
}

/**
 * Whether a new delta may be stored against this object. Reading one object must
 * not lead through many packs, so the chain may leave the push only once. For a
 * large file another full copy would be worse than that, and so would more full
 * copies than there is room for.
 */
function canBeBase(
  index: PackIndex,
  ordinal: number,
  hasRoom: boolean,
): boolean {
  if (index.isHeld(ordinal)) return index.depth(ordinal) < MAX_DELTA_DEPTH;
  if (!index.isStored(ordinal)) return false;
  if (!hasRoom) return true;
  return (
    index.depth(ordinal) < MAX_DELTA_DEPTH &&
    (index.objectSize(ordinal) > LARGE_FILE_BYTES ||
      lastPack(index, ordinal) === index.pack(ordinal))
  );
}

/** The pack where the chain of deltas that leads to this object ends. */
function lastPack(index: PackIndex, ordinal: number): number {
  let last = ordinal;
  for (let next = ordinal; next >= 0; next = index.base(next)) last = next;
  return index.pack(last);
}

/** Restore and describe every object of the pack, and note how to store it. */
async function receiveObjects(
  store: RepositoryObjectStore,
  index: PackIndex,
  pack: Uint8Array,
): Promise<ReceivedObjects> {
  const reader = new PackReader(pack);
  const ordinals = new Uint32Array(reader.count);
  const isNew = new Uint8Array(reader.count);
  // Deltas that are stored in full, because of what they were made against.
  const encoded = new Map<number, Uint8Array>();
  let encodedBytes = 0;
  const suspects = new Map<number, Error>();

  await reader.read(
    async ({ entry, type, content, id, base }) => {
      const ordinal = index.intern(id);
      ordinals[entry] = ordinal;
      if (index.isAvailable(ordinal)) return;
      isNew[entry] = 1;

      let baseOrdinal = -1;
      if (base) {
        baseOrdinal =
          "entry" in base ? ordinals[base.entry] : index.ordinal(base.id);
        if (!canBeBase(index, baseOrdinal, encodedBytes < MAX_ENCODED_BYTES)) {
          baseOrdinal = -1;
          const whole = await encodePackEntry(type, content);
          encoded.set(entry, whole);
          encodedBytes += whole.byteLength;
        }
      }
      const problem = index.describe(ordinal, type, content, baseOrdinal);
      if (problem && type === "tree") suspects.set(ordinal, problem);
    },
    {
      externalBase: async (id): Promise<ExternalBase | null> => {
        const ordinal = index.ordinal(id);
        if (index.isStored(ordinal)) {
          return store.packs.read({ index, ordinal }, MAX_GIT_OBJECT_BYTES);
        }
        const raw = await getLooseObject(store, id);
        return raw ? decodeObject(raw) : null;
      },
      orderBases: async (ids) => {
        const bases = ids.map((id) => {
          const ordinal = index.ordinal(id);
          const isStored = index.isStored(ordinal);
          return {
            id,
            ordinal,
            first: isStored ? index.pack(ordinal) : -1,
            last: isStored ? lastPack(index, ordinal) : -1,
          };
        });
        await store.packs.preload(index, bases.map(({ ordinal }) => ordinal));
        return bases
          .sort((a, b) => a.first - b.first || a.last - b.last)
          .map(({ id }) => id);
      },
    },
  );
  return {
    suspects,
    *entries() {
      for (let entry = 0; entry < reader.count; entry++) {
        if (isNew[entry] === 0) continue;
        const ordinal = ordinals[entry];
        const whole = encoded.get(entry);
        if (whole) {
          yield [ordinal, [whole]];
          continue;
        }
        const { bytes, size } = reader.compressed(entry);
        const base = index.base(ordinal);
        const header =
          base >= 0
            ? packDeltaHeader(size, index.idBytes(base))
            : encodePackObjectHeader(index.typeNumber(ordinal), size);
        yield [ordinal, [header, bytes]];
      }
    },
  };
}

/** Every new object exists, is well formed, and is what its referrers expect. */
async function checkNewObjects(
  graph: ObjectGraph,
  fresh: readonly number[],
): Promise<void> {
  const { index } = graph;
  const files = fresh.filter((ordinal) => !index.isAvailable(ordinal));
  if (files.length > 0) await graph.load(files);
  for (const ordinal of files) {
    if (!index.isAvailable(ordinal)) throw graph.missing(ordinal);
  }

  const checked = new Marks();
  for (const ordinal of fresh) {
    const type = index.typeNumber(ordinal);
    if (index.isMalformed(ordinal)) {
      throw (
        graph.problems.get(ordinal) ??
        new Error(`malformed ${index.type(ordinal)}: ${index.id(ordinal)}`)
      );
    }
    if (type === PACK_OBJ.TAG) continue; // A tag may name anything.
    const other = type === PACK_OBJ.COMMIT ? PACK_OBJ.COMMIT : PACK_OBJ.BLOB;
    let isRoot = type === PACK_OBJ.COMMIT; // A commit names its tree first.
    index.forEachReference(
      ordinal,
      (target, directory) => {
        const expected = isRoot || directory ? PACK_OBJ.TREE : other;
        isRoot = false;
        if (index.typeNumber(target) !== expected) {
          throw new Error(
            `object is not a ${numberToGitType(expected)}: ${index.id(target)}`,
          );
        }
      },
      (base) => checked.has(base),
    );
    checked.add(ordinal);
  }
}

function checkBranch(index: PackIndex, ref: PushedRef, tip: number): void {
  if (!ref.name.startsWith("refs/heads/")) return;
  if (index.typeNumber(tip) !== PACK_OBJ.COMMIT || index.isMalformed(tip)) {
    throw new Error("branch target is not a valid commit");
  }
  if (ref.oldId === null || ref.mayRewrite) return;
  const old = index.ordinal(ref.oldId);
  const visited = new Marks();
  const pending = [tip];
  while (pending.length > 0) {
    const commit = pending.pop() as number;
    if (commit === old) return;
    if (visited.has(commit)) continue;
    visited.add(commit);
    for (const parent of index.parents(commit)) pending.push(parent);
  }
  throw new Error("non-fast-forward branch update");
}

/**
 * Put loose objects that refs reach into the packs of this push, so that the
 * next request finds them there. Commits and trees were read anyway; files are
 * added up to a limit, and the following pushes take the rest. The loose copies
 * stay for requests that read an earlier index.
 */
async function moveLooseObjects(
  graph: ObjectGraph,
  reachable: readonly number[],
  writer: PackWriter,
): Promise<void> {
  const { index } = graph;
  const files: number[] = [];
  for (const ordinal of reachable) {
    if (index.isAvailable(ordinal)) continue;
    files.push(ordinal);
    if (files.length >= MAX_MOVED_FILES) break;
  }
  const step = 64;
  for (let i = 0; i < files.length && graph.hasRoom; i += step) {
    await graph.load(files.slice(i, i + step));
  }
  for await (const [ordinal, entry] of graph.entries(graph.held())) {
    if (entry) await writer.add(ordinal, [entry]);
  }
}
