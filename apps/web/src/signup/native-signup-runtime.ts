import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { getAuthMysqlPool } from "../db/auth-database";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import type { SqlQueryClient } from "./legacy-identity-index";
import { issueSignupCheckoutLink } from "./native-signup-intent-store";
import type { SignupStartPlanDeps } from "./native-signup-start";
import { existingUserId, issueSignInLink } from "./signin-link";
import { mysqlSignupRouteReaders, resolveSignupRoute } from "./signup-route";

const NO_SUCH_TABLE = 1146;
const driverErrno = z.object({ errno: z.literal(NO_SUCH_TABLE) });

/** True once the reviewed intent DDL is applied. A missing table is the only
 * "not ready" answer; any other failure is thrown, never read as permission.
 */
export async function intentStoreReady(client: SqlQueryClient): Promise<boolean> {
  const failure = await client
    .query("SELECT 1 AS present FROM egghead_NativeSignupIntent LIMIT 1")
    .then(
      () => null,
      (error: unknown) => ({ error }),
    );
  if (!failure) return true;
  if (driverErrno.safeParse(failure.error).success) return false;
  // Value-free: a driver error can carry SQL text or connection details.
  throw new Error("Native signup readiness check failed");
}

/** The erasure suppression HMAC: the intent's identity and lock key. */
export async function signupIdentityHmac(emailNormalized: string) {
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  if (!key) throw new Error("Native signup identity key is missing");
  return suppressionHmac(emailNormalized, key);
}

/**
 * Production dependencies for a deferred start. Route reads and intent writes
 * use the membership writer's guarded primary pool; sign-in links use the
 * auth facade's deferred-token pool. Call only inside deferred work.
 */
const auth = () => getAuthMysqlPool("deferred-token");

export function runtimeSignupStartDeps(): SignupStartPlanDeps {
  const sql = getMembershipSqlClient();
  return {
    route: (emailNormalized) =>
      resolveSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(sql)),
    intentStoreReady: () => intentStoreReady(sql),
    identityHmac: signupIdentityHmac,
    issueCheckoutLink: (input) => issueSignupCheckoutLink(getMembershipDatabase(), input),
    existingUserId: (emailNormalized) => existingUserId(auth(), emailNormalized),
    issueSignInLink: (input) => issueSignInLink(auth(), input),
    now: () => new Date(),
  };
}
