// takos-secret-scan: synthetic — local issuer responses and session material only.
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  makeEnv,
  TEST_APP_URL,
  TEST_CAPSULE,
  TEST_ISSUER,
} from "./features/repos/testkit.ts";
import { RouteRegistry } from "./router.ts";
import { createGitWorker, type Env } from "./worker.ts";

type Reply = () => Response | Promise<Response>;
const answer =
  (body: unknown, status = 200): Reply =>
  () =>
    Response.json(body, { status });
const unavailable: Reply = () => new Response("unavailable", { status: 503 });
/** A 200 whose body breaks off before it is complete. */
const brokenBody: Reply = () =>
  new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(new TypeError("connection reset"));
      },
    }),
  );
const momentary: Array<[string, Reply]> = [
  ["500", () => new Response("error", { status: 500 })],
  ["503", unavailable],
  ["a 200 that is not JSON", () => new Response("<html>gateway</html>")],
  ["a body that breaks off", brokenBody],
  ["a dropped connection", () => Promise.reject(new TypeError("connection reset"))],
];
const outages: Array<[string, Reply]> = [
  ...momentary,
  ["429", () => new Response("slow down", { status: 429 })],
  ["a redirect", () => new Response(null, { status: 302 })],
  ["a reply that names nobody", answer({})],
];
const person = {
  sub: "same-person",
  takosumi: { capsule_id: TEST_CAPSULE, app_role: "member" },
};
const callbackPath = "/api/auth/callback";
const browser = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The app with a sign-in service. Queued replies go first, then the standing reply. */
function setup() {
  const accounts = {
    userinfo: answer(person),
    token: answer({ access_token: "synthetic-access" }),
    queue: [] as Reply[],
    userinfoCalls: 0,
    tokenCalls: 0,
  };
  const accountsFetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url === `${TEST_ISSUER}/oauth/token`) {
      accounts.tokenCalls++;
      return accounts.token();
    }
    expect(url).toBe(`${TEST_ISSUER}/oauth/userinfo`);
    accounts.userinfoCalls++;
    return (accounts.queue.shift() ?? accounts.userinfo)();
  };
  const env: Env = {
    ...makeEnv().env,
    OIDC_CLIENT_ID: "synthetic-git-client",
    APP_SESSION_SECRET: "synthetic-git-session-secret-at-least-32-characters",
  };
  const worker = createGitWorker(accountsFetch);
  const send = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`${TEST_APP_URL}${path}`, init), env);
  const begin = async () => {
    const login = await send("/api/auth/login");
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    return {
      path: `${callbackPath}?code=fixture-code&state=${encodeURIComponent(state)}`,
      cookie: login.headers.get("set-cookie")!.split(";", 1)[0]!,
    };
  };
  const finish = async (headers: Record<string, string> = {}) => {
    const { path, cookie } = await begin();
    return send(path, { headers: { ...headers, cookie } });
  };
  const signIn = async () => {
    const response = await finish();
    expect(response.status).toBe(302);
    return response.headers
      .getSetCookie()
      .find((line) => line.startsWith("takos_git_session="))!
      .split(";", 1)[0]!;
  };
  return { accounts, accountsFetch, env, send, begin, finish, signIn };
}

async function expectUnavailable(response: Response) {
  expect(response.status).toBe(503);
  expect(await response.text()).toContain('"accounts_unavailable"');
  expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(response.headers.get("set-cookie")).toBeNull();
}

const signedInPaths = ["/api/auth/session", "/api/v1/repos", "/api/v1/access-tokens"];

describe("a signed-in person while the sign-in service fails", () => {
  test.each(momentary)("one momentary failure (%s) is hidden", async (_name, failure) => {
    const f = setup();
    const cookie = await f.signIn();
    for (const path of signedInPaths) {
      f.accounts.queue = [failure];
      f.accounts.userinfoCalls = 0;
      expect((await f.send(path, { headers: { cookie } })).status).toBe(200);
      expect(f.accounts.userinfoCalls).toBe(2);
    }
  });

  test.each(outages)("%s is a retryable 503 and the same session works again", async (_name, failure) => {
    const f = setup();
    const cookie = await f.signIn();
    f.accounts.userinfo = failure;
    for (const path of signedInPaths) {
      await expectUnavailable(await f.send(path, { headers: { cookie } }));
    }
    f.accounts.userinfo = answer(person);
    for (const path of signedInPaths) {
      expect((await f.send(path, { headers: { cookie } })).status).toBe(200);
    }
  });

  test("a service that hangs is asked once and costs one deadline", async () => {
    const f = setup();
    const cookie = await f.signIn();
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    cleanups.push(() => timeout.mockRestore());
    f.accounts.userinfoCalls = 0;
    f.accounts.userinfo = () =>
      new Promise((_, reject) => {
        deadline.signal.addEventListener("abort", () => reject(deadline.signal.reason));
        queueMicrotask(() => deadline.abort());
      });
    await expectUnavailable(await f.send("/api/v1/repos", { headers: { cookie } }));
    expect(f.accounts.userinfoCalls).toBe(1);
    expect(timeout.mock.calls).toEqual([[10_000]]);
  });

  test("the second attempt shares the first one's deadline", async () => {
    const f = setup();
    const cookie = await f.signIn();
    const timeout = spyOn(AbortSignal, "timeout");
    cleanups.push(() => timeout.mockRestore());
    f.accounts.userinfo = unavailable;
    f.accounts.userinfoCalls = 0;
    await expectUnavailable(await f.send("/api/v1/repos", { headers: { cookie } }));
    expect(f.accounts.userinfoCalls).toBe(2);
    expect(timeout).toHaveBeenCalledTimes(1);
  });

  test.each([401, 403])("a real %i refusal takes effect at once, without a second attempt", async (status) => {
    const f = setup();
    const cookie = await f.signIn();
    f.accounts.userinfo = answer({}, status);
    for (const path of signedInPaths) {
      f.accounts.userinfoCalls = 0;
      const response = await f.send(path, { headers: { cookie } });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "session_expired" } });
      expect(f.accounts.userinfoCalls).toBe(1);
    }
  });
});

describe("the sign-in callback", () => {
  test("a momentary UserInfo failure still signs the person in, with one code exchange", async () => {
    const f = setup();
    f.accounts.queue = [unavailable];
    expect((await f.finish(browser)).status).toBe(302);
    expect(f.accounts.userinfoCalls).toBe(2);
    expect(f.accounts.tokenCalls).toBe(1);
  });

  const unconfirmed = {
    en: "Couldn't confirm your sign-in",
    ja: "サインインを確認できませんでした",
  };
  const denied = {
    en: "This sign-in wasn't accepted",
    ja: "このサインインは受け付けられませんでした",
  };
  const failures: Array<{
    name: string;
    status: number;
    error: string;
    title: { en: string; ja: string };
    arrange?: (accounts: ReturnType<typeof setup>["accounts"]) => void;
  }> = [
    {
      name: "an expired state",
      status: 400,
      error: "invalid_oauth_state",
      title: { en: "Sign-in didn't finish", ja: "サインインが完了しませんでした" },
    },
    {
      name: "an exchange outage",
      status: 503,
      error: "accounts_unavailable",
      title: unconfirmed,
      arrange: (accounts) => { accounts.token = unavailable; },
    },
    {
      name: "an exchange answer that breaks off",
      status: 503,
      error: "accounts_unavailable",
      title: unconfirmed,
      arrange: (accounts) => { accounts.token = brokenBody; },
    },
    {
      name: "a refused code",
      status: 403,
      error: "invalid_userinfo",
      title: unconfirmed,
      arrange: (accounts) => { accounts.token = answer({ error: "invalid_grant" }, 400); },
    },
    {
      name: "a UserInfo outage",
      status: 503,
      error: "accounts_unavailable",
      title: unconfirmed,
      arrange: (accounts) => { accounts.userinfo = unavailable; },
    },
    {
      name: "a UserInfo answer that breaks off",
      status: 503,
      error: "accounts_unavailable",
      title: unconfirmed,
      arrange: (accounts) => { accounts.userinfo = brokenBody; },
    },
    {
      name: "a UserInfo refusal",
      status: 403,
      error: "invalid_userinfo",
      title: denied,
      arrange: (accounts) => { accounts.userinfo = answer({}, 403); },
    },
    {
      name: "claims for another app",
      status: 403,
      error: "invalid_userinfo",
      title: denied,
      arrange: (accounts) => {
        accounts.userinfo = answer({ sub: "person", takosumi: { capsule_id: "another_app" } });
      },
    },
  ];

  test.each(failures)("$name: a page with a way forward for browsers, the same JSON for programs", async (failure) => {
    const f = setup();
    failure.arrange?.(f.accounts);
    const attempt = async (headers: Record<string, string>) => {
      const { path, cookie } = await f.begin();
      const clock = spyOn(Date, "now").mockReturnValue(Date.now() + (failure.arrange ? 0 : 601_000));
      try {
        return await f.send(path, { headers: { ...headers, cookie } });
      } finally {
        clock.mockRestore();
      }
    };

    const programs: Array<Record<string, string>> = [{}, { accept: "*/*" }, { accept: "application/json" }];
    let cleared: string | null = null;
    for (const headers of programs) {
      const response = await attempt(headers);
      expect(response.status).toBe(failure.status);
      expect(await response.json()).toEqual({ error: failure.error });
      cleared = response.headers.get("set-cookie");
      expect(cleared).toContain("takos_git_oauth_state=;");
    }
    f.accounts.tokenCalls = 0;
    await attempt({});
    expect(f.accounts.tokenCalls).toBe(failure.arrange ? 1 : 0);

    for (const [language, lang, title, again] of [
      ["ja,en-US;q=0.9", "ja", failure.title.ja, "もう一度サインイン"],
      ["en-US,ja;q=0.5", "en", failure.title.en, "Sign in again"],
      ["", "en", failure.title.en, "Sign in again"],
    ] as const) {
      const response = await attempt({ ...browser, "accept-language": language });
      expect(response.status).toBe(failure.status);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(response.headers.get("set-cookie")).toBe(cleared);
      const page = await response.text();
      expect(page).toContain(`<html lang="${lang}">`);
      expect(page).toContain(`<h1>${title}</h1>`);
      expect(page).toContain(`<a href="/api/auth/login">${again}</a>`);
      expect(page).not.toContain(failure.error);
    }
  });

  test("nothing from the address reaches the page", async () => {
    const f = setup();
    const hostile = encodeURIComponent('"><script>alert(1)</script>');
    const response = await f.send(
      `${callbackPath}?error=${hostile}&error_description=${hostile}&state=${hostile}&code=${hostile}`,
      { headers: { ...browser, "accept-language": 'ja"><script>' } },
    );
    expect(response.status).toBe(400);
    const page = await response.text();
    expect(page).not.toContain("<script");
    expect(page).not.toContain("alert(1)");
  });
});

describe("an Interface credential is refused only by the sign-in service itself", () => {
  const surfaces: Array<{
    name: string;
    resource: string;
    scope: string;
    /** The status once the credential is accepted. */
    accepted: number;
    call: (f: ReturnType<typeof setup>, authorization: string) => Promise<Response>;
  }> = [
    {
      name: "Git",
      resource: "/git",
      scope: "source.git.smart_http.read",
      accepted: 404,
      call: (f, authorization) =>
        f.send("/git/acme/missing.git/info/refs?service=git-upload-pack", { headers: { authorization } }),
    },
    {
      name: "MCP",
      resource: "/mcp",
      scope: "mcp.invoke",
      accepted: 200,
      call: (f, authorization) =>
        f.send("/mcp", {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
    },
    {
      name: "the repository API",
      resource: "/api/v1",
      scope: "source.git.hosting.read",
      accepted: 200,
      call: (f, authorization) => f.send("/api/v1/repos", { headers: { authorization } }),
    },
    {
      name: "an automation-only route",
      resource: "/api/v1",
      scope: "source.git.hosting.read",
      accepted: 200,
      call: async (f, authorization) => {
        const registry = new RouteRegistry();
        registry.register({
          method: "GET",
          path: "/api/v1/automation",
          auth: "interface",
          scope: "source.git.hosting.read",
          requiredRole: "reader",
          handler: () => Response.json({}),
        });
        const response = await registry.handle({
          request: new Request(`${TEST_APP_URL}/api/v1/automation`, { headers: { authorization } }),
          env: f.env,
          interfaceUserInfoFetch: f.accountsFetch,
        });
        return response!;
      },
    },
  ];

  test.each(surfaces)("$name", async (surface) => {
    const f = setup();
    const call = () => surface.call(f, "Bearer taksrv_synthetic");
    f.accounts.userinfo = answer({
      token_use: "interface_oauth",
      sub: "automation",
      aud: `${TEST_APP_URL}${surface.resource}`,
      scope: surface.scope,
      takosumi: {
        capsule_id: TEST_CAPSULE,
        interface_id: "interface",
        interface_binding_id: "binding",
        interface_resolved_revision: 1,
      },
    });
    f.accounts.queue = [unavailable];
    expect((await call()).status).toBe(surface.accepted);
    expect(f.accounts.userinfoCalls).toBe(2);

    for (const [name, failure] of outages) {
      if (name === "a reply that names nobody") continue;
      f.accounts.userinfo = failure;
      await expectUnavailable(await call());
    }
    for (const status of [401, 403]) {
      f.accounts.userinfo = answer({}, status);
      f.accounts.userinfoCalls = 0;
      expect((await call()).status).toBe(401);
      expect(f.accounts.userinfoCalls).toBe(1);
    }
  });
});
