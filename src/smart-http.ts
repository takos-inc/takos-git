/**
 * Git Smart HTTP v0/v1 upload-pack + receive-pack implementation.
 *
 * Authentication and repo-prefix authorization stay in `worker.ts`. This file
 * owns protocol parsing, pack validation/storage, and all-or-nothing ref
 * updates for one receive-pack request.
 */

import type { ObjectStoreBinding } from "./git/types.ts";
import { looseObjectExists } from "./git/object-store.ts";
import { removeUnusedPacks } from "./git/pack-writer.ts";
import { pause, type RepositoryObjectStore } from "./git/packed-objects.ts";
import { packToSend } from "./git/send-pack.ts";
import { storePush } from "./git/store-push.ts";
import { parsePktLines, PKT_FLUSH, pktLineString } from "./git/pack-common.ts";
import { concatBytes } from "./git/sha1.ts";
import { findOlderHalf } from "./git/older-half.ts";
import {
  isValidRefName,
  readRepoRefs,
  readRepoRefsSnapshot,
  writeRepoRefs,
  type RefsDoc,
} from "./git/refs-store.ts";
import { repositoryObjectStore } from "./git/repo-object-store.ts";
import {
  GitResourceLimitError,
  MAX_PACK_BYTES,
  MAX_RECEIVE_PACK_REQUEST_BYTES,
  MAX_UPLOAD_PACK_REQUEST_BYTES,
  PushTooLargeError,
} from "./git/limits.ts";

const ZERO_OID = "0".repeat(40);
const OID = /^[0-9a-f]{40}$/;
const AGENT = "agent=takos-git/0.2";
const RECEIVE_CAPABILITIES = [
  "report-status",
  "delete-refs",
  "ofs-delta",
  "atomic",
  "object-format=sha1",
  AGENT,
].join(" ");
const MAX_REF_COMMANDS = 128;
/**
 * Most `have` lines one negotiation round looks up. Clients send their newest
 * commits first and give up after 256 misses, so a larger lookup finds nothing.
 */
const MAX_NEGOTIATED_HAVES = 256;
const HAVE_LOOKUP_BATCH = 16;
/** A longer pack is sent while it is read. */
const MAX_COLLECTED_PACK_BYTES = 16 * 1024 * 1024;
const MAX_REF_UPDATE_ATTEMPTS = 10;

export type GitService = "git-upload-pack" | "git-receive-pack";

function bytesToBody(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.slice().buffer as ArrayBuffer;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

interface AdvertisedRefs {
  readonly lines: Array<{ sha: string; name: string }>;
  readonly tips: Set<string>;
  readonly headSymref: string | null;
}

async function advertisedRefs(
  bucket: ObjectStoreBinding,
  repo: string,
): Promise<AdvertisedRefs> {
  const doc = await readRepoRefs(bucket, repo);
  const lines: Array<{ sha: string; name: string }> = [];
  const tips = new Set<string>();
  let headSymref: string | null = null;

  if (doc.defaultBranch) {
    const headRefName = `refs/heads/${doc.defaultBranch}`;
    const headRef = doc.refs.find((ref) => ref.name === headRefName);
    if (headRef) {
      headSymref = headRefName;
      lines.push({ sha: headRef.sha, name: "HEAD" });
      tips.add(headRef.sha);
    }
  }
  for (const ref of doc.refs) {
    lines.push({ sha: ref.sha, name: ref.name });
    tips.add(ref.sha);
  }
  return { lines, tips, headSymref };
}

function buildUploadAdvertisement(refs: AdvertisedRefs): Uint8Array {
  // Stateless HTTP negotiation needs the detailed ACK form: it tells the client
  // which commits to repeat in its next request.
  const capParts = [
    "multi_ack_detailed",
    "thin-pack",
    "object-format=sha1",
    AGENT,
  ];
  if (refs.headSymref) capParts.unshift(`symref=HEAD:${refs.headSymref}`);
  const caps = capParts.join(" ");
  const parts: Uint8Array[] = [
    pktLineString("# service=git-upload-pack\n"),
    PKT_FLUSH,
  ];
  if (refs.lines.length === 0) {
    parts.push(pktLineString(`${ZERO_OID} capabilities^{}\0${caps}\n`));
  } else {
    refs.lines.forEach((line, index) => {
      const suffix = index === 0 ? `\0${caps}` : "";
      parts.push(pktLineString(`${line.sha} ${line.name}${suffix}\n`));
    });
  }
  parts.push(PKT_FLUSH);
  return concatBytes(...parts);
}

function buildReceiveAdvertisement(refs: AdvertisedRefs): Uint8Array {
  const parts: Uint8Array[] = [
    pktLineString("# service=git-receive-pack\n"),
    PKT_FLUSH,
  ];
  const refsWithoutHead = refs.lines.filter((ref) => ref.name !== "HEAD");
  if (refsWithoutHead.length === 0) {
    parts.push(
      pktLineString(`${ZERO_OID} capabilities^{}\0${RECEIVE_CAPABILITIES}\n`),
    );
  } else {
    refsWithoutHead.forEach((line, index) => {
      const suffix = index === 0 ? `\0${RECEIVE_CAPABILITIES}` : "";
      parts.push(pktLineString(`${line.sha} ${line.name}${suffix}\n`));
    });
  }
  parts.push(PKT_FLUSH);
  return concatBytes(...parts);
}

function parseUploadPackRequest(body: Uint8Array): {
  wants: string[];
  haves: string[];
  done: boolean;
  thin: boolean;
} {
  const wants: string[] = [];
  const haves: string[] = [];
  let done = false;
  let thin = false;
  const decoder = new TextDecoder();
  for (const line of parsePktLines(body)) {
    if (!line.payload) continue;
    const text = decoder.decode(line.payload).trimEnd();
    if (text.startsWith("want ")) {
      const sha = text.slice(5, 45);
      if (OID.test(sha)) wants.push(sha);
      // Capabilities follow the first want.
      thin ||= text.slice(46).split(" ").includes("thin-pack");
    } else if (text.startsWith("have ")) {
      const sha = text.slice(5, 45);
      if (OID.test(sha)) haves.push(sha);
    } else if (text === "done") {
      done = true;
    }
  }
  return { wants, haves, done, thin };
}

/** The client's commits that this repository also has, in the order sent. */
async function commonCommits(
  objectStore: RepositoryObjectStore,
  haves: readonly string[],
): Promise<string[]> {
  const index = await objectStore.packs.index();
  const candidates = [...new Set(haves)].slice(0, MAX_NEGOTIATED_HAVES);
  const present = new Set(
    candidates.filter((sha) => index.isStored(index.ordinal(sha))),
  );
  // Only the newest commits can still be loose where there are packs.
  const unpacked = candidates.filter((sha) => !present.has(sha));
  const lookups =
    index.packs.length > 0 ? unpacked.slice(0, HAVE_LOOKUP_BATCH) : unpacked;
  for (let start = 0; start < lookups.length; start += HAVE_LOOKUP_BATCH) {
    await Promise.all(
      lookups.slice(start, start + HAVE_LOOKUP_BATCH).map(async (sha) => {
        if (await looseObjectExists(objectStore, sha)) present.add(sha);
      }),
    );
  }
  return candidates.filter((sha) => present.has(sha));
}

function uploadPackResult(body: Uint8Array | ReadableStream): Response {
  return new Response(body instanceof Uint8Array ? bytesToBody(body) : body, {
    status: 200,
    headers: {
      "content-type": "application/x-git-upload-pack-result",
      "cache-control": "no-cache",
    },
  });
}

export async function handleInfoRefs(
  bucket: ObjectStoreBinding,
  repo: string,
  service: GitService,
): Promise<Response> {
  const refs = await advertisedRefs(bucket, repo);
  const body =
    service === "git-upload-pack"
      ? buildUploadAdvertisement(refs)
      : buildReceiveAdvertisement(refs);
  return new Response(bytesToBody(body), {
    status: 200,
    headers: {
      "content-type": `application/x-${service}-advertisement`,
      "cache-control": "no-cache",
    },
  });
}

export async function handleUploadPack(
  bucket: ObjectStoreBinding,
  repo: string,
  requestBody: Uint8Array,
): Promise<Response> {
  if (requestBody.byteLength > MAX_UPLOAD_PACK_REQUEST_BYTES) {
    return json({ error: "upload_pack_too_large" }, 413);
  }
  const objectStore = repositoryObjectStore(bucket, repo);
  let parsed: ReturnType<typeof parseUploadPackRequest>;
  try {
    parsed = parseUploadPackRequest(requestBody);
  } catch {
    return json({ error: "invalid_upload_pack_request" }, 400);
  }
  const { wants, haves, done, thin } = parsed;
  if (wants.length === 0) return json({ error: "no_wants" }, 400);

  // Every want must be a tip advertised by this repository. The object store
  // is also repository-scoped, so object ownership and deletion stay local.
  const refs = await advertisedRefs(bucket, repo);
  for (const want of wants) {
    if (!refs.tips.has(want)) return json({ error: "invalid_want" }, 400);
  }

  const common = await commonCommits(objectStore, haves);
  // Without `done` the client is still negotiating. It expects only
  // acknowledgements; a pack here would break an ordinary `git pull`.
  if (!done) {
    return uploadPackResult(
      concatBytes(
        ...common.map((sha) => pktLineString(`ACK ${sha} common\n`)),
        pktLineString("NAK\n"),
      ),
    );
  }

  const last = common.at(-1);
  const collected = [pktLineString(last ? `ACK ${last}\n` : "NAK\n")];
  let chunks: AsyncGenerator<Uint8Array>;
  try {
    chunks = await packToSend(objectStore, wants, common, thin);
    // An ordinary answer is complete before it starts, so a failure is an error
    // status and not a broken connection.
    for (let bytes = 0; bytes <= MAX_COLLECTED_PACK_BYTES; ) {
      const { done, value } = await chunks.next();
      if (done) return uploadPackResult(concatBytes(...collected));
      collected.push(value);
      bytes += value.byteLength;
    }
  } catch (error) {
    if (error instanceof GitResourceLimitError) {
      return json({ error: "upload_pack_limit_exceeded" }, 413);
    }
    return json({ error: "repository_incomplete" }, 500);
  }
  return uploadPackResult(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const ready = collected.shift();
        if (ready) return controller.enqueue(ready);
        const { done, value } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel() {
        await chunks.return(undefined);
      },
    }),
  );
}

interface RefCommand {
  readonly oldSha: string;
  readonly newSha: string;
  readonly name: string;
}

/**
 * One applied ref update, handed to the optional post-apply hook after a
 * successful atomic receive-pack write. Consumed by the Actions push-trigger to
 * discover + queue workflow runs (best-effort; see {@link handleReceivePack}).
 */
export type AppliedRefUpdate = RefCommand;

interface ReceiveRequest {
  readonly commands: readonly RefCommand[];
  readonly capabilities: ReadonlySet<string>;
  /** Commits that the client has without their parents. */
  readonly shallow: ReadonlySet<string>;
  readonly pack: Uint8Array;
}

function parseReceiveRequest(body: Uint8Array): ReceiveRequest {
  const decoder = new TextDecoder();
  const commands: RefCommand[] = [];
  const shallow = new Set<string>();
  let capabilities: ReadonlySet<string> = new Set();
  let offset = 0;

  for (;;) {
    if (offset + 4 > body.length) throw new Error("truncated command pkt-line");
    const lengthText = decoder.decode(body.subarray(offset, offset + 4));
    if (!/^[0-9a-fA-F]{4}$/.test(lengthText)) {
      throw new Error("invalid command pkt-line length");
    }
    const length = Number.parseInt(lengthText, 16);
    if (length === 0) {
      offset += 4;
      break;
    }
    if (length < 4 || offset + length > body.length) {
      throw new Error("truncated command pkt-line");
    }
    if (commands.length >= MAX_REF_COMMANDS)
      throw new Error("too many ref commands");
    let line = decoder.decode(body.subarray(offset + 4, offset + length));
    offset += length;
    if (line.endsWith("\n")) line = line.slice(0, -1);

    // A shallow clone lists where its history ends before the commands.
    if (commands.length === 0 && line.startsWith("shallow ")) {
      const sha = line.slice("shallow ".length);
      if (!OID.test(sha)) throw new Error("malformed shallow line");
      shallow.add(sha);
      continue;
    }

    const nul = line.indexOf("\0");
    if (commands.length === 0 && nul !== -1) {
      capabilities = new Set(
        line
          .slice(nul + 1)
          .split(" ")
          .filter(Boolean),
      );
      line = line.slice(0, nul);
    } else if (nul !== -1) {
      throw new Error("capabilities are only valid on the first command");
    }
    const match = /^([0-9a-f]{40}) ([0-9a-f]{40}) (.+)$/.exec(line);
    if (!match) throw new Error("malformed ref command");
    const [, oldSha, newSha, name] = match;
    if (!isValidRefName(name)) throw new Error("invalid ref name");
    if (oldSha === ZERO_OID && newSha === ZERO_OID) {
      throw new Error("empty ref update");
    }
    if (commands.some((command) => command.name === name)) {
      throw new Error("duplicate ref command");
    }
    commands.push({ oldSha, newSha, name });
  }

  if (commands.length === 0) throw new Error("no ref commands");
  return { commands, capabilities, shallow, pack: body.subarray(offset) };
}

function receiveResponse(
  commands: readonly RefCommand[],
  failure?: string,
): Response {
  const safeFailure = failure?.replace(/[\0\r\n]/g, " ").slice(0, 500);
  const parts: Uint8Array[] = [pktLineString("unpack ok\n")];
  for (const command of commands) {
    parts.push(
      pktLineString(
        safeFailure
          ? `ng ${command.name} ${safeFailure}\n`
          : `ok ${command.name}\n`,
      ),
    );
  }
  parts.push(PKT_FLUSH);
  return new Response(bytesToBody(concatBytes(...parts)), {
    status: 200,
    headers: {
      "content-type": "application/x-git-receive-pack-result",
      "cache-control": "no-cache",
    },
  });
}

/**
 * Refuse a push that is too large in a way that gets the person further: with the
 * command that pushes the older half of it. Git shows one line for each ref.
 */
async function refuseLargePush(
  { commands, pack }: Pick<ReceiveRequest, "commands" | "pack">,
  reason: string,
): Promise<Response> {
  const branches = commands.filter(
    ({ name, newSha }) => name.startsWith("refs/heads/") && newSha !== ZERO_OID,
  );
  const half = await findOlderHalf(pack, branches.map(({ newSha }) => newSha));
  const branch = branches.find(({ newSha }) => newSha === half?.tip);
  return receiveResponse(
    commands,
    half && branch
      ? `${reason}; push the older half first: git push <remote> ` +
          `${half.commit.slice(0, 12)}:${branch.name}, then push again`
      : `${reason}; push fewer commits, or fewer files in one commit, at a time`,
  );
}

/** Answer a push that was longer than the limit, of which this is the beginning. */
export async function refuseLongPush(beginning: Uint8Array): Promise<Response> {
  try {
    return await refuseLargePush(
      parseReceiveRequest(beginning),
      `this push is larger than ${MAX_PACK_BYTES / 1024 / 1024} MiB`,
    );
  } catch (error) {
    return unpackFailure(
      error instanceof Error ? error.message : "invalid request",
    );
  }
}

function unpackFailure(message: string): Response {
  const safeMessage = message.replace(/[\0\r\n]/g, " ").slice(0, 160);
  return new Response(
    bytesToBody(
      concatBytes(pktLineString(`unpack ${safeMessage}\n`), PKT_FLUSH),
    ),
    {
      status: 200,
      headers: {
        "content-type": "application/x-git-receive-pack-result",
        "cache-control": "no-cache",
      },
    },
  );
}

/** Whether a ref moved since the client saw it. */
function isStale(doc: RefsDoc, commands: readonly RefCommand[]): boolean {
  const refs = new Map(doc.refs.map((ref) => [ref.name, ref.sha]));
  return commands.some(
    (command) => (refs.get(command.name) ?? ZERO_OID) !== command.oldSha,
  );
}

function nextRefsDoc(
  current: RefsDoc,
  commands: readonly RefCommand[],
): RefsDoc {
  const refs = new Map(current.refs.map((ref) => [ref.name, ref.sha]));
  for (const command of commands) {
    if (command.newSha === ZERO_OID) refs.delete(command.name);
    else refs.set(command.name, command.newSha);
  }
  const records = [...refs.entries()]
    .map(([name, sha]) => ({ name, sha }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const branches = records
    .filter((ref) => ref.name.startsWith("refs/heads/"))
    .map((ref) => ref.name.slice("refs/heads/".length));
  const defaultBranch =
    current.defaultBranch && branches.includes(current.defaultBranch)
      ? current.defaultBranch
      : branches.includes("main")
        ? "main"
        : (branches[0] ?? null);
  return { ...current, refs: records, defaultBranch };
}

export interface ReceivePackHooks {
  /**
   * Optional best-effort hook fired ONLY after the atomic refs-doc write
   * succeeds, with the applied ref commands. A throwing/rejecting hook never
   * affects the push result (it is caught and ignored). Absent by default, so the
   * clone/push path is unchanged when no hook is supplied.
   */
  readonly onApplied?: (
    updates: readonly AppliedRefUpdate[],
  ) => void | Promise<void>;
  /**
   * Optional per-ref authorization gate, evaluated for EVERY advertised ref
   * command BEFORE any object write or the R2 refs-doc CAS. Returning false for a
   * ref rejects the whole (atomic) push with `protected_ref`. This is where the
   * metadata plane's branch-protection rule engine enforces protected branches on
   * a direct push (`src/auth/acl.ts`); absent when no D1 plane is configured, so
   * the DB-less clone/push path is unchanged.
   */
  readonly authorizeRef?: (
    update: AppliedRefUpdate,
  ) =>
    | { readonly allow: boolean; readonly allowNonFastForward?: boolean }
    | boolean
    | Promise<
        | { readonly allow: boolean; readonly allowNonFastForward?: boolean }
        | boolean
      >;
}

export async function handleReceivePack(
  bucket: ObjectStoreBinding,
  repo: string,
  requestBody: Uint8Array,
  hooks?: ReceivePackHooks,
): Promise<Response> {
  if (requestBody.byteLength > MAX_RECEIVE_PACK_REQUEST_BYTES) {
    return refuseLongPush(requestBody);
  }
  const objectStore = repositoryObjectStore(bucket, repo);
  let receive: ReceiveRequest;
  try {
    receive = parseReceiveRequest(requestBody);
  } catch (error) {
    return unpackFailure(
      error instanceof Error ? error.message : "invalid request",
    );
  }

  if (!receive.capabilities.has("report-status")) {
    return receiveResponse(
      receive.commands,
      "report-status capability required",
    );
  }
  let snapshot = await readRepoRefsSnapshot(bucket, repo);
  if (!snapshot)
    return receiveResponse(receive.commands, "repository not found");
  // delete-refs advertises server support; clients do not echo it. Deletions
  // still pass the same old-SHA, per-ref authorization and atomic refs CAS.
  if (isStale(snapshot.doc, receive.commands)) {
    return receiveResponse(receive.commands, "stale ref value");
  }

  // Per-ref authorization (branch protection) BEFORE any object write or the R2
  // CAS. Every ref command must clear the gate; a single denial rejects the whole
  // atomic push. No-op when no hook is supplied (DB-less deploy).
  const forceAllowed = new Set<string>();
  if (hooks?.authorizeRef) {
    for (const command of receive.commands) {
      let authorization:
        | { readonly allow: boolean; readonly allowNonFastForward?: boolean }
        | boolean;
      try {
        authorization = await hooks.authorizeRef(command);
      } catch {
        authorization = false;
      }
      const allowed =
        typeof authorization === "boolean"
          ? authorization
          : authorization.allow;
      if (!allowed) {
        return receiveResponse(
          receive.commands,
          `protected ref: ${command.name}`,
        );
      }
      if (
        typeof authorization !== "boolean" &&
        authorization.allowNonFastForward === true
      ) {
        forceAllowed.add(command.name);
      }
    }
  }

  const changes = receive.commands.filter(({ newSha }) => newSha !== ZERO_OID);
  let packsMerged = false;
  try {
    if (
      receive.pack.length > 0 &&
      new TextDecoder().decode(receive.pack.subarray(0, 4)) !== "PACK"
    ) {
      throw new Error("missing PACK payload");
    }
    if (changes.length > 0) {
      packsMerged = await storePush(objectStore, {
        pack: receive.pack,
        refs: changes.map(({ name, oldSha, newSha }) => ({
          name,
          oldId: oldSha === ZERO_OID ? null : oldSha,
          newId: newSha,
          mayRewrite: forceAllowed.has(name),
        })),
        shallow: receive.shallow,
        currentTips: snapshot.doc.refs.map((ref) => ref.sha),
      });
    }
  } catch (error) {
    if (error instanceof PushTooLargeError) {
      return refuseLargePush(receive, error.message);
    }
    return receiveResponse(
      receive.commands,
      error instanceof Error ? error.message : "pack rejected",
    );
  }

  for (let attempt = 1; ; attempt++) {
    const written = await writeRepoRefs(
      bucket,
      repo,
      nextRefsDoc(snapshot.doc, receive.commands),
      snapshot.etag,
    );
    if (written) break;
    // Somebody moved another ref. A repository never loses objects, so the new tips
    // are as complete as they were and only the refs need another look. A push
    // that only deletes is not repeated: the person should see what changed.
    if (changes.length === 0 || attempt === MAX_REF_UPDATE_ATTEMPTS) {
      return receiveResponse(receive.commands, "concurrent ref update");
    }
    await pause(attempt);
    snapshot = await readRepoRefsSnapshot(bucket, repo);
    if (!snapshot) {
      return receiveResponse(receive.commands, "repository not found");
    }
    if (snapshot.doc.refs.length === 0) {
      // It may be a new repository of the same name, without these objects.
      return receiveResponse(receive.commands, "concurrent ref update");
    }
    if (isStale(snapshot.doc, receive.commands)) {
      return receiveResponse(receive.commands, "stale ref value");
    }
  }
  if (hooks?.onApplied) {
    // Best-effort: workflow discovery must never break a committed push.
    try {
      await hooks.onApplied(receive.commands);
    } catch {
      // swallow — refs already advanced authoritatively in R2.
    }
  }
  if (packsMerged) {
    // The push is done; a later one can repeat this.
    await removeUnusedPacks(objectStore).catch(() => undefined);
  }
  return receiveResponse(receive.commands);
}
