import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { emailLimit } from "../coursebuilder/send-window";
import { getAuthMysqlPool } from "../db/auth-database";
import { isMissingTableError } from "../db/missing-table";
import { isHeldPayment, isOpenPayment } from "../db/native-signup-intents";
import { isMembershipApex } from "../membership-host";
import { getMembershipServices } from "../subscriptions/catalog";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import {
  checkoutSupportReference,
  reportSubscriptionAlert,
  safeErrorSummary,
  NOT_CONFIGURED,
  reportUnreadable,
} from "../subscriptions/alerts";
import type { SqlQueryClient } from "./legacy-identity-index";
import { issueSignupCheckoutLink } from "./native-signup-intent-store";
import type { SignupStartPlanDeps } from "./native-signup-start";
import { runtimeSignInOrigin } from "./signin-origin";
import {
  blockedPeopleBack,
  existingUserId,
  issueSignInLink,
  signInLinksAvailable,
} from "./signin-link";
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
const reportPaymentUnread = (source: "database" | "stripe", error: unknown, reference?: string) =>
  reportUnreadable("earlier-payment-unreadable", error, { source, reference });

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
    const rows = intentPayments.safeParse(read.rows);
    if (!rows.success) {
      reportPaymentUnread("database", rows.error);
      throw checkFailed();
    }
    const [row] = rows.data;
    if (!row) return false;
    if (isHeldPayment(row.state)) return true;
    // Nobody is sent to pay until their session is on record, so an order still
    // being opened hasn't been paid.
    if (!isOpenPayment(row.state)) return false;
    if (row.sessionId !== null) return sessionPaid(row.sessionId);
    // An order opens in the same write that records its session, so this can't
    // happen, and nobody can say whether it was paid.
    reportSubscriptionAlert("earlier-payment-no-session", { state: row.state });
    throw checkFailed();
  }
  // No table yet, so nobody has paid here.
  if (isMissingTableError(read.error)) return false;
  reportPaymentUnread("database", read.error);
  throw checkFailed();
}

/** A buyer is waiting on this read, and can try again. */
const SESSION_READ = { timeout: 5000, maxNetworkRetries: 1 };
const PAID = new Set(["paid", "no_payment_required"]);
/** Whether a checkout session was paid, or null when Stripe's answer can't say. */
export function sessionWasPaid(session: {
  readonly status: string | null;
  readonly payment_status: string;
}): boolean | null {
  if (session.status === "open" || session.status === "expired") return false;
  return session.status === "complete" && PAID.has(session.payment_status) ? true : null;
}

/** Stripe's answer about one recorded checkout. An open or expired one is
 * unfinished, and a complete one counts only once it's paid. Anything else
 * throws: a completed checkout with no payment may still be charged, and one we
 * can't read may have been. The buyer stays blocked by a session that is
 * complete and unpaid, or that Stripe doesn't have, so those raise an alert.
 */
async function membershipSessionPaid(sessionId: string): Promise<boolean> {
  const reference = checkoutSupportReference(sessionId);
  const read = await (async () => {
    const services = getMembershipServices();
    if (!services) return { error: NOT_CONFIGURED };
    return {
      live: services.configuration.live,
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
    else reportPaymentUnread("stripe", read.error, reference);
    throw checkFailed();
  }
  const { session, live } = read;
  if (session.id !== sessionId || session.livemode !== live) {
    reportSubscriptionAlert("earlier-payment-missing", { reference });
    throw checkFailed();
  }
  const paid = sessionWasPaid(session);
  if (paid !== null) return paid;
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
 * Production dependencies for a start. Route reads and intent writes use the
 * membership writer's guarded primary pool. Sign-in links and the count of emails
 * use the auth facade, whose two pools each work in one place only:
 * "deferred-token" inside deferred work, "request" inside withLoginOnlyRequestPhase.
 */
export function runtimeSignupStartDeps(
  pool: "deferred-token" | "request" = "deferred-token",
): SignupStartPlanDeps {
  const auth = () => getAuthMysqlPool(pool);
  const sql = getMembershipSqlClient();
  // One for this start. Its pool may not be open to us yet, so not before it's asked.
  let limit: ReturnType<typeof emailLimit> | null = null;
  const counted = () => (limit ??= emailLimit(auth()));
  return {
    route: (emailNormalized) =>
      resolveSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(sql)),
    intentStoreReady: () => intentStoreReady(sql),
    identityHmac: signupIdentityHmac,
    hasHeldPayment: (identityHmac) => hasHeldPayment(sql, identityHmac),
    classicSells: () => !isMembershipApex(),
    reserveSend: (emailNormalized, now) => counted().reserve(emailNormalized, now),
    allowEmail: (kind, emailNormalized, now) => counted().allow(kind, emailNormalized, now),
    firstRequest: (press, emailNormalized, now) => counted().first(press, emailNormalized, now),
    emailSent: async () => limit?.sent(new Date()),
    giveBackEmail: async () => limit?.giveBack(),
    liftHold: async (emailNormalized) => counted().liftHold(emailNormalized),
    issueCheckoutLink: (input) => issueSignupCheckoutLink(getMembershipDatabase(), input),
    blockedReturn: blockedPeopleBack()
      ? async (emailNormalized, next, now) => {
          const { blockedBuyerReturn } = await import("./old-account");
          const own = { client: auth(), limit: counted() };
          return blockedBuyerReturn(emailNormalized, next, now, own);
        }
      : null,
    existingUserId: (emailNormalized) => existingUserId(auth(), emailNormalized),
    issueSignInLink: (input) => issueSignInLink(auth(), input),
    signInOrigin: runtimeSignInOrigin,
    now: () => new Date(),
  };
}
