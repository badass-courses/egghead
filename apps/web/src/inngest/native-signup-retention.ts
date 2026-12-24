import { inngest } from "./client";
import {
  FixedMessageError,
  reportSubscriptionAlert,
  reportSubscriptionReceipt,
  safeErrorSummary,
  safeFixedErrorMessage,
} from "../subscriptions/alerts";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import { membershipWritesAllowed } from "../subscriptions/write-policy";
import { getMembershipServices } from "../subscriptions/catalog";
import {
  releaseExpiredSignupSessions,
  sweepNativeSignupIntents,
  type RecordedSessionStatus,
} from "../signup/native-signup-intent-store";
import { intentStoreReady } from "../signup/native-signup-runtime";

export const NATIVE_SIGNUP_RETENTION_CRON = "TZ=UTC 23 9 * * *";
export const NATIVE_SIGNUP_RETENTION_FUNCTION_ID = "native-signup-retention";
export const NATIVE_SIGNUP_RETENTION_INCOMPLETE = "native-signup.retention.incomplete";

/** Value-free: the error class and, for our own fixed errors, the fixed message. */
export function alertNativeSignupRetentionFailure({
  error,
  event,
}: {
  error: unknown;
  event?: unknown;
}) {
  const message = safeFixedErrorMessage(error, event);
  reportSubscriptionAlert("native-signup-retention-retries-exhausted", {
    function: NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
    error: error instanceof Error ? error.name : "UnknownError",
    ...(message !== null ? { message } : {}),
  });
}

/** The sweep itself, apart from Inngest so it can be tested directly. */
export async function runNativeSignupRetention(
  deps: {
    readonly writesAllowed: () => boolean;
    readonly ready: () => Promise<boolean>;
    readonly sweep: typeof sweepNativeSignupIntents;
    readonly now: () => Date;
  } = {
    writesAllowed: membershipWritesAllowed,
    ready: () => intentStoreReady(getMembershipSqlClient()),
    sweep: sweepNativeSignupIntents,
    now: () => new Date(),
  },
) {
  if (!deps.writesAllowed()) return { kind: "skipped", reason: "writes-blocked" } as const;
  if (!(await deps.ready())) return { kind: "skipped", reason: "no-intent-table" } as const;
  const result = await deps.sweep(getMembershipDatabase(), deps.now());
  // Sol r2 d2: work left at the batch cap fails the run, so Inngest retries
  // it now instead of leaving eligible rows until tomorrow.
  if (!result.complete) {
    reportSubscriptionAlert(NATIVE_SIGNUP_RETENTION_INCOMPLETE, { batches: result.batches });
    throw new FixedMessageError("Native signup retention incomplete");
  }
  reportSubscriptionReceipt("native-signup-retention", { batches: result.batches });
  return { kind: "swept", ...result } as const;
}

/** Reads Stripe's current status for one recorded session. */
export function runtimeSessionStatus() {
  const services = getMembershipServices();
  if (!services) return null;
  const { configuration, payments } = services;
  return async (sessionId: string): Promise<RecordedSessionStatus> => {
    try {
      const session = await payments.stripe.checkout.sessions.retrieve(sessionId);
      return session.id === sessionId && session.livemode === configuration.live
        ? session.status
        : null;
    } catch (error) {
      if (safeErrorSummary(error).code === "resource_missing") return "missing";
      throw error;
    }
  };
}

/** Moves intents off sessions Stripe has expired. The live endpoint does not
 * subscribe to checkout.session.expired, so this reads Stripe instead. It is
 * also the one place that sees a paid session whose delivery never came. Every
 * alert is counts only. A row it cannot settle alerts again each day until
 * retention deletes it, about a week later.
 */
export async function runSignupSessionRelease(
  deps: {
    readonly writesAllowed: () => boolean;
    readonly ready: () => Promise<boolean>;
    readonly sessionStatus: typeof runtimeSessionStatus;
    readonly release: typeof releaseExpiredSignupSessions;
    readonly now: () => Date;
  } = {
    writesAllowed: membershipWritesAllowed,
    ready: () => intentStoreReady(getMembershipSqlClient()),
    sessionStatus: runtimeSessionStatus,
    release: releaseExpiredSignupSessions,
    now: () => new Date(),
  },
) {
  if (!deps.writesAllowed()) return { kind: "skipped", reason: "writes-blocked" } as const;
  if (!(await deps.ready())) return { kind: "skipped", reason: "no-intent-table" } as const;
  const readStatus = deps.sessionStatus();
  if (!readStatus) return { kind: "skipped", reason: "no-stripe" } as const;
  const result = await deps.release(getMembershipDatabase(), deps.now(), readStatus);
  const { capped, ...counts } = result;
  const { paid, open, mismatched, missing, unread, failed } = counts;
  if (paid) reportSubscriptionAlert("native-signup.sessions.paid-undelivered", { paid });
  if (open || mismatched)
    reportSubscriptionAlert("native-signup.sessions.mismatch", { open, mismatched });
  if (missing) reportSubscriptionAlert("native-signup.sessions.missing", { missing });
  if (unread) reportSubscriptionAlert("native-signup.sessions.unread", { unread });
  if (failed) reportSubscriptionAlert("native-signup.sessions.release-failed", { failed });
  reportSubscriptionReceipt("native-signup-session-release", {
    ...counts,
    capped: capped ? 1 : 0,
  });
  return { kind: "released", ...result } as const;
}

/**
 * Daily retention for native signup intents, whatever the traffic: emails
 * go at expiry. Unresolved payments (including review holds) keep their
 * lock until resolution or erasure. Suppressed identities go at once. Runs even with native signup off.
 * Then abandoned checkouts leave `session_open`, in a step of their own, so a
 * Stripe fault never holds up retention. The reverse is accepted: a sweep that
 * exhausts its retries skips that day's release, and the next run catches up.
 */
export const nativeSignupRetention = inngest.createFunction(
  {
    id: NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: alertNativeSignupRetentionFailure,
  },
  { cron: NATIVE_SIGNUP_RETENTION_CRON },
  async ({ step }) => {
    const swept = await step.run("sweep-native-signup-intents", () => runNativeSignupRetention());
    const released = await step.run("release-expired-signup-sessions", () =>
      runSignupSessionRelease(),
    );
    return { swept, released };
  },
);
