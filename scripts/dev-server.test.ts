import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../src/worker.ts";
import { createLocalEnv, FileSystemObjectStore } from "./dev-server.ts";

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
      close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
