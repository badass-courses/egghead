import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { allowLinkEmail, reserveSend } from "../coursebuilder/send-window";
import { getAuthMysqlPool } from "../db/auth-database";
import { isMissingTableError } from "../db/missing-table";
import { isHeldPayment } from "../db/native-signup-intents";
import { isMembershipApex } from "../membership-host";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import type { SqlQueryClient } from "./legacy-identity-index";
import { issueSignupCheckoutLink } from "./native-signup-intent-store";
import type { SignupStartPlanDeps } from "./native-signup-start";
import { runtimeSignInOrigin } from "./signin-origin";
import { existingUserId, issueSignInLink, signInLinksAvailable } from "./signin-link";
import { isNativeSignupEnabled, mysqlSignupRouteReaders, resolveSignupRoute } from "./signup-route";

/** The signed-out start can run. Its deferred pipeline stores every token
 * through the auth facade, which only constrained auth opens: with the flag on
 * and no canary, each buyer would see "check your email" and get nothing. So
 * the pricing page keeps today's sign-in handoff instead.
 */
export function nativeSignupStartAvailable(env: Readonly<Record<string, string | undefined>>) {
  return isNativeSignupEnabled(env) && signInLinksAvailable();
}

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
  if (isMissingTableError(failure.error)) return false;
  // Value-free: a driver error can carry SQL text or connection details.
  throw new Error("Native signup readiness check failed");
}

const intentStates = z.array(z.object({ state: z.string() }));

/** This identity has paid, and Support or a retry still has to finish it.
 * A failed read throws: never read as "hasn't paid".
 */
export async function hasHeldPayment(
  client: SqlQueryClient,
  identityHmac: string,
): Promise<boolean> {
  const read = await client
    .query("SELECT state FROM egghead_NativeSignupIntent WHERE identityHmac = ? LIMIT 1", [
      identityHmac,
    ])
    .then(
      ([rows]) => ({ rows }),
      (error: unknown) => ({ error }),
    );
  if ("rows" in read) return intentStates.parse(read.rows).some((row) => isHeldPayment(row.state));
  // No table yet, so nobody has paid here.
  if (isMissingTableError(read.error)) return false;
  // Value-free: a driver error can carry the identity.
  throw new Error("Native signup payment check failed");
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
    hasHeldPayment: (identityHmac) => hasHeldPayment(sql, identityHmac),
    classicSells: () => !isMembershipApex(),
    reserveSend: (emailNormalized, now) =>
      reserveSend(auth(), "signup-held-send", emailNormalized, now),
    allowLinkEmail: (link, emailNormalized, now) =>
      allowLinkEmail(auth(), link, emailNormalized, now),
    issueCheckoutLink: (input) => issueSignupCheckoutLink(getMembershipDatabase(), input),
    existingUserId: (emailNormalized) => existingUserId(auth(), emailNormalized),
    issueSignInLink: (input) => issueSignInLink(auth(), input),
    signInOrigin: runtimeSignInOrigin,
    now: () => new Date(),
  };
}
