import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { discountRequest } from "@egghead/discounts/catalog";
import { signupQuote, type SignupQuote } from "./signup-discount";
import { erasureSuppression } from "../db/erasure-suppression";
import {
  isHeldPayment,
  nativeSignupIntents,
  paymentResolutions,
} from "../db/native-signup-intents";
import { users, verificationTokens } from "../db/schema";
import type { getMembershipDatabase } from "../subscriptions/database";
import { lostCreateCutoffs, readPaymentPin } from "../subscriptions/team-attempt";
import {
  NATIVE_SIGNUP_PARKED_RETENTION_MS,
  NATIVE_SIGNUP_RETENTION_GRACE_MS,
  SIGNUP_CLICK_REPEAT_MS,
  signupCheckoutIdentifier,
} from "./native-signup-identifiers";

type Database = ReturnType<typeof getMembershipDatabase>;

/** A checkout link is good for one click within this window. */
export const SIGNUP_CHECKOUT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const OPEN_STATES = ["started", "opening", "session_open"] as const;
/** A guest's closed team attempt: its next individual link starts afresh. */
const OFFER_STATES = [...OPEN_STATES, "pay_expired"] as const;
const HMAC = /^[0-9a-f]{64}$/;
const LINK = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43,44})$/;

// A fresh 33-byte secret lets GET recognize a quote without trusting URL
// preferences or reading the store for legacy full-price links.
export function hasSignupQuote(token: string) {
  return LINK.exec(token)?.[2]?.length === 44;
}

/** Value-free: never carries an email, HMAC, token or driver cause. `errno`
 * is the MySQL error number alone (a number, no message), so a CI or
 * production failure says which error got through.
 */
export class NativeSignupStoreError extends Error {
  constructor(
    readonly code: "invalid_input" | "store_failed",
    readonly errno?: number,
  ) {
    super(`Native signup store: ${code}`);
    this.name = "NativeSignupStoreError";
  }
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** The opaque link value: the intent id and at least 256 random bits. Only the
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
  | { readonly kind: "parked" }
  /** Fulfilled, and its account still exists: issue nothing, and leave the
   * row (its intent id and paid session) for a redelivery to replay (M7). */
  | { readonly kind: "fulfilled" };

type SignupLinkInput = {
  readonly identityHmac: string;
  readonly emailNormalized: string;
  readonly now: Date;
  readonly quote?: SignupQuote;
};

/**
 * One writer transaction per start. Locks this identity's intent row,
 * refreshes or creates it, then replaces its single checkout token.
 * Reissuing invalidates an earlier unclicked link. No Stripe call, no email
 * and no retention here (sweepNativeSignupIntents runs on a schedule).
 *
 * Concurrent first starts for one identity all find no row, take gap locks
 * and then insert: InnoDB kills all but one with a deadlock, or a later insert
 * hits the primary key. The whole transaction runs again, and by then the row
 * usually exists, so the lock serialises them. Not always: a loser that
 * restarts before the winner's insert is visible can deadlock again. Three
 * immediate attempts let 6 contenders fail on a slow CI runner (PR 180), so
 * retries back off with jitter, and there are enough of them that a person
 * double-clicking "start" never sees an error.
 */
export async function issueSignupCheckoutLink(
  database: Database,
  input: SignupLinkInput,
  options: { readonly sleep?: (ms: number) => Promise<void>; readonly random?: () => number } = {},
): Promise<IssueCheckoutLink> {
  return retryIdentityWrite(() => issueOnce(database, input), options);
}

export async function retryIdentityWrite<T>(
  write: () => Promise<T>,
  options: { readonly sleep?: (ms: number) => Promise<void>; readonly random?: () => number } = {},
): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const attemptFrom = async (attempt: number): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      if (error instanceof NativeSignupStoreError) throw error;
      const errno = driverErrnoOf(error);
      if (attempt >= ISSUE_ATTEMPTS || errno === undefined || !RETRYABLE_ERRNOS.has(errno))
        throw new NativeSignupStoreError("store_failed", errno);
      await sleep(issueRetryDelayMs(attempt, random));
      return attemptFrom(attempt + 1);
    }
  };
  return attemptFrom(1);
}

/** Worst case: 7 waits adding at most 348 ms (4+9+19+39+79+99+99), on top of the transactions. */
export const ISSUE_ATTEMPTS = 8;
const RETRY_BASE_MS = 5;
const RETRY_CAP_MS = 100;
/**
 * Read from the driver error's errno only: ER_LOCK_DEADLOCK (1213) and
 * ER_DUP_ENTRY (1062, a racing insert on the key). Both fail fast, so the
 * backoff bounds the added wait. ER_LOCK_WAIT_TIMEOUT (1205) is deliberately
 * not here (Sol, PR 180 retry B1): it means the row lock was held for the whole
 * innodb_lock_wait_timeout (50 s by default), so retrying could hold a signup
 * for minutes. It fails at once, like anything else.
 */
export const RETRYABLE_ERRNOS: ReadonlySet<number> = new Set([1213, 1062]);

/** Full jitter on an exponential step: losers stop re-colliding in lockstep. */
export function issueRetryDelayMs(attempt: number, random: () => number) {
  const ceiling = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
  return Math.floor(random() * ceiling);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const driverErrno = z.object({ errno: z.number().int() });
function driverErrnoOf(error: unknown) {
  const parsed = driverErrno.safeParse(error);
  return parsed.success ? parsed.data.errno : undefined;
}

async function issueOnce(database: Database, input: SignupLinkInput): Promise<IssueCheckoutLink> {
  if (!HMAC.test(input.identityHmac) || !input.emailNormalized)
    throw new NativeSignupStoreError("invalid_input");
  const now = input.now;
  const expiresAt = new Date(now.getTime() + SIGNUP_CHECKOUT_TOKEN_TTL_MS);
  const secret = randomBytes(input.quote ? 33 : 32).toString("base64url");
  return database.transaction(async (tx) => {
    const [intent] = await tx
      .select({
        intentId: nativeSignupIntents.intentId,
        attemptOrder: nativeSignupIntents.attemptOrder,
        state: nativeSignupIntents.state,
        userId: nativeSignupIntents.userId,
      })
      .from(nativeSignupIntents)
      .where(eq(nativeSignupIntents.identityHmac, input.identityHmac))
      .for("update");
    if (intent?.state === "pay_fulfilled") return { kind: "fulfilled" } as const;
    if (intent && isHeldPayment(intent.state)) return { kind: "parked" } as const;
    // A stale guest route cannot attach an email or a token to a signed-in checkout.
    if (intent?.userId && (intent.state === "pay_opening" || intent.state === "pay_open"))
      return { kind: "fulfilled" } as const;
    // M7: a start's route read can predate a fulfilment that commits before
    // this lock. Re-check here: while the fulfilled intent's account exists,
    // the row keeps its intent id and paid session, so a redelivery of that
    // session still replays. Locks the user after the intent, as fulfilment does.
    if (intent?.state === "fulfilled" && intent.userId !== null) {
      const [account] = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, intent.userId))
        .limit(1)
        .for("update");
      if (account) return { kind: "fulfilled" } as const;
    }
    // The refund tool closed this guest's team attempt: its session, complete
    // in Stripe and refunded, is no longer this intent's. Read while the
    // attempt's pin is still here, since the offer below replaces it.
    const refundClosed =
      intent?.state === "pay_expired" &&
      intent.userId === null &&
      (await refundClosedAttempt(tx, intent));
    // A fulfilled intent whose account was later removed starts over.
    const intentId = intent && intent.state !== "fulfilled" ? intent.intentId : randomUUID();
    // A reissue replaces only the unclicked offer. Never rewrite a pinned
    // Stripe create, including one whose response was lost.
    let attemptOrder =
      intent && (intent.state === "opening" || intent.state === "session_open")
        ? intent.attemptOrder
        : null;
    if (input.quote || attemptOrder?.startsWith('{"quote":')) {
      const { order } = readSignupOrder(attemptOrder);
      attemptOrder = encodeSignupOrder(
        input.quote ? { quote: signupQuote.parse(input.quote), linkHash: sha256(secret) } : null,
        order,
      );
    }
    if (intent)
      await tx
        .update(nativeSignupIntents)
        .set(
          intent.state === "fulfilled"
            ? {
                // A new intent: the old one's session, attempt and account
                // belong to its own payment (Sol r3 data d2). The new intent
                // id means attempt 0 can't replay an old idempotency key.
                intentId,
                email: input.emailNormalized,
                state: "started",
                userId: null,
                attempt: 0,
                attemptStartedAt: null,
                attemptOrder,
                sessionId: null,
                sessionExpiresAt: null,
                expiresAt,
                updatedAt: now,
              }
            : {
                intentId,
                email: input.emailNormalized,
                state: intent.state,
                // A guest's closed team attempt takes the individual offer too.
                // refundClosedAttempt read that team pin above, for the last time.
                ...(OPEN_STATES.some((state) => state === intent.state) ||
                (intent.state === "pay_expired" && intent.userId === null)
                  ? { attemptOrder }
                  : {}),
                ...(refundClosed ? { sessionId: null, sessionExpiresAt: null } : {}),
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
        attemptOrder,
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
}

const affected = z.tuple([z.object({ affectedRows: z.number() }), z.unknown()]);

/**
 * Whether the refund tool (`pnpm signup:close-refunded`) closed this exact team
 * attempt. It keys its audit row by the attempt's payment pin, as an operator's
 * refund review does, and only after proving every payment was returned. A row
 * whose order isn't a pin, or an audit for any other attempt, never counts. Call
 * it under the identity lock that read `row`.
 */
export async function refundClosedAttempt(
  tx: Transaction,
  row: { readonly attemptOrder: string | null },
) {
  const attemptId = pinIdOf(row.attemptOrder);
  if (attemptId === null) return false;
  const [audit] = await tx
    .select({ id: paymentResolutions.id })
    .from(paymentResolutions)
    .where(
      and(
        eq(paymentResolutions.attemptId, attemptId),
        eq(paymentResolutions.outcome, "refunded_and_cancelled"),
      ),
    )
    .limit(1);
  return audit !== undefined;
}

function pinIdOf(attemptOrder: string | null) {
  if (attemptOrder === null) return null;
  try {
    return readPaymentPin(attemptOrder).id;
  } catch {
    // Older individual orders keep other terms here.
    return null;
  }
}

/** Call under the identity lock after checking the intent id. */
export async function burnSignupLink(
  tx: Transaction,
  identityHmac: string,
  secretHash: string,
  now: Date,
) {
  const burned = affected.parse(
    await tx
      .delete(verificationTokens)
      .where(
        and(
          eq(verificationTokens.identifier, signupCheckoutIdentifier(identityHmac)),
          eq(verificationTokens.token, secretHash),
          gt(verificationTokens.expires, now),
        ),
      ),
  );
  return burned[0].affectedRows === 1;
}

/** The token a spent link leaves behind. A link's own is 64 hex digits, so this can
 * never be spent as one. */
const usedLinkToken = (secretHash: string) => `used:${secretHash}`;

/** Leaves the mark of a link just spent, in the transaction that spent it, so the same
 * click arriving again within SIGNUP_CLICK_REPEAT_MS is recognized. */
export async function markSpentSignupLink(
  tx: Transaction,
  identityHmac: string,
  secretHash: string,
  now: Date,
) {
  await tx.insert(verificationTokens).values({
    identifier: signupCheckoutIdentifier(identityHmac),
    token: usedLinkToken(secretHash),
    expires: new Date(now.getTime() + SIGNUP_CLICK_REPEAT_MS),
    createdAt: now,
  });
}

/** Whose link this is, if it was spent less than SIGNUP_CLICK_REPEAT_MS ago and nothing
 * has replaced it since; otherwise null. */
export async function justSpentSignupLink(
  tx: Transaction,
  linkToken: string,
  now: Date,
): Promise<{ readonly identityHmac: string; readonly intentId: string } | null> {
  const link = parseSignupLinkToken(linkToken);
  if (!link) return null;
  const { intentId } = link;
  const intent = await lockSignupLinkIntent(tx, intentId);
  if (!intent) return null;
  const { identityHmac } = intent;
  const mark = await signupLinkExpiry(tx, identityHmac, usedLinkToken(link.secretHash), now);
  return mark ? { identityHmac, intentId } : null;
}

/** The parameters of one attempt's Stripe create. Pinned on the intent before
 * the create, so a replay under the same idempotency key sends the same
 * request and Stripe returns the original session.
 */
const checkoutOrder = z.strictObject({
  priceId: z.string().min(1).max(191),
  stripePriceId: z.string().min(1).max(255),
  country: z.string().max(64),
  discountKey: discountRequest.shape.key.optional(),
});
export type SignupCheckoutOrder = z.infer<typeof checkoutOrder>;
const pendingOffer = z.strictObject({
  quote: signupQuote,
  linkHash: z.string().regex(/^[a-f0-9]{64}$/),
  order: checkoutOrder.nullable(),
});

export function readSignupOrder(value: string | null) {
  if (value === null) return { order: null, quote: null, linkHash: null };
  const raw: unknown = JSON.parse(value);
  const pending = pendingOffer.safeParse(raw);
  if (pending.success) return pending.data;
  return { order: checkoutOrder.parse(raw), quote: null, linkHash: null };
}

/** Like readSignupOrder, but a closed team attempt's leftover pin (from a link
 * sent before issue stored the individual offer there) reads as no order. */
function readOfferOrder(value: string | null) {
  try {
    return readSignupOrder(value);
  } catch {
    return { order: null, quote: null, linkHash: null };
  }
}

function encodeSignupOrder(
  pending: { quote: SignupQuote; linkHash: string } | null,
  order: SignupCheckoutOrder | null,
) {
  const value = pending
    ? JSON.stringify({ quote: pending.quote, linkHash: pending.linkHash, order })
    : order
      ? JSON.stringify(order)
      : null;
  if (value && value.length > 512) throw new NativeSignupStoreError("invalid_input");
  return value;
}

/** Read only the public offer for this exact link. The POST still consumes
 * the verification token under lock and repeats the catalog check. */
export async function reviewSignupQuote(database: Database, token: string, now: Date) {
  const link = parseSignupLinkToken(token);
  if (!link || !hasSignupQuote(token)) return null;
  const [intent] = await database
    .select({ attemptOrder: nativeSignupIntents.attemptOrder })
    .from(nativeSignupIntents)
    .where(
      and(
        eq(nativeSignupIntents.intentId, link.intentId),
        inArray(nativeSignupIntents.state, [...OFFER_STATES]),
        or(ne(nativeSignupIntents.state, "pay_expired"), isNull(nativeSignupIntents.userId)),
        gt(nativeSignupIntents.expiresAt, now),
      ),
    )
    .limit(1);
  if (!intent) return null;
  const pending = readOfferOrder(intent.attemptOrder);
  return pending.linkHash === link.secretHash ? pending.quote : null;
}

/**
 * A discounted link whose offer was never stored: it was issued while the
 * guest's team attempt held the row (`pay_open`, or `pay_expired` with that
 * attempt's pin still there), so the row has the team pin, not this link's
 * quote. The link is still unspent. Read only, for the page's GET: no lock and
 * no write, since mail scanners open these links.
 */
export async function quotedLinkLostOffer(database: Database, token: string, now: Date) {
  const link = parseSignupLinkToken(token);
  if (!link || !hasSignupQuote(token)) return false;
  const [intent] = await database
    .select({
      identityHmac: nativeSignupIntents.identityHmac,
      state: nativeSignupIntents.state,
      userId: nativeSignupIntents.userId,
      attemptOrder: nativeSignupIntents.attemptOrder,
    })
    .from(nativeSignupIntents)
    .where(eq(nativeSignupIntents.intentId, link.intentId))
    .limit(1);
  if (!intent || !lostOffer(intent, link.secretHash)) return false;
  // The same reviewed read as signupLinkExpiry.
  const [live] = await database
    .select({ token: verificationTokens.token, expires: verificationTokens.expires })
    .from(verificationTokens)
    .where(
      and(
        eq(verificationTokens.identifier, signupCheckoutIdentifier(intent.identityHmac)),
        eq(verificationTokens.token, link.secretHash),
        gt(verificationTokens.expires, now),
      ),
    )
    .limit(1);
  return live !== undefined;
}

function lostOffer(
  intent: {
    readonly state: string;
    readonly userId: string | null;
    readonly attemptOrder: string | null;
  },
  secretHash: string,
) {
  return (
    intent.userId === null &&
    (intent.state === "pay_open" || intent.state === "pay_expired") &&
    readOfferOrder(intent.attemptOrder).linkHash !== secretHash
  );
}

/**
 * After the settle closed this guest's team attempt, spend the discounted link
 * that lost its offer, so exactly one click sends the buyer a new one. Under
 * the intent lock: the row must be a guest's `pay_expired` without this link's
 * offer, with its email, and the link still unspent. Returns the address for
 * the new link, or null when another click took it first or anything moved.
 */
export async function takeLinkForReissue(
  database: Database,
  input: { readonly linkToken: unknown; readonly now: Date },
) {
  const parsed = parseSignupLinkToken(input.linkToken);
  if (!parsed) return null;
  return retryIdentityWrite(() =>
    database.transaction(async (tx) => {
      const intent = await lockSignupLinkIntent(tx, parsed.intentId);
      if (!intent?.email || intent.state !== "pay_expired" || !lostOffer(intent, parsed.secretHash))
        return null;
      if (!(await burnSignupLink(tx, intent.identityHmac, parsed.secretHash, input.now)))
        return null;
      return intent.email;
    }),
  );
}

/** What a click may do with Stripe, decided under the intent row lock. At most
 * one attempt is ever opening, so at most one payable session per identity.
 */
export type SignupCheckoutStep =
  /** This click owns a new attempt (state `opening`): pin its order, then create. */
  | { readonly kind: "open" }
  /** An earlier click recorded this unexpired session: check it, open nothing. */
  | { readonly kind: "reuse"; readonly sessionId: string }
  /** An earlier click owns the current attempt and recorded no session. With
   * a pinned order, replay that attempt's create under its own idempotency
   * key. With none, nothing was ever created under it (the pin comes first),
   * so a new attempt may begin at once. `deadline` is the expiry reserved for
   * the create, in unix seconds. Without one nothing was sent, except by a
   * full-price attempt from before those reserved theirs.
   */
  | {
      readonly kind: "recover";
      readonly order: SignupCheckoutOrder | null;
      readonly deadline?: number;
    };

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
  readonly quote?: SignupQuote;
};

async function lockSignupLinkIntent(tx: Transaction, intentId: string) {
  const [intent] = await tx
    .select({
      identityHmac: nativeSignupIntents.identityHmac,
      email: nativeSignupIntents.email,
      state: nativeSignupIntents.state,
      attempt: nativeSignupIntents.attempt,
      sessionId: nativeSignupIntents.sessionId,
      sessionExpiresAt: nativeSignupIntents.sessionExpiresAt,
      expiresAt: nativeSignupIntents.expiresAt,
      attemptOrder: nativeSignupIntents.attemptOrder,
      userId: nativeSignupIntents.userId,
    })
    .from(nativeSignupIntents)
    .where(eq(nativeSignupIntents.intentId, intentId))
    .for("update");
  return intent;
}

/** The team attempt a guest link may settle: this intent, attempt and session. */
export type GuestTeamAttempt = {
  readonly identityHmac: string;
  readonly intentId: string;
  readonly attempt: number;
  readonly sessionId: string;
  /** Null once recording the team expiry has cleared it. */
  readonly email: string | null;
};

/**
 * The guest team attempt behind a valid, unused individual link, read under
 * the intent lock without spending the link. Only the link's holder may close
 * that team checkout or reopen its offer: the address typed into a form proves
 * nothing.
 * - `none`: an invalid link (the claim then refuses it), or nothing to settle;
 * - `opening`: a team create may still reach Stripe;
 * - `held`: a team payment arrived and awaits fulfilment or review;
 * - `open`: a team session to close;
 * - `expired`: a closed team session still on record. Recording that expiry
 *   clears the email and ends the row, so this needs only the link itself: the
 *   expiry webhook can get there before the holder's retry. Its plan must be
 *   proven ended before any claim.
 */
export async function guestTeamAttemptForLink(
  database: Database,
  input: { readonly linkToken: unknown; readonly now: Date },
): Promise<
  | { readonly kind: "none" }
  | { readonly kind: "opening" }
  | { readonly kind: "held" }
  | ({ readonly kind: "open" | "expired" } & GuestTeamAttempt)
> {
  const parsed = parseSignupLinkToken(input.linkToken);
  if (!parsed) return { kind: "none" };
  return database.transaction(async (tx) => {
    const intent = await lockSignupLinkIntent(tx, parsed.intentId);
    if (!intent || intent.userId !== null) return { kind: "none" } as const;
    if (!(await signupLinkExpiry(tx, intent.identityHmac, parsed.secretHash, input.now)))
      return { kind: "none" } as const;
    const attempt = (kind: "open" | "expired", sessionId: string) =>
      ({
        kind,
        identityHmac: intent.identityHmac,
        intentId: parsed.intentId,
        attempt: intent.attempt,
        sessionId,
        email: intent.email,
      }) as const;
    if (intent.state === "pay_expired" && intent.sessionId)
      return attempt("expired", intent.sessionId);
    if (!intent.email || intent.expiresAt <= input.now) return { kind: "none" } as const;
    if (intent.state === "pay_opening") return { kind: "opening" } as const;
    if (isHeldPayment(intent.state)) return { kind: "held" } as const;
    if (intent.state === "pay_open" && intent.sessionId) return attempt("open", intent.sessionId);
    return { kind: "none" } as const;
  });
}

/** When this identity's link, by its secret's hash, stops working; null if it
 * is spent, replaced or expired. Whoever acts on it reads it under the intent lock. */
async function signupLinkExpiry(
  tx: Pick<Transaction, "select">,
  identityHmac: string,
  secretHash: string,
  now: Date,
) {
  const [link] = await tx
    .select({ token: verificationTokens.token, expires: verificationTokens.expires })
    .from(verificationTokens)
    .where(
      and(
        eq(verificationTokens.identifier, signupCheckoutIdentifier(identityHmac)),
        eq(verificationTokens.token, secretHash),
        gt(verificationTokens.expires, now),
      ),
    )
    .limit(1);
  return link?.expires ?? null;
}

/**
 * Recording a team expiry clears the row's email and ends it, so a stale team
 * link can't be reused. Once the link holder's team session is closed and
 * settled, give back the offer they hold: the same intent and attempt, still a
 * guest's `pay_expired`. All in one transaction, under the intent lock:
 * - this link must still be the identity's unspent link, so a newer link (which
 *   replaced it) is never touched;
 * - an unlifted erasure suppression stops it, so an address erased during the
 *   close never comes back;
 * - the row lives as long as the link does, never less than it already has.
 * The email written is the row's own when it still has one. False if anything
 * moved on, and the claim then decides.
 */
export async function reopenGuestOffer(
  database: Database,
  input: {
    readonly linkToken: unknown;
    readonly identityHmac: string;
    readonly intentId: string;
    readonly attempt: number;
    readonly email: string;
    readonly now: Date;
  },
) {
  const parsed = parseSignupLinkToken(input.linkToken);
  if (!parsed || parsed.intentId !== input.intentId) return false;
  return database.transaction(async (tx) => {
    const intent = await lockSignupLinkIntent(tx, input.intentId);
    if (
      !intent ||
      intent.identityHmac !== input.identityHmac ||
      intent.attempt !== input.attempt ||
      intent.state !== "pay_expired" ||
      intent.userId !== null
    )
      return false;
    const linkExpires = await signupLinkExpiry(
      tx,
      intent.identityHmac,
      parsed.secretHash,
      input.now,
    );
    if (!linkExpires) return false;
    const [erased] = await unliftedSuppression(tx, [intent.identityHmac]).limit(1);
    if (erased) return false;
    await tx
      .update(nativeSignupIntents)
      .set({
        email: intent.email ?? input.email,
        expiresAt: intent.expiresAt > linkExpires ? intent.expiresAt : linkExpires,
        updatedAt: input.now,
      })
      .where(eq(nativeSignupIntents.identityHmac, intent.identityHmac));
    return true;
  });
}

// Only locates the buyer lock. reservePaymentAttempt rechecks this address
// and consumes the secret under that lock before authorizing a provider call.
export async function teamSignupInbox(db: Database, token: string, now: Date) {
  const link = parseSignupLinkToken(token);
  if (!link) return null;
  return db.transaction(async (tx) => {
    const intent = await lockSignupLinkIntent(tx, link.intentId);
    return intent && intent.expiresAt > now ? intent.email : null;
  });
}

/**
 * Consume a continue-to-checkout link once, under the identity's intent row
 * lock. Null for an unknown, used, expired or forged link and for an intent
 * that is no longer open (fulfilled, parked, emailless). Then, in the same
 * transaction:
 * - a recorded session is reused (no new attempt), whatever its recorded
 *   expiry: the click asks Stripe, so a session paid just before it expired
 *   is already paid, never a second checkout (Sol r4 pay p3);
 * - an attempt already `opening` is recovered (no new attempt);
 * - otherwise the intent moves to `opening` with attempt + 1, which keys
 *   Stripe idempotency, and this click alone may create a session.
 * It also leaves a mark under the same identifier, so for SIGNUP_CLICK_REPEAT_MS the
 * same click arriving again is recognized (repeatedSignupClick). A newer link, an
 * erasure or the retention run removes the mark like the link.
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
      const intent = await lockSignupLinkIntent(tx, parsed.intentId);
      if (
        !intent?.email ||
        !OFFER_STATES.some((state) => state === intent.state) ||
        (intent.state === "pay_expired" && intent.userId !== null) ||
        intent.expiresAt.getTime() <= now.getTime()
      )
        return null;
      const { quote, linkHash, order } =
        intent.state === "pay_expired"
          ? readOfferOrder(intent.attemptOrder)
          : readSignupOrder(intent.attemptOrder);
      if (
        quote
          ? linkHash !== parsed.secretHash
          : typeof input.linkToken === "string" && hasSignupQuote(input.linkToken)
      )
        return null;
      if (!(await burnSignupLink(tx, intent.identityHmac, parsed.secretHash, now))) return null;
      await markSpentSignupLink(tx, intent.identityHmac, parsed.secretHash, now);
      if (quote && intent.state !== "started" && intent.state !== "pay_expired")
        await tx
          .update(nativeSignupIntents)
          .set({ attemptOrder: order ? JSON.stringify(order) : null, updatedAt: now })
          .where(eq(nativeSignupIntents.identityHmac, intent.identityHmac));
      const base = {
        ...(quote ? { quote } : {}),
        identityHmac: intent.identityHmac,
        intentId: parsed.intentId,
        emailNormalized: intent.email,
        expiresAt: intent.expiresAt,
      };
      if (intent.state === "session_open" && intent.sessionId !== null)
        return {
          ...base,
          attempt: intent.attempt,
          step: { kind: "reuse", sessionId: intent.sessionId },
        } as const;
      if (intent.state === "opening")
        return {
          ...base,
          attempt: intent.attempt,
          step: {
            kind: "recover",
            order,
            ...(order && intent.sessionExpiresAt
              ? { deadline: Math.floor(intent.sessionExpiresAt.getTime() / 1000) }
              : {}),
          },
        } as const;
      // From `started`, or a guest's closed team attempt: the next attempt
      // number keys new Stripe calls, and the team session is no longer this
      // intent's.
      const attempt = intent.attempt + 1;
      await tx
        .update(nativeSignupIntents)
        .set({
          state: "opening",
          attempt,
          attemptStartedAt: now,
          attemptOrder: null,
          sessionId: null,
          sessionExpiresAt: null,
          updatedAt: now,
        })
        .where(eq(nativeSignupIntents.identityHmac, intent.identityHmac));
      return { ...base, attempt, step: { kind: "open" } } as const;
    });
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

/** Where the checkout of a link that was just spent stands. */
export type RepeatedSignupClick =
  /** Its click hasn't recorded a session yet. */
  | { readonly state: "opening"; readonly emailNormalized: string | null }
  | {
      readonly state: "open";
      readonly emailNormalized: string | null;
      readonly intentId: string;
      readonly sessionId: string;
      /** When the link was spent. */
      readonly clickedAt: Date;
    }
  | { readonly state: "paid" };

/**
 * The same click again: a browser resends a POST whose answer got lost, and people
 * click twice. Null unless exactly this link was spent less than
 * SIGNUP_CLICK_REPEAT_MS ago and nothing has replaced it since. Changes nothing, and
 * takes no lock: the first click committed the spent link before this click's own
 * claim could fail, and a state that moves between the two reads is looked at again.
 */
export async function repeatedSignupClick(
  database: Database,
  input: { readonly linkToken: unknown; readonly now: Date },
): Promise<RepeatedSignupClick | null> {
  const parsed = parseSignupLinkToken(input.linkToken);
  if (!parsed) return null;
  try {
    const [intent] = await database
      .select({
        identityHmac: nativeSignupIntents.identityHmac,
        email: nativeSignupIntents.email,
        state: nativeSignupIntents.state,
        sessionId: nativeSignupIntents.sessionId,
      })
      .from(nativeSignupIntents)
      .where(eq(nativeSignupIntents.intentId, parsed.intentId))
      .limit(1);
    if (!intent) return null;
    const used = usedLinkToken(parsed.secretHash);
    const until = await signupLinkExpiry(database, intent.identityHmac, used, input.now);
    if (!until) return null;
    if (intent.state === "fulfilled" || isHeldPayment(intent.state)) return { state: "paid" };
    if (intent.state === "opening") return { state: "opening", emailNormalized: intent.email };
    if (intent.state === "session_open" && intent.sessionId !== null)
      return {
        state: "open",
        emailNormalized: intent.email,
        intentId: parsed.intentId,
        sessionId: intent.sessionId,
        clickedAt: new Date(until.getTime() - SIGNUP_CLICK_REPEAT_MS),
      };
    return null;
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

// A new email can arrive between a claim and either write. Read the current
// link under the same lock as issuance, never from the earlier claim.
async function lockSignupAttempt(
  tx: Transaction,
  claimed: Pick<ClaimedSignupCheckout, "identityHmac" | "intentId" | "attempt">,
) {
  const intent = await lockSignupLinkIntent(tx, claimed.intentId);
  if (
    !intent ||
    intent.identityHmac !== claimed.identityHmac ||
    intent.attempt !== claimed.attempt ||
    (intent.state !== "opening" && intent.state !== "session_open")
  )
    return null;
  const { quote, linkHash, order } = readSignupOrder(intent.attemptOrder);
  return { intent, pending: quote ? { quote, linkHash } : null, order };
}

/**
 * Replace the current attempt: move the intent to `opening` with attempt + 1
 * and no pinned order, only if it is still on the claimed attempt and still
 * open. Null when another click got there first. Used for an attempt that
 * never pinned an order, and after a session expired or was closed for
 * another plan.
 */
export async function beginSignupCheckoutAttempt(
  database: Database,
  input: {
    readonly claimed: ClaimedSignupCheckout;
    readonly now: Date;
    /** Sol r3 pay p1: a recovery that saw no order begins only while the
     * attempt is still `opening` with no order, so a claimant that pinned
     * (and maybe recorded) since keeps its session. A pinned attempt can be
     * taken unsent only before it reserves an expiry.
     */
    readonly condition?: "unpinned" | "unsent" | undefined;
  },
): Promise<ClaimedSignupCheckout | null> {
  const { claimed } = input;
  try {
    return await database.transaction(async (tx) => {
      const current = await lockSignupAttempt(tx, claimed);
      if (!current) return null;
      const { intent, pending, order } = current;
      if (input.condition && intent.state !== "opening") return null;
      if (input.condition === "unpinned" && order) return null;
      if (input.condition === "unsent" && intent.sessionExpiresAt) return null;
      const attempt = claimed.attempt + 1;
      await tx
        .update(nativeSignupIntents)
        .set({
          state: "opening",
          attempt,
          attemptStartedAt: input.now,
          attemptOrder: encodeSignupOrder(pending, null),
          sessionId: null,
          sessionExpiresAt: null,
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
      return { ...claimed, attempt, step: { kind: "open" } } as const;
    });
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

/**
 * Pin this attempt's order before its create (Sol r2 pay p2): a compare-and-set
 * on the attempt, state `opening` and no order yet. False when the attempt was
 * replaced or already pinned; the click then creates nothing.
 */
export async function pinSignupCheckoutOrder(
  database: Database,
  input: {
    readonly claimed: ClaimedSignupCheckout;
    readonly order: SignupCheckoutOrder;
    readonly now: Date;
  },
) {
  const { claimed } = input;
  try {
    return await database.transaction(async (tx) => {
      const current = await lockSignupAttempt(tx, claimed);
      if (!current || current.intent.state !== "opening" || current.order) return false;
      await tx
        .update(nativeSignupIntents)
        .set({
          attemptOrder: encodeSignupOrder(current.pending, checkoutOrder.parse(input.order)),
          updatedAt: input.now,
        })
        .where(eq(nativeSignupIntents.identityHmac, claimed.identityHmac));
      return true;
    });
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

/** Fence a create against a replacement. Until this write wins,
 * a replacement can take the unsent attempt. After it wins, even a lost
 * response is bounded by the very same expires_at sent to Stripe.
 */
export async function reserveSignupSessionExpiry(
  database: Database,
  owner: ClaimedSignupCheckout,
  deadline: number,
) {
  try {
    const result = affected.parse(
      await database
        .update(nativeSignupIntents)
        .set({ sessionExpiresAt: new Date(deadline * 1000), updatedAt: new Date() })
        .where(
          and(
            eq(nativeSignupIntents.identityHmac, owner.identityHmac),
            eq(nativeSignupIntents.intentId, owner.intentId),
            eq(nativeSignupIntents.attempt, owner.attempt),
            eq(nativeSignupIntents.state, "opening"),
            isNull(nativeSignupIntents.sessionExpiresAt),
          ),
        ),
    );
    return result[0].affectedRows === 1;
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

/** The intent's current attempt and recorded session, read after a lost
 * compare-and-set. Null once the intent is gone or no longer this intent.
 */
export async function currentSignupCheckout(
  database: Database,
  claimed: ClaimedSignupCheckout,
): Promise<{ readonly attempt: number; readonly sessionId: string | null } | null> {
  try {
    const [row] = await database
      .select({ attempt: nativeSignupIntents.attempt, sessionId: nativeSignupIntents.sessionId })
      .from(nativeSignupIntents)
      .where(
        and(
          eq(nativeSignupIntents.identityHmac, claimed.identityHmac),
          eq(nativeSignupIntents.intentId, claimed.intentId),
          eq(nativeSignupIntents.state, "session_open"),
        ),
      );
    return row ?? null;
  } catch {
    throw new NativeSignupStoreError("store_failed");
  }
}

/** Record the session this attempt created, by compare-and-set on the attempt
 * and state `opening` (Sol r2 pay p1). False when another click recorded first
 * or replaced the attempt. Keeps the intent (and its email) at least as long
 * as the session, and never shortens it.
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
    const result = affected.parse(
      await database
        .update(nativeSignupIntents)
        .set({
          sessionId: input.sessionId,
          sessionExpiresAt: input.sessionExpiresAt,
          // PR 172 H6: the row's own expiry, not the claim's copy, since a
          // start may have refreshed it since the claim; retention nulls the
          // email at expiresAt.
          expiresAt: sql`GREATEST(${nativeSignupIntents.expiresAt}, ${sql.param(input.sessionExpiresAt, nativeSignupIntents.expiresAt)})`,
          state: "session_open",
          updatedAt: input.now,
        })
        .where(
          and(
            eq(nativeSignupIntents.identityHmac, claimed.identityHmac),
            eq(nativeSignupIntents.intentId, claimed.intentId),
            eq(nativeSignupIntents.attempt, claimed.attempt),
            eq(nativeSignupIntents.state, "opening"),
          ),
        ),
    );
    return result[0].affectedRows === 1;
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
/** Legacy states age out. Only resolved payments may be deleted. Parked intents expire too: parking sets expiresAt to
 * the park time plus NATIVE_SIGNUP_PARKED_RETENTION_MS. Fulfilled intents go
 * seven days after their expiry, well past Stripe's three-day redelivery
 * window; their email is already null (Sol r3 data d1).
 */
const RETAINED_STATES = [
  ...OPEN_STATES,
  "parked",
  "fulfilled",
  "pay_expired",
  "pay_fulfilled",
] as const;
const EMAIL_STATES = [
  ...RETAINED_STATES,
  "pay_opening",
  "pay_open",
  "paid_pending",
  "pay_parked",
] as const;

/** Unlifted suppression rows for these identities: a subquery, so a write
 * re-checks the erasure at the moment it runs.
 */
const unliftedSuppression = (tx: Transaction, identities: readonly string[]) =>
  tx
    .select({ hmac: erasureSuppression.hmac })
    .from(erasureSuppression)
    .where(
      and(inArray(erasureSuppression.hmac, [...identities]), isNull(erasureSuppression.liftedAt)),
    );

const ids = (rows: readonly { identityHmac: string }[]) => rows.map((row) => row.identityHmac);

const expiredBy = (
  at: Date,
  states: typeof EMAIL_STATES | typeof RETAINED_STATES = RETAINED_STATES,
) => and(inArray(nativeSignupIntents.state, [...states]), lt(nativeSignupIntents.expiresAt, at));

/** One batch, in its own short transaction:
 * - an intent (open or parked) loses its email at expiry; a fulfilled one
 *   has none left;
 * - legacy intents and resolved payments are deleted NATIVE_SIGNUP_RETENTION_GRACE_MS after expiry;
 * - any intent whose identity now has an unlifted suppression row is deleted
 *   at once, whatever its state. The CB erasure pass only reaches subjects with
 *   a CB user, so this closes the guest-who-never-paid gap.
 *
 * Candidates are read without locks, then locked by primary key FOR UPDATE
 * with every condition re-checked, and each write re-checks them again
 * (Sol r2 d1). A start that refreshed an intent after the candidate read is
 * no longer expired, so neither it nor its fresh token is touched; one that
 * arrives after the lock waits on the intent row until this commits. Locking
 * by primary key takes no gap locks, so the sweep cannot deadlock a
 * fulfilment moving its own row. A removed intent takes its checkout token
 * with it. Returns whether any candidate list came back full.
 */
async function retainBatch(tx: Transaction, now: Date, afterCandidates: () => Promise<void>) {
  const cutoff = new Date(now.getTime() - NATIVE_SIGNUP_RETENTION_GRACE_MS);
  const dead = ids(
    await tx
      .select({ identityHmac: nativeSignupIntents.identityHmac })
      .from(nativeSignupIntents)
      .where(expiredBy(cutoff))
      .limit(RETENTION_BATCH),
  );
  const erased = ids(
    await tx
      .select({ identityHmac: nativeSignupIntents.identityHmac })
      .from(nativeSignupIntents)
      .innerJoin(
        erasureSuppression,
        and(
          eq(erasureSuppression.hmac, nativeSignupIntents.identityHmac),
          isNull(erasureSuppression.liftedAt),
        ),
      )
      .limit(RETENTION_BATCH),
  );
  const unmailed = ids(
    await tx
      .select({ identityHmac: nativeSignupIntents.identityHmac })
      .from(nativeSignupIntents)
      .where(and(expiredBy(now, EMAIL_STATES), isNotNull(nativeSignupIntents.email)))
      .limit(RETENTION_BATCH),
  );
  await afterCandidates();

  if (dead.length) {
    const locked = ids(
      await tx
        .select({ identityHmac: nativeSignupIntents.identityHmac })
        .from(nativeSignupIntents)
        .where(and(inArray(nativeSignupIntents.identityHmac, dead), expiredBy(cutoff)))
        .for("update"),
    );
    if (locked.length) {
      await tx
        .delete(verificationTokens)
        .where(inArray(verificationTokens.identifier, locked.map(signupCheckoutIdentifier)));
      await tx
        .delete(nativeSignupIntents)
        .where(and(inArray(nativeSignupIntents.identityHmac, locked), expiredBy(cutoff)));
    }
  }
  if (erased.length) {
    const locked = ids(
      await tx
        .select({ identityHmac: nativeSignupIntents.identityHmac })
        .from(nativeSignupIntents)
        .where(
          and(
            inArray(nativeSignupIntents.identityHmac, erased),
            inArray(nativeSignupIntents.identityHmac, unliftedSuppression(tx, erased)),
          ),
        )
        .for("update"),
    );
    if (locked.length) {
      await tx
        .delete(verificationTokens)
        .where(inArray(verificationTokens.identifier, locked.map(signupCheckoutIdentifier)));
      await tx
        .delete(nativeSignupIntents)
        .where(
          and(
            inArray(nativeSignupIntents.identityHmac, locked),
            inArray(nativeSignupIntents.identityHmac, unliftedSuppression(tx, locked)),
          ),
        );
    }
  }
  if (unmailed.length) {
    const locked = ids(
      await tx
        .select({ identityHmac: nativeSignupIntents.identityHmac })
        .from(nativeSignupIntents)
        .where(
          and(
            inArray(nativeSignupIntents.identityHmac, unmailed),
            expiredBy(now, EMAIL_STATES),
            isNotNull(nativeSignupIntents.email),
          ),
        )
        .for("update"),
    );
    if (locked.length)
      await tx
        .update(nativeSignupIntents)
        .set({ email: null, updatedAt: now })
        .where(
          and(
            inArray(nativeSignupIntents.identityHmac, locked),
            expiredBy(now, EMAIL_STATES),
            isNotNull(nativeSignupIntents.email),
          ),
        )
        .limit(RETENTION_BATCH);
  }
  return [dead, erased, unmailed].some((list) => list.length === RETENTION_BATCH);
}

export type NativeSignupSweep = {
  readonly batches: number;
  /** False only when the run hit RETENTION_MAX_BATCHES with work left. */
  readonly complete: boolean;
};

/**
 * Reviewed retention, run by the scheduled native-signup-retention function,
 * never inside a buyer's start or fulfilment. Loops batch by batch, each in
 * its own transaction, until no candidate list comes back full, so no backlog
 * waits for traffic.
 */
export async function sweepNativeSignupIntents(
  database: Database,
  now: Date,
  /** Test seam: runs between the candidate reads and the locks. */
  afterCandidates: () => Promise<void> = async () => undefined,
): Promise<NativeSignupSweep> {
  const run = async (batches: number): Promise<NativeSignupSweep> => {
    const more = await database.transaction((tx) => retainBatch(tx, now, afterCandidates));
    const done = batches + 1;
    if (!more) return { batches: done, complete: true };
    if (done >= RETENTION_MAX_BATCHES) return { batches: done, complete: false };
    return run(done);
  };
  return run(0);
}

/** Rows read, and Stripe calls in flight, at once. */
export const RELEASE_PAGE = 10;
/** A run stops here and alerts. Rows it cannot settle are read first again the
 * next day, so enough of them would hide the rest. Held paid rows are not
 * among those: they are read last.
 */
export const RELEASE_MAX_ROWS = 500;
/** A session just past its expiry can still read open, or be paid with its
 * delivery on the way. Neither is worth an alert yet.
 */
export const RELEASE_SETTLE_MS = 5 * 60 * 1000;

/** Stripe's status for one session. `missing`: Stripe has no such session.
 * Null: another session, or the other mode.
 */
export type RecordedSessionStatus = "open" | "complete" | "expired" | "missing" | null;

/** A session looked up by its intent. `paid` can be any attempt's. */
export type FoundSignupSession = {
  readonly id: string;
  readonly paid: boolean;
  /** Every paid session, when there is more than one: the buyer was charged twice. */
  readonly paidTwice?: readonly string[];
};

/** What the release reads from Stripe. */
export type SignupSessionReader = {
  readonly status: (sessionId: string) => Promise<RecordedSessionStatus>;
  /** A paid session of any attempt, else the one this attempt's create made, or
   * null if none landed.
   */
  readonly find: (
    attempt: Pick<ClaimedSignupCheckout, "emailNormalized" | "intentId" | "attempt">,
    order: SignupCheckoutOrder,
  ) => Promise<FoundSignupSession | null>;
};

/** How many intents ended each way. Only `released` ones left their state. */
export type SignupSessionRelease = {
  readonly released: number;
  /** A click or a delivery changed the intent since its session was read. */
  readonly moved: number;
  /** Paid at Stripe, never delivered here. Kept for Support (holdPaidSignup). */
  readonly paid: number;
  /** Still payable past the expiry we reserved. */
  readonly open: number;
  readonly mismatched: number;
  readonly missing: number;
  /** Stripe could not be read. */
  readonly unread: number;
  /** Never recorded, and retention already cleared the address the lookup needs. */
  readonly unchecked: number;
  /** A write failed. */
  readonly failed: number;
  /** The run stopped at RELEASE_MAX_ROWS, so there may be more. */
  readonly capped: boolean;
};
type ReleaseOutcome = Exclude<keyof SignupSessionRelease, "capped">;

/** An attempt past its session expiry, recorded (`session_open`) or not. */
type LapsedAttempt = Pick<
  typeof nativeSignupIntents.$inferSelect,
  "identityHmac" | "intentId" | "attempt" | "state" | "sessionId" | "sessionExpiresAt"
>;

/** `expired` also covers an attempt with no session: its create, if one was
 * ever sent, carried an expiry now past, so none can still land.
 */
async function lapsedStatus(
  row: LapsedAttempt & { readonly email: string | null; readonly attemptOrder: string | null },
  stripe: SignupSessionReader,
): Promise<RecordedSessionStatus | "unchecked"> {
  if (row.state === "session_open") return row.sessionId ? stripe.status(row.sessionId) : null;
  // Nothing is sent before the order is pinned. An order this release cannot
  // read throws, so the row counts as unread and is never released.
  const { order } = readSignupOrder(row.attemptOrder);
  if (!order) return "expired";
  if (!row.email) return "unchecked";
  const found = await stripe.find({ ...row, emailNormalized: row.email }, order);
  if (!found) return "expired";
  return found.paid ? "complete" : stripe.status(found.id);
}

/**
 * Abandoned checkouts, run by the scheduled native-signup-retention function.
 * An intent past its reserved session expiry goes back to `started`, the state
 * a new link opens from, but only when Stripe shows nothing payable or paid.
 * That covers an `opening` attempt too: its session can be paid without ever
 * being recorded here. A paid one is left for its delivery, however late, and
 * counted. One intent's failure never stops the rest. Rows go in the order
 * retention would delete them, so a paid one is held before it can go, and one
 * already held waits behind every row that is not. `identityHmac` is the
 * primary key, so the pair pages without skipping a row.
 */
export async function releaseExpiredSignupSessions(
  database: Database,
  now: Date,
  stripe: SignupSessionReader,
): Promise<SignupSessionRelease> {
  const settled = new Date(now.getTime() - RELEASE_SETTLE_MS);
  const outcomes: ReleaseOutcome[] = [];
  const settle = async (row: Parameters<typeof lapsedStatus>[0]): Promise<ReleaseOutcome> => {
    const status = await lapsedStatus(row, stripe).catch(() => "unread" as const);
    if (status === null) return "mismatched";
    if (status === "complete") {
      await holdPaidSignup(database, row, now).catch(() => outcomes.push("failed"));
      return "paid";
    }
    if (status !== "expired") return status;
    return releaseSignupAttempt(database, row, now).then(
      (released) => (released ? "released" : "moved"),
      () => "failed",
    );
  };
  const seen = new Set<string>();
  /** True when the run stopped at its cap. */
  const page = async (after: { at: Date; id: string }): Promise<boolean> => {
    const rows = await database
      .select({
        identityHmac: nativeSignupIntents.identityHmac,
        intentId: nativeSignupIntents.intentId,
        email: nativeSignupIntents.email,
        state: nativeSignupIntents.state,
        attempt: nativeSignupIntents.attempt,
        attemptOrder: nativeSignupIntents.attemptOrder,
        sessionId: nativeSignupIntents.sessionId,
        sessionExpiresAt: nativeSignupIntents.sessionExpiresAt,
        expiresAt: nativeSignupIntents.expiresAt,
      })
      .from(nativeSignupIntents)
      .where(
        and(
          inArray(nativeSignupIntents.state, ["opening", "session_open"]),
          lt(nativeSignupIntents.sessionExpiresAt, settled),
          or(
            gt(nativeSignupIntents.expiresAt, after.at),
            and(
              eq(nativeSignupIntents.expiresAt, after.at),
              gt(nativeSignupIntents.identityHmac, after.id),
            ),
          ),
        ),
      )
      .orderBy(asc(nativeSignupIntents.expiresAt), asc(nativeSignupIntents.identityHmac))
      .limit(RELEASE_PAGE);
    // A row this run just held has moved back, so the run can meet it again.
    const unseen = rows.filter((row) => !seen.has(row.identityHmac));
    for (const row of unseen) seen.add(row.identityHmac);
    outcomes.push(...(await Promise.all(unseen.map(settle))));
    const last = rows.at(-1);
    if (!last || rows.length < RELEASE_PAGE) return false;
    return seen.size >= RELEASE_MAX_ROWS || page({ at: last.expiresAt, id: last.identityHmac });
  };
  const capped = await page({ at: new Date(0), id: "" });
  const count = (outcome: ReleaseOutcome) => outcomes.filter((each) => each === outcome).length;
  return {
    released: count("released"),
    moved: count("moved"),
    paid: count("paid"),
    open: count("open"),
    mismatched: count("mismatched"),
    missing: count("missing"),
    unread: count("unread"),
    unchecked: count("unchecked"),
    failed: count("failed"),
    capped,
  };
}

/** Fulfilment needs this row, and retention deletes an open intent a week
 * after it expires. A paid one's expiry moves to 30 days after its session's,
 * as long as a parked one gets, so Support can resend its delivery until
 * retention deletes it at 37. Delivery reads the address from Stripe, so it
 * works even if the sweep has already cleared the one here. The date comes from
 * the session alone, so holding a held row again changes nothing.
 */
async function holdPaidSignup(database: Database, paid: LapsedAttempt, now: Date) {
  // The release only reads rows that have one.
  if (!paid.sessionExpiresAt) return;
  const until = new Date(paid.sessionExpiresAt.getTime() + NATIVE_SIGNUP_PARKED_RETENTION_MS);
  await database
    .update(nativeSignupIntents)
    .set({ expiresAt: until, updatedAt: now })
    .where(
      and(
        eq(nativeSignupIntents.identityHmac, paid.identityHmac),
        eq(nativeSignupIntents.intentId, paid.intentId),
        eq(nativeSignupIntents.attempt, paid.attempt),
        eq(nativeSignupIntents.state, paid.state),
        lt(nativeSignupIntents.expiresAt, until),
      ),
    );
}

/** Under the intent lock, and only while this attempt still stands as read: a
 * click or a delivery since then wins. The attempt number stays, so the next
 * one has fresh Stripe idempotency keys. So does the quote of an unclicked
 * link. The lock and this update are the allowlisted statements
 * lockSignupLinkIntent and beginSignupCheckoutAttempt already use, which is why
 * it sets `attempt` to itself.
 */
async function releaseSignupAttempt(database: Database, lapsed: LapsedAttempt, now: Date) {
  return database.transaction(async (tx) => {
    const current = await lockSignupAttempt(tx, lapsed);
    if (
      !current ||
      current.intent.state !== lapsed.state ||
      current.intent.sessionId !== lapsed.sessionId
    )
      return false;
    await tx
      .update(nativeSignupIntents)
      .set({
        state: "started",
        attempt: lapsed.attempt,
        attemptStartedAt: null,
        attemptOrder: encodeSignupOrder(current.pending, null),
        sessionId: null,
        sessionExpiresAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(nativeSignupIntents.identityHmac, lapsed.identityHmac),
          eq(nativeSignupIntents.intentId, lapsed.intentId),
          eq(nativeSignupIntents.attempt, lapsed.attempt),
          inArray(nativeSignupIntents.state, [lapsed.state]),
        ),
      );
    return true;
  });
}

const stuckCounts = z.object({
  guest: z.coerce.number().int().nonnegative(),
  signedIn: z.coerce.number().int().nonnegative(),
});

/**
 * Team creates still `pay_opening` once their create counts as lost
 * (isLostCreate, by the same cutoffs): 23 hours after the attempt began, or 5
 * minutes after its pinned session expiry, whichever is first. A row with no
 * start time is counted too, though the manual resolution refuses it, so
 * someone looks. Every click on one answers pending, and only the audited manual resolution
 * moves it on (CHECKOUT.md). Retention keeps these rows, so the same ones are
 * counted every day until they are resolved. Counts only: no identity, buyer
 * or session leaves this read. Guests have no `userId`.
 */
export async function countStuckTeamCreates(database: Database, now: Date) {
  const lost = lostCreateCutoffs(now);
  const rows = await database
    .select({
      guest: sql<unknown>`COALESCE(SUM(${nativeSignupIntents.userId} IS NULL), 0)`,
      signedIn: sql<unknown>`COALESCE(SUM(${nativeSignupIntents.userId} IS NOT NULL), 0)`,
    })
    .from(nativeSignupIntents)
    .where(
      and(
        eq(nativeSignupIntents.state, "pay_opening"),
        or(
          isNull(nativeSignupIntents.attemptStartedAt),
          lte(nativeSignupIntents.attemptStartedAt, lost.startedBy),
          lte(nativeSignupIntents.sessionExpiresAt, lost.expiredBy),
        ),
      ),
    );
  return stuckCounts.parse(rows[0] ?? { guest: 0, signedIn: 0 });
}

/** Team sessions read per daily run, newest first. */
export const TEAM_SESSION_CHECK_ROWS = 100;
/** How far back the daily run looks. A paid session older than this has had
 * a week of daily runs; one pushed past the newest TEAM_SESSION_CHECK_ROWS was
 * not read on those days, and `capped` said so. */
export const TEAM_SESSION_CHECK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Team checkouts, guest or signed in, still `pay_open` though their session
 * expired between RELEASE_SETTLE_MS and a week ago. Nothing else reads these:
 * a paid one whose delivery never came alerts only if its buyer clicks, and an
 * abandoned one stays `pay_open`, so they pile up. Newest first, so old
 * abandoned rows never hide a new paid one. Session ids only.
 */
export async function openTeamSessionsPastExpiry(database: Database, now: Date) {
  const rows = await database
    .select({ sessionId: nativeSignupIntents.sessionId })
    .from(nativeSignupIntents)
    .where(
      and(
        eq(nativeSignupIntents.state, "pay_open"),
        isNotNull(nativeSignupIntents.sessionId),
        lte(nativeSignupIntents.sessionExpiresAt, new Date(now.getTime() - RELEASE_SETTLE_MS)),
        gt(
          nativeSignupIntents.sessionExpiresAt,
          new Date(now.getTime() - TEAM_SESSION_CHECK_WINDOW_MS),
        ),
      ),
    )
    .orderBy(desc(nativeSignupIntents.sessionExpiresAt))
    .limit(TEAM_SESSION_CHECK_ROWS + 1);
  const sessionIds = rows.flatMap((row) => (row.sessionId === null ? [] : [row.sessionId]));
  return {
    sessionIds: sessionIds.slice(0, TEAM_SESSION_CHECK_ROWS),
    capped: sessionIds.length > TEAM_SESSION_CHECK_ROWS,
  };
}
