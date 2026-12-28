import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetSchemaCacheForTests } from "../src/db/ensure-schema.ts";
import { WebhookTargetBlockedError } from "../src/features/webhooks/ssrf.ts";
import worker from "../src/worker.ts";
import {
  createDirAssetFetcher,
  createLocalEnv,
  createSafeWebhookFetch,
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

  test("createSafeWebhookFetch blocks private URLs, private DNS answers, rebinding, and redirects", async () => {
    let dialed = 0;
    let dnsCalls = 0;
    const neverDial = (() => {
      dialed += 1;
      throw new Error("should not dial");
    }) as unknown as typeof http.request;

    const blockedDirect = createSafeWebhookFetch({
      lookup: async () => {
        dnsCalls += 1;
        return [{ address: "93.184.216.34", family: 4 }];
      },
      httpRequest: neverDial,
      httpsRequest: neverDial,
    });

    for (const url of [
      "http://127.0.0.1:8787/healthz",
      "http://169.254.169.254/latest/meta-data/",
      "http://actions-runner:8080/runs/1",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      await expect(blockedDirect(url, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(
        WebhookTargetBlockedError,
      );
    }
    expect(dnsCalls).toBe(0);
    expect(dialed).toBe(0);

    // DNS returning any private IP (even mixed with a public IP) must be rejected before dialing.
    const blockedDns = createSafeWebhookFetch({
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
      httpRequest: neverDial,
      httpsRequest: neverDial,
    });
    await expect(
      blockedDns("https://rebind.example.com/hook", { method: "POST", body: "{}" }),
    ).rejects.toBeInstanceOf(WebhookTargetBlockedError);
    expect(dialed).toBe(0);

    // Positive control: public DNS resolves once, pins the validated IP into the socket
    // lookup (preventing rebinding), preserves SNI/Host, and returns 307 without following.
    let lookupCount = 0;
    let capturedServername: string | undefined;
    let capturedPinnedAddress = "";
    const fakeHttpsRequest = ((
      options: http.ClientRequestArgs & { servername?: string },
      callback: (res: EventEmitter & { statusCode: number; headers: Record<string, string>; resume(): void }) => void,
    ) => {
      capturedServername = options.servername;
      options.lookup?.("rebind.example.com", {} as never, (_err, addr) => {
        capturedPinnedAddress = String(addr);
      });
      const req = Object.assign(new EventEmitter(), {
        write() {},
        end() {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 307,
            headers: { location: "http://127.0.0.1:8787/admin" },
            resume() {},
          });
          callback(res);
          queueMicrotask(() => res.emit("end"));
        },
        destroy() {},
      });
      return req;
    }) as unknown as typeof http.request;

    const pinnedFetch = createSafeWebhookFetch({
      lookup: async () => {
        lookupCount += 1;
        // Simulate DNS rebinding on any second lookup.
        return lookupCount === 1
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }];
      },
      httpsRequest: fakeHttpsRequest,
    });

    const response = await pinnedFetch("https://rebind.example.com/hook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"ok":true}',
    });
    expect(lookupCount).toBe(1);
    expect(capturedServername).toBe("rebind.example.com");
    expect(capturedPinnedAddress).toBe("93.184.216.34");
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://127.0.0.1:8787/admin");
  });
});
