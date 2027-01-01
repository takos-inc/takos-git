import { createSignal } from "solid-js";
import { accessTokensApi } from "../../api/access-tokens.ts";
import { ApiError } from "../../api/client.ts";
import type {
  AccessTokenCreateInput,
  CreatedAccessToken,
} from "../../api/types.ts";

/**
 * Create and revoke, with the one value this page may show. The value lives only
 * here, in memory: it leaves with the page, with the next token, and when its
 * own token is revoked.
 */
export function createAccessTokenFlow(onChanged: () => void, api = accessTokensApi) {
  const [created, setCreated] = createSignal<CreatedAccessToken | null>(null);
  const [creating, setCreating] = createSignal(false);
  const [revoking, setRevoking] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  const message = (err: unknown) =>
    err instanceof ApiError ? err.message : "Something went wrong. Try again.";

  return {
    created,
    creating,
    revoking,
    /** Why the last create failed, until the next try. */
    error,
    async create(input: AccessTokenCreateInput): Promise<boolean> {
      if (creating()) return false;
      setCreating(true);
      setError(null);
      try {
        setCreated(await api.create(input));
        onChanged();
        return true;
      } catch (err) {
        setError(message(err));
        return false;
      } finally {
        setCreating(false);
      }
    },
    /** Null when the token is gone, else why it is not. */
    async revoke(id: string): Promise<string | null> {
      if (revoking()) return null;
      setRevoking(id);
      try {
        await api.revoke(id);
      } catch (err) {
        // Already revoked in another window is what the person asked for.
        if (!(err instanceof ApiError && err.isNotFound)) return message(err);
      } finally {
        setRevoking(null);
      }
      if (created()?.accessToken.id === id) setCreated(null);
      onChanged();
      return null;
    },
  };
}
