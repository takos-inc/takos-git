/**
 * Hard resource budgets for the pure Git engine.
 *
 * A request has 128 MiB of memory. A push keeps the received pack (at most
 * 48 MiB), the objects needed to apply its deltas, the repository's index
 * (about 60 bytes per object, twice while it is written) and the packs being
 * written: measured, 70 MiB for a 44 MiB pack with 58,000 objects, and garbage
 * on top of that. A clone is sent pack by pack, so its size does not count here.
 */
export const MAX_GIT_OBJECT_BYTES = 32 * 1024 * 1024;
export const MAX_GIT_RAW_OBJECT_BYTES = MAX_GIT_OBJECT_BYTES + 128;
export const MAX_GIT_COMPRESSED_OBJECT_BYTES = 33 * 1024 * 1024;
export const MAX_TAG_OBJECT_BYTES = 64 * 1024;
/** One received pack. */
export const MAX_PACK_BYTES = 48 * 1024 * 1024;
export const MAX_PACK_OBJECTS = 100_000;
/**
 * Work, not memory: the objects of a received pack at full size, restored one
 * at a time. The 58,000 objects of a real 26 MiB pack are 760 MiB and take about
 * five seconds of processor time in all.
 */
export const MAX_PACK_RESTORED_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_DELTA_DEPTH = 50;
/** Objects that the refs of one repository may reach. */
export const MAX_REACHABLE_OBJECTS = 100_000;
/** The same, with what force pushes and deleted branches left behind. */
export const MAX_INDEXED_OBJECTS = 200_000;
export const MAX_TREE_DEPTH = 256;
export const MAX_TAG_PEEL_DEPTH = 10;
export const MAX_UPLOAD_PACK_REQUEST_BYTES = 1024 * 1024;
export const MAX_RECEIVE_PACK_REQUEST_BYTES = 64 * 1024 * 1024;

/**
 * The received pack, an object and what its delta applies to, which all have to
 * be in memory together. So the largest files go with smaller packs.
 */
export const MAX_PACK_WORKING_BYTES = 88 * 1024 * 1024;
/** Restored objects kept while reading a received pack. */
export const PACK_READER_CACHE_BYTES = 8 * 1024 * 1024;
/**
 * Packs are stored in files of about this size, so that showing one file of a
 * repository does not load all of it. A larger object has a file of its own.
 */
export const STORED_PACK_BYTES = 4 * 1024 * 1024;
/** Loose objects kept in memory by one request, compressed. */
export const LOOSE_CACHE_BYTES = 16 * 1024 * 1024;
/** Stored packs kept in memory by one request. */
export const PACK_CACHE_BYTES = 12 * 1024 * 1024;

export class GitResourceLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitResourceLimitError";
  }
}
