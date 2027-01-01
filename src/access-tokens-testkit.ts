// takos-secret-scan: synthetic — disposable issuer, sessions and bearers.
/**
 * Test-only site with real browser sign-in for several people: a Worker, its
 * in-memory stores, and an Accounts double that knows who may still sign in.
 * Imported ONLY by `*.test.ts` files.
 */

import { createDbClient, type DbClient } from "./db/client.ts";
import {
  makeEnv,
  TEST_APP_URL,
  TEST_CAPSULE,
  TEST_ISSUER,
  TEST_WORKSPACE,
  type TestEnvHandle,
} from "./features/repos/testkit.ts";
import type { WaitUntilContext } from "./lifecycle.ts";
import { createGitWorker, type Env } from "./worker.ts";

type AppRole = "owner" | "member" | null;

export interface CreatedToken {
  readonly id: string;
  readonly value: string;
}

export class Person {
  cookie = "";

  constructor(
    readonly site: TestSite,
    readonly subject: string,
  ) {}

  async signIn(): Promise<void> {
    const login = await this.site.fetch(
      new Request(`${TEST_APP_URL}/api/auth/login?return_to=/`),
    );
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const callback = await this.site.fetch(
      new Request(
        `${TEST_APP_URL}/api/auth/callback?code=${encodeURIComponent(this.subject)}&state=${encodeURIComponent(state)}`,
        { headers: { cookie: setCookie(login, "takos_git_oauth_state") } },
      ),
    );
    if (callback.status !== 302) throw new Error(`sign-in: ${callback.status}`);
    this.cookie = setCookie(callback, "takos_git_session");
  }

  /** A request from this person's browser on the app's own pages. */
  api(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = { origin: TEST_APP_URL },
  ): Promise<Response> {
    return this.site.fetch(
      new Request(`${TEST_APP_URL}${path}`, {
        method,
        headers: {
          cookie: this.cookie,
          "content-type": "application/json",
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }

  async createToken(
    permission: "read" | "write",
    expiresInDays = 90,
  ): Promise<CreatedToken> {
    const response = await this.api("POST", "/api/v1/access-tokens", {
      name: "laptop",
      permission,
      expiresInDays,
    });
    if (response.status !== 201) {
      throw new Error(`create token: ${response.status} ${await response.text()}`);
    }
    const body = (await response.json()) as {
      value: string;
      accessToken: { id: string };
    };
    return { id: body.accessToken.id, value: body.value };
  }
}

export class TestSite {
  readonly handle: TestEnvHandle = makeEnv();
  readonly env: Env = {
    ...this.handle.env,
    OIDC_CLIENT_ID: "synthetic-git-client",
    APP_SESSION_SECRET: "synthetic-git-session-secret-at-least-32-characters",
  };
  /** The metadata plane on the wall clock, as the Worker sees it. */
  readonly db: DbClient = createDbClient(this.handle.fake);
  /** Every bearer the site sent to Accounts. */
  readonly accountsBearers: string[] = [];
  /** Passed to the Worker as its `ExecutionContext`, when set. */
  executionContext: WaitUntilContext | undefined;
  readonly #roles = new Map<string, AppRole>();
  readonly #interfaceTokens = new Map<string, { audience: string; scope: string }>();
  readonly #worker = createGitWorker((input, init) => this.#accounts(input, init));

  fetch(request: Request, env: Env = this.env): Promise<Response> {
    return this.#worker.fetch(request, env, this.executionContext);
  }

  async signUp(subject: string, role: AppRole = "member"): Promise<Person> {
    this.#roles.set(subject, role);
    const person = new Person(this, subject);
    await person.signIn();
    return person;
  }

  /** The person's account or Workspace membership ends at Accounts. */
  endMembership(person: Person): void {
    this.#roles.delete(person.subject);
  }

  restoreMembership(person: Person, role: AppRole = "member"): void {
    this.#roles.set(person.subject, role);
  }

  interfaceToken(audience: "/git" | "/api/v1" | "/mcp", scope: string): string {
    const token = `taksrv_${this.#interfaceTokens.size}`;
    this.#interfaceTokens.set(token, { audience, scope });
    return token;
  }

  async createRepository(
    owner: Person,
    fullName: string,
    visibility: "private" | "internal" | "public" = "private",
  ): Promise<void> {
    const [login, name] = fullName.split("/");
    const response = await owner.api("POST", "/api/v1/repos", {
      owner: login,
      name,
      visibility,
    });
    if (response.status !== 201) {
      throw new Error(`create repository: ${response.status} ${await response.text()}`);
    }
  }

  /** `GET info/refs` as the Git client sends it, with a token as the password. */
  refs(
    repo: string,
    service: "git-upload-pack" | "git-receive-pack",
    credential?: string,
    origin = TEST_APP_URL,
  ): Promise<Response> {
    return this.fetch(
      new Request(`${origin}/git/${repo}.git/info/refs?service=${service}`, {
        headers:
          credential === undefined
            ? {}
            : { authorization: `Basic ${btoa(`person:${credential}`)}` },
      }),
    );
  }

  async #accounts(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== TEST_ISSUER) throw new Error(`unexpected ${url.origin}`);
    if (url.pathname === "/oauth/token") {
      const code = new URLSearchParams(String(init?.body)).get("code")!;
      return Response.json({
        access_token: `oidc ${code}`.replace(" ", "-"),
        token_type: "Bearer",
        expires_in: 300,
      });
    }
    const bearer = (new Headers(init?.headers).get("authorization") ?? "").replace(
      /^Bearer\s+/u,
      "",
    );
    this.accountsBearers.push(bearer);
    const granted = this.#interfaceTokens.get(bearer);
    if (granted) {
      return Response.json({
        token_use: "interface_oauth",
        sub: "automation",
        aud: `${TEST_APP_URL}${granted.audience}`,
        scope: granted.scope,
        takosumi: {
          workspace_id: TEST_WORKSPACE,
          capsule_id: TEST_CAPSULE,
          interface_id: "interface_git",
          interface_binding_id: "binding_automation",
          interface_resolved_revision: 1,
        },
      });
    }
    const subject = bearer.replace(/^oidc-/u, "");
    const role = this.#roles.get(subject);
    if (role === undefined) return new Response(null, { status: 401 });
    return Response.json({
      sub: subject,
      name: subject,
      takosumi: {
        capsule_id: TEST_CAPSULE,
        ...(role === null ? {} : { app_role: role }),
      },
    });
  }
}

function setCookie(response: Response, name: string): string {
  const value = new RegExp(`${name}=([^;,]+)`, "u").exec(
    response.headers.get("set-cookie") ?? "",
  )?.[1];
  if (!value) throw new Error(`no ${name} cookie`);
  return `${name}=${value}`;
}
