import { inngest } from "./client";
import {
  FixedMessageError,
  reportSubscriptionAlert,
  reportSubscriptionReceipt,
  safeFixedErrorMessage,
} from "../subscriptions/alerts";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import { membershipWritesAllowed } from "../subscriptions/write-policy";
import { sweepNativeSignupIntents } from "../signup/native-signup-intent-store";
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

/**
 * Daily retention for native signup intents, whatever the traffic: emails
 * go at expiry. Unresolved payments (including review holds) keep their
 * lock until resolution or erasure. Suppressed identities go at once. Runs even with native signup off.
 */
export const nativeSignupRetention = inngest.createFunction(
  {
    id: NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: alertNativeSignupRetentionFailure,
  },
  { cron: NATIVE_SIGNUP_RETENTION_CRON },
  async ({ step }) => step.run("sweep-native-signup-intents", () => runNativeSignupRetention()),
);
