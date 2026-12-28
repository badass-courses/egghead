import { sql } from "drizzle-orm";
import { char, datetime, index, int, uniqueIndex, varchar } from "drizzle-orm/mysql-core";

import { mysqlTable } from "./mysql-table";

/** Distinct from legacy click states. Old claims and the old retention
 * allowlist cannot take over or delete an unresolved payment. */
export const PAYMENT_STATES = [
  "pay_opening",
  "pay_open",
  "paid_pending",
  "pay_parked",
  "pay_fulfilled",
  "pay_expired",
] as const;
/** The buyer paid, and Support or a retry still has to finish it. */
export const HELD_PAYMENT_STATES = ["parked", "paid_pending", "pay_parked"] as const;
export function isHeldPayment(state: string) {
  return HELD_PAYMENT_STATES.some((value) => value === state);
}
/** A checkout this buyer can still pay, or has just paid: only Stripe knows. */
export function isOpenPayment(state: string) {
  return state === "session_open" || state === "pay_open";
}
export function isPaymentState(state: string) {
  return PAYMENT_STATES.some((value) => value === state);
}

export const NATIVE_SIGNUP_INTENT_STATES = [
  "started",
  /** A click owns the current attempt and is creating its Stripe session. */
  "opening",
  "session_open",
  "fulfilled",
  "parked",
  ...PAYMENT_STATES,
] as const;

/**
 * One row per buyer identity, from the signed-out start to paid
 * fulfilment. The reviewed DDL is apps/web/src/signup/migrations/
 * 0002-native-signup-intent.sql; this definition mirrors it for the
 * membership writer and local schema pushes.
 *
 * `identityHmac` is the erasure suppression HMAC of the normalised email, the
 * primary key and the per-identity lock. `email` is nulled once it is no
 * longer needed: at fulfilment, or by scheduled retention at expiry (a park
 * sets expiry 30 days out).
 */
export const nativeSignupIntents = mysqlTable(
  "NativeSignupIntent",
  {
    identityHmac: char("identityHmac", { length: 64 }).notNull().primaryKey(),
    intentId: char("intentId", { length: 36 }).notNull(),
    email: varchar("email", { length: 255 }),
    state: varchar("state", { length: 16, enum: NATIVE_SIGNUP_INTENT_STATES }).notNull(),
    attempt: int("attempt", { unsigned: true }).notNull().default(0),
    /** When the current attempt began opening. Only a claim that opens an
     * attempt, or a takeover, writes it; a restart never moves it.
     */
    attemptStartedAt: datetime("attemptStartedAt", { mode: "date", fsp: 3 }),
    /** Legacy guest order or a versioned payment pin (team-attempt.ts).
     * Legacy JSON holds CB price, Stripe price and
     * country, pinned before its create so any click can replay that create
     * under the same idempotency key. No personal data. A new attempt clears it.
     */
    attemptOrder: varchar("attemptOrder", { length: 512 }),
    sessionId: varchar("sessionId", { length: 255 }),
    sessionExpiresAt: datetime("sessionExpiresAt", { mode: "date", fsp: 3 }),
    userId: varchar("userId", { length: 255 }),
    expiresAt: datetime("expiresAt", { mode: "date", fsp: 3 }).notNull(),
    createdAt: datetime("createdAt", { mode: "date", fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
    updatedAt: datetime("updatedAt", { mode: "date", fsp: 3 })
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (intent) => ({
    intentIdKey: uniqueIndex("NativeSignupIntent_intentId_key").on(intent.intentId),
    sessionIdIdx: index("NativeSignupIntent_sessionId_idx").on(intent.sessionId),
    userIdIdx: index("NativeSignupIntent_userId_idx").on(intent.userId),
    stateExpiresAtIdx: index("NativeSignupIntent_state_expiresAt_idx").on(
      intent.state,
      intent.expiresAt,
    ),
  }),
);

export const paymentResolutions = mysqlTable(
  "PaymentResolution",
  {
    id: char("id", { length: 36 }).notNull().primaryKey(),
    attemptId: char("attemptId", { length: 36 }).notNull(),
    outcome: varchar("outcome", { length: 32 }).notNull(),
    reviewer: varchar("reviewer", { length: 80 }).notNull(),
    reason: varchar("reason", { length: 120 }).notNull(),
    resolvedAt: datetime("resolvedAt", { mode: "date", fsp: 3 }).notNull(),
  },
  (row) => ({ attemptIdx: index("PaymentResolution_attemptId_idx").on(row.attemptId) }),
);
