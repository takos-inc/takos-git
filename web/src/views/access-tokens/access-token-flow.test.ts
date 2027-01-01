import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRoot } from "solid-js";
import { ApiError } from "../../api/client.ts";
import type { AccessTokenDto, CreatedAccessToken } from "../../api/types.ts";
import { createAccessTokenFlow } from "./access-token-flow.ts";

const INPUT = { name: "laptop", permission: "write", expiresInDays: 90 } as const;

function token(id: string): CreatedAccessToken {
  const accessToken: AccessTokenDto = {
    id, name: "laptop", permission: "write", hint: "abcd", createdAt: 1, expiresAt: 2, lastUsedAt: null,
  };
  return { accessToken, value: `value-${id}` };
}

/** The flow over a server that answers with the queued results. */
function flowWith(answers: { create?: (CreatedAccessToken | Error)[]; revoke?: (null | Error)[] }) {
  const calls: string[] = [];
  const next = async <T>(queue: (T | Error)[] | undefined): Promise<T> => {
    const answer = queue!.shift()!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  let changed = 0;
  const flow = createRoot(() => createAccessTokenFlow(() => { changed += 1; }, {
    list: () => Promise.reject(new Error("not used")),
    create: (input) => { calls.push(`create ${input.name}`); return next(answers.create); },
    revoke: async (id) => { calls.push(`revoke ${id}`); await next(answers.revoke); },
  }));
  return { flow, calls, changed: () => changed };
}

describe("access token page state", () => {
  test("shows the newest value only, and reloads the list after each token", async () => {
    const { flow, changed } = flowWith({ create: [token("1"), token("2")] });
    expect(flow.created()).toBeNull();
    expect(await flow.create(INPUT)).toBe(true);
    expect(flow.created()?.value).toBe("value-1");
    expect(await flow.create(INPUT)).toBe(true);
    expect(flow.created()?.value).toBe("value-2");
    expect(changed()).toBe(2);
  });

  test("a second click while creating sends nothing", async () => {
    const { flow, calls } = flowWith({ create: [token("1")] });
    const first = flow.create(INPUT);
    expect(flow.creating()).toBe(true);
    expect(await flow.create(INPUT)).toBe(false);
    expect(await first).toBe(true);
    expect(calls).toEqual(["create laptop"]);
    expect(flow.creating()).toBe(false);
  });

  test("says why a create failed, until the next try", async () => {
    const { flow } = flowWith({
      create: [new ApiError(409, "access_token_limit", "You already have 50 access tokens."), new Error("offline"), token("1")],
    });
    expect(await flow.create(INPUT)).toBe(false);
    expect(flow.error()).toBe("You already have 50 access tokens.");
    expect(await flow.create(INPUT)).toBe(false);
    expect(flow.error()).toBe("Something went wrong. Try again.");
    expect(await flow.create(INPUT)).toBe(true);
    expect(flow.error()).toBeNull();
  });

  test("revoking a token takes its value off the page, and no other", async () => {
    const { flow, calls } = flowWith({ create: [token("1")], revoke: [null, null] });
    await flow.create(INPUT);
    expect(await flow.revoke("other")).toBeNull();
    expect(flow.created()?.value).toBe("value-1");
    expect(await flow.revoke("1")).toBeNull();
    expect(flow.created()).toBeNull();
    expect(calls).toEqual(["create laptop", "revoke other", "revoke 1"]);
  });

  test("a token that is already gone counts as revoked; another failure does not", async () => {
    const { flow, changed } = flowWith({
      create: [token("1")],
      revoke: [new ApiError(403, "csrf_failed", "Cross-origin request rejected."), new ApiError(404, "not_found", "Access token not found.")],
    });
    await flow.create(INPUT);
    expect(await flow.revoke("1")).toBe("Cross-origin request rejected.");
    expect(flow.created()?.value).toBe("value-1");
    expect(changed()).toBe(1);
    expect(await flow.revoke("1")).toBeNull();
    expect(flow.created()).toBeNull();
    expect(flow.revoking()).toBeNull();
  });

  test("the form shows the permission and expiry that it sends", () => {
    // `value` on a select is applied before its options exist, which would show
    // the first option while sending another.
    const view = readFileSync(resolve(import.meta.dir, "index.tsx"), "utf8");
    expect(view).toContain("createSignal(90)");
    expect(view).toContain("selected={days() === value}");
    expect(view).toContain('createSignal<AccessTokenPermission>("write")');
    expect(view).toContain("selected={permission() === value}");
  });
});
