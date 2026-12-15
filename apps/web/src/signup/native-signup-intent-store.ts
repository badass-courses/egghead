import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import { erasureSuppression } from "../db/erasure-suppression";
import { nativeSignupIntents } from "../db/native-signup-intents";
import { verificationTokens } from "../db/schema";
import type { getMembershipDatabase } from "../subscriptions/database";
import {
  NATIVE_SIGNUP_RETENTION_GRACE_MS,
  signupCheckoutIdentifier,
} from "./native-signup-identifiers";

type Database = ReturnType<typeof getMembershipDatabase>;

/** A checkout link is good for one click within this window. */
export const SIGNUP_CHECKOUT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const OPEN_STATES = ["started", "opening", "session_open"] as const;
const HMAC = /^[0-9a-f]{64}$/;
const LINK = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

/** Value-free: never carries an email, HMAC, token or driver cause. */
export class NativeSignupStoreError extends Error {
  constructor(readonly code: "invalid_input" | "store_failed") {
    super(`Native signup store: ${code}`);
    this.name = "NativeSignupStoreError";
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** The opaque link value: the intent id and a 256-bit secret. Only the
 * secret's SHA-256 is stored, so a database read cannot mint a click.
 */
export function parseSignupLinkToken(value: unknown) {
  const match = typeof value === "string" ? LINK.exec(value) : null;
  const intentId = match?.[1];
  const secret = match?.[2];
  if (!intentId || !secret || !z.uuid().safeParse(intentId).success) return null;
  return { intentId, secretHash: sha256(secret) };
}

export type IssueCheckoutLink =
  /** Send this link value in the "continue to checkout" email. */
  | { readonly kind: "issued"; readonly linkToken: string }
  /** A paid intent awaits review: issue nothing; support owns the follow-up. */
  | { readonly kind: "parked" };

/**
 * One writer transaction per start. Locks this identity's intent row,
 * refreshes or creates it, then replaces its single checkout token.
 * Reissuing invalidates an earlier unclicked link. No Stripe call, no email
 * and no retention here (sweepNativeSignupIntents runs on a schedule).
 */
export async function issueSignupCheckoutLink(
  database: Database,
  input: { readonly identityHmac: string; readonly emailNormalized: string; readonly now: Date },
): Promise<IssueCheckoutLink> {
  if (!HMAC.test(input.identityHmac) || !input.emailNormalized)
    throw new NativeSignupStoreError("invalid_input");
  const now = input.now;
  const expiresAt = new Date(now.getTime() + SIGNUP_CHECKOUT_TOKEN_TTL_MS);
  const secret = randomBytes(32).toString("base64url");
  try {
    return await database.transaction(async (tx) => {
      const [intent] = await tx
        .select({ intentId: nativeSignupIntents.intentId, state: nativeSignupIntents.state })
        .from(nativeSignupIntents)
        .where(eq(nativeSignupIntents.identityHmac, input.identityHmac))
        .for("update");
      if (intent?.state === "parked") return { kind: "parked" } as const;
      // A fulfilled intent whose account was later removed starts over.
      const intentId = intent && intent.state !== "fulfilled" ? intent.intentId : randomUUID();
      if (intent)
        await tx
          .update(nativeSignupIntents)
          .set(
            intent.state === "fulfilled"
              ? {
                  // A new intent: the old one's session belongs to its own payment.
                  intentId,
                  email: input.emailNormalized,
                  state: "started",
                  sessionId: null,
                  sessionExpiresAt: null,
                  expiresAt,
                  updatedAt: now,
                }
              : {
                  intentId,
                  email: input.emailNormalized,
                  state: intent.state,
                  expiresAt,
                  updatedAt: now,
                },
          )
          .where(eq(nativeSignupIntents.identityHmac, input.identityHmac));
      else
        await tx.insert(nativeSignupIntents).values({
          identityHmac: input.identityHmac,
          intentId,
          email: input.emailNormalized,
          state: "started",
          expiresAt,
          createdAt: now,
          updatedAt: now,
        });
      const identifier = signupCheckoutIdentifier(input.identityHmac);
      await tx.delete(verificationTokens).where(eq(verificationTokens.identifier, identifier));
      await tx
        .insert(verificationTokens)
        .values({ identifier, token: sha256(secret), expires: expiresAt, createdAt: now });
      return { kind: "issued", linkToken: `${intentId}.${secret}` } as const;
    });
  } catch (error) {
    if (error instanceof NativeSignupStoreError) throw error;
    throw new NativeSignupStoreError("store_failed");
  }
}

const affected = z.tuple([z.object({ affectedRows: z.number() }), z.unknown()]);

/** What a click may do with Stripe, decided under the intent row lock. At most
 * one attempt is ever opening, so at most one payable session per identity.
 */
export type SignupCheckoutStep =
  /** This click owns a new attempt (state `opening`) and may create its session. */
  | { readonly kind: "open" }
  /** An earlier click recorded this unexpired session: return it, open nothing. */
  | { readonly kind: "reuse"; readonly sessionId: string }
  /** An earlier click owns the current attempt and has not recorded a session:
   * find what it created, or wait. Never create under this attempt.
   */
  | { readonly kind: "recover"; readonly openingSince: Date };

/** A consumed checkout link: the identity it belongs to, its current attempt
 * and what this click may do. The email never leaves the server.
 */
export type ClaimedSignupCheckout = {
  readonly identityHmac: string;
  readonly intentId: string;
  readonly emailNormalized: string;
  readonly attempt: number;
  readonly expiresAt: Date;
  readonly step: SignupCheckoutStep;
};

/**
 * Consume a continue-to-checkout link once, under the identity's intent row
 * lock. Null for an unknown, used, expired or forged link and for an intent
 * that is no longer open (fulfilled, parked, emailless). Then, in the same
 * transaction:
 * - an unexpired recorded session is reused (no new attempt);
 * - an attempt already `opening` is recovered (no new attempt);
 * - otherwise the intent moves to `opening` with attempt + 1, which keys
 *   Stripe idempotency, and this click alone may create a session.
 */
export async function claimSignupCheckoutLink(
  database: Database,
  input: { readonly linkToken: unknown; readonly now: Date },
): Promise<ClaimedSignupCheckout | null> {
  const parsed = parseSignupLinkToken(input.linkToken);
  if (!parsed) return null;
  const now = input.now;
  try {
    return await database.transaction(async (tx) => {
      const [intent] = await tx
        .select({
          identityHmac: nativeSignupIntents.identityHmac,
          email: nativeSignupIntents.email,
          state: nativeSignupIntents.state,
          attempt: nativeSignupIntents.attempt,
          sessionId: nativeSignupIntents.sessionId,
          sessionExpiresAt: nativeSignupIntents.sessionExpiresAt,
          expiresAt: nativeSignupIntents.expiresAt,
          attemptStartedAt: nativeSignupIntents.attemptStartedAt,
        })
        .from(nativeSignupIntents)
        .where(eq(nativeSignupIntents.intentId, parsed.intentId))
        .for("update");
      if (
        !intent?.email ||
        (intent.state !== "started" &&
          intent.state !== "opening" &&
          intent.state !== "session_open") ||
        intent.expiresAt.getTime() <= now.getTime()
      )
        return null;
      const burned = affected.parse(
        await tx
          .delete(verificationTokens)
          .where(
            and(
              eq(verificationTokens.identifier, signupCheckoutIdentifier(intent.identityHmac)),
              eq(verificationTokens.token, parsed.secretHash),
              gt(verificationTokens.expires, now),
            ),
          ),
      );
      if (burned[0].affectedRows !== 1) return null;
      const base = {
        identityHmac: intent.identityHmac,
        intentId: parsed.intentId,
        emailNormalized: intent.email,
        expiresAt: intent.expiresAt,
      };
      if (
        intent.state === "session_open" &&
        intent.sessionId !== null &&
        intent.sessionExpiresAt !== null &&
        intent.sessionExpiresAt.getTime() > now.getTime()
      )
        return {
          ...base,
          attempt: intent.attempt,
          step: { kind: "reuse", sessionId: intent.sessionId },
        } as const;
      if (intent.state === "opening")
        return {
          ...base,
          attempt: intent.attempt,
          // A missing start time is treated as long past: recover may take over.
          step: { kind: "recover", openingSince: intent.attemptStartedAt ?? new Date(0) },
        } as const;
      const attempt = intent.attempt + 1;
      await tx
        .update(nativeSignupIntents)
        .set({ state: "opening", attempt, attemptStartedAt: now, updatedAt: now })
        .where(eq(nativeSignupIntents.identityHmac, intent.identityHmac));
      return { ...base, attempt, step: { kind: "open" } } as const;
    });
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

/**
 * Take over a stale or dead attempt: move the intent to `opening` with
 * attempt + 1, only if it is still on the claimed attempt and still open.
 * Null when another click got there first. Used when a recovered attempt
 * found nothing after its grace window, or a reused session turned out to
 * have expired.
 */
export async function beginSignupCheckoutAttempt(
  database: Database,
  input: { readonly claimed: ClaimedSignupCheckout; readonly now: Date },
): Promise<ClaimedSignupCheckout | null> {
  const { claimed } = input;
  try {
    const result = affected.parse(
      await database
        .update(nativeSignupIntents)
        .set({
          state: "opening",
          attempt: claimed.attempt + 1,
          attemptStartedAt: input.now,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(nativeSignupIntents.identityHmac, claimed.identityHmac),
            eq(nativeSignupIntents.intentId, claimed.intentId),
            eq(nativeSignupIntents.attempt, claimed.attempt),
            inArray(nativeSignupIntents.state, ["opening", "session_open"]),
          ),
        ),
    );
    return result[0].affectedRows === 1
      ? { ...claimed, attempt: claimed.attempt + 1, step: { kind: "open" } }
      : null;
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

/** Remember the session a claim opened or recovered, only if the intent is
 * still on that attempt. Keeps the intent (and its email) at least as long as
 * the session.
 */
export async function recordSignupCheckoutSession(
  database: Database,
  input: {
    readonly claimed: ClaimedSignupCheckout;
    readonly sessionId: string;
    readonly sessionExpiresAt: Date;
    readonly now: Date;
  },
) {
  const { claimed } = input;
  try {
    await database
      .update(nativeSignupIntents)
      .set({
        sessionId: input.sessionId,
        sessionExpiresAt: input.sessionExpiresAt,
        expiresAt:
          input.sessionExpiresAt.getTime() > claimed.expiresAt.getTime()
            ? input.sessionExpiresAt
            : claimed.expiresAt,
        state: "session_open",
        updatedAt: input.now,
      })
      .where(
        and(
          eq(nativeSignupIntents.identityHmac, claimed.identityHmac),
          eq(nativeSignupIntents.intentId, claimed.intentId),
          eq(nativeSignupIntents.attempt, claimed.attempt),
          inArray(nativeSignupIntents.state, ["opening", "session_open"]),
        ),
      );
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Most identities one retention batch removes. The writer allows at most
 * 100 IN placeholders per statement.
 */
const RETENTION_BATCH = 100;
/** A run stops here and alerts rather than loop without end. */
const RETENTION_MAX_BATCHES = 1000;
/** Parked intents expire too: parking sets expiresAt to the park time plus
 * NATIVE_SIGNUP_PARKED_RETENTION_MS. Only fulfilled intents are kept.
 */
const RETAINED_STATES = [...OPEN_STATES, "parked"] as const;

/** One batch, in its own short transaction:
 * - an unfulfilled intent (open or parked) loses its email at expiry;
 * - it is deleted NATIVE_SIGNUP_RETENTION_GRACE_MS after expiry;
 * - any intent whose identity now has an unlifted suppression row is deleted
 *   at once, whatever its state. The CB erasure pass only reaches subjects with
 *   a CB user, so this closes the guest-who-never-paid gap.
 * A removed intent takes its checkout token with it. Returns how many
 * identities it removed.
 */
async function retainBatch(tx: Transaction, now: Date) {
  const dead = await tx
    .select({ identityHmac: nativeSignupIntents.identityHmac })
    .from(nativeSignupIntents)
    .where(
      and(
        inArray(nativeSignupIntents.state, [...RETAINED_STATES]),
        lt(
          nativeSignupIntents.expiresAt,
          new Date(now.getTime() - NATIVE_SIGNUP_RETENTION_GRACE_MS),
        ),
      ),
    )
    .limit(RETENTION_BATCH);
  const erased = await tx
    .select({ identityHmac: nativeSignupIntents.identityHmac })
    .from(nativeSignupIntents)
    .innerJoin(
      erasureSuppression,
      and(
        eq(erasureSuppression.hmac, nativeSignupIntents.identityHmac),
        isNull(erasureSuppression.liftedAt),
      ),
    )
    .limit(RETENTION_BATCH);
  const gone = [...new Set([...erased, ...dead].map((row) => row.identityHmac))].slice(
    0,
    RETENTION_BATCH,
  );
  if (gone.length) {
    await tx
      .delete(verificationTokens)
      .where(inArray(verificationTokens.identifier, gone.map(signupCheckoutIdentifier)));
    await tx.delete(nativeSignupIntents).where(inArray(nativeSignupIntents.identityHmac, gone));
  }
  await tx
    .update(nativeSignupIntents)
    .set({ email: null, updatedAt: now })
    .where(
      and(
        inArray(nativeSignupIntents.state, [...RETAINED_STATES]),
        lt(nativeSignupIntents.expiresAt, now),
        isNotNull(nativeSignupIntents.email),
      ),
    );
  return gone.length;
}

export type NativeSignupSweep = {
  readonly batches: number;
  readonly removed: number;
  /** False only when the run hit RETENTION_MAX_BATCHES with work left. */
  readonly complete: boolean;
};

/**
 * Reviewed retention, run by the scheduled native-signup-retention function,
 * never inside a buyer's start or fulfilment: a range sweep there takes gap
 * locks that deadlock with a fulfilment moving its own row. Loops batch by
 * batch until a batch comes back short, so no backlog waits for traffic.
 */
export async function sweepNativeSignupIntents(
  database: Database,
  now: Date,
): Promise<NativeSignupSweep> {
  const run = async (batches: number, removed: number): Promise<NativeSignupSweep> => {
    const gone = await database.transaction((tx) => retainBatch(tx, now));
    const done = { batches: batches + 1, removed: removed + gone };
    if (gone < RETENTION_BATCH) return { ...done, complete: true };
    if (done.batches >= RETENTION_MAX_BATCHES) return { ...done, complete: false };
    return run(done.batches, done.removed);
  };
  return run(0, 0);
}
