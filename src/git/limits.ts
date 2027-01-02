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
 * Processor time that a push needs, estimated while its pack is read. A host may
 * stop a request that takes too long, Takoserver after ten seconds, and then the
 * person who pushes sees HTTP 503 without a reason. A Worker cannot measure its
 * own time, so the work is counted instead.
 *
 * In nanoseconds of the machine where workerd was measured with 17 pushes of real
 * histories, up to 92,000 objects, and 13 generated ones that each do a lot of one
 * thing. Of those that took over half a second, none took more than 9% longer than
 * estimated, and no real one took more than 17% less.
 */
export const PUSH_COST = {
  request: 60_000_000,
  object: 2_300,
  /** Finding, decompressing and storing what was received. */
  packByte: 11,
  /** Objects that came whole: decompressing and hashing them, at full size. */
  wholeByte: 1.3,
  /** Objects that came as deltas: putting together and hashing them. */
  restoredByte: 0.7,
  /** The instructions of deltas: decompressing and following them. */
  deltaByte: 9,
  /** Objects of the repository that deltas apply to: reading them. */
  externalByte: 8,
  /** Checking trees and following them, in addition. */
  treeByte: 2,
} as const;
/**
 * The slowest host measured takes up to 3.4 times as long, which makes this 8.5
 * seconds. A 47 MiB pack with 69,000 objects, 1 GiB at full size, is at 75%.
 */
export const MAX_PUSH_COST = 2_500_000_000;
export const MAX_DELTA_DEPTH = 50;
/** Objects that the refs of one repository may reach. */
export const MAX_REACHABLE_OBJECTS = 100_000;
/** The same, with what force pushes and deleted branches left behind. */
export const MAX_INDEXED_OBJECTS = 200_000;
export const MAX_TREE_DEPTH = 256;
export const MAX_TAG_PEEL_DEPTH = 10;
export const MAX_UPLOAD_PACK_REQUEST_BYTES = 1024 * 1024;
/** A pack, and the refs and the shallow commits before it. */
export const MAX_RECEIVE_PACK_REQUEST_BYTES = MAX_PACK_BYTES + 4 * 1024 * 1024;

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

/** The push would be fine in parts. The message goes on with how to do that. */
export class PushTooLargeError extends GitResourceLimitError {
  constructor(message: string) {
    super(message);
    this.name = "PushTooLargeError";
  }
}
