// Team write policy still applies. No Stripe I/O under these locks. A caller
// may act on a decision only after this transaction has committed.
import { createHash, randomUUID } from "node:crypto";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { CHECKOUT_SESSION_SECONDS } from "@egghead/core/checkout-session";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import {
  isHeldPayment,
  nativeSignupIntents as intents,
  paymentResolutions,
} from "../db/native-signup-intents";
import { organization, organizationMemberships, users } from "../db/schema";
import {
  burnSignupLink,
  justSpentSignupLink,
  markSpentSignupLink,
  parseSignupLinkToken,
  retryIdentityWrite,
  SIGNUP_CHECKOUT_TOKEN_TTL_MS,
} from "../signup/native-signup-intent-store";
import { signupIdentityHmac } from "../signup/native-signup-runtime";
import { isAsciiEmail, storedEmailIs } from "../signup/stored-email";
import { CHECKOUT_RESERVATION_FIELD } from "./checkout-reservation";
import type { getMembershipDatabase } from "./database";
import {
  canReplayCreate,
  paymentKeys,
  reviewedPaymentState,
  type PaymentResolution,
  observedState,
  pinPaymentOrder,
  paymentMirror,
  readPaymentPin,
  type PaymentAttempt,
  type PaymentObservation,
  type PaymentOrder,
} from "./team-attempt";
import { productionWriterRequested } from "./production";
import { teamCheckoutEnabled } from "./builder-payments";
import { assertTeamWritesAllowed } from "./write-policy";

type Database = ReturnType<typeof getMembershipDatabase>;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Buyer =
  | { kind: "guest"; linkToken: string }
  | { kind: "signed"; userId: string; organizationId: string };
type Decision =
  | { kind: "blocked" }
  /** A guest's link that can't be spent. The same click again gets this too
   * (repeatedTeamClick). */
  | { kind: "link-unusable" }
  | { kind: "create" | "recover"; attempt: PaymentAttempt }
  | { kind: "inspect" | "expire"; attempt: PaymentAttempt; sessionId: string };

const blocked = { kind: "blocked" } as const;
const linkUnusable = { kind: "link-unusable" } as const;
const fieldsSchema = z.record(z.string(), z.unknown());
const mirror = z.object({
  paymentVersion: z.literal(1),
  token: z.uuid(),
  pendingUntil: z.literal(Number.MAX_SAFE_INTEGER),
});

export async function lockIdentity(tx: Transaction, identityHmac: string) {
  const [row] = await tx
    .select({
      intentId: intents.intentId,
      state: intents.state,
      userId: intents.userId,
      email: intents.email,
      attempt: intents.attempt,
      attemptStartedAt: intents.attemptStartedAt,
      attemptOrder: intents.attemptOrder,
      sessionId: intents.sessionId,
      sessionExpiresAt: intents.sessionExpiresAt,
      expiresAt: intents.expiresAt,
    })
    .from(intents)
    .where(eq(intents.identityHmac, identityHmac))
    .for("update");
  return row;
}

export function personalOrgId(userId: string) {
  return "egghead-personal-org:" + createHash("sha256").update(userId).digest("hex");
}

// The existing signed-in reservation and this lock must agree. Even a
// timed-out v2 reservation needs reconciliation before this writer starts.
export async function lockOrganization(
  tx: Transaction,
  userId: string,
  expectedToken: string | null,
) {
  const id = personalOrgId(userId);
  const [row] = await tx
    .select({ fields: organization.fields })
    .from(organization)
    .where(eq(organization.id, id))
    .for("update");
  if (!row) return null;
  const fields = fieldsSchema.parse(row.fields ?? {});
  const existing = fields[CHECKOUT_RESERVATION_FIELD];
  if (
    expectedToken === null
      ? existing !== undefined
      : mirror.safeParse(existing).data?.token !== expectedToken
  )
    return null;
  return async (token: string | null) => {
    if (token === null) delete fields[CHECKOUT_RESERVATION_FIELD];
    else fields[CHECKOUT_RESERVATION_FIELD] = paymentMirror(token);
    await tx.update(organization).set({ fields }).where(eq(organization.id, id));
  };
}

async function lockBuyer(tx: Transaction, buyer: Buyer, email: string) {
  if (buyer.kind === "guest") {
    const [account] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.email, email))
      .limit(1)
      .for("update");
    // An existing account, including an ambiguous collation match, must sign in.
    return !account;
  }
  if (buyer.organizationId !== personalOrgId(buyer.userId)) return false;
  const [user] = await tx
    .select({ id: users.id, email: users.email })
    .from(users)
    .innerJoin(organizationMemberships, eq(organizationMemberships.userId, users.id))
    .innerJoin(organization, eq(organization.id, organizationMemberships.organizationId))
    .where(
      and(
        eq(users.id, buyer.userId),
        eq(organization.id, buyer.organizationId),
        eq(organization.name, `egghead-personal:${buyer.userId}`),
      ),
    )
    .limit(1)
    .for("update");
  return Boolean(
    user &&
    user.id === buyer.userId &&
    storedEmailIs(user.email, email) &&
    !isErasureSentinelUser(user),
  );
}

export async function reservePaymentAttempt(
  db: Database,
  input: { buyer: Buyer; email: string; order: PaymentOrder; now: Date },
): Promise<Decision> {
  assertTeamWritesAllowed();
  const { buyer, now } = input;
  const email = normalizeSuppressionEmail(input.email);
  const live = productionWriterRequested();
  if (input.order.kind === "team") {
    if (input.order.quote.mode !== (live ? "live" : "test") || (live && !teamCheckoutEnabled()))
      return blocked;
  } else if (live || input.order.mode !== "test") return blocked;
  if (!isAsciiEmail(input.email.trim()) || !z.email().safeParse(email).success) return blocked;
  const identityHmac = await signupIdentityHmac(email);
  const userId = buyer.kind === "signed" ? buyer.userId : null;
  const desired = pinPaymentOrder(input.order, randomUUID());
  return retryIdentityWrite(() =>
    db.transaction(async (tx): Promise<Decision> => {
      const row = await lockIdentity(tx, identityHmac);
      // Old opening/session_open rows belong exclusively to legacy individual
      // recovery. No TTL, malformed pin or paid state permits takeover.
      const fresh = !row || row.state === "started" || row.state === "pay_expired";
      if (
        row &&
        !fresh &&
        (row.userId !== userId || (row.state !== "pay_opening" && row.state !== "pay_open"))
      )
        return blocked;
      if (row?.state === "started" && (row.attemptOrder || row.sessionId || row.attempt))
        return blocked;
      if (
        !(await lockBuyer(tx, buyer, email)) ||
        (await runtimeSuppressionCheck("access", tx)(email))
      )
        return blocked;
      const prior = !fresh && row?.attemptOrder ? readPaymentPin(row.attemptOrder) : null;
      const writeMirror =
        userId === null ? null : await lockOrganization(tx, userId, prior?.id ?? null);
      if (userId !== null && !writeMirror) return blocked;
      if (buyer.kind === "guest") {
        const link = parseSignupLinkToken(buyer.linkToken);
        if (
          !row ||
          !link ||
          link.intentId !== row.intentId ||
          row.email !== email ||
          row.expiresAt <= now ||
          !(await burnSignupLink(tx, identityHmac, link.secretHash, now))
        )
          return linkUnusable;
        await markSpentSignupLink(tx, identityHmac, link.secretHash, now);
      }
      if (!fresh) {
        if (!row || !prior) return blocked;
        const attempt = {
          identityHmac,
          intentId: row.intentId,
          userId,
          attempt: row.attempt,
          pin: prior,
          startedAt: row.attemptStartedAt,
        };
        const same = prior.orderKey === desired.orderKey;
        if (row.state === "pay_open" && row.sessionId)
          return { kind: same ? "inspect" : "expire", attempt, sessionId: row.sessionId };
        return row.state === "pay_opening" &&
          !row.sessionId &&
          same &&
          canReplayCreate(row.attemptStartedAt, now)
          ? { kind: "recover", attempt }
          : blocked;
      }

      const intentId = row?.intentId ?? randomUUID();
      const attempt = (row?.attempt ?? 0) + 1;
      const values = {
        intentId,
        email: null,
        state: "pay_opening" as const,
        attempt,
        attemptStartedAt: now,
        attemptOrder: desired.raw,
        sessionId: null,
        sessionExpiresAt: null,
        userId,
        expiresAt: new Date(now.getTime() + SIGNUP_CHECKOUT_TOKEN_TTL_MS),
        updatedAt: now,
      };
      if (row) await tx.update(intents).set(values).where(eq(intents.identityHmac, identityHmac));
      else await tx.insert(intents).values({ identityHmac, ...values, createdAt: now });
      await writeMirror?.(desired.id);
      return {
        kind: "create",
        attempt: { identityHmac, intentId, userId, attempt, pin: desired, startedAt: now },
      };
    }),
  );
}

/** What a guest's team click did moments ago, when the same click arrives again. */
export type RepeatedTeamClick =
  /** The order is reserved, and its page isn't recorded yet. */
  | { readonly state: "opening"; readonly orderKey: string }
  | { readonly state: "open"; readonly attempt: PaymentAttempt; readonly sessionId: string }
  /** The page is closed: it ran out, or the click was for other seats. */
  | { readonly state: "closed" }
  | { readonly state: "paid" };

/**
 * The same click again: a browser resends a POST whose answer got lost, and people
 * click twice. Null unless exactly this link was spent moments ago (justSpentSignupLink)
 * on a team order. Changes nothing.
 */
export async function repeatedTeamClick(
  db: Database,
  input: { linkToken: string; now: Date },
): Promise<RepeatedTeamClick | null> {
  return retryIdentityWrite(() =>
    db.transaction(async (tx) => {
      const link = await justSpentSignupLink(tx, input.linkToken, input.now);
      const row = link && (await lockIdentity(tx, link.identityHmac));
      if (!row || row.intentId !== link.intentId) return null;
      // Before the user id: delivery writes the new account's onto the row.
      if (row.state === "pay_fulfilled" || isHeldPayment(row.state)) return { state: "paid" };
      if (row.userId !== null) return null;
      // A refusal gave the attempt back, and that one never had a page.
      if (row.state === "pay_expired") return row.sessionId ? { state: "closed" } : null;
      if ((row.state !== "pay_opening" && row.state !== "pay_open") || !row.attemptOrder)
        return null;
      const pin = readPaymentPin(row.attemptOrder);
      if (row.state === "pay_opening" || !row.sessionId)
        return { state: "opening", orderKey: pin.orderKey };
      const { identityHmac, intentId } = link;
      const attempt = {
        identityHmac,
        intentId,
        userId: null,
        attempt: row.attempt,
        pin,
        startedAt: row.attemptStartedAt,
      };
      return { state: "open", attempt, sessionId: row.sessionId };
    }),
  );
}

// Pin once, after web preflight. Concurrent requests and lost replies must
// use byte-identical Stripe create parameters for this attempt's key.
export async function pinTeamExpiry(
  db: Database,
  attempt: PaymentAttempt,
  sessionId: string | undefined,
  now: () => Date = () => new Date(),
) {
  assertTeamWritesAllowed();
  return retryIdentityWrite(() =>
    db.transaction(async (tx) => {
      const row = await lockIdentity(tx, attempt.identityHmac);
      const current = now();
      if (
        !row ||
        row.intentId !== attempt.intentId ||
        row.attempt !== attempt.attempt ||
        row.userId !== attempt.userId ||
        row.attemptOrder !== attempt.pin.raw ||
        readPaymentPin(row.attemptOrder).order.quantity < 2 ||
        (sessionId === undefined
          ? row.state !== "pay_opening" ||
            row.sessionId !== null ||
            !canReplayCreate(row.attemptStartedAt, current)
          : row.state !== "pay_open" || row.sessionId !== sessionId)
      )
        return null;
      if (row.sessionExpiresAt) return Math.floor(row.sessionExpiresAt.getTime() / 1000);
      if (sessionId !== undefined) return null;
      const expiresAt = Math.floor(current.getTime() / 1000) + CHECKOUT_SESSION_SECONDS;
      await tx
        .update(intents)
        .set({ sessionExpiresAt: new Date(expiresAt * 1000), updatedAt: current })
        .where(eq(intents.identityHmac, attempt.identityHmac));
      return expiresAt;
    }),
  );
}

/**
 * Why a release did or did not happen:
 * - `released`: done;
 * - `pinned`: the attempt reached the pin, or a session, so it may have reached
 *   Stripe. The normal answer after a late refusal or on the resume path;
 * - `already-released`: another request on the same order released it first;
 * - `not-current`: the row is now another attempt, or no longer opening;
 * - `mirror-mismatch`: the personal organization no longer holds this
 *   attempt's mirror, so the buyer may stay blocked and needs a look.
 */
export type ReleaseResult =
  | "released"
  | "pinned"
  | "already-released"
  | "not-current"
  | "mirror-mismatch";

/**
 * Give back an attempt that a refusal stopped before it could reach Stripe.
 * `builderTeamCheckout` pins the session expiry before its only create, and the
 * builder accepts no team create without that expiry. So a `pay_opening` row
 * with neither a session nor a pinned expiry cannot have a Stripe session.
 * Anything else stays as it is: a pinned attempt may have reached Stripe.
 * A second tab is safe either way: if it pinned first, nothing is released;
 * if the release came first, `pinTeamExpiry` finds no `pay_opening` row.
 */
export async function releaseUnpinnedAttempt(
  db: Database,
  attempt: PaymentAttempt,
  now: () => Date = () => new Date(),
): Promise<ReleaseResult> {
  assertTeamWritesAllowed();
  const { identityHmac, userId } = attempt;
  return retryIdentityWrite(() =>
    db.transaction(async (tx) => {
      const row = await lockIdentity(tx, identityHmac);
      if (
        !row ||
        row.intentId !== attempt.intentId ||
        row.attempt !== attempt.attempt ||
        row.userId !== userId ||
        row.attemptOrder !== attempt.pin.raw
      )
        return "not-current";
      if (
        row.state === "pay_open" ||
        // Paid and held while this request was at Stripe.
        row.state === "paid_pending" ||
        (row.state === "pay_opening" && (row.sessionId !== null || row.sessionExpiresAt !== null))
      )
        return "pinned";
      // A release leaves no session and no pinned expiry; a recorded expiry keeps its session.
      if (row.state === "pay_expired" && row.sessionId === null && row.sessionExpiresAt === null)
        return "already-released";
      if (row.state !== "pay_opening") return "not-current";
      const writeMirror =
        userId === null ? null : await lockOrganization(tx, userId, attempt.pin.id);
      if (userId !== null && !writeMirror) return "mirror-mismatch";
      const current = now();
      await tx
        .update(intents)
        .set({
          email: null,
          state: "pay_expired",
          sessionId: null,
          expiresAt: current,
          updatedAt: current,
        })
        .where(eq(intents.identityHmac, identityHmac));
      await writeMirror?.(null);
      return "released";
    }),
  );
}

/** `finished`: a delivery of this session already gave access. `unmatched`:
 * the buyer's record names another session, or none. */
export type TeamOrderHold = "held" | "finished" | "unmatched";

/**
 * Record that a paid team order is held. The caller has read this session from
 * Stripe as complete and paid. Our record names a session only after a strict
 * readback of its order, so the session id is the whole match, under the same
 * lock as fulfilment. The order goes to `paid_pending`, which a later delivery
 * still finishes, and a signed-in buyer's organization keeps its reservation.
 */
export async function holdPaidTeamOrder(
  db: Database,
  input: { identityHmac: string; sessionId: string; now: Date },
): Promise<TeamOrderHold> {
  assertTeamWritesAllowed();
  const { identityHmac, sessionId, now } = input;
  return retryIdentityWrite(() =>
    db.transaction(async (tx) => {
      const row = await lockIdentity(tx, identityHmac);
      if (row?.sessionId !== sessionId) return "unmatched";
      if (row.state === "pay_fulfilled") return "finished";
      if (isHeldPayment(row.state)) return "held";
      if (row.state !== "pay_open") return "unmatched";
      await tx
        .update(intents)
        .set({ email: null, state: "paid_pending", sessionId, expiresAt: now, updatedAt: now })
        .where(eq(intents.identityHmac, identityHmac));
      return "held";
    }),
  );
}

type Evidence =
  | { kind: "review"; proof: PaymentResolution }
  | { kind: "readback"; session: PaymentObservation }
  | { kind: "fulfilled" | "parked"; sessionId: string };

/** Compare the entire binding under the same lock. Stale results never
 * overwrite a winner or authorize expiring it. Even a lost create reply
 * can reconcile directly from a verified complete/expired readback. */
export async function advancePaymentAttempt(
  db: Database,
  attempt: PaymentAttempt,
  evidence: Evidence,
  now: Date,
) {
  assertTeamWritesAllowed();
  const { identityHmac, userId } = attempt;
  return retryIdentityWrite(() =>
    db.transaction(async (tx) => {
      const row = await lockIdentity(tx, identityHmac);
      if (
        !row ||
        row.intentId !== attempt.intentId ||
        row.attempt !== attempt.attempt ||
        row.userId !== userId ||
        row.attemptOrder !== attempt.pin.raw
      )
        return null;
      const pin = readPaymentPin(row.attemptOrder);
      if (evidence.kind === "review") {
        const next = reviewedPaymentState(
          row,
          paymentKeys({ ...attempt, pin }).checkout,
          evidence.proof,
          now,
        );
        if (!next) return null;
        const writeMirror = userId === null ? null : await lockOrganization(tx, userId, pin.id);
        if (userId !== null && !writeMirror) return null;
        const { outcome, reviewer, reason } = evidence.proof;
        await tx.insert(paymentResolutions).values({
          id: randomUUID(),
          attemptId: pin.id,
          outcome,
          reviewer,
          reason,
          resolvedAt: now,
        });
        await tx
          .update(intents)
          .set({
            email: null,
            state: next,
            sessionId: row.sessionId,
            expiresAt: now,
            updatedAt: now,
          })
          .where(eq(intents.identityHmac, identityHmac));
        if (next === "pay_expired") await writeMirror?.(null);
        return next;
      }
      const sessionId =
        evidence.kind === "readback" ? evidence.session.sessionId : evidence.sessionId;
      if (!sessionId || (row.sessionId !== null && row.sessionId !== sessionId)) return null;
      const next =
        evidence.kind === "readback"
          ? observedState(pin, evidence.session)
          : evidence.kind === "fulfilled"
            ? "pay_fulfilled"
            : "pay_parked";
      if (!next) return null;
      if (row.state === next && row.sessionId === sessionId) return next;
      if (evidence.kind === "readback") {
        if (row.state !== "pay_opening" && row.state !== "pay_open") return null;
      } else if (row.state !== "paid_pending" || !row.sessionId) return null;
      const writeMirror = userId === null ? null : await lockOrganization(tx, userId, pin.id);
      if (userId !== null && !writeMirror) return null;
      await tx
        .update(intents)
        .set({
          // Recording a session must not invalidate a newer, unclicked link.
          email: next === "pay_open" ? row.email : null,
          state: next,
          sessionId,
          ...(evidence.kind === "readback" && evidence.session.expiresAt
            ? { sessionExpiresAt: new Date(evidence.session.expiresAt * 1000) }
            : {}),
          expiresAt: next === "pay_open" ? row.expiresAt : now,
          updatedAt: now,
        })
        .where(eq(intents.identityHmac, identityHmac));
      if (next === "pay_expired" || next === "pay_fulfilled") await writeMirror?.(null);
      return next;
    }),
  );
}
