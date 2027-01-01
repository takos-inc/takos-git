// takos-secret-scan: synthetic — disposable issuer, sessions and bearers.
/**
 * Personal access tokens at the HTTP level: who may manage them, where they
 * work, what they allow, when they stop, and what the app keeps of them.
 * `access-tokens-git.test.ts` runs the same paths with the real Git client.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { Person, TestSite } from "./access-tokens-testkit.ts";
import { createAccessToken, verifyAccessToken } from "./auth/access-tokens.ts";
import { authorizeRepo } from "./auth/acl.ts";
import {
  ACTION_REQUIRED_ROLE,
  type RepoAction,
} from "./contract/v1.ts";
import type { D1Database, D1PreparedStatement } from "./db/client.ts";
import {
  TEST_APP_URL,
  TEST_ISSUER,
  TEST_WORKSPACE,
} from "./features/repos/testkit.ts";
import { PKT_FLUSH, pktLineString } from "./git/pack-common.ts";
import { concatBytes } from "./git/sha1.ts";
import { seedRepo } from "./seed.ts";

const DAY = 24 * 60 * 60 * 1000;
const TOKENS = "/api/v1/access-tokens";
const READ = "git-upload-pack" as const;
const PUSH = "git-receive-pack" as const;
const UNKNOWN = `tkg_${"A".repeat(43)}`;

interface Listed {
  login: string | null;
  accessTokens: {
    id: string;
    name: string;
    permission: string;
    hint: string;
    createdAt: number;
    expiresAt: number;
    lastUsedAt: number | null;
  }[];
}

const listed = async (person: Person): Promise<Listed> =>
  (await person.api("GET", TOKENS)).json() as Promise<Listed>;

async function expectChallenge(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toMatch(/^Basic /u);
}

/** A site where `alice` owns the private repository `alice/secret`. */
async function privateRepository(): Promise<{ site: TestSite; alice: Person }> {
  const site = new TestSite();
  const alice = await site.signUp("alice");
  await site.createRepository(alice, "alice/secret");
  return { site, alice };
}

const grant = (owner: Person, person: Person, role: string, repo = "alice/secret") =>
  owner.api("PUT", `/api/v1/repos/${repo}/collaborators/${person.subject}`, { role });

describe("managing access tokens", () => {
  test("a person creates, lists and revokes their own tokens", async () => {
    const { site, alice } = await privateRepository();
    const before = Date.now();
    const response = await alice.api("POST", TOKENS, {
      name: "  Work laptop ", permission: "write", expiresInDays: 90,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const created = (await response.json()) as { value: string; accessToken: Listed["accessTokens"][0] };
    expect(created.value).toMatch(/^tkg_[A-Za-z0-9_-]{43}$/u);
    expect(created.accessToken).toMatchObject({
      name: "Work laptop", permission: "write", hint: created.value.slice(-4), lastUsedAt: null,
    });
    expect(created.accessToken.expiresAt - created.accessToken.createdAt).toBe(90 * DAY);
    expect(created.accessToken.createdAt).toBeGreaterThanOrEqual(before);

    const list = await alice.api("GET", TOKENS);
    expect(list.headers.get("cache-control")).toBe("no-store");
    const text = await list.text();
    expect(text).not.toContain(created.value.slice(4, -4));
    expect(JSON.parse(text)).toEqual({ login: "alice", accessTokens: [created.accessToken] });

    expect((await site.refs("alice/secret", PUSH, created.value)).status).toBe(200);
    expect((await alice.api("DELETE", `${TOKENS}/${created.accessToken.id}`)).status).toBe(204);
    await expectChallenge(await site.refs("alice/secret", PUSH, created.value));
    expect((await listed(alice)).accessTokens).toEqual([]);
    expect((await alice.api("DELETE", `${TOKENS}/${created.accessToken.id}`)).status).toBe(404);
  });

  test("two tokens never share a value", async () => {
    const { alice } = await privateRepository();
    const values = await Promise.all([1, 2, 3].map(() => alice.createToken("read")));
    expect(new Set(values.map((token) => token.value)).size).toBe(3);
  });

  test("a person without a personal namespace has no login to show", async () => {
    const site = new TestSite();
    expect((await listed(await site.signUp("newcomer"))).login).toBeNull();
  });

  test("name, permission and expiry are checked", async () => {
    const { site, alice } = await privateRepository();
    const valid = { name: "laptop", permission: "read", expiresInDays: 30 };
    for (const [change, code] of [
      [{ name: " " }, "invalid_name"],
      [{ name: "x".repeat(101) }, "invalid_name"],
      [{ name: "a\nb" }, "invalid_name"],
      [{ permission: "admin" }, "invalid_permission"],
      [{ permission: undefined }, "invalid_permission"],
      [{ expiresInDays: undefined }, "invalid_expiry"],
      [{ expiresInDays: null }, "invalid_expiry"],
      [{ expiresInDays: 0 }, "invalid_expiry"],
      [{ expiresInDays: 366 }, "invalid_expiry"],
      [{ expiresInDays: "90" }, "invalid_expiry"],
    ] as const) {
      const response = await alice.api("POST", TOKENS, { ...valid, ...change });
      expect(response.status, JSON.stringify(change)).toBe(422);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
    expect((await alice.api("POST", TOKENS, [valid])).status).toBe(400);
    expect((await alice.api("POST", TOKENS, { ...valid, pad: "x".repeat(5000) })).status).toBe(400);
    expect(await site.db.query("SELECT id FROM personal_access_tokens")).toEqual([]);
  });

  test("fifty live tokens is the limit, also for requests in parallel", async () => {
    const { site, alice } = await privateRepository();
    const { id } = (await site.db.queryOne<{ id: string }>("SELECT id FROM principals WHERE subject = 'alice'"))!;
    for (let index = 0; index < 48; index += 1) {
      await createAccessToken(site.db, id, { name: `t${index}`, permission: "read", lifetimeDays: 30 });
    }
    const body = { name: "more", permission: "read", expiresInDays: 30 };
    const statuses = (await Promise.all([1, 2, 3, 4].map(() => alice.api("POST", TOKENS, body))))
      .map((response) => response.status);
    expect(statuses.sort()).toEqual([201, 201, 409, 409]);

    // An expired token does not count, and disappears a while after it expired.
    await site.db.run("UPDATE personal_access_tokens SET expires_at = ? WHERE name = 't0'", [Date.now() - 1]);
    await site.db.run("UPDATE personal_access_tokens SET expires_at = ? WHERE name = 't1'", [Date.now() - 31 * DAY]);
    expect((await alice.api("POST", TOKENS, body)).status).toBe(201);
    expect((await alice.api("POST", TOKENS, body)).status).toBe(201);
    expect((await alice.api("POST", TOKENS, body)).status).toBe(409);
    const names = (await listed(alice)).accessTokens.map((token) => token.name);
    expect(names).toContain("t0");
    expect(names).not.toContain("t1");
  });

  test("one person can neither see nor revoke another person's tokens", async () => {
    const { site, alice } = await privateRepository();
    const bob = await site.signUp("bob");
    const token = await alice.createToken("read");
    expect((await listed(bob)).accessTokens).toEqual([]);
    expect((await bob.api("DELETE", `${TOKENS}/${token.id}`)).status).toBe(404);
    expect((await site.refs("alice/secret", READ, token.value)).status).toBe(200);
  });

  test("only a browser session manages tokens", async () => {
    const { site, alice } = await privateRepository();
    const token = await alice.createToken("write");
    const create = JSON.stringify({ name: "x", permission: "write", expiresInDays: 365 });
    const automation = site.interfaceToken("/api/v1", "source.git.hosting.admin");
    for (const authorization of [
      undefined,
      `Bearer ${token.value}`,
      `Basic ${btoa(`alice:${token.value}`)}`,
      `Bearer ${automation}`,
    ]) {
      for (const [method, path, body] of [
        ["GET", TOKENS, undefined],
        ["POST", TOKENS, create],
        ["DELETE", `${TOKENS}/${token.id}`, undefined],
      ] as const) {
        const response = await site.fetch(new Request(TEST_APP_URL + path, {
          method,
          headers: { origin: TEST_APP_URL, ...(authorization ? { authorization } : {}) },
          ...(body ? { body } : {}),
        }));
        expect(response.status, `${method} ${authorization?.split(" ")[0]}`).toBe(401);
      }
    }
    expect((await listed(alice)).accessTokens.map(({ id }) => id)).toEqual([token.id]);
  });

  test("another site cannot create or revoke a token with the person's cookie", async () => {
    const { alice } = await privateRepository();
    const token = await alice.createToken("read");
    const body = { name: "x", permission: "write", expiresInDays: 365 };
    for (const headers of [
      { origin: "https://elsewhere.example" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      {},
    ]) {
      for (const response of [
        await alice.api("POST", TOKENS, body, headers as Record<string, string>),
        await alice.api("DELETE", `${TOKENS}/${token.id}`, undefined, headers as Record<string, string>),
      ]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: "csrf_failed" } });
      }
    }
    expect((await listed(alice)).accessTokens.map(({ id }) => id)).toEqual([token.id]);
  });

  test("a session that Accounts does not confirm cannot create a token", async () => {
    const { site, alice } = await privateRepository();
    // Sessions from before v2 cookies are accepted elsewhere without asking Accounts.
    const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const payload = encode(new TextEncoder().encode(JSON.stringify({
      subject: "alice", name: null, email: null, workspaceIds: [TEST_WORKSPACE],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    })));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(site.env.APP_SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`session.${payload}`));
    const old = new Person(site, "alice");
    old.cookie = `takos_git_session=${payload}.${encode(new Uint8Array(signature))}`;
    expect((await old.api("GET", "/api/v1/repos/alice/secret")).status).toBe(200);
    const refused = await old.api("POST", TOKENS, { name: "x", permission: "read", expiresInDays: 30 });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: { code: "session_expired" } });

    site.endMembership(alice);
    expect((await alice.api("POST", TOKENS, { name: "x", permission: "read", expiresInDays: 30 })).status).toBe(401);
    expect(await site.db.query("SELECT id FROM personal_access_tokens")).toEqual([]);
  });
});

describe("where an access token works", () => {
  test("only the Git routes accept it", async () => {
    const { site, alice } = await privateRepository();
    await site.createRepository(alice, "alice/open", "public");
    const { value } = await alice.createToken("write");
    const asked = site.accountsBearers.length;
    const requests: [string, string, string?][] = [
      ["GET", "/api/v1/repos"],
      ["GET", "/api/v1/repos/alice/secret"],
      ["GET", "/api/v1/repos/alice/open"],
      ["PATCH", "/api/v1/repos/alice/secret", '{"visibility":"public"}'],
      ["DELETE", "/api/v1/repos/alice/secret"],
      ["POST", "/mcp", '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'],
      ["POST", "/internal/actions/runs/1/logs", "{}"],
    ];
    for (const [method, path, body] of requests) {
      const response = await site.fetch(new Request(TEST_APP_URL + path, {
        method,
        headers: { authorization: `Bearer ${value}`, origin: TEST_APP_URL, "content-type": "application/json" },
        ...(body ? { body } : {}),
      }));
      expect([401, 404], `${method} ${path} answered ${response.status}`).toContain(response.status);
      expect(await response.text()).not.toContain("alice/secret");
    }
    const session = await site.fetch(new Request(`${TEST_APP_URL}/api/auth/session`, {
      headers: { authorization: `Bearer ${value}`, cookie: `takos_git_session=${value}` },
    }));
    expect(session.status).toBe(401);
    expect((await alice.api("GET", "/api/v1/repos/alice/secret")).status).toBe(200);
    // Neither these routes nor Git hand the token to Accounts.
    await site.refs("alice/secret", READ, value);
    await site.refs("alice/secret", READ, UNKNOWN);
    await site.refs("alice/secret", READ, "tkg_short");
    expect(site.accountsBearers.slice(asked).filter((bearer) => bearer.startsWith("tkg_"))).toEqual([]);
  });

  test("only the app's own HTTPS address accepts it", async () => {
    const { site, alice } = await privateRepository();
    const { value } = await alice.createToken("read");
    await expectChallenge(await site.refs("alice/secret", READ, value, "http://git.example"));
    await expectChallenge(await site.refs("alice/secret", READ, value, "https://other.example"));
    expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
  });

  test("Interface OAuth keeps its own path", async () => {
    const { site, alice } = await privateRepository();
    const automation = site.interfaceToken("/git", "source.git.smart_http.read");
    expect((await site.refs("alice/secret", READ, automation)).status).toBe(404);
    const granted = await alice.api("PUT", "/api/v1/repos/alice/secret/collaborators/automation", {
      role: "writer", bindingId: "binding_automation",
    });
    expect(granted.status).toBe(200);
    expect((await site.refs("alice/secret", READ, automation)).status).toBe(200);
    expect((await site.refs("alice/secret", PUSH, automation)).status).toBe(401);
    expect((await site.refs("alice/secret", READ)).status).toBe(401);
  });
});

describe("what an access token allows", () => {
  test("it has the person's role in each repository, as it is now", async () => {
    const { site, alice } = await privateRepository();
    const bob = await site.signUp("bob");
    const { value } = await bob.createToken("write");
    expect((await site.refs("alice/secret", READ, value)).status).toBe(404);
    expect((await site.refs("alice/missing", READ, value)).status).toBe(404);

    expect((await grant(alice, bob, "reader")).status).toBe(200);
    expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
    // The same answer as in the browser: a private repository hides the missing role.
    expect((await site.refs("alice/secret", PUSH, value)).status).toBe(404);

    expect((await grant(alice, bob, "writer")).status).toBe(200);
    expect((await site.refs("alice/secret", PUSH, value)).status).toBe(200);

    expect((await alice.api("DELETE", "/api/v1/repos/alice/secret/collaborators/bob")).status).toBe(200);
    expect((await site.refs("alice/secret", READ, value)).status).toBe(404);
    expect((await site.refs("alice/secret", PUSH, value)).status).toBe(404);
  });

  test("a public repository can be read but not pushed to without the role", async () => {
    const { site, alice } = await privateRepository();
    await site.createRepository(alice, "alice/open", "public");
    const bob = await site.signUp("bob");
    const { value } = await bob.createToken("write");
    expect((await site.refs("alice/open", READ, value)).status).toBe(200);
    const denied = await site.refs("alice/open", PUSH, value);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("content-type")).toContain("text/plain");
  });

  test("an internal repository needs membership of the app, as confirmed at the last sign-in", async () => {
    const { site, alice } = await privateRepository();
    await site.createRepository(alice, "alice/shared", "internal");
    const member = await site.signUp("member");
    const visitor = await site.signUp("visitor", null);
    const memberToken = (await member.createToken("read")).value;
    const visitorToken = (await visitor.createToken("read")).value;
    expect((await site.refs("alice/shared", READ, memberToken)).status).toBe(200);
    expect((await site.refs("alice/shared", READ, visitorToken)).status).toBe(404);

    site.restoreMembership(member, null);
    expect((await member.api("GET", "/api/v1/repos/alice/shared")).status).toBe(404);
    expect((await site.refs("alice/shared", READ, memberToken)).status).toBe(404);
  });

  test("a read token cannot push, also for the owner", async () => {
    const { site, alice } = await privateRepository();
    const { value } = await alice.createToken("read");
    expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
    const denied = await site.refs("alice/secret", PUSH, value);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain(`${TEST_APP_URL}/access-tokens`);
    const body = new Request(`${TEST_APP_URL}/git/alice/secret.git/git-receive-pack`, {
      method: "POST",
      headers: { authorization: `Bearer ${value}` },
      body: "0000",
    });
    expect((await site.fetch(body)).status).toBe(403);
  });

  test("an owner's write token reaches contents and nothing else", async () => {
    const { site, alice } = await privateRepository();
    for (const [permission, allowed] of [
      ["read", ["contents.read"]],
      ["write", ["contents.read", "contents.write"]],
    ] as const) {
      const { value } = await alice.createToken(permission);
      const verified = await verifyAccessToken(site.db, value, TEST_ISSUER);
      const actions = Object.keys(ACTION_REQUIRED_ROLE) as RepoAction[];
      const reached: string[] = [];
      for (const action of actions) {
        const decision = await authorizeRepo(site.db, verified!.auth, "alice", "secret", action);
        if (decision.allow) reached.push(action);
        else expect(decision.reason).toBe("scope_insufficient");
      }
      expect(reached).toEqual([...allowed]);
    }
  });
});

describe("when an access token stops working", () => {
  test("wrong, expired, revoked and foreign tokens get one answer, also for a public repository", async () => {
    const { site, alice } = await privateRepository();
    await site.createRepository(alice, "alice/open", "public");
    const live = await alice.createToken("read");
    const expired = await alice.createToken("read");
    await site.db.run("UPDATE personal_access_tokens SET expires_at = ? WHERE id = ?", [Date.now(), expired.id]);
    const revoked = await alice.createToken("read");
    await alice.api("DELETE", `${TOKENS}/${revoked.id}`);
    const other = new TestSite();
    const foreign = await (await other.signUp("alice")).createToken("write");

    const answers = new Set<string>();
    for (const value of [
      UNKNOWN, expired.value, revoked.value, foreign.value, "tkg_", "tkg_short",
      `${live.value}x`, ` ${live.value}`, live.value.slice(0, -1), live.value.toUpperCase(),
      live.value.replace("tkg_", "TKG_"),
    ]) {
      for (const repo of ["alice/secret", "alice/open", "alice/missing"]) {
        for (const service of [READ, PUSH]) {
          const response = await site.refs(repo, service, value);
          await expectChallenge(response);
          const text = await response.text();
          if (value.startsWith("tkg_")) answers.add(text);
          expect(text).not.toContain(value.slice(4) || "tkg_");
        }
      }
    }
    expect(answers.size).toBe(1);
    expect((await site.refs("alice/open", READ, live.value)).status).toBe(200);
  });

  test("each expiry choice ends the token after that many days", async () => {
    const { site, alice } = await privateRepository();
    for (const days of [30, 90, 365]) {
      const { id, value } = await alice.createToken("read", days);
      const row = (await listed(alice)).accessTokens.find((token) => token.id === id)!;
      expect(row.expiresAt - row.createdAt).toBe(days * DAY);
      const clock = spyOn(Date, "now");
      try {
        clock.mockReturnValue(row.expiresAt - 1);
        await site.db.run("UPDATE principals SET session_verified_at = ?", [row.expiresAt - 1]);
        expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
        clock.mockReturnValue(row.expiresAt);
        await expectChallenge(await site.refs("alice/secret", READ, value));
      } finally {
        clock.mockRestore();
      }
    }
  });

  test("it pauses 30 days after Accounts last confirmed the person, until they sign in again", async () => {
    const { site, alice } = await privateRepository();
    const { value } = await alice.createToken("write", 365);
    const idle = (days: number) => site.db.run(
      "UPDATE principals SET session_verified_at = ? WHERE subject = 'alice'", [Date.now() - days * DAY]);
    await idle(29);
    expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
    await idle(30);
    await expectChallenge(await site.refs("alice/secret", READ, value));

    // Using Git is no sign-in, and neither is a session that Accounts refuses.
    site.endMembership(alice);
    expect((await alice.api("GET", "/api/v1/repos/alice/secret")).status).toBe(401);
    await expectChallenge(await site.refs("alice/secret", READ, value));
    // Nor is a role somebody else grants to them.
    const bob = await site.signUp("bob");
    await site.createRepository(bob, "bob/shared");
    expect((await grant(bob, alice, "reader", "bob/shared")).status).toBe(200);
    await expectChallenge(await site.refs("bob/shared", READ, value));

    site.restoreMembership(alice);
    await alice.signIn();
    expect((await alice.api("GET", "/api/v1/repos/alice/secret")).status).toBe(200);
    expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
  });

  test("it ends with the person's principal, and with a changed issuer", async () => {
    const { site, alice } = await privateRepository();
    const bob = await site.signUp("bob");
    await grant(alice, bob, "reader");
    const { value } = await bob.createToken("read");
    expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
    for (const OIDC_ISSUER_URL of ["https://accounts.other.example", undefined, "not a url"]) {
      await expectChallenge(await site.fetch(
        new Request(`${TEST_APP_URL}/git/alice/secret.git/info/refs?service=${READ}`, {
          headers: { authorization: `Bearer ${value}` },
        }),
        { ...site.env, OIDC_ISSUER_URL },
      ));
    }
    await site.db.run("DELETE FROM principals WHERE subject = 'bob'");
    await expectChallenge(await site.refs("alice/secret", READ, value));
    expect(await site.db.query("SELECT id FROM personal_access_tokens")).toEqual([]);
  });

  test("it never stands for an automation principal", async () => {
    const { site } = await privateRepository();
    await site.createRepository(await site.signUp("bob"), "bob/open", "public");
    const now = Date.now();
    await site.db.run(
      `INSERT INTO principals (id, issuer, subject, binding_id, kind, created_at, updated_at, session_verified_at)
       VALUES ('robot', ?, 'automation', 'binding_automation', 'service_account', ?, ?, ?)`,
      [TEST_ISSUER, now, now, now],
    );
    const created = await createAccessToken(site.db, "robot", { name: "x", permission: "read", lifetimeDays: 30 });
    await expectChallenge(await site.refs("bob/open", READ, created!.value));
  });

  test("without the metadata plane no token works", async () => {
    const { site, alice } = await privateRepository();
    const { value } = await alice.createToken("read");
    await expectChallenge(await site.fetch(
      new Request(`${TEST_APP_URL}/git/alice/secret.git/info/refs?service=${READ}`, {
        headers: { authorization: `Bearer ${value}` },
      }),
      { ...site.env, DB: undefined },
    ));
  });

  for (const [name, stop] of [
    ["revoking the token", (alice: Person, bob: Person, id: string) => bob.api("DELETE", `${TOKENS}/${id}`)],
    ["removing the role", (alice: Person) => alice.api("DELETE", "/api/v1/repos/alice/secret/collaborators/bob")],
  ] as const) {
    test(`${name} stops a push that is still arriving`, async () => {
      const { site, alice } = await privateRepository();
      const bob = await site.signUp("bob");
      await grant(alice, bob, "writer");
      const seeded = await seedRepo(site.handle.bucket, { repo: "alice/other", content: "x" });
      const { id, value } = await bob.createToken("write");
      const command = concatBytes(
        pktLineString(`${"0".repeat(40)} ${seeded.commitSha} refs/heads/main\0report-status\n`),
        PKT_FLUSH,
      );
      let stopped = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          stopped = (await stop(alice, bob, id)).status;
          controller.enqueue(command);
          controller.close();
        },
      }, { highWaterMark: 0 });
      const response = await site.fetch(new Request(`${TEST_APP_URL}/git/alice/secret.git/git-receive-pack`, {
        method: "POST",
        headers: { authorization: `Bearer ${value}` },
        body,
        duplex: "half",
      } as RequestInit));
      expect([200, 204]).toContain(stopped);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ng refs/heads/main protected ref");
    });
  }
});

describe("last use", () => {
  /** The same database, with a hook before each statement runs. */
  function observed(inner: D1Database, before: (sql: string) => Promise<void> | void): D1Database {
    const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement => ({
      bind: (...values) => wrap(sql, statement.bind(...values)),
      first: (async (...args: []) => { await before(sql); return statement.first(...args); }) as D1PreparedStatement["first"],
      all: async () => { await before(sql); return statement.all(); },
      run: async () => { await before(sql); return statement.run(); },
      raw: async () => { await before(sql); return statement.raw(); },
    });
    return {
      prepare: (sql) => wrap(sql, inner.prepare(sql)),
      batch: (statements) => inner.batch(statements),
      exec: (sql) => inner.exec(sql),
    };
  }
  const isLastUse = (sql: string) => sql.includes("SET last_used_at");

  test("is written at most once an hour", async () => {
    const { site, alice } = await privateRepository();
    let writes = 0;
    site.env.DB = observed(site.handle.fake, (sql) => { if (isLastUse(sql)) writes += 1; });
    const { value } = await alice.createToken("read");
    await site.refs("alice/secret", READ, value);
    const first = (await listed(alice)).accessTokens[0]!.lastUsedAt!;
    expect(Math.abs(Date.now() - first)).toBeLessThan(60_000);
    await site.refs("alice/secret", READ, value);
    await site.refs("alice/secret", READ, value);
    expect(writes).toBe(1);

    await site.db.run("UPDATE personal_access_tokens SET last_used_at = ?", [first - 60 * 60 * 1000 - 1]);
    await Promise.all([1, 2, 3].map(() => site.refs("alice/secret", READ, value)));
    expect((await listed(alice)).accessTokens[0]!.lastUsedAt).toBeGreaterThanOrEqual(first);
  });

  test("never delays or fails a Git request", async () => {
    const { site, alice } = await privateRepository();
    const { value } = await alice.createToken("read");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      site.env.DB = observed(site.handle.fake, (sql) => {
        if (isLastUse(sql)) throw new Error("the database refused the write");
      });
      expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(Bun.inspect(errors.mock.calls)).not.toContain(value.slice(4));

      const background: Promise<unknown>[] = [];
      site.executionContext = { waitUntil: (promise) => { background.push(promise); } };
      let release = () => {};
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      site.env.DB = observed(site.handle.fake, (sql) => (isLastUse(sql) ? blocked : undefined));
      expect((await site.refs("alice/secret", READ, value)).status).toBe(200);
      release();
      await Promise.all(background);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("what the app keeps of an access token", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

  test("the value reaches neither the logs, the database nor the object store", async () => {
    const logged: unknown[][] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args); }));
    }
    const { site, alice } = await privateRepository();
    const values = [
      (await alice.createToken("write")).value,
      (await alice.createToken("read")).value,
    ];
    for (const value of values) {
      for (const service of [READ, PUSH]) await site.refs("alice/secret", service, value);
      await site.refs("alice/missing", READ, value);
      await site.fetch(new Request(`${TEST_APP_URL}/git/alice/secret.git/git-receive-pack`, {
        method: "POST", headers: { authorization: `Bearer ${value}` }, body: "not a push",
      }));
      await site.fetch(new Request(`${TEST_APP_URL}/api/v1/repos`, { headers: { authorization: `Bearer ${value}` } }));
    }
    const tables = await site.db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
    const kept: string[] = [Bun.inspect(logged, { depth: 10 })];
    for (const { name } of tables) kept.push(JSON.stringify(await site.db.query(`SELECT * FROM "${name}"`)));
    for (const [key, bytes] of site.handle.bucket.store) kept.push(key, new TextDecoder().decode(bytes));
    const all = kept.join("\n");
    expect(all).toContain('"token_hash"');
    for (const value of values) {
      // No run of the random part longer than the four characters of the hint.
      for (let start = 4; start + 8 <= value.length; start += 1) {
        expect(all).not.toContain(value.slice(start, start + 8));
      }
    }
  });
});
