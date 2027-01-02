/**
 * Git packfile **writer** (format v2): the encoding shared by the packs in the
 * bucket and the packs sent to clients.
 */

import type { GitObjectType } from "./git-objects.ts";
import { concatBytes, hexToBytes, sha1 } from "./sha1.ts";
import { deflate } from "./object-store.ts";
import { encodePackObjectHeader, gitTypeToNumber, PACK_OBJ } from "./pack-common.ts";
import {
  GitResourceLimitError,
  MAX_GIT_OBJECT_BYTES,
  MAX_PACK_BYTES,
  MAX_PACK_OBJECTS,
  MAX_TAG_OBJECT_BYTES,
} from "./limits.ts";

export const PACK_HEADER_BYTES = 12;

export interface PackInputObject {
  readonly type: GitObjectType;
  readonly content: Uint8Array;
}

export function packHeader(objectCount: number): Uint8Array {
  const header = new Uint8Array(PACK_HEADER_BYTES);
  header.set(new TextEncoder().encode("PACK"), 0);
  const view = new DataView(header.buffer);
  view.setUint32(4, 2, false); // version 2
  view.setUint32(8, objectCount, false); // object count (big-endian)
  return header;
}

/** One complete object as a pack entry. */
export async function encodePackEntry(
  type: GitObjectType,
  content: Uint8Array,
): Promise<Uint8Array> {
  const maxObjectBytes =
    type === "tag" ? MAX_TAG_OBJECT_BYTES : MAX_GIT_OBJECT_BYTES;
  if (content.byteLength > maxObjectBytes) {
    throw new GitResourceLimitError(
      `pack: object exceeds the ${maxObjectBytes}-byte limit`,
    );
  }
  return concatBytes(
    encodePackObjectHeader(gitTypeToNumber(type), content.length),
    await deflate(content),
  );
}

/**
 * Head of an entry stored as a delta. It names its base by id, never by
 * distance, so the entry keeps its meaning wherever it is copied.
 */
export function packDeltaHeader(deltaBytes: number, baseId: string): Uint8Array {
  return concatBytes(
    encodePackObjectHeader(PACK_OBJ.REF_DELTA, deltaBytes),
    hexToBytes(baseId),
  );
}

/** Put the header and the checksum around entries. */
export async function assemblePack(
  entries: readonly Uint8Array[],
  objectCount: number,
): Promise<Uint8Array> {
  let length = PACK_HEADER_BYTES + 20;
  for (const entry of entries) length += entry.byteLength;
  const pack = new Uint8Array(length);
  pack.set(packHeader(objectCount));
  let offset = PACK_HEADER_BYTES;
  for (const entry of entries) {
    pack.set(entry, offset);
    offset += entry.byteLength;
  }
  pack.set(hexToBytes(await sha1(pack.subarray(0, offset))), offset);
  return pack;
}

/** Build a pack from objects in memory, none of them as a delta. */
export async function writePack(
  objects: readonly PackInputObject[],
): Promise<Uint8Array> {
  if (objects.length > MAX_PACK_OBJECTS) {
    throw new GitResourceLimitError(
      `pack: object count exceeds the ${MAX_PACK_OBJECTS}-entry limit`,
    );
  }
  const entries: Uint8Array[] = [];
  let encodedBytes = PACK_HEADER_BYTES + 20;
  for (const { type, content } of objects) {
    const entry = await encodePackEntry(type, content);
    encodedBytes += entry.byteLength;
    if (encodedBytes > MAX_PACK_BYTES) {
      throw new GitResourceLimitError(
        `pack: encoded output exceeds the ${MAX_PACK_BYTES}-byte limit`,
      );
    }
    entries.push(entry);
  }
  return assemblePack(entries, objects.length);
}
