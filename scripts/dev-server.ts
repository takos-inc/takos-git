#!/usr/bin/env bun
/**
 * Local development and Docker self-host server for takos-git.
 *
 * Runs the real takos-git Worker backed by:
 *   - FileSystemObjectStore (`DATA_DIR/objects`) implementing `ObjectStoreBinding`
 *     with SHA-256 ETag compare-and-swap (CAS)
 *   - Persistent `bun:sqlite` D1 adapter (`DATA_DIR/metadata.sqlite`) via `FakeD1`
 *   - Built SPA assets from `web/dist` (when present) or embedded in `dist/worker.js`
 *     when `TAKOS_GIT_USE_BUILT_WORKER=1`
 */

import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { FakeD1 } from "../src/db/fake.ts";
import type {
  ObjectStoreBinding,
  ObjectStoreListResult,
  ObjectStoreObjectBody,
  ObjectStoreObjectHead,
  ObjectStorePutOptions,
} from "../src/git/types.ts";
import type { AssetFetcher, Env } from "../src/worker.ts";
import defaultWorker from "../src/worker.ts";

interface StoredMeta {
  key: string;
  etag: string;
  size: number;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function toBytes(
  value: Uint8Array | ArrayBuffer | ReadableStream | string,
): Promise<Uint8Array> {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  const reader = (value as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export class FileSystemObjectStore implements ObjectStoreBinding {
  readonly #rootDir: string;
  #locks = new Map<string, Promise<void>>();

  constructor(rootDir: string) {
    this.#rootDir = resolve(rootDir);
    mkdirSync(this.#rootDir, { recursive: true });
  }

  #paths(key: string): { dir: string; data: string; meta: string } {
    const hash = sha256Hex(key);
    const dir = join(this.#rootDir, hash.slice(0, 2));
    return {
      dir,
      data: join(dir, `${hash}.bin`),
      meta: join(dir, `${hash}.meta.json`),
    };
  }

  async #withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const chained = previous.then(() => next);
    this.#locks.set(key, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.#locks.get(key) === chained) {
        this.#locks.delete(key);
      }
    }
  }

  async #readMeta(key: string): Promise<StoredMeta | null> {
    const { meta } = this.#paths(key);
    const file = Bun.file(meta);
    if (!(await file.exists())) return null;
    return (await file.json()) as StoredMeta;
  }

  async head(key: string): Promise<ObjectStoreObjectHead | null> {
    const meta = await this.#readMeta(key);
    if (!meta) return null;
    return { key: meta.key, etag: meta.etag };
  }

  async get(key: string): Promise<ObjectStoreObjectBody | null> {
    const meta = await this.#readMeta(key);
    if (!meta) return null;
    const { data } = this.#paths(key);
    const file = Bun.file(data);
    if (!(await file.exists())) return null;
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
      key: meta.key,
      etag: meta.etag,
      size: bytes.byteLength,
      async arrayBuffer(): Promise<ArrayBuffer> {
        return bytes.slice().buffer;
      },
    };
  }

  async put(
    key: string,
    value: Uint8Array | ArrayBuffer | ReadableStream | string,
    options?: ObjectStorePutOptions,
  ): Promise<ObjectStoreObjectHead | null> {
    const bytes = await toBytes(value);
    return this.#withKeyLock(key, async () => {
      const current = await this.#readMeta(key);
      if (options?.onlyIf) {
        const { etagMatches, etagDoesNotMatch } = options.onlyIf;
        if (etagMatches !== undefined) {
          if (!current || current.etag !== etagMatches) return null;
        }
        if (etagDoesNotMatch !== undefined) {
          if (etagDoesNotMatch === "*" && current !== null) return null;
          if (current !== null && current.etag === etagDoesNotMatch) return null;
        }
      }

      const { dir, data, meta } = this.#paths(key);
      mkdirSync(dir, { recursive: true });
      const etag = sha256Hex(bytes);
      const nonce = randomBytes(6).toString("hex");
      const dataTmp = `${data}.${nonce}.tmp`;
      const metaTmp = `${meta}.${nonce}.tmp`;
      await Bun.write(dataTmp, bytes);
      const stored: StoredMeta = { key, etag, size: bytes.byteLength };
      await Bun.write(metaTmp, JSON.stringify(stored));
      renameSync(dataTmp, data);
      renameSync(metaTmp, meta);
      return { key, etag };
    });
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      await this.#withKeyLock(key, async () => {
        const { data, meta } = this.#paths(key);
        rmSync(data, { force: true });
        rmSync(meta, { force: true });
      });
    }
  }

  async list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
  }): Promise<ObjectStoreListResult> {
    const prefix = options?.prefix ?? "";
    const limit = Math.max(1, Math.min(options?.limit ?? 1000, 1000));
    const keys: string[] = [];

    if (existsSync(this.#rootDir)) {
      for (const bucket of readdirSync(this.#rootDir)) {
        const bucketDir = join(this.#rootDir, bucket);
        let entries: string[];
        try {
          entries = readdirSync(bucketDir);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.endsWith(".meta.json")) continue;
          try {
            const meta = (await Bun.file(join(bucketDir, entry)).json()) as StoredMeta;
            if (meta.key.startsWith(prefix)) keys.push(meta.key);
          } catch {
            // Skip concurrently removed metadata files.
          }
        }
      }
    }

    keys.sort();
    const startIndex = options?.cursor
      ? keys.findIndex((k) => k > options.cursor!)
      : 0;
    const filtered = startIndex === -1 ? [] : keys.slice(startIndex);
    const page = filtered.slice(0, limit);
    const truncated = filtered.length > limit;
    return {
      objects: page.map((key) => ({ key })),
      truncated,
      ...(truncated && page.length > 0 ? { cursor: page[page.length - 1] } : {}),
    };
  }
}

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function isRegularFileWithinRoot(candidate: string, realRoot: string): string | null {
  try {
    const resolved = realpathSync(candidate);
    if (resolved !== realRoot && !resolved.startsWith(`${realRoot}/`)) {
      return null;
    }
    if (!statSync(resolved).isFile()) return null;
    return resolved;
  } catch {
    return null;
  }
}

export function createDirAssetFetcher(distDir: string): AssetFetcher | undefined {
  const root = resolve(distDir);
  if (!existsSync(root)) return undefined;
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return undefined;
  }
  const indexPath = isRegularFileWithinRoot(join(realRoot, "index.html"), realRoot);
  if (!indexPath) return undefined;

  return {
    async fetch(request: Request): Promise<Response> {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(JSON.stringify({ error: "method_not_allowed" }), {
          status: 405,
          headers: {
            allow: "GET, HEAD",
            "content-type": "application/json; charset=utf-8",
            "x-content-type-options": "nosniff",
          },
        });
      }
      const url = new URL(request.url);
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch (error) {
        if (error instanceof URIError) {
          return new Response(JSON.stringify({ error: "bad_request" }), {
            status: 400,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "x-content-type-options": "nosniff",
            },
          });
        }
        throw error;
      }
      const rawPath = decodedPath.replace(/^\/+/, "");
      const candidate = resolve(realRoot, rawPath || "index.html");
      const withinLexicalRoot =
        candidate === realRoot || candidate.startsWith(`${realRoot}/`);
      const target =
        (withinLexicalRoot
          ? isRegularFileWithinRoot(candidate, realRoot)
          : null) ?? indexPath;
      const file = Bun.file(target);
      const contentType =
        STATIC_CONTENT_TYPES[extname(target).toLowerCase()] ??
        "application/octet-stream";
      return new Response(request.method === "HEAD" ? null : file, {
        status: 200,
        headers: {
          "content-type": contentType,
          "x-content-type-options": "nosniff",
        },
      });
    },
  };
}

export function createLocalEnv(options: {
  dataDir: string;
  baseUrl: string;
  env?: Record<string, string | undefined>;
  assetsDir?: string;
}): { env: Env; close: () => void } {
  const src = options.env ?? process.env;
  mkdirSync(options.dataDir, { recursive: true });
  const bucket = new FileSystemObjectStore(join(options.dataDir, "objects"));
  const sqlite = new Database(join(options.dataDir, "metadata.sqlite"));
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  const db = new FakeD1(sqlite);

  const assets = options.assetsDir
    ? createDirAssetFetcher(options.assetsDir)
    : undefined;

  const env: Env = {
    BUCKET: bucket,
    DB: db,
    ...(assets ? { ASSETS: assets } : {}),
    APP_URL: src.APP_URL?.trim() || options.baseUrl,
    ...(src.APP_CAPSULE_ID?.trim()
      ? { APP_CAPSULE_ID: src.APP_CAPSULE_ID.trim() }
      : {}),
    ...(src.APP_WORKSPACE_ID?.trim()
      ? { APP_WORKSPACE_ID: src.APP_WORKSPACE_ID.trim() }
      : {}),
    ...(src.OIDC_ISSUER_URL?.trim()
      ? { OIDC_ISSUER_URL: src.OIDC_ISSUER_URL.trim() }
      : {}),
    ...(src.OIDC_CLIENT_ID?.trim()
      ? { OIDC_CLIENT_ID: src.OIDC_CLIENT_ID.trim() }
      : {}),
    ...(src.OIDC_CLIENT_SECRET?.trim()
      ? { OIDC_CLIENT_SECRET: src.OIDC_CLIENT_SECRET.trim() }
      : {}),
    ...(src.OIDC_REDIRECT_URI?.trim()
      ? { OIDC_REDIRECT_URI: src.OIDC_REDIRECT_URI.trim() }
      : {}),
    ...(src.APP_SESSION_SECRET?.trim()
      ? { APP_SESSION_SECRET: src.APP_SESSION_SECRET.trim() }
      : {}),
    ...(src.WEBHOOK_SECRET_KEY?.trim()
      ? { WEBHOOK_SECRET_KEY: src.WEBHOOK_SECRET_KEY.trim() }
      : {}),
    ...(src.PUBLISHED_MCP_AUTH_TOKEN?.trim()
      ? { PUBLISHED_MCP_AUTH_TOKEN: src.PUBLISHED_MCP_AUTH_TOKEN.trim() }
      : {}),
  };

  return {
    env,
    close: () => {
      sqlite.close();
    },
  };
}

async function loadWorker(): Promise<typeof defaultWorker> {
  if (process.env.TAKOS_GIT_USE_BUILT_WORKER === "1") {
    const builtPath = resolve(process.cwd(), "dist/worker.js");
    const mod = (await import(pathToFileURL(builtPath).href)) as {
      default: typeof defaultWorker;
    };
    return mod.default;
  }
  return defaultWorker;
}

if (import.meta.main) {
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT ?? "8787");
  const dataDir = resolve(process.env.DATA_DIR?.trim() || ".data");
  const baseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
  const worker = await loadWorker();
  const assetsDir =
    process.env.TAKOS_GIT_USE_BUILT_WORKER === "1"
      ? undefined
      : resolve(process.cwd(), "web/dist");
  const { env, close } = createLocalEnv({ dataDir, baseUrl, assetsDir });

  const server = Bun.serve({
    hostname: host,
    port,
    async fetch(request: Request): Promise<Response> {
      const pending: Promise<unknown>[] = [];
      const response = await worker.fetch(request, env, {
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
      });
      if (pending.length > 0) {
        void Promise.allSettled(pending);
      }
      return response;
    },
  });

  const cronMs = Number(process.env.MAINTENANCE_INTERVAL_MS ?? "60000");
  const timer =
    cronMs > 0
      ? setInterval(() => {
          void worker
            .scheduled({ scheduledTime: Date.now(), cron: "* * * * *" }, env)
            .catch((err: unknown) => {
              console.error("[takos-git] scheduled maintenance error:", err);
            });
        }, cronMs)
      : null;

  console.log(
    JSON.stringify({
      event: "takos-git.listening",
      url: `http://${host}:${server.port}/`,
      dataDir,
    }),
  );

  const shutdown = () => {
    if (timer) clearInterval(timer);
    server.stop(true);
    close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
