// Subscription events that must be acknowledged rather than retried. Stripe and
// Inngest retry anything that throws; for data that can never succeed, or for an
// environment where writes are blocked, a retry only burns the budget and pages
// nobody. These helpers log a stable, grep-able line instead.

import { createHash } from "node:crypto";
import { z } from "zod";

export const SUBSCRIPTION_DATA_ERROR_CODES = [
  "checkout-buyer-unverified",
  "checkout-billing-overlap",
  "checkout-offer-mismatch",
  "subscription-identity-collision",
  "unsupported-stripe-shape",
  "not-egghead",
  "unknown-subscription-status",
  "invalid-grant-metadata",
  "invalid-subscription-state",
  "incomplete-subscription-row",
  "roster-budget-exceeded",
  "stripe-id-mismatch",
  "customer-mismatch",
  /** A handed-over team whose CourseBuilder rows disagree with the grant map. */
  "handover-identity-collision",
  /** Native signup parks: a paid guest that needs a person, never a second account. */
  "signup-park-overlap",
  "signup-park-rails",
  "signup-park-existing-billing",
] as const;
export type SubscriptionDataErrorCode = (typeof SUBSCRIPTION_DATA_ERROR_CODES)[number];

/** Data that no retry can fix. Callers acknowledge, alert and skip. */
export class SubscriptionDataError extends Error {
  readonly code: SubscriptionDataErrorCode;

  constructor(code: SubscriptionDataErrorCode, message: string) {
    super(message);
    this.name = "SubscriptionDataError";
    this.code = code;
  }
}

type Detail = Record<string, string | number | null | undefined>;

export type SubscriptionSkipReason = "writes-blocked" | "not-owner" | SubscriptionDataErrorCode;

/**
 * Record a routine support receipt (a refund or dispute CB handled) at info, so it
 * never drowns the alerts.
 */
export function reportSubscriptionReceipt(code: string, detail: Detail = {}) {
  console.info(`[egghead-subscriptions] receipt=${code} ${JSON.stringify(detail)}`);
}

/** Record a lower-severity warning without stopping the event. */
export function reportSubscriptionWarning(code: string, detail: Detail = {}) {
  console.warn(`[egghead-subscriptions] warning=${code} ${JSON.stringify(detail)}`);
}

/** Record something worth a human look that does not stop the event. */
export function reportSubscriptionAlert(code: string, detail: Detail = {}) {
  console.error(`[egghead-subscriptions] alert=${code} ${JSON.stringify(detail)}`);
}

/** What to report when payments aren't set up here, so nothing could be asked. */
export const NOT_CONFIGURED = { name: "NotConfigured", type: "not-configured" };
/** Trying again can't get past these until a person fixes our setup. */
const SETUP_FAULTS = new Set<string | null>([
  "StripeAuthenticationError",
  "StripePermissionError",
  NOT_CONFIGURED.type,
]);

/** A read that failed while a buyer waits: an alert when our own setup is at
 * fault, since it stops every buyer, or else a warning. Only the error's name, type
 * and code are logged: a driver or Stripe error can carry an address or an id. */
export function reportUnreadable(alert: string, error: unknown, detail: Detail = {}) {
  const { name, type, code } = safeErrorSummary(error);
  const report = SETUP_FAULTS.has(type) ? reportSubscriptionAlert : reportSubscriptionWarning;
  report(alert, { ...detail, name, type, code });
}

/** Twelve hex characters of a SHA-256: names a session or attempt in a log
 * without the value itself. */
export function logFingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/** Shared by the buyer's help link, operator receipt and log, never an access token. */
export function checkoutSupportReference(sessionId: string) {
  return logFingerprint(sessionId);
}

/** Eligible sessions include trials. The durable caller deduplicates by session. */
export function checkoutFailureSession(event: unknown): string | null {
  if (typeof event !== "object" || event === null) return null;
  const data: unknown = Reflect.get(event, "data");
  if (typeof data !== "object" || data === null) return null;
  const session: unknown = Reflect.get(data, "object");
  if (typeof session !== "object" || session === null) return null;
  const metadata: unknown = Reflect.get(session, "metadata");
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    stringField(metadata, "site") !== "egghead.io" ||
    stringField(metadata, "egghead_owner") !== "cb" ||
    stringField(event, "type") !== "checkout.session.completed" ||
    stringField(session, "mode") !== "subscription" ||
    !["paid", "no_payment_required"].includes(stringField(session, "payment_status") ?? "")
  )
    return null;
  return stringField(session, "id");
}
export function reportPaidCheckoutWithoutAccess(event: unknown, reason: string) {
  const id = checkoutFailureSession(event);
  if (id)
    reportSubscriptionAlert("paid-checkout-without-access", {
      sessionSuffix: checkoutSupportReference(id),
      reason,
    });
}

/** Only acknowledge known permanent failures. Unknown publish or storage errors must retry. */
export function subscriptionTransportFailure(error: unknown): { retry: boolean; reason: string } {
  if (error instanceof SubscriptionDataError) return { retry: false, reason: error.code };
  if (error instanceof z.ZodError) return { retry: false, reason: "invalid-event-shape" };
  const info = safeErrorSummary(error);
  const status =
    typeof error === "object" && error !== null ? Reflect.get(error, "statusCode") : null;
  if (info.type === "StripeInvalidRequestError" && (status === 400 || status === 404))
    return { retry: false, reason: "invalid-stripe-reference" };
  return { retry: true, reason: "dependency-unavailable" };
}

function stringField(value: object, key: string) {
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : null;
}

/**
 * Closed catalog of customer-free messages thrown via `FixedMessageError`.
 *
 * Inngest serializes thrown errors across step and `onFailure` HTTP boundaries
 * with `serialize-error-cjs`, which reads `Object.getPrototypeOf(err).name`
 * (and `StepError` re-throws failed steps with `StepError.prototype.name === "Error"`),
 * then deserializes `event.data.error` back into a plain `Error` instance.
 * Neither `instanceof FixedMessageError` nor `error.name === "FixedMessageError"`
 * survives a step failure into `onFailure` (and trusting `error.name` alone
 * would let an untrusted payload log arbitrary text).
 *
 * Matching deserialized messages strictly against this closed static set
 * preserves our safe fixed messages across process boundaries while guaranteeing
 * that arbitrary `Error` messages (mysql2, Stripe, customer emails, etc.) are
 * never logged.
 */
export const KNOWN_FIXED_ERROR_MESSAGES: ReadonlySet<string> = new Set([
  "A plan wasn't ended after a dispute. First check in Stripe that the disputed payment was for egghead and that the money is still gone. Then follow the dispute steps in CHECKOUT.md for all the customer's egghead plans, except ones bought after the money was taken.",
  "A customer's billing records could not be read",
  "A customer on record is missing at Stripe",
  // Receipt delivery, journal and handler
  "Receipt suppression key missing or invalid",
  "Receipt suppression lookup unavailable",
  "Receipt Postmark key missing",
  "Receipt provider acceptance unproved",
  "Receipt journal claim unavailable",
  "Receipt provider refused the request; claim released",
  // Renewal delivery, journal and handler
  "Renewal attempt unavailable",
  "Renewal suppression lookup unavailable",
  "Renewal Postmark key missing",
  "Renewal provider acceptance unproved",
  "Renewal journal claim unavailable",
  // Native signup retention and checkout runtime
  "Native signup retention incomplete",
  "Invalid Stripe guest customer",
  "Invalid Stripe checkout session",
  "Incomplete guest history",
  "Ambiguous guest history",
  "Invalid signup order",
  // Subscription writer, write policy, config and events
  "Statement outside the membership writer",
  "Membership writer configuration is unavailable",
  "Membership lifecycle writes require local Docker",
  "Local membership writes require a Stripe test key",
  "Team changes are closed",
  "Membership event delivery is unavailable",
  "Membership payments are unavailable",
  "Membership payment not visible yet",
  "Membership Stripe provider is unavailable",
  "Stripe customer has too many plans to read",
  "A running membership could not be read",
  "Membership portal is not configured",
  "Unsafe membership portal configuration",
  "A Stripe secret or restricted key is required",
  "Local membership preview requires a Stripe test secret key",
  "NEXT_PUBLIC_APP_URL is required for membership checkout",
  "Invalid checkout origin",
  "Start a membership on /pricing",
  // Checkout, customer binding, pricing and personal organization
  "Subscription offer does not match current Pro pricing",
  "Checkout merchant subscription is missing",
  "Unable to ensure the personal organization owner role.",
  "Unable to ensure a personal organization for checkout.",
  "Unable to reserve subscription checkout for the organization.",
  "Missing checkout reservation",
  "Cannot verify the prior checkout",
  "Unable to store subscription checkout for the organization.",
  "Subscription checkout reservation changed before the session was stored.",
  "Membership checkout requires an active merchant account",
  "Membership price must match the configured Stripe mode",
  "Membership Stripe price product does not match its merchant mapping",
  "Membership price is outside the egghead catalogue",
  "Membership product is outside the egghead site",
  "Checkout requires a valid account email",
  "The account's Stripe customer mapping does not match this checkout",
  "Stripe customer does not belong to this account and mode",
  "Could not bind checkout to the account email",
  "Could not save the account's Stripe customer",
  "Checkout refused for this Stripe customer: customer_owned_by_rails",
  "Checkout refused for this Stripe customer: customer_flip_scheduled",
  "Checkout refused for this Stripe customer: marker_unrecognized",
  "Checkout refused for this Stripe customer: unverified_site",
  // Workshop checkout
  "Workshop customer mapping does not match this buyer",
  "Workshop customer verification temporarily unavailable",
]);

/**
 * An error our own code throws with a fixed, customer-free message. Only
 * messages in `KNOWN_FIXED_ERROR_MESSAGES` are logged: a plain `Error` can come
 * from mysql2 ("Duplicate entry 'someone@example.test' for key ...") or any
 * library, so its prototype says nothing about what its message holds, and even
 * `FixedMessageError` instances are checked against the closed catalog.
 */
export class FixedMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixedMessageError";
  }
}
FixedMessageError.prototype.name = "FixedMessageError";

function knownFixedMessage(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const message = stringField(value, "message");
  if (message !== null && KNOWN_FIXED_ERROR_MESSAGES.has(message)) return message;
  const cause: unknown = Reflect.get(value, "cause");
  if (typeof cause === "object" && cause !== null) {
    const causeMessage = stringField(cause, "message");
    if (causeMessage !== null && KNOWN_FIXED_ERROR_MESSAGES.has(causeMessage)) return causeMessage;
  }
  return null;
}

/**
 * Return the message only when it is an exact match in the closed static
 * `KNOWN_FIXED_ERROR_MESSAGES` catalog — enforced on every path, including
 * in-process `FixedMessageError` instances, their `cause`, and serialized
 * `event.data.error` payloads after Inngest's `StepError` + `deserializeError`
 * round-trip. Unlisted or dynamic messages are always refused (`null`).
 */
export function safeFixedErrorMessage(error: unknown, event?: unknown): string | null {
  const fromError = knownFixedMessage(error);
  if (fromError !== null) return fromError;
  if (typeof event === "object" && event !== null) {
    const data: unknown = Reflect.get(event, "data");
    if (typeof data === "object" && data !== null) {
      return knownFixedMessage(Reflect.get(data, "error"));
    }
  }
  return null;
}

/**
 * Loggable facts about a thrown error, with no customer data: always its name,
 * plus `type`, `code` and `decline_code` when present (Stripe). The message only
 * when `safeFixedErrorMessage` matches the closed `KNOWN_FIXED_ERROR_MESSAGES`
 * catalog.
 */
export function safeErrorSummary(error: unknown) {
  if (typeof error !== "object" || error === null)
    return { name: "UnknownError", type: null, code: null, declineCode: null, message: null };
  return {
    name: stringField(error, "name") ?? "UnknownError",
    type: stringField(error, "type"),
    code: stringField(error, "code"),
    declineCode: stringField(error, "decline_code"),
    message: safeFixedErrorMessage(error),
  };
}

/** Record an acknowledged, skipped subscription event. Data problems log as errors. */
export function reportSubscriptionSkip(reason: SubscriptionSkipReason, detail: Detail = {}) {
  const line = `[egghead-subscriptions] skipped reason=${reason} ${JSON.stringify(detail)}`;
  if (reason === "writes-blocked" || reason === "not-owner") console.warn(line);
  else console.error(`${line} alert=true`);
}
