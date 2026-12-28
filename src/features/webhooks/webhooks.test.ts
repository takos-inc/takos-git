import { describe, expect, test } from "bun:test";

import { RouteRegistry, type RouterEnv } from "../../router.ts";
import { registerWebhookRoutes } from "./routes.ts";
import type { OAuthFetch } from "../../browser-auth.ts";
import {
  get,
  interfaceUserInfoFetch,
  jsonRequest,
  makeEnv,
  type TestEnvHandle,
} from "../repos/testkit.ts";
import { registerRepoRoutes } from "../repos/routes.ts";
import {
  MAX_DELIVERY_ATTEMPTS,
  dispatchWebhook,
  nextRetryDelayMs,
  subscribes,
} from "./service.ts";
import {
  SIGNATURE_HEADER,
  decryptSecret,
  encryptSecret,
  signPayload,
} from "./crypto.ts";

const KEY = "test-webhook-encryption-key";

const tokens = interfaceUserInfoFetch({
  taksrv_alice_a: { scope: "source.git.hosting.admin", subject: "sub-alice" },
  taksrv_alice_w: { scope: "source.git.hosting.write", subject: "sub-alice" },
  taksrv_carol_a: { scope: "source.git.hosting.admin", subject: "sub-carol" },
  taksrv_dave_w: { scope: "source.git.hosting.write", subject: "sub-dave" },
  taksrv_dave_a: { scope: "source.git.hosting.admin", subject: "sub-dave" },
});

function envWithKey(): TestEnvHandle {
  const handle = makeEnv();
  (handle.env as unknown as Record<string, unknown>).WEBHOOK_SECRET_KEY = KEY;
  return handle;
}

function router(): RouteRegistry {
  const reg = new RouteRegistry();
  registerRepoRoutes(reg);
  registerWebhookRoutes(reg);
  return reg;
}

async function dispatch(
  reg: RouteRegistry,
  request: Request,
  env: RouterEnv,
  fetchMock: OAuthFetch = tokens,
): Promise<Response> {
  const res = await reg.handle({ request, env, interfaceUserInfoFetch: fetchMock });
  if (!res) throw new Error("route was not handled");
  return res;
}

/** Create a private alice/web owned by sub-alice, plus a webhook; returns its id. */
async function seedRepoAndHook(
  handle: TestEnvHandle,
  reg: RouteRegistry,
  body: Record<string, unknown> = {
    url: "https://hook.example/receive",
    events: ["push", "issues"],
    secret: "s3cr3t",
  },
): Promise<string> {
  await dispatch(
    reg,
    jsonRequest("POST", "/api/v1/repos", { owner: "alice", name: "web", visibility: "private" }, "taksrv_alice_w"),
    handle.env,
  );
  const created = await dispatch(
    reg,
    jsonRequest("POST", "/api/v1/repos/alice/web/webhooks", body, "taksrv_alice_a"),
    handle.env,
  );
  expect(created.status).toBe(201);
  const json = (await created.json()) as { webhook: { id: string } };
  return json.webhook.id;
}

describe("webhook secret crypto", () => {
  test("encrypt/decrypt round-trips and never leaks plaintext", async () => {
    const sealed = await encryptSecret("hunter2", KEY);
    expect(sealed).not.toContain("hunter2");
    expect(await decryptSecret(sealed, KEY)).toBe("hunter2");
    // wrong key fails closed.
    expect(await decryptSecret(sealed, "other")).toBeNull();
    // tampered ciphertext fails closed.
    expect(await decryptSecret(`${sealed}x`, KEY)).toBeNull();
  });

  test("signPayload is a stable HMAC-SHA256 hex", async () => {
    const a = await signPayload("body", "secret");
    const b = await signPayload("body", "secret");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/u);
    expect(await signPayload("body", "other")).not.toBe(a);
  });
});

describe("backoff metadata", () => {
  test("exponential with cap, terminal after MAX_DELIVERY_ATTEMPTS", () => {
    expect(nextRetryDelayMs(1)).toBe(30_000);
    expect(nextRetryDelayMs(2)).toBe(60_000);
    expect(nextRetryDelayMs(3)).toBe(120_000);
    expect(nextRetryDelayMs(MAX_DELIVERY_ATTEMPTS)).toBeNull();
  });
  test("subscribes matches explicit + wildcard", () => {
    expect(subscribes(["push"], "push")).toBe(true);
    expect(subscribes(["push"], "issues")).toBe(false);
    expect(subscribes(["*"], "anything")).toBe(true);
  });
});

describe("dispatchWebhook fan-out", () => {
  test("delivers to subscribed active hooks with a signature; records success", async () => {
    const handle = envWithKey();
    const reg = router();
    const hookId = await seedRepoAndHook(handle, reg);
    // resolve repo id
    const repoRow = await handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    );
    const repoId = repoRow!.id;

    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body),
      });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const outcomes = await dispatchWebhook(handle.db, repoId, "push", { ref: "main" }, {
      encryptionKey: KEY,
      bucket: handle.bucket,
      fetchImpl,
    });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: "success", responseStatus: 200, webhookId: hookId });
    expect(seen).toHaveLength(1);
    // signed with the stored secret
    const sig = seen[0].headers.get(SIGNATURE_HEADER)!;
    expect(sig.startsWith("sha256=")).toBe(true);
    expect(sig.slice(7)).toBe(await signPayload(seen[0].body, "s3cr3t"));

    // delivery row persisted as success + payload spilled to R2
    const row = await handle.db.queryOne<{ status: string; payload_r2_key: string | null }>(
      `SELECT status, payload_r2_key FROM webhook_deliveries WHERE id = ?`,
      [outcomes[0].deliveryId],
    );
    expect(row!.status).toBe("success");
    expect(row!.payload_r2_key).not.toBeNull();
    expect(handle.bucket.store.has(row!.payload_r2_key!)).toBe(true);
  });

  test("skips unsubscribed events and inactive hooks", async () => {
    const handle = envWithKey();
    const reg = router();
    await seedRepoAndHook(handle, reg, { url: "https://a.example", events: ["issues"], secret: "s3cr3t" });
    const repoRow = await handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    );
    const fetchImpl = (async () => new Response("ok")) as unknown as typeof fetch;
    const outcomes = await dispatchWebhook(handle.db, repoRow!.id, "push", {}, { fetchImpl });
    expect(outcomes).toHaveLength(0);
  });

  test("captures a failed send without throwing and sanitizes socket diagnostics", async () => {
    const handle = envWithKey();
    const reg = router();
    await seedRepoAndHook(handle, reg, { url: "https://a.example", events: ["push"], secret: "s3cr3t" });
    const repoRow = await handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    );
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED 10.0.0.5:6379 internal-redis");
    }) as unknown as typeof fetch;
    const outcomes = await dispatchWebhook(handle.db, repoRow!.id, "push", {}, {
      encryptionKey: KEY,
      bucket: handle.bucket,
      fetchImpl,
    });
    expect(outcomes[0].status).toBe("failed");
    const row = await handle.db.queryOne<{ status: string; error: string }>(
      `SELECT status, error FROM webhook_deliveries WHERE id = ?`,
      [outcomes[0].deliveryId],
    );
    expect(row!.status).toBe("failed");
    expect(row!.error).toBe("delivery failed");
    expect(row!.error).not.toContain("10.0.0.5");
    expect(row!.error).not.toContain("ECONNREFUSED");
  });

  test("disables redirects (redirect: 'manual') and treats 3xx as failed without following", async () => {
    const handle = envWithKey();
    const reg = router();
    await seedRepoAndHook(handle, reg, { url: "https://hook.example/redirect", events: ["push"], secret: "s3cr3t" });
    const repoRow = await handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    );
    let capturedRedirect: RequestRedirect | undefined;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedRedirect = init?.redirect;
      return new Response(null, {
        status: 307,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }) as unknown as typeof fetch;
    const outcomes = await dispatchWebhook(handle.db, repoRow!.id, "push", {}, {
      encryptionKey: KEY,
      bucket: handle.bucket,
      fetchImpl,
    });
    expect(capturedRedirect).toBe("manual");
    expect(outcomes[0]).toMatchObject({ status: "failed", responseStatus: 307 });
    const row = await handle.db.queryOne<{ error: string }>(
      `SELECT error FROM webhook_deliveries WHERE id = ?`,
      [outcomes[0].deliveryId],
    );
    expect(row!.error).toBe("redirect not allowed: 307");
  });

  test("blocks pre-existing disallowed webhook URLs at delivery time before calling fetch", async () => {
    const handle = envWithKey();
    const reg = router();
    const hookId = await seedRepoAndHook(handle, reg, { url: "https://hook.example/ok", events: ["push"], secret: "s3cr3t" });
    const repoRow = await handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    );
    // Simulate a legacy or tampered DB row pointing at cloud metadata.
    await handle.db.run(
      `UPDATE webhooks SET url = 'http://169.254.169.254/latest/meta-data/' WHERE id = ?`,
      [hookId],
    );
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const outcomes = await dispatchWebhook(handle.db, repoRow!.id, "push", {}, {
      encryptionKey: KEY,
      bucket: handle.bucket,
      fetchImpl,
    });
    expect(sent).toBe(0);
    expect(outcomes[0]).toMatchObject({ status: "failed", responseStatus: null });
    const row = await handle.db.queryOne<{ error: string; next_attempt_at: number | null }>(
      `SELECT error, next_attempt_at FROM webhook_deliveries WHERE id = ?`,
      [outcomes[0].deliveryId],
    );
    expect(row!.error).toContain("delivery blocked");
    expect(row!.next_attempt_at).toBeNull();
  });
});

describe("unsignable deliveries fail closed", () => {
  test("a delivery whose secret cannot be decrypted is never sent", async () => {
    const handle = envWithKey();
    const reg = router();
    await seedRepoAndHook(handle, reg, { url: "https://a.example", events: ["push"], secret: "s3cr3t" });
    const repoRow = await handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    );
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    // No encryptionKey: signing is impossible, so nothing may leave the worker.
    const outcomes = await dispatchWebhook(handle.db, repoRow!.id, "push", {}, {
      bucket: handle.bucket,
      fetchImpl,
    });
    expect(sent).toBe(0);
    expect(outcomes[0].status).toBe("failed");
    const row = await handle.db.queryOne<{ status: string; error: string }>(
      `SELECT status, error FROM webhook_deliveries WHERE id = ?`,
      [outcomes[0].deliveryId],
    );
    expect(row!.status).toBe("failed");
    expect(row!.error).toContain("signing_unconfigured");
  });

  test("a secretless hook row is never delivered unsigned", async () => {
    const handle = envWithKey();
    const reg = router();
    await seedRepoAndHook(handle, reg, { url: "https://a.example", events: ["push"], secret: "s3cr3t" });
    const repoRow = await handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    );
    // A row predating the secret requirement (or written outside the API).
    await handle.db.run(`UPDATE webhooks SET secret_enc = NULL WHERE repo_id = ?`, [repoRow!.id]);
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const outcomes = await dispatchWebhook(handle.db, repoRow!.id, "push", {}, {
      encryptionKey: KEY,
      bucket: handle.bucket,
      fetchImpl,
    });
    expect(sent).toBe(0);
    expect(outcomes[0].status).toBe("failed");
  });
});

describe("webhook CRUD routes", () => {
  test("owner creates, lists, gets, patches, and deletes; secret never echoed", async () => {
    const handle = envWithKey();
    const reg = router();
    const hookId = await seedRepoAndHook(handle, reg);

    const list = await dispatch(reg, get("/api/v1/repos/alice/web/webhooks", "taksrv_alice_a"), handle.env);
    expect(list.status).toBe(200);
    const listed = (await list.json()) as { webhooks: Array<Record<string, unknown>> };
    expect(listed.webhooks).toHaveLength(1);
    expect(listed.webhooks[0]).toMatchObject({ id: hookId, hasSecret: true, active: true });
    expect(JSON.stringify(listed.webhooks[0])).not.toContain("s3cr3t");
    expect(listed.webhooks[0]).not.toHaveProperty("secret");
    expect(listed.webhooks[0]).not.toHaveProperty("secretEnc");

    const got = await dispatch(reg, get(`/api/v1/repos/alice/web/webhooks/${hookId}`, "taksrv_alice_a"), handle.env);
    expect(got.status).toBe(200);

    const patched = await dispatch(
      reg,
      jsonRequest("PATCH", `/api/v1/repos/alice/web/webhooks/${hookId}`, { active: false, events: ["*"] }, "taksrv_alice_a"),
      handle.env,
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ webhook: { active: false, events: ["*"] } });

    const removed = await dispatch(
      reg,
      jsonRequest("DELETE", `/api/v1/repos/alice/web/webhooks/${hookId}`, undefined, "taksrv_alice_a"),
      handle.env,
    );
    expect(removed.status).toBe(200);
    const after = await dispatch(reg, get("/api/v1/repos/alice/web/webhooks", "taksrv_alice_a"), handle.env);
    expect((await after.json()) as { webhooks: unknown[] }).toMatchObject({ webhooks: [] });
  });

  test("rejects a bad url and unknown events", async () => {
    const handle = envWithKey();
    const reg = router();
    await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos", { owner: "alice", name: "web", visibility: "private" }, "taksrv_alice_w"),
      handle.env,
    );
    const badUrl = await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/webhooks", { url: "ftp://x", events: ["push"] }, "taksrv_alice_a"),
      handle.env,
    );
    expect(badUrl.status).toBe(400);
    const badEvent = await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/webhooks", { url: "https://x.example", events: ["not_a_real_event"] }, "taksrv_alice_a"),
      handle.env,
    );
    expect(badEvent.status).toBe(400);
  });

  test("rejects private, loopback, metadata, IPv6-mapped, internal, and credentialed URLs on create and patch", async () => {
    const handle = envWithKey();
    const reg = router();
    const hookId = await seedRepoAndHook(handle, reg);

    const blockedUrls = [
      "http://127.0.0.1:8787/healthz",
      "http://127.1/admin",
      "http://0.0.0.0:8080/runs/1",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/internal",
      "http://172.16.0.1/internal",
      "http://192.168.1.1/internal",
      "http://100.64.0.1/cgnat",
      "http://[::1]:8080/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[fe80::1]/",
      "http://[fc00::1]/",
      "http://localhost:8080/runs/1",
      "http://sub.localhost/hook",
      "http://actions-runner:8080/runs/1",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://service.local/hook",
      "https://user:pass@hook.example/receive",
    ];

    for (const url of blockedUrls) {
      const created = await dispatch(
        reg,
        jsonRequest("POST", "/api/v1/repos/alice/web/webhooks", { url, events: ["push"], secret: "s3cr3t" }, "taksrv_alice_a"),
        handle.env,
      );
      expect(created.status).toBe(400);
      const patched = await dispatch(
        reg,
        jsonRequest("PATCH", `/api/v1/repos/alice/web/webhooks/${hookId}`, { url }, "taksrv_alice_a"),
        handle.env,
      );
      expect(patched.status).toBe(400);
    }

    // Positive controls: public DNS and public IPv4/IPv6 literals remain accepted.
    for (const allowedUrl of [
      "https://93.184.216.34/webhook",
      "https://[2606:2800:220:1:248:1893:25c8:1946]/hook",
    ]) {
      const patched = await dispatch(
        reg,
        jsonRequest("PATCH", `/api/v1/repos/alice/web/webhooks/${hookId}`, { url: allowedUrl }, "taksrv_alice_a"),
        handle.env,
      );
      expect(patched.status).toBe(200);
    }
  });

  test("creating without a secret, or clearing one, is refused", async () => {
    const handle = envWithKey();
    const reg = router();
    const hookId = await seedRepoAndHook(handle, reg);
    const secretless = await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/webhooks", { url: "https://x.example", events: ["push"] }, "taksrv_alice_a"),
      handle.env,
    );
    expect(secretless.status).toBe(400);
    expect(await secretless.json()).toMatchObject({ error: { code: "secret_required" } });
    const cleared = await dispatch(
      reg,
      jsonRequest("PATCH", `/api/v1/repos/alice/web/webhooks/${hookId}`, { secret: null }, "taksrv_alice_a"),
      handle.env,
    );
    expect(cleared.status).toBe(400);
  });

  test("storing a secret without an encryption key fails closed (503)", async () => {
    const handle = makeEnv(); // no WEBHOOK_SECRET_KEY / APP_SESSION_SECRET
    const reg = router();
    await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos", { owner: "alice", name: "web", visibility: "private" }, "taksrv_alice_w"),
      handle.env,
    );
    const res = await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/webhooks", { url: "https://x.example", events: ["push"], secret: "s" }, "taksrv_alice_a"),
      handle.env,
    );
    expect(res.status).toBe(503);
  });
});

describe("webhook route authorization", () => {
  test("anonymous is unauthenticated on the admin surface", async () => {
    const handle = envWithKey();
    const reg = router();
    await seedRepoAndHook(handle, reg);
    const res = await dispatch(reg, get("/api/v1/repos/alice/web/webhooks"), handle.env);
    expect(res.status).toBe(401);
  });

  test("a non-member cannot see a private repo's hooks (404 non-disclosure)", async () => {
    const handle = envWithKey();
    const reg = router();
    await seedRepoAndHook(handle, reg);
    const res = await dispatch(reg, get("/api/v1/repos/alice/web/webhooks", "taksrv_carol_a"), handle.env);
    expect(res.status).toBe(404);
  });

  test("a writer lacks the admin floor (403 on a public repo)", async () => {
    const handle = envWithKey();
    const reg = router();
    // Public repo so an insufficient-role denial surfaces as 403 (a private repo
    // would hide it behind 404 non-disclosure).
    await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos", { owner: "alice", name: "pub", visibility: "public" }, "taksrv_alice_w"),
      handle.env,
    );
    await dispatch(
      reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/pub/collaborators/sub-dave",
        { role: "writer", bindingId: "binding_sub-dave" },
        "taksrv_alice_a",
      ),
      handle.env,
    );
    // dave presents an admin-scoped credential (so the scope ceiling passes) but
    // holds only a writer grant → blocked at the repo.admin role floor.
    const res = await dispatch(reg, get("/api/v1/repos/alice/pub/webhooks", "taksrv_dave_a"), handle.env);
    expect(res.status).toBe(403);
  });
});

describe("deliveries + ping + redeliver routes", () => {
  test("ping records a delivery, list/get surface it, redeliver bumps attempt", async () => {
    const handle = envWithKey();
    const reg = router();
    const hookId = await seedRepoAndHook(handle, reg, {
      url: "https://hook.example/receive",
      events: ["*"],
      secret: "s3cr3t",
    });

    const originalFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const ping = await dispatch(
        reg,
        jsonRequest("POST", `/api/v1/repos/alice/web/webhooks/${hookId}/pings`, undefined, "taksrv_alice_a"),
        handle.env,
      );
      expect(ping.status).toBe(201);
      const pinged = (await ping.json()) as { delivery: { id: string; event: string; status: string; attempt: number } };
      expect(pinged.delivery).toMatchObject({ event: "ping", status: "success", attempt: 1 });

      const list = await dispatch(
        reg,
        get(`/api/v1/repos/alice/web/webhooks/${hookId}/deliveries`, "taksrv_alice_a"),
        handle.env,
      );
      const listed = (await list.json()) as { deliveries: Array<{ id: string }> };
      expect(listed.deliveries).toHaveLength(1);

      const getOne = await dispatch(
        reg,
        get(`/api/v1/repos/alice/web/webhooks/${hookId}/deliveries/${pinged.delivery.id}`, "taksrv_alice_a"),
        handle.env,
      );
      expect(getOne.status).toBe(200);

      const redeliver = await dispatch(
        reg,
        jsonRequest(
          "POST",
          `/api/v1/repos/alice/web/webhooks/${hookId}/deliveries/${pinged.delivery.id}/redeliveries`,
          undefined,
          "taksrv_alice_a",
        ),
        handle.env,
      );
      expect(redeliver.status).toBe(201);
      expect(await redeliver.json()).toMatchObject({ delivery: { attempt: 2, status: "success" } });
      expect(seen).toHaveLength(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
