import type { AdapterAccount } from "@auth/core/adapters";
import type { CourseBuilderAccount } from "@coursebuilder/core/auth";

/** Auth.js uses absent optional token fields; the SQL schema uses nullable
 * columns. Project once at the typed storage boundary for one INSERT shape.
 */
export function betaAuthAccountRow(account: AdapterAccount): CourseBuilderAccount {
  return {
    userId: account.userId,
    type: account.type,
    provider: account.provider,
    providerAccountId: account.providerAccountId,
    refresh_token: account.refresh_token ?? null,
    access_token: account.access_token ?? null,
    oauth_token: typeof account["oauth_token"] === "string" ? account["oauth_token"] : null,
    oauth_token_secret:
      typeof account["oauth_token_secret"] === "string" ? account["oauth_token_secret"] : null,
    expires_at: account.expires_at ?? null,
    token_type: account.token_type ?? null,
    scope: account.scope ?? null,
    id_token: account.id_token ?? null,
    session_state: typeof account["session_state"] === "string" ? account["session_state"] : null,
    refresh_token_expires_in:
      typeof account["refresh_token_expires_in"] === "number"
        ? account["refresh_token_expires_in"]
        : null,
  };
}
