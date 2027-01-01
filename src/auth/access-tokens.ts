/**
 * Personal access tokens: how a person uses Git over HTTPS from their computer.
 *
 * A token is one more credential of an existing human principal. It carries no
 * role of its own: the caller runs the same repository ACL as for that person's
 * browser session, capped to reading or writing repository contents. It is
 * accepted only by the Git routes in `worker.ts`.
 *
 * The value exists in this module's return value once, at creation. Everything
 * else works with its SHA-256.
 */

import {
  SCOPES,
  type AuthContext,
  type Principal,
} from "../contract/v1.ts";
import type { DbClient } from "../db/index.ts";
import { canonicalIssuer } from "./acl.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_PREFIX = "tkg_";
/** The prefix and 32 random bytes in base64url. */
const TOKEN_PATTERN = /^tkg_[A-Za-z0-9_-]{43}$/u;

export type AccessTokenPermission = "read" | "write";

export const ACCESS_TOKEN_LIFETIME_DAYS: readonly number[] = [30, 90, 365];
export const MAX_ACCESS_TOKENS_PER_PERSON = 50;
export const MAX_ACCESS_TOKEN_NAME_LENGTH = 100;
/**
 * How long a token works after its owner last used the web app.
 *
 * A browser session asks Accounts on every request whether the person may still
 * use this app. A token cannot: Accounts answers only for a live sign-in. This
 * bounds how long a token outlives a membership or account that has ended.
 */
export const ACCESS_TOKEN_SIGN_IN_DAYS = 30;
const LAST_USED_RESOLUTION_MS = 60 * 60 * 1000;
/** Expired tokens stay listed this long, so that a failing one can be found. */
const EXPIRED_LISTING_MS = 30 * DAY_MS;

const PERMISSION_SCOPES: Record<AccessTokenPermission, readonly string[]> = {
  read: [SCOPES.hostingRead],
  write: [SCOPES.hostingRead, SCOPES.smartHttpWrite],
};

export interface AccessToken {
  readonly id: string;
  readonly name: string;
  readonly permission: AccessTokenPermission;
  readonly hint: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly lastUsedAt: number | null;
}

interface AccessTokenRow {
  id: string;
  name: string;
  permission: string;
  token_hint: string;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
}

/**
 * True for every value written like one of our tokens, valid or not. Such a
 * value must never reach Interface OAuth, which would send it to Accounts.
 */
export function isAccessTokenShaped(credential: string): boolean {
  return credential.startsWith(TOKEN_PREFIX);
}

export function isAccessTokenPermission(
  value: unknown,
): value is AccessTokenPermission {
  return value === "read" || value === "write";
}

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const encoded = btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
  return `${TOKEN_PREFIX}${encoded}`;
}

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function toAccessToken(row: AccessTokenRow): AccessToken {
  return {
    id: row.id,
    name: row.name,
    permission: row.permission === "write" ? "write" : "read",
    hint: row.token_hint,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
  };
}

/** A person's tokens, newest first, including recently expired ones. */
export async function listAccessTokens(
  db: DbClient,
  principalId: string,
): Promise<AccessToken[]> {
  const rows = await db.query<AccessTokenRow>(
    `SELECT id, name, permission, token_hint, created_at, expires_at, last_used_at
       FROM personal_access_tokens
      WHERE principal_id = ? AND expires_at > ?
      ORDER BY created_at DESC, id DESC`,
    [principalId, db.now() - EXPIRED_LISTING_MS],
  );
  return rows.map(toAccessToken);
}

/**
 * Create a token and return its value, which cannot be read again. Returns null
 * when the person already has the maximum number of live tokens.
 */
export async function createAccessToken(
  db: DbClient,
  principalId: string,
  input: {
    readonly name: string;
    readonly permission: AccessTokenPermission;
    readonly lifetimeDays: number;
  },
): Promise<{ readonly accessToken: AccessToken; readonly value: string } | null> {
  const now = db.now();
  const value = generateToken();
  const accessToken: AccessToken = {
    id: db.id(),
    name: input.name,
    permission: input.permission,
    hint: value.slice(-4),
    createdAt: now,
    expiresAt: now + input.lifetimeDays * DAY_MS,
    lastUsedAt: null,
  };
  await db.run(
    `DELETE FROM personal_access_tokens WHERE principal_id = ? AND expires_at <= ?`,
    [principalId, now - EXPIRED_LISTING_MS],
  );
  // One statement counts and inserts, so parallel requests cannot pass the limit.
  const result = await db.run(
    `INSERT INTO personal_access_tokens
          (id, principal_id, name, permission, token_hash, token_hint, created_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM personal_access_tokens
              WHERE principal_id = ? AND expires_at > ?) < ?`,
    [
      accessToken.id,
      principalId,
      accessToken.name,
      accessToken.permission,
      await hashToken(value),
      accessToken.hint,
      accessToken.createdAt,
      accessToken.expiresAt,
      principalId,
      now,
      MAX_ACCESS_TOKENS_PER_PERSON,
    ],
  );
  return Number(result.meta.changes ?? 0) === 1 ? { accessToken, value } : null;
}

/** Delete one of this person's tokens. False when they have no such token. */
export async function revokeAccessToken(
  db: DbClient,
  principalId: string,
  tokenId: string,
): Promise<boolean> {
  const result = await db.run(
    `DELETE FROM personal_access_tokens WHERE id = ? AND principal_id = ?`,
    [tokenId, principalId],
  );
  return Number(result.meta.changes ?? 0) === 1;
}

interface CredentialRow {
  id: string;
  permission: string;
  expires_at: number;
  last_used_at: number | null;
  principal_id: string;
  issuer: string;
  subject: string;
  binding_id: string;
  kind: string;
  display_name: string | null;
  email: string | null;
  session_verified_at: number | null;
  session_app_member: number;
}

export interface VerifiedAccessToken {
  readonly auth: AuthContext;
  /** Present when the last use is due for an update. Callers must not await it. */
  readonly recordUse: (() => Promise<void>) | null;
}

/**
 * Resolve a presented token to the person it belongs to, or null. Fails closed
 * for an unknown, malformed, expired or revoked token, for a person of another
 * issuer than the one configured now, and for a person Accounts has not
 * confirmed recently.
 */
export async function verifyAccessToken(
  db: DbClient,
  value: string,
  issuerUrl: string | undefined,
): Promise<VerifiedAccessToken | null> {
  if (!TOKEN_PATTERN.test(value)) return null;
  let issuer: string;
  try {
    issuer = canonicalIssuer(issuerUrl ?? "");
  } catch {
    return null;
  }
  const row = await db.queryOne<CredentialRow>(
    `SELECT t.id, t.permission, t.expires_at, t.last_used_at, t.principal_id,
            p.issuer, p.subject, p.binding_id, p.kind, p.display_name, p.email,
            p.session_verified_at, p.session_app_member
       FROM personal_access_tokens t
       JOIN principals p ON p.id = t.principal_id
      WHERE t.token_hash = ?
      LIMIT 1`,
    [await hashToken(value)],
  );
  const now = db.now();
  if (
    !row ||
    !isAccessTokenPermission(row.permission) ||
    row.expires_at <= now ||
    row.kind !== "user" ||
    row.binding_id !== "" ||
    row.issuer !== issuer ||
    row.session_verified_at === null ||
    row.session_verified_at <= now - ACCESS_TOKEN_SIGN_IN_DAYS * DAY_MS
  ) {
    return null;
  }
  const principal: Principal = {
    id: row.principal_id,
    kind: "user",
    issuer: row.issuer,
    subject: row.subject,
    bindingId: null,
    displayName: row.display_name,
    email: row.email,
    // Membership only: a token never acts with the app owner role.
    appRole: row.session_app_member === 1 ? "member" : null,
  };
  const due =
    row.last_used_at === null ||
    row.last_used_at <= now - LAST_USED_RESOLUTION_MS;
  return {
    auth: {
      principal,
      channel: "token",
      scopes: new Set(PERMISSION_SCOPES[row.permission]),
    },
    recordUse: due
      ? async () => {
          await db.run(
            `UPDATE personal_access_tokens SET last_used_at = ?
              WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)`,
            [now, row.id, now - LAST_USED_RESOLUTION_MS],
          );
        }
      : null,
  };
}
