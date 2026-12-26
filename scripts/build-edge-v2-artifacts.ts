#!/usr/bin/env bun
/**
 * Emits the checked-in Edge Forms 2.0.0 Worker artifact and manifest under
 * `deploy/takoform-edge-v2/artifacts/` from the freshly built `dist/worker.js`.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SOURCE_WORKER = join(ROOT, "dist", "worker.js");
const ARTIFACTS_DIR = join(ROOT, "deploy", "takoform-edge-v2", "artifacts");
const TARGET_WORKER = join(ARTIFACTS_DIR, "worker.js");
const TARGET_MANIFEST = join(ARTIFACTS_DIR, "worker-manifest.json");

const DEFAULT_BASE_URL = process.env.EDGE_V2_ARTIFACT_BASE_URL?.replace(
  /\/+$/u,
  "",
);
if (
  !DEFAULT_BASE_URL ||
  !/^https:\/\/raw\.githubusercontent\.com\/takos-inc\/takos-git\/[0-9a-f]{40}\/deploy\/takoform-edge-v2\/artifacts$/u.test(
    DEFAULT_BASE_URL,
  )
) {
  throw new Error(
    "EDGE_V2_ARTIFACT_BASE_URL must pin the immutable raw GitHub artifact directory to a 40-character source commit SHA",
  );
}

const MAX_FILE_BYTES = 16 * 1024 * 1024;

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const rawBytes = await readFile(SOURCE_WORKER);
if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_FILE_BYTES) {
  throw new Error(
    `dist/worker.js size (${rawBytes.byteLength} bytes) is outside Worker/2.0.0 bounds`,
  );
}

await mkdir(ARTIFACTS_DIR, { recursive: true });
await writeFile(TARGET_WORKER, rawBytes);

const workerSha256 = sha256Hex(rawBytes);
const manifestJson =
  JSON.stringify(
    {
      entrypoint: "worker.js",
      files: [
        {
          path: "worker.js",
          url: `${DEFAULT_BASE_URL}/worker.js`,
          sha256: workerSha256,
          moduleType: "esm",
        },
      ],
    },
    null,
    2,
  ) + "\n";

await writeFile(TARGET_MANIFEST, manifestJson, "utf8");
const manifestSha256 = sha256Hex(Buffer.from(manifestJson, "utf8"));
console.log(
  JSON.stringify({
    workerBytes: rawBytes.byteLength,
    workerSha256,
    manifestSha256,
  }),
);
