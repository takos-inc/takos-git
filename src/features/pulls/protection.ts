/**
 * Merge-time branch-protection enforcement.
 *
 * The frozen ACL (`authorizeRepo`, `pulls.merge`) already gates repo role + scope
 * and raises the floor to `maintainer` when a rule matches the base ref. The
 * remaining, PR-specific checks — required approving reviews, required status
 * checks, and up-to-date (strict) branches — are the "designated hook" the ACL
 * comment defers to us: they read `pr_reviews` and `commit_statuses` DIRECTLY
 * (the checks feature owns writing statuses). Evaluated BEFORE the R2 refs CAS,
 * so a rejected merge never advances the authoritative ref.
 */

import { roleAtLeast, type Role } from "../../contract/v1.ts";
import { chunkForD1In, type DbClient } from "../../db/index.ts";
import { diffTrees } from "../../git/tree-diff.ts";
import { getBlob, getCommitData } from "../../git/object-store.ts";
import { repositoryObjectStore } from "../../git/repo-object-store.ts";
import { getEntryAtPath } from "../../git/tree-ops.ts";
import type { ObjectStoreBinding } from "../../git/types.ts";
import {
  codePoints,
  compileGlob,
  globMatch,
  GlobWorkError,
  matchesGlob,
  type Glob,
  type GlobWork,
} from "../../glob-match.ts";

interface ProtectionRuleRow {
  pattern: string;
  required_reviews: number;
  dismiss_stale_reviews: number;
  require_code_owner: number;
  required_status_checks: string | null;
  strict_status_checks: number;
  enforce_admins: number;
  restrict_push: number;
  push_allowlist: string | null;
}

export type MergeProtectionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

export interface MergeProtectionContext {
  readonly bucket: ObjectStoreBinding;
  readonly repoKey: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string | null;
  readonly authorId: string | null;
  readonly actorId: string;
  /** True when the caller is attempting server-side `/resolve` directly onto `baseRef`. */
  readonly directResolution?: boolean;
}

/**
 * Verify every protection rule matching `baseRef` permits merging this PR.
 * `behindBy` is the base→head behind count (for strict/up-to-date rules).
 */
export async function evaluateMergeProtection(
  db: DbClient,
  repoId: string,
  prId: string,
  baseRef: string,
  headSha: string,
  role: Role,
  behindBy: number,
  context: MergeProtectionContext,
): Promise<MergeProtectionResult> {
  let rules: ProtectionRuleRow[];
  try {
    rules = await db.query<ProtectionRuleRow>(
      `SELECT pattern, required_reviews, dismiss_stale_reviews,
              require_code_owner, required_status_checks,
              strict_status_checks, enforce_admins, restrict_push,
              push_allowlist
         FROM branch_protection_rules WHERE repo_id = ?`,
      [repoId],
    );
  } catch {
    return { ok: false, code: "protection_unreadable", message: "Branch protection could not be evaluated." };
  }

  const matching = rules.filter((rule) => globMatch(rule.pattern, baseRef));
  if (matching.length === 0) return { ok: true };

  const needReviews = matching.some(
    (rule) => rule.required_reviews > 0 || rule.require_code_owner === 1,
  );
  let reviewRows: ReviewVerdictRow[] = [];
  if (needReviews) {
    try {
      const allReviewRows = await loadReviewVerdicts(db, prId, baseRef);
      const reviewerIds = allReviewRows.flatMap((row) =>
        row.reviewer_id ? [row.reviewer_id] : [],
      );
      const eligible = await eligibleReviewerIds(db, repoId, reviewerIds);
      reviewRows = allReviewRows.filter(
        (row) => row.reviewer_id !== null && eligible.has(row.reviewer_id),
      );
    } catch {
      return {
        ok: false,
        code: "protection_unreadable",
        message: "Pull-request reviews could not be evaluated.",
      };
    }
  }

  // Which changed paths have owners depends on the two commits alone, and who
  // approved them on the rule's view of old approvals. Several rules can match
  // one branch: find both out once.
  let ownership: Promise<Ownership> | undefined;
  const ownerReviews = new Map<number, MergeProtectionResult>();

  for (const rule of matching) {
    const adminBypass = rule.enforce_admins === 0 && roleAtLeast(role, "maintainer");
    if (adminBypass) continue;

    if (!roleAtLeast(role, "maintainer")) {
      return {
        ok: false,
        code: "protected_ref",
        message: "A protection rule on the base branch requires the maintainer role to merge.",
      };
    }

    if (rule.restrict_push === 1) {
      const allowlist = parseJsonArray(rule.push_allowlist);
      if (
        !(await principalOrTeamAllowed(db, context.actorId, allowlist))
      ) {
        return {
          ok: false,
          code: "protected_ref",
          message: "The acting principal is not allowed to update this branch.",
        };
      }
    }

    const contexts = parseContexts(rule.required_status_checks);

    // Server-side conflict resolution writes new, unreviewed/untested file bytes
    // directly into a merge commit on baseRef. Refuse it whenever the protected
    // branch requires reviews, CODEOWNERS approval, or status checks so changes
    // must land on headRef and pass full protection evaluation first.
    if (
      context.directResolution &&
      (rule.required_reviews > 0 ||
        rule.require_code_owner === 1 ||
        contexts.length > 0)
    ) {
      return {
        ok: false,
        code: "protected_resolution_disallowed",
        message:
          "Direct server-side conflict resolution is not allowed when branch protection requires reviews, code owners, or status checks. Resolve conflicts on the head branch instead.",
      };
    }

    if (rule.required_reviews > 0 || rule.require_code_owner === 1) {
      const verdicts = latestReviewVerdicts(
        reviewRows,
        headSha,
        rule.dismiss_stale_reviews === 1,
        context.authorId,
      );
      if (verdicts.changesRequested) {
        return {
          ok: false,
          code: "changes_requested",
          message: "A review requested changes; the pull request cannot be merged.",
        };
      }
      if (verdicts.approvedReviewerIds.size < rule.required_reviews) {
        return {
          ok: false,
          code: "review_required",
          message: `This branch requires ${rule.required_reviews} approving review(s); it has ${verdicts.approvedReviewerIds.size}.`,
          details: {
            required: rule.required_reviews,
            approvals: verdicts.approvedReviewerIds.size,
          },
        };
      }
      if (rule.require_code_owner === 1) {
        let review = ownerReviews.get(rule.dismiss_stale_reviews);
        if (!review) {
          ownership ??= readOwnership(context, headSha);
          review = await evaluateCodeOwners(
            db,
            repoId,
            await ownership,
            verdicts.approvedReviewerIds,
          );
          ownerReviews.set(rule.dismiss_stale_reviews, review);
        }
        if (!review.ok) return review;
      }
    }

    if (contexts.length > 0) {
      const missing = await unsatisfiedContexts(db, repoId, headSha, contexts);
      if (missing.length > 0) {
        return {
          ok: false,
          code: "required_checks_failing",
          message: "Required status checks have not succeeded.",
          details: { contexts: missing },
        };
      }
    }

    if (rule.strict_status_checks === 1 && behindBy > 0) {
      return {
        ok: false,
        code: "branch_not_up_to_date",
        message: "The base branch is ahead; update the branch before merging.",
        details: { behindBy },
      };
    }
  }

  return { ok: true };
}

interface ReviewVerdictRow {
  id: string;
  reviewer_id: string | null;
  state: string;
  commit_sha: string | null;
  created_at: number;
}

/**
 * An approval counts only for the base it was given for. Before a merge, only a
 * retarget moves `pull_requests.updated_at` past `created_at`, so an approval
 * older than that is for another base, including retargets made by versions that
 * did not dismiss approvals. A different `base_ref` means a retarget overtook
 * this merge request.
 */
async function loadReviewVerdicts(
  db: DbClient,
  prId: string,
  baseRef: string,
): Promise<ReviewVerdictRow[]> {
  return db.query<ReviewVerdictRow>(
    `SELECT r.id, r.reviewer_id, r.commit_sha, r.created_at,
            CASE WHEN r.state = 'approved'
                  AND (pr.base_ref <> ?
                       OR (pr.updated_at > pr.created_at AND r.created_at < pr.updated_at))
                 THEN 'dismissed' ELSE r.state END AS state
       FROM pr_reviews r
       JOIN pull_requests pr ON pr.id = r.pr_id
      WHERE r.pr_id = ?
      ORDER BY r.created_at ASC, r.id ASC`,
    [baseRef, prId],
  );
}

/**
 * Resolve which reviewer principals CURRENTLY hold at least `writer` role on
 * `repoId` (personal user repo owner, org admin, direct writer+ collaborator,
 * or writer+ team grant). Read-only users (visibility floor or reader grant)
 * and revoked collaborators are excluded so their reviews stay advisory.
 */
async function eligibleReviewerIds(
  db: DbClient,
  repoId: string,
  reviewerIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const distinct = [...new Set(reviewerIds)];
  if (distinct.length === 0) return new Set();

  const repo = await db.queryOne<{
    owner_id: string;
    owner_type: string;
    owner_principal_id: string | null;
  }>(
    `SELECT r.owner_id, o.type AS owner_type, o.principal_id AS owner_principal_id
       FROM repositories r
       JOIN owners o ON o.id = r.owner_id
      WHERE r.id = ? AND r.lifecycle_state = 'active'
      LIMIT 1`,
    [repoId],
  );
  if (!repo) {
    throw new Error("repository metadata is unreadable for reviewer eligibility");
  }

  const eligible = new Set<string>();
  if (
    repo.owner_type === "user" &&
    repo.owner_principal_id &&
    distinct.includes(repo.owner_principal_id)
  ) {
    eligible.add(repo.owner_principal_id);
  }

  for (const chunk of chunkForD1In(distinct)) {
    const placeholders = chunk.map(() => "?").join(", ");
    if (repo.owner_type === "org") {
      const admins = await db.query<{ principal_id: string }>(
        `SELECT principal_id
           FROM org_memberships
          WHERE owner_id = ? AND role = 'admin'
            AND principal_id IN (${placeholders})`,
        [repo.owner_id, ...chunk],
      );
      for (const row of admins) eligible.add(row.principal_id);
    }

    const collabs = await db.query<{ principal_id: string }>(
      `SELECT principal_id
         FROM repo_collaborators
        WHERE repo_id = ? AND role IN ('writer', 'maintainer', 'owner')
          AND principal_id IN (${placeholders})`,
      [repoId, ...chunk],
    );
    for (const row of collabs) eligible.add(row.principal_id);

    const teamGrants = await db.query<{ principal_id: string }>(
      `SELECT DISTINCT tm.principal_id
         FROM team_repo_access tra
         JOIN team_members tm ON tm.team_id = tra.team_id
        WHERE tra.repo_id = ? AND tra.role IN ('writer', 'maintainer', 'owner')
          AND tm.principal_id IN (${placeholders})`,
      [repoId, ...chunk],
    );
    for (const row of teamGrants) eligible.add(row.principal_id);
  }

  return eligible;
}

/**
 * Reduce reviews to the latest verdict per reviewer. Authors never count.
 * Stale dismissal drops approvals of an older head. A request for changes keeps
 * blocking until its reviewer approves, even if that approval is stale by now.
 */
function latestReviewVerdicts(
  rows: readonly ReviewVerdictRow[],
  headSha: string,
  dismissStale: boolean,
  authorId: string | null,
): {
  approvedReviewerIds: ReadonlySet<string>;
  changesRequested: boolean;
} {
  const latest = new Map<string, string>();
  for (const row of rows) {
    if (!row.reviewer_id || row.reviewer_id === authorId) continue;
    if (dismissStale && row.state === "approved" && row.commit_sha !== headSha) {
      if (latest.get(row.reviewer_id) === "changes_requested") latest.delete(row.reviewer_id);
      continue;
    }
    if (row.state === "approved" || row.state === "changes_requested") {
      latest.set(row.reviewer_id, row.state);
    } else if (row.state === "dismissed") {
      latest.delete(row.reviewer_id);
    }
  }
  const approvedReviewerIds = new Set<string>();
  let changesRequested = false;
  for (const [reviewerId, state] of latest) {
    if (state === "approved") approvedReviewerIds.add(reviewerId);
    if (state === "changes_requested") changesRequested = true;
  }
  return { approvedReviewerIds, changesRequested };
}

async function principalOrTeamAllowed(
  db: DbClient,
  principalId: string,
  allowlist: readonly string[],
): Promise<boolean> {
  if (allowlist.includes(principalId)) return true;
  if (allowlist.length === 0) return false;
  for (const chunk of chunkForD1In(allowlist)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const allowed = await db.queryOne<{ allowed: number }>(
      `SELECT 1 AS allowed FROM team_members
        WHERE principal_id = ? AND team_id IN (${placeholders})
        LIMIT 1`,
      [principalId, ...chunk],
    );
    if (allowed !== null) return true;
  }
  return false;
}

const CODEOWNERS_PATHS = [
  ".github/CODEOWNERS",
  "CODEOWNERS",
  "docs/CODEOWNERS",
] as const;
const MAX_CODEOWNERS_BYTES = 256 * 1024;
const MAX_CODEOWNERS_RULES = 2_000;
const MAX_CODEOWNER_DIFF_FILES = 10_000;
/**
 * Steps for comparing all patterns with all changed paths of one merge. A Worker
 * cannot measure its own time, so the work is counted. A step took at most 2.5
 * ns, in Bun and in V8, for the slowest patterns found: this is about one second.
 * 1,000 patterns and 3,000 paths of 40 characters take 2 million steps when most
 * patterns name a directory or a file, and 36 million when every one of them
 * starts with a wildcard.
 */
const MAX_CODEOWNERS_WORK = 500_000_000;
/** Steps for reading one character of a path. */
const PATH_CHARACTER_STEPS = 2;

interface CodeOwnerRule {
  readonly glob: Glob;
  /** A pattern without a directory is compared with the file name alone. */
  readonly fileName: boolean;
  readonly owners: readonly string[];
}

async function readCodeOwnerRules(
  objects: ObjectStoreBinding,
  baseSha: string,
): Promise<CodeOwnerRule[] | null> {
  const commit = await getCommitData(objects, baseSha);
  if (!commit) throw new Error("base commit is unreadable");
  for (const path of CODEOWNERS_PATHS) {
    const entry = await getEntryAtPath(objects, commit.tree, path);
    if (!entry) continue;
    if (entry.type !== "blob" || entry.mode === "120000") {
      throw new Error("CODEOWNERS is not a regular file");
    }
    const bytes = await getBlob(objects, entry.sha, MAX_CODEOWNERS_BYTES);
    if (!bytes) throw new Error("CODEOWNERS blob is unreadable");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const rules: CodeOwnerRule[] = [];
    for (const raw of text.split(/\r?\n/u)) {
      const line = raw.trim();
      if (line === "" || line.startsWith("#")) continue;
      const fields = line.split(/\s+/u);
      const pattern = fields.shift() ?? "";
      if (!pattern || pattern.startsWith("!")) continue;
      const owners = fields
        .filter((field) => field.startsWith("@") && field.length > 1)
        .map((field) => field.slice(1));
      if (owners.length === 0) continue;
      rules.push({ ...codeOwnerGlob(pattern), owners });
      if (rules.length > MAX_CODEOWNERS_RULES) {
        throw new Error("CODEOWNERS has too many rules");
      }
    }
    return rules;
  }
  return null;
}

function codeOwnerGlob(pattern: string): Pick<CodeOwnerRule, "glob" | "fileName"> {
  let normalized = pattern.replace(/^\/+/u, "");
  if (normalized.endsWith("/")) normalized += "**";
  return {
    glob: compileGlob(normalized, { optionalDirectories: true }),
    fileName: !normalized.includes("/"),
  };
}

/** The owners in the last rule that matches the path. */
function ownersForPath(
  rules: readonly CodeOwnerRule[],
  path: string,
  work: GlobWork,
): readonly string[] {
  work.left -= path.length * PATH_CHARACTER_STEPS;
  const full = codePoints(path);
  const fileName = codePoints(path.slice(path.lastIndexOf("/") + 1));
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index];
    if (matchesGlob(rule.glob, rule.fileName ? fileName : full, work)) return rule.owners;
  }
  return [];
}

/**
 * Names the approving reviewers may stand for. Authority follows the verified
 * subject. A personal login counts only in the holder's own namespace, or when
 * the same principal already held it before migration 0009: claiming a name that
 * CODEOWNERS happens to list must not make the claimant a code owner.
 */
async function approvedOwnerAliases(
  db: DbClient,
  repoId: string,
  reviewerIds: ReadonlySet<string>,
): Promise<{ subjects: ReadonlySet<string>; aliases: ReadonlySet<string> }> {
  if (reviewerIds.size === 0) {
    return { subjects: new Set(), aliases: new Set() };
  }
  const ids = [...reviewerIds];
  const subjects = new Set<string>();
  const aliases = new Set<string>();
  for (const chunk of chunkForD1In(ids)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const principals = await db.query<{
      id: string;
      subject: string;
      login: string | null;
    }>(
      `SELECT p.id, p.subject,
              (SELECT o.login
                 FROM owners o
                WHERE o.principal_id = p.id AND o.type = 'user'
                  AND (o.id = (SELECT owner_id FROM repositories WHERE id = ?)
                    OR EXISTS (
                      SELECT 1 FROM code_owner_logins held
                       WHERE held.login = o.login AND held.principal_id = p.id
                    ))
                ORDER BY o.created_at ASC, o.id ASC
                LIMIT 1) AS login
         FROM principals p
        WHERE p.id IN (${placeholders})`,
      [repoId, ...chunk],
    );
    const teams = await db.query<{ principal_id: string; alias: string }>(
      `SELECT DISTINCT tm.principal_id, o.login || '/' || t.slug AS alias
         FROM team_members tm
         JOIN team_repo_access tra ON tra.team_id = tm.team_id
         JOIN teams t ON t.id = tm.team_id
         JOIN owners o ON o.id = t.owner_id
        WHERE tra.repo_id = ?
          AND tra.role IN ('writer', 'maintainer', 'owner')
          AND tm.principal_id IN (${placeholders})`,
      [repoId, ...chunk],
    );
    for (const principal of principals) {
      subjects.add(principal.subject);
      if (principal.login) aliases.add(principal.login.toLowerCase());
    }
    for (const team of teams) aliases.add(team.alias.toLowerCase());
    // A login is self-chosen, a subject is what the issuer verified. When a login
    // equals the subject of someone else who can review here, the subject owns it.
    const logins = principals.flatMap((p) =>
      p.login && p.login.toLowerCase() !== p.subject.toLowerCase() ? [p.login.toLowerCase()] : [],
    );
    if (logins.length === 0) continue;
    const named = await db.query<{ id: string; subject: string }>(
      `SELECT id, subject FROM principals
        WHERE lower(subject) IN (${logins.map(() => "?").join(", ")})`,
      logins,
    );
    const eligible = await eligibleReviewerIds(db, repoId, named.map((p) => p.id));
    for (const p of named) if (eligible.has(p.id)) aliases.delete(p.subject.toLowerCase());
  }
  return { subjects, aliases };
}

type Ownership =
  | {
      readonly ok: true;
      /** Every changed path that has owners. */
      readonly paths: readonly { readonly path: string; readonly owners: readonly string[] }[];
    }
  | Extract<MergeProtectionResult, { readonly ok: false }>;

async function readOwnership(
  context: MergeProtectionContext,
  headSha: string,
): Promise<Ownership> {
  try {
    const objects = repositoryObjectStore(context.bucket, context.repoKey);
    const rules = await readCodeOwnerRules(objects, context.baseSha);
    if (!rules) {
      return {
        ok: false,
        code: "codeowners_missing",
        message: "This branch requires code-owner review but has no CODEOWNERS file.",
      };
    }
    const [baseCommit, headCommit] = await Promise.all([
      getCommitData(objects, context.mergeBaseSha ?? context.baseSha),
      getCommitData(objects, headSha),
    ]);
    if (!baseCommit || !headCommit) throw new Error("PR commits are unreadable");
    const diff = await diffTrees(objects, baseCommit.tree, headCommit.tree, {
      maxEntries: MAX_CODEOWNER_DIFF_FILES,
      maxDepth: 50,
    });
    const changed = new Set<string>();
    for (const entry of diff) {
      changed.add(entry.path);
      if (entry.oldPath) changed.add(entry.oldPath);
    }
    const work: GlobWork = { left: MAX_CODEOWNERS_WORK };
    const paths: { path: string; owners: readonly string[] }[] = [];
    for (const path of changed) {
      const owners = ownersForPath(rules, path, work);
      if (owners.length > 0) paths.push({ path, owners });
    }
    return { ok: true, paths };
  } catch (error) {
    if (error instanceof GlobWorkError) {
      return {
        ok: false,
        code: "codeowners_too_large",
        message:
          "CODEOWNERS has too many or too long patterns for the files changed here. Shorten CODEOWNERS on the base branch, or split the change into smaller pull requests.",
      };
    }
    return CODEOWNERS_UNREADABLE;
  }
}

const CODEOWNERS_UNREADABLE = {
  ok: false,
  code: "codeowners_unreadable",
  message: "CODEOWNERS could not be evaluated safely.",
} as const;

async function evaluateCodeOwners(
  db: DbClient,
  repoId: string,
  ownership: Ownership,
  approvedReviewerIds: ReadonlySet<string>,
): Promise<MergeProtectionResult> {
  if (!ownership.ok) return ownership;
  try {
    const identities = await approvedOwnerAliases(db, repoId, approvedReviewerIds);
    // Paths of the same rule share their list of owners.
    const approvals = new Map<readonly string[], boolean>();
    const missing: string[] = [];
    for (const { path, owners } of ownership.paths) {
      let approved = approvals.get(owners);
      if (approved === undefined) {
        approved = owners.some(
          (owner) =>
            identities.subjects.has(owner) ||
            identities.aliases.has(owner.toLowerCase()),
        );
        approvals.set(owners, approved);
      }
      if (!approved && missing.length < 20) missing.push(path);
    }
    if (missing.length > 0) {
      return {
        ok: false,
        code: "code_owner_review_required",
        message: "A code owner must approve every owned changed path.",
        details: { paths: missing },
      };
    }
    return { ok: true };
  } catch {
    return CODEOWNERS_UNREADABLE;
  }
}

function parseJsonArray(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is string => typeof entry === "string",
    );
  } catch {
    return [];
  }
}

function parseContexts(json: string | null): string[] {
  return [...new Set(parseJsonArray(json).map((entry) => entry.trim()))].filter(
    (entry) => entry !== "",
  );
}

/** Contexts whose LATEST commit_statuses state for `headSha` is not 'success'. */
async function unsatisfiedContexts(
  db: DbClient,
  repoId: string,
  headSha: string,
  contexts: string[],
): Promise<string[]> {
  const rows = await db.query<{ context: string; state: string }>(
    `SELECT s.context, s.state
       FROM commit_statuses s
      WHERE s.repo_id = ? AND s.sha = ?
        AND NOT EXISTS (
          SELECT 1 FROM commit_statuses newer
           WHERE newer.repo_id = s.repo_id
             AND newer.sha = s.sha
             AND newer.context = s.context
             AND (
               newer.created_at > s.created_at OR
               (newer.created_at = s.created_at AND newer.id > s.id)
             )
        )`,
    [repoId, headSha],
  );
  const stateByContext = new Map(rows.map((r) => [r.context, r.state]));
  return contexts.filter((context) => stateByContext.get(context) !== "success");
}
