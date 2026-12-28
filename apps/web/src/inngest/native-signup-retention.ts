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
import { mapInOrder } from "../subscriptions/grants/in-order";
import {
  countStuckTeamCreates,
  openTeamSessionsPastExpiry,
  RELEASE_MAX_ROWS,
  RELEASE_PAGE,
  TEAM_SESSION_CHECK_ROWS,
  releaseExpiredSignupSessions,
  sweepNativeSignupIntents,
  type SignupSessionReader,
} from "../signup/native-signup-intent-store";
import { sweepSendMarkers } from "../signup/send-marker-sweep";
import { findSignupSession } from "../signup/native-signup-checkout-runtime";
import { intentStoreReady } from "../signup/native-signup-runtime";

export const NATIVE_SIGNUP_RETENTION_CRON = "TZ=UTC 23 9 * * *";
export const NATIVE_SIGNUP_RETENTION_FUNCTION_ID = "native-signup-retention";
export const NATIVE_SIGNUP_RETENTION_INCOMPLETE = "native-signup.retention.incomplete";
export const SEND_MARKER_SWEEP_INCOMPLETE = "send-marker-sweep.incomplete";
export const STUCK_TEAM_CREATE_ALERT = "native-signup.team-create.stuck";
/** One Stripe read in the team session check, whatever the client does. */
export const TEAM_SESSION_READ_TIMEOUT_MS = 8000;
// No page starts once this much of the step has gone, so the step ends within
// about 50 seconds (this plus one page's read limit), far inside the Inngest
// route's 300 seconds. Rows on pages not started count as unread.
export const TEAM_SESSION_CHECK_BUDGET_MS = 40_000;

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

/** Deletes the expired markers of the email limits. What a run leaves goes with the
 * next one, so that is an alert and not a failure. */
export async function runSendMarkerSweep(
  deps: {
    readonly writesAllowed: () => boolean;
    readonly sweep: typeof sweepSendMarkers;
    readonly now: () => Date;
  } = {
    writesAllowed: membershipWritesAllowed,
    sweep: sweepSendMarkers,
    now: () => new Date(),
  },
) {
  if (!deps.writesAllowed()) return { kind: "skipped", reason: "writes-blocked" } as const;
  const result = await deps.sweep(getMembershipDatabase(), deps.now());
  if (!result.complete)
    reportSubscriptionAlert(SEND_MARKER_SWEEP_INCOMPLETE, { batches: result.batches });
  reportSubscriptionReceipt("send-marker-sweep", { batches: result.batches });
  return { kind: "swept", ...result } as const;
}

/** The release's Stripe reads: one session's status, and an attempt's own
 * session by the same lookup a returning click uses.
 */
export function runtimeSessionReader(): SignupSessionReader | null {
  const services = getMembershipServices();
  if (!services) return null;
  const { configuration, payments } = services;
  return {
    find: async (attempt, order) => {
      const found = await findSignupSession(services, attempt, order);
      if (found?.paidTwice)
        reportSubscriptionAlert("signup-sessions-paid-twice", {
          intentId: attempt.intentId,
          sessionIds: found.paidTwice.join(" "),
        });
      return found;
    },
    status: async (sessionId) => {
      try {
        const session = await payments.stripe.checkout.sessions.retrieve(sessionId);
        return session.id === sessionId && session.livemode === configuration.live
          ? session.status
          : null;
      } catch (error) {
        if (safeErrorSummary(error).code === "resource_missing") return "missing";
        throw error;
      }
    },
  };
}

/** Moves intents off sessions Stripe has expired. The live endpoint does not
 * subscribe to checkout.session.expired, so this reads Stripe instead. It is
 * also the one place that sees a paid session whose delivery never came,
 * recorded or not. Every alert here is counts only. A row it cannot settle alerts
 * again each day until retention deletes it: a week after the intent expires,
 * which for a paid one is 37 days after its session did.
 */
export async function runSignupSessionRelease(
  deps: {
    readonly writesAllowed: () => boolean;
    readonly ready: () => Promise<boolean>;
    readonly reader: typeof runtimeSessionReader;
    readonly release: typeof releaseExpiredSignupSessions;
    readonly now: () => Date;
  } = {
    writesAllowed: membershipWritesAllowed,
    ready: () => intentStoreReady(getMembershipSqlClient()),
    reader: runtimeSessionReader,
    release: releaseExpiredSignupSessions,
    now: () => new Date(),
  },
) {
  if (!deps.writesAllowed()) return { kind: "skipped", reason: "writes-blocked" } as const;
  if (!(await deps.ready())) return { kind: "skipped", reason: "no-intent-table" } as const;
  const reader = deps.reader();
  if (!reader) {
    // Writes are on but nothing is watched, so say so.
    reportSubscriptionAlert("native-signup.sessions.no-stripe");
    return { kind: "skipped", reason: "no-stripe" } as const;
  }
  const result = await deps.release(getMembershipDatabase(), deps.now(), reader);
  const { capped, ...counts } = result;
  const { paid, open, mismatched, missing, unread, unchecked, failed } = counts;
  if (paid) reportSubscriptionAlert("native-signup.sessions.paid-undelivered", { paid });
  if (open || mismatched)
    reportSubscriptionAlert("native-signup.sessions.mismatch", { open, mismatched });
  if (missing) reportSubscriptionAlert("native-signup.sessions.missing", { missing });
  if (unread) reportSubscriptionAlert("native-signup.sessions.unread", { unread });
  if (unchecked) reportSubscriptionAlert("native-signup.sessions.unchecked", { unchecked });
  if (failed) reportSubscriptionAlert("native-signup.sessions.release-failed", { failed });
  if (capped) reportSubscriptionAlert("native-signup.sessions.capped", { rows: RELEASE_MAX_ROWS });
  reportSubscriptionReceipt("native-signup-session-release", {
    ...counts,
    capped: capped ? 1 : 0,
  });
  return { kind: "released", ...result } as const;
}

/** Counts team creates nothing will move on (countStuckTeamCreates), and
 * alerts while there are any. A read only; it alerts every day until each one
 * is resolved by hand.
 */
export async function runStuckTeamCreateCount(
  deps: {
    readonly writesAllowed: () => boolean;
    readonly ready: () => Promise<boolean>;
    readonly count: typeof countStuckTeamCreates;
    readonly now: () => Date;
  } = {
    writesAllowed: membershipWritesAllowed,
    ready: () => intentStoreReady(getMembershipSqlClient()),
    count: countStuckTeamCreates,
    now: () => new Date(),
  },
) {
  if (!deps.writesAllowed()) return { kind: "skipped", reason: "writes-blocked" } as const;
  if (!(await deps.ready())) return { kind: "skipped", reason: "no-intent-table" } as const;
  const counts = await deps.count(getMembershipDatabase(), deps.now());
  if (counts.guest || counts.signedIn) reportSubscriptionAlert(STUCK_TEAM_CREATE_ALERT, counts);
  return { kind: "counted", ...counts } as const;
}

/** A team session as the daily check reads it. `null`: not this mode's, or
 * not the session asked for. */
export type TeamSessionStatus = "open" | "expired" | "complete" | "missing" | null;

class TeamSessionReadLimit extends Error {
  override readonly name = "TeamSessionReadLimit";
}

/** Our own limit on one read: the client's timeout counts idle time only. */
function withinReadLimit<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TeamSessionReadLimit()), TEAM_SESSION_READ_TIMEOUT_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** The check's Stripe read: one session's status, with no retry. */
export function runtimeTeamSessionStatus():
  | ((sessionId: string) => Promise<TeamSessionStatus>)
  | null {
  const services = getMembershipServices();
  if (!services) return null;
  const { configuration, payments } = services;
  return async (sessionId) => {
    try {
      const session = await payments.stripe.checkout.sessions.retrieve(
        sessionId,
        {},
        { timeout: TEAM_SESSION_READ_TIMEOUT_MS, maxNetworkRetries: 0 },
      );
      return session.id === sessionId && session.livemode === configuration.live
        ? session.status
        : null;
    } catch (error) {
      if (safeErrorSummary(error).code === "resource_missing") return "missing";
      throw error;
    }
  };
}

/**
 * Reads Stripe for team checkouts still `pay_open` past their session expiry
 * (openTeamSessionsPastExpiry) and counts what it finds. Nothing writes. A
 * `complete` one is a paid team order whose delivery never came. A read that
 * fails or takes longer than TEAM_SESSION_READ_TIMEOUT_MS counts as `unread`,
 * never as fine, and never stops the other reads. So does every row on a page
 * not started within TEAM_SESSION_CHECK_BUDGET_MS.
 */
export async function runTeamSessionCheck(
  deps: {
    readonly writesAllowed: () => boolean;
    readonly ready: () => Promise<boolean>;
    readonly list: typeof openTeamSessionsPastExpiry;
    readonly status: typeof runtimeTeamSessionStatus;
    readonly now: () => Date;
  } = {
    writesAllowed: membershipWritesAllowed,
    ready: () => intentStoreReady(getMembershipSqlClient()),
    list: openTeamSessionsPastExpiry,
    status: runtimeTeamSessionStatus,
    now: () => new Date(),
  },
) {
  if (!deps.writesAllowed()) return { kind: "skipped", reason: "writes-blocked" } as const;
  if (!(await deps.ready())) return { kind: "skipped", reason: "no-intent-table" } as const;
  const status = deps.status();
  if (!status) {
    reportSubscriptionAlert("native-signup.team-sessions.no-stripe");
    return { kind: "skipped", reason: "no-stripe" } as const;
  }
  const startedAt = deps.now().getTime();
  const { sessionIds, capped } = await deps.list(getMembershipDatabase(), new Date(startedAt));
  const pages = Array.from({ length: Math.ceil(sessionIds.length / RELEASE_PAGE) }, (_, n) =>
    sessionIds.slice(n * RELEASE_PAGE, (n + 1) * RELEASE_PAGE),
  );
  let notStarted = 0;
  const read = (
    await mapInOrder(pages, (page) => {
      if (deps.now().getTime() - startedAt >= TEAM_SESSION_CHECK_BUDGET_MS) {
        notStarted += page.length;
        return Promise.resolve(
          page.map(
            (): PromiseSettledResult<TeamSessionStatus> => ({
              status: "rejected",
              reason: new TeamSessionReadLimit(),
            }),
          ),
        );
      }
      return Promise.allSettled(page.map((sessionId) => withinReadLimit(status(sessionId))));
    })
  ).flat();
  const count = (match: (result: PromiseSettledResult<TeamSessionStatus>) => boolean) =>
    read.filter(match).length;
  const found = (value: TeamSessionStatus) => (result: PromiseSettledResult<TeamSessionStatus>) =>
    result.status === "fulfilled" && result.value === value;
  const counts = {
    checked: read.length,
    paid: count(found("complete")),
    expired: count(found("expired")),
    open: count(found("open")),
    missing: count(found("missing")),
    mismatched: count(found(null)),
    unread: count((result) => result.status === "rejected"),
  };
  const { paid, open, missing, mismatched, unread } = counts;
  if (paid) reportSubscriptionAlert("native-signup.team-sessions.paid-undelivered", { paid });
  if (open || missing || mismatched)
    reportSubscriptionAlert("native-signup.team-sessions.mismatch", { open, missing, mismatched });
  if (unread) reportSubscriptionAlert("native-signup.team-sessions.unread", { unread, notStarted });
  if (capped)
    reportSubscriptionAlert("native-signup.team-sessions.capped", {
      rows: TEAM_SESSION_CHECK_ROWS,
    });
  reportSubscriptionReceipt("native-signup-team-session-check", {
    ...counts,
    notStarted,
    capped: capped ? 1 : 0,
  });
  return { kind: "checked", ...counts, notStarted, capped } as const;
}

/**
 * Daily retention for native signup intents, whatever the traffic: emails
 * go at expiry. Unresolved payments (including review holds) keep their
 * lock until resolution or erasure. Suppressed identities go at once. Runs even with native signup off.
 * Then abandoned checkouts leave `session_open`, in a step of their own, so a
 * Stripe fault never holds up retention. The reverse is accepted: a sweep that
 * exhausts its retries skips that day's release, and the next run catches up.
 * Then a read-only count of team creates stuck past their replay window, and
 * last a read-only check of team sessions still `pay_open` past expiry.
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
    const stuck = await step.run("count-stuck-team-creates", () => runStuckTeamCreateCount());
    const teamSessions = await step.run("check-open-team-sessions", () => runTeamSessionCheck());
    // Last: a failure here must not hold up the checks on payments.
    const markers = await step.run("sweep-send-markers", () => runSendMarkerSweep());
    return { swept, released, stuck, teamSessions, markers };
  },
);
