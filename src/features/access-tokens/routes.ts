/**
 * Personal access token management for the signed-in person.
 *
 * Only a browser session that Accounts confirmed for this request can reach these
 * routes: `auth: "browser"` ignores every `Authorization` header, so neither an
 * Interface credential nor a token can create, list or revoke tokens. Every query
 * is bound to the session's own principal.
 */

import {
  ACCESS_TOKEN_LIFETIME_DAYS,
  createAccessToken,
  isAccessTokenPermission,
  listAccessTokens,
  MAX_ACCESS_TOKEN_NAME_LENGTH,
  MAX_ACCESS_TOKENS_PER_PERSON,
  revokeAccessToken,
} from "../../auth/access-tokens.ts";
import type { DbClient } from "../../db/index.ts";
import type { Route, RouteContext, RouteRegistry } from "../../router.ts";
import { errorResponse, json } from "../repos/http.ts";
import { csrfGuard } from "../repos/identity.ts";

const MAX_BODY_BYTES = 4 * 1024;

type PersonHandler = (
  ctx: RouteContext,
  db: DbClient,
  principalId: string,
) => Promise<Response>;

/** Run `handler` for a confirmed person, with the CSRF check for mutations. */
function asPerson(handler: PersonHandler): Route["handler"] {
  return async (ctx) => {
    const { principal } = ctx.auth;
    // A session from before live Accounts checks proves too little to hand out a
    // credential that outlives it. The web app answers this code with a sign-in.
    if (principal.kind !== "user" || !principal.accountsVerified) {
      return errorResponse(401, "session_expired", "Sign in again to continue.");
    }
    const csrf = csrfGuard(ctx, ctx.auth);
    if (csrf) return csrf;
    return handler(ctx, ctx.db as DbClient, principal.id);
  };
}

async function readBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const list = asPerson(async (_ctx, db, principalId) => {
  const owner = await db.queryOne<{ login: string }>(
    `SELECT login FROM owners WHERE principal_id = ? AND type = 'user' LIMIT 1`,
    [principalId],
  );
  return json({
    // What to type as the Git user name. Git needs one; the server ignores it.
    login: owner?.login ?? null,
    accessTokens: await listAccessTokens(db, principalId),
  });
});

const create = asPerson(async (ctx, db, principalId) => {
  const body = await readBody(ctx.request);
  if (!body) return errorResponse(400, "invalid_body", "Invalid request body.");
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (
    name === "" ||
    name.length > MAX_ACCESS_TOKEN_NAME_LENGTH ||
    /[\x00-\x1f\x7f]/u.test(name)
  ) {
    return errorResponse(
      422,
      "invalid_name",
      `Enter a name of up to ${MAX_ACCESS_TOKEN_NAME_LENGTH} characters.`,
    );
  }
  const { permission, expiresInDays } = body;
  if (!isAccessTokenPermission(permission)) {
    return errorResponse(422, "invalid_permission", "Choose read, or read and write.");
  }
  if (
    typeof expiresInDays !== "number" ||
    !ACCESS_TOKEN_LIFETIME_DAYS.includes(expiresInDays)
  ) {
    return errorResponse(
      422,
      "invalid_expiry",
      `Choose an expiry of ${ACCESS_TOKEN_LIFETIME_DAYS.join(", ")} days.`,
    );
  }
  const created = await createAccessToken(db, principalId, {
    name,
    permission,
    lifetimeDays: expiresInDays,
  });
  if (!created) {
    return errorResponse(
      409,
      "access_token_limit",
      `You already have ${MAX_ACCESS_TOKENS_PER_PERSON} access tokens. Revoke one first.`,
    );
  }
  return json(created, 201);
});

const revoke = asPerson(async (ctx, db, principalId) =>
  (await revokeAccessToken(db, principalId, ctx.params.id))
    ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
    : errorResponse(404, "not_found", "Access token not found."),
);

// The registry requires a role on every non-public route. These are not repository
// routes; the handlers serve only the session's own principal.
const person = { auth: "browser", requiredRole: "reader" } as const;

export function registerAccessTokenRoutes(registry: RouteRegistry): void {
  registry.registerAll([
    { method: "GET", path: "/api/v1/access-tokens", ...person, handler: list },
    { method: "POST", path: "/api/v1/access-tokens", ...person, handler: create },
    {
      method: "DELETE",
      path: "/api/v1/access-tokens/:id",
      ...person,
      handler: revoke,
    },
  ]);
}
