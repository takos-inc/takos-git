/**
 * The signed-in person's access tokens for Git over HTTPS. The value is in the
 * create response only; nothing here stores it.
 */
import { api } from "./client.ts";
import type {
  AccessTokenCreateInput,
  AccessTokenList,
  CreatedAccessToken,
} from "./types.ts";

const PATH = "/api/v1/access-tokens";

export const accessTokensApi = {
  list(signal?: AbortSignal): Promise<AccessTokenList> {
    return api.get(PATH, undefined, signal);
  },
  create(input: AccessTokenCreateInput): Promise<CreatedAccessToken> {
    return api.post(PATH, input);
  },
  revoke(id: string): Promise<void> {
    return api.del(`${PATH}/${encodeURIComponent(id)}`);
  },
};
