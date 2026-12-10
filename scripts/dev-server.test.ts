import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSchemaCacheForTests } from "../src/db/ensure-schema.ts";
import worker from "../src/worker.ts";
import {
  createDirAssetFetcher,
  createLocalEnv,
  FileSystemObjectStore,
} from "./dev-server.ts";

describe("takos-git local dev server storage", () => {
  test("FileSystemObjectStore enforces ETag CAS, prefix listing, and delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "takos-git-store-"));
    try {
      const store = new FileSystemObjectStore(dir);

      const created = await store.put("refs/heads/main", "sha-1", {
        onlyIf: { etagDoesNotMatch: "*" },
      });
      expect(created).not.toBeNull();

      // Creating again with etagDoesNotMatch: "*" must fail CAS.
      const dup = await store.put("refs/heads/main", "sha-2", {
        onlyIf: { etagDoesNotMatch: "*" },
      });
      expect(dup).toBeNull();

      // Updating with wrong etag must fail CAS.
      const wrongEtag = await store.put("refs/heads/main", "sha-2", {
        onlyIf: { etagMatches: "0000" },
      });
      expect(wrongEtag).toBeNull();

      // Updating with matching etag succeeds.
      const updated = await store.put("refs/heads/main", "sha-2", {
        onlyIf: { etagMatches: created!.etag },
      });
      expect(updated).not.toBeNull();

      const body = await store.get("refs/heads/main");
      expect(body).not.toBeNull();
      expect(new TextDecoder().decode(await body!.arrayBuffer())).toBe("sha-2");

      await store.put("objects/ab/cd", new Uint8Array([1, 2, 3]));
      const listed = await store.list({ prefix: "refs/" });
      expect(listed.objects.map((o) => o.key)).toEqual(["refs/heads/main"]);
      expect(listed.truncated).toBe(false);

      await store.delete(["refs/heads/main", "objects/ab/cd"]);
      expect(await store.head("refs/heads/main")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createLocalEnv serves /healthz and /api/v1/ping against file-backed SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "takos-git-env-"));
    const { env, close } = createLocalEnv({
      dataDir: dir,
      baseUrl: "http://127.0.0.1:8787",
      env: {},
    });
    resetSchemaCacheForTests();
    try {
      const health = await worker.fetch(
        new Request("http://127.0.0.1:8787/healthz"),
        env,
      );
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        status: "ok",
        service: "takos-git",
      });

      const ping = await worker.fetch(
        new Request("http://127.0.0.1:8787/api/v1/ping"),
        env,
      );
      expect(ping.status).toBe(200);
    } finally {
      resetSchemaCacheForTests();
      close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createDirAssetFetcher enforces method, URI decoding, directory fallback, symlink containment, and nosniff", async () => {
    const outerDir = mkdtempSync(join(tmpdir(), "takos-git-assets-outer-"));
    const distDir = join(outerDir, "dist");
    const assetsDir = join(distDir, "assets");
    const secretFile = join(outerDir, "secret.txt");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(distDir, "index.html"), "<!doctype html><html>index</html>");
    writeFileSync(join(assetsDir, "app.js"), "console.log('ok');");
    writeFileSync(secretFile, "TOP-SECRET");
    symlinkSync(secretFile, join(assetsDir, "escape.txt"));

    try {
      const fetcher = createDirAssetFetcher(distDir);
      expect(fetcher).toBeDefined();

      // Valid static asset serves with nosniff.
      const jsResp = await fetcher!.fetch(
        new Request("http://127.0.0.1:8787/assets/app.js"),
      );
      expect(jsResp.status).toBe(200);
      expect(jsResp.headers.get("content-type")).toBe(
        "text/javascript; charset=utf-8",
      );
      expect(jsResp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await jsResp.text()).toBe("console.log('ok');");

      // HEAD omits body and keeps headers.
      const headResp = await fetcher!.fetch(
        new Request("http://127.0.0.1:8787/assets/app.js", { method: "HEAD" }),
      );
      expect(headResp.status).toBe(200);
      expect(headResp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await headResp.text()).toBe("");

      // Directory request falls back cleanly to index.html (no EISDIR).
      const dirResp = await fetcher!.fetch(
        new Request("http://127.0.0.1:8787/assets/"),
      );
      expect(dirResp.status).toBe(200);
      expect(dirResp.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await dirResp.text()).toContain("index");

      // Symlink pointing outside distDir must not leak secret content.
      const symlinkResp = await fetcher!.fetch(
        new Request("http://127.0.0.1:8787/assets/escape.txt"),
      );
      expect(symlinkResp.status).toBe(200);
      const symlinkBody = await symlinkResp.text();
      expect(symlinkBody).not.toContain("TOP-SECRET");
      expect(symlinkBody).toContain("index");

      // Malformed percent encoding returns HTTP 400.
      const badUriResp = await fetcher!.fetch(
        new Request("http://127.0.0.1:8787/%ZZ"),
      );
      expect(badUriResp.status).toBe(400);
      expect(badUriResp.headers.get("x-content-type-options")).toBe("nosniff");

      // Non-GET/HEAD returns HTTP 405 with Allow: GET, HEAD.
      const postResp = await fetcher!.fetch(
        new Request("http://127.0.0.1:8787/", { method: "POST" }),
      );
      expect(postResp.status).toBe(405);
      expect(postResp.headers.get("allow")).toBe("GET, HEAD");
      expect(postResp.headers.get("x-content-type-options")).toBe("nosniff");
    } finally {
      rmSync(outerDir, { recursive: true, force: true });
    }
  });
});
