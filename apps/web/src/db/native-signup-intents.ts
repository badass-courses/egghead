import { sql } from "drizzle-orm";
import { char, datetime, index, int, uniqueIndex, varchar } from "drizzle-orm/mysql-core";

import { mysqlTable } from "./mysql-table";

/** States a guest signup intent moves through. Only these strings are stored. */
export const NATIVE_SIGNUP_INTENT_STATES = [
  "started",
  /** A click owns the current attempt and is creating its Stripe session. */
  "opening",
  "session_open",
  "fulfilled",
  "parked",
] as const;

/**
 * One row per guest buyer identity, from the signed-out start to paid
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
    /** The current attempt's Stripe order (JSON: CB price, Stripe price,
     * country), pinned before its create so any click can replay that create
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
