import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { getAuthMysqlPool } from "../db/auth-database";
import { isMissingTableError } from "../db/missing-table";
import { isHeldPayment, isOpenPayment } from "../db/native-signup-intents";
import { getMembershipServices } from "../subscriptions/catalog";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import {
  checkoutSupportReference,
  reportSubscriptionAlert,
  reportSubscriptionWarning,
  safeErrorSummary,
} from "../subscriptions/alerts";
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

/** While this is thrown, nobody is sold to or told anything. Value-free: a
 * driver or Stripe error can carry the identity or the session, so only its
 * name, type and code are logged. */
const checkFailed = () => new Error("Native signup payment check failed");
function reportUnreadable(source: "database" | "stripe", error: unknown, reference?: string) {
  const { name, type, code } = safeErrorSummary(error);
  reportSubscriptionWarning("earlier-payment-unreadable", { source, reference, name, type, code });
}

const intentPayments = z.array(z.object({ state: z.string(), sessionId: z.string().nullable() }));

/** This identity has paid, and access, Support or a retry still has to finish
 * it. An order whose checkout was opened may have been paid since, so Stripe is
 * asked about that one. A failed read throws: never read as "hasn't paid".
 */
export async function hasHeldPayment(
  client: SqlQueryClient,
  identityHmac: string,
  sessionPaid: (sessionId: string) => Promise<boolean> = membershipSessionPaid,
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
    return isOpenPayment(row.state) && row.sessionId !== null ? sessionPaid(row.sessionId) : false;
  }
  // No table yet, so nobody has paid here.
  if (isMissingTableError(read.error)) return false;
  reportUnreadable("database", read.error);
  throw checkFailed();
}

/** A buyer is waiting on this read, and can try again. */
const SESSION_READ = { timeout: 5000, maxNetworkRetries: 1 };
const PAID = new Set(["paid", "no_payment_required"]);

/** Stripe's answer about one recorded checkout. An open or expired one is
 * unfinished, and a complete one counts only once it's paid. Anything else
 * throws: a completed checkout with no payment may still be charged, and one we
 * can't read may have been. The buyer stays blocked by a session that is
 * complete and unpaid, or that Stripe doesn't have, so those raise an alert.
 */
async function membershipSessionPaid(sessionId: string): Promise<boolean> {
  const reference = checkoutSupportReference(sessionId);
  const services = getMembershipServices();
  const read = await (async () => {
    if (!services) return { error: new Error("Membership payments are unavailable") };
    return {
      session: await services.payments.stripe.checkout.sessions.retrieve(
        sessionId,
        {},
        SESSION_READ,
      ),
    };
  })().catch((error: unknown) => ({ error }));
  if ("error" in read) {
    if (safeErrorSummary(read.error).code === "resource_missing")
      reportSubscriptionAlert("earlier-payment-missing", { reference });
    else reportUnreadable("stripe", read.error, reference);
    throw checkFailed();
  }
  const { session } = read;
  if (session.id !== sessionId || session.livemode !== services?.configuration.live) {
    reportSubscriptionAlert("earlier-payment-missing", { reference });
    throw checkFailed();
  }
  if (session.status === "open" || session.status === "expired") return false;
  if (session.status === "complete" && PAID.has(session.payment_status)) return true;
  reportSubscriptionAlert("earlier-payment-unpaid", {
    reference,
    status: session.status,
    payment: session.payment_status,
  });
  throw checkFailed();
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
