import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { getAuthMysqlPool } from "../db/auth-database";
import { isMissingTableError } from "../db/missing-table";
import { isHeldPayment, isOpenPayment } from "../db/native-signup-intents";
import { getMembershipServices } from "../subscriptions/catalog";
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

const intentPayments = z.array(z.object({ state: z.string(), sessionId: z.string().nullable() }));

/** This identity has paid, and access, Support or a retry still has to finish
 * it. An order whose checkout was opened may have been paid since, so Stripe is
 * asked about that one. A failed read throws: never read as "hasn't paid".
 */
export async function hasHeldPayment(
  client: SqlQueryClient,
  identityHmac: string,
  sessionComplete: (sessionId: string) => Promise<boolean> = membershipSessionComplete,
): Promise<boolean> {
  const read = await client
    .query(
      "SELECT state, sessionId FROM egghead_NativeSignupIntent WHERE identityHmac = ? LIMIT 1",
      [identityHmac],
    )
    .then(
      ([rows]) => ({ rows }),
      (error: unknown) => ({ error }),
    );
  if ("rows" in read) {
    const [row] = intentPayments.parse(read.rows);
    if (!row) return false;
    if (isHeldPayment(row.state)) return true;
    return isOpenPayment(row.state) && row.sessionId !== null
      ? sessionComplete(row.sessionId)
      : false;
  }
  // No table yet, so nobody has paid here.
  if (isMissingTableError(read.error)) return false;
  // Value-free: a driver error can carry the identity.
  throw new Error("Native signup payment check failed");
}

/** Stripe's answer about one recorded checkout. Only an open or expired one is
 * unfinished; anything we can't read, or that isn't ours, throws.
 */
async function membershipSessionComplete(sessionId: string): Promise<boolean> {
  const services = getMembershipServices();
  const session = await services?.payments.stripe.checkout.sessions
    .retrieve(sessionId)
    .catch(() => null);
  if (session?.id === sessionId && session.livemode === services?.configuration.live) {
    if (session.status === "complete") return true;
    if (session.status === "open" || session.status === "expired") return false;
  }
  // Value-free: a Stripe error can carry the session.
  throw new Error("Native signup payment check failed");
}

/** hasHeldPayment for the address a signed-in buyer is checking out with. */
export async function buyerHasHeldPayment(email: string): Promise<boolean> {
  return hasHeldPayment(
    getMembershipSqlClient(),
    await signupIdentityHmac(normalizeSuppressionEmail(email)),
  );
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
    issueCheckoutLink: (input) => issueSignupCheckoutLink(getMembershipDatabase(), input),
    existingUserId: (emailNormalized) => existingUserId(auth(), emailNormalized),
    issueSignInLink: (input) => issueSignInLink(auth(), input),
    signInOrigin: runtimeSignInOrigin,
    now: () => new Date(),
  };
}
