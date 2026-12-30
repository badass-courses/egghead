import {
  CHECKOUT_SESSION_SECONDS,
  MIN_STRIPE_SESSION_SECONDS,
} from "@egghead/core/checkout-session";
import type { signupDebitRefusal } from "@egghead/core/membership-offer";
import { FixedMessageError } from "../subscriptions/alerts";
import type { ProInterval } from "../subscriptions/public-offer";
import type {
  ClaimedSignupCheckout,
  FoundSignupSession,
  RepeatedSignupClick,
  SignupCheckoutOrder,
} from "./native-signup-intent-store";
import type { SignupRoute } from "./signup-route";
import type { SignupQuote } from "./signup-discount";

/** The click spent the link, and making or sending the new one failed. */
export const SIGNUP_NEW_LINK_FAILURE =
  "[signup] Native signup new link failed alert=signup-new-link-failed";

/** What the buyer picked on the click page. The quote is re-checked against
 * the live tiers before any Stripe write.
 */
export type SignupCheckoutSelection = {
  readonly priceId: string;
  readonly quotedCents: unknown;
  readonly discountCountry?: string;
  readonly plan: ProInterval | null;
  readonly origin: string;
  readonly country: string;
  /** Where Stripe's page leads back to. Not part of the order: see openSignupSession. */
  readonly returnTo?: string | null | undefined;
};

export type OpenedSignupSession = {
  readonly id: string;
  readonly url: string;
  readonly expiresAt: Date;
};

export type SignupCheckoutRefusal =
  | "debit-balance"
  | "offer-changed"
  | "checkout-closed"
  | "invalid-product"
  | "billing-elsewhere"
  | "already-paid"
  /** Another click owns the current attempt and has not shown its session yet. */
  | "checkout-pending"
  /** Stripe took no create this close to the attempt's expiry. The attempt stays
   * as it was, since that create may have landed: the next click replays it or
   * looks it up before any new one.
   */
  | "checkout-retry"
  /** A recorded session is open but not this intent's: refused and alerted. */
  | "needs-support";

export type SignupRefused = { readonly kind: "refused"; readonly reason: SignupCheckoutRefusal };
export type SignupCheckoutOpen =
  /** A recorded, open session of this intent at the buyer's selected price. */
  { readonly kind: "opened"; readonly session: OpenedSignupSession } | SignupRefused;

export type SignupCheckoutDeps = {
  /** Settle this link's own team attempt before the claim, without spending
   * the link: `pending` while it can't be settled yet, `paid` once a team
   * payment arrived (settleGuestTeamAttempt). */
  readonly settleTeam: (linkToken: unknown, now: Date) => Promise<"proceed" | "pending" | "paid">;
  readonly claim: (linkToken: unknown, now: Date) => Promise<ClaimedSignupCheckout | null>;
  /** The link can't be claimed. If its own click came moments ago, where that one
   * leads (repeatedSignupCheckout); otherwise null. */
  readonly repeat: (
    linkToken: unknown,
    selection: SignupCheckoutSelection,
    now: Date,
    route: SignupCheckoutDeps["route"],
  ) => Promise<SignupCheckoutOutcome | null>;
  /** A discounted link issued while this guest's team attempt held the row, so
   * its offer was never stored (quotedLinkLostOffer). Read only. */
  readonly lostOffer: (linkToken: unknown, now: Date) => Promise<boolean>;
  /** Spend that link once its team attempt is closed: the address for the new
   * link, or null when another click took it (takeLinkForReissue). */
  readonly takeForReissue: (linkToken: unknown, now: Date) => Promise<string | null>;
  /** Issue and send the new link now, not deferred: `sent` only once it went. */
  readonly reissue: (input: {
    readonly emailNormalized: string;
    readonly plan: ProInterval;
    readonly quote: SignupQuote;
    readonly returnTo?: string | null | undefined;
  }) => Promise<"sent" | "refused">;
  /** Slice 1's route, read fresh at the click: an identity can change since start. */
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  /** The neutral start again, deferred: the buyer gets the email for their route now. */
  readonly restart: (input: {
    readonly emailNormalized: string;
    readonly plan: ProInterval | null;
    readonly returnTo?: string | null | undefined;
  }) => Promise<void>;
  /** Opens, reuses or recovers the session and records it (openSignupSession). */
  readonly open: (
    claimed: ClaimedSignupCheckout,
    selection: SignupCheckoutSelection,
  ) => Promise<SignupCheckoutOpen>;
  readonly now: () => Date;
};

export type SignupCheckoutOutcome =
  | { readonly kind: "redirect"; readonly url: string }
  /** Unknown, used, expired or forged, or the intent is no longer open. */
  | { readonly kind: "link_invalid" }
  /** The identity no longer routes to a native signup; a fresh email is on its way. */
  | { readonly kind: "check_email" }
  | SignupRefused;

const NATIVE_ROUTES: ReadonlySet<SignupRoute["kind"]> = new Set(["cb_new", "cb_link"]);

/**
 * The continue-to-checkout click (POST only; a GET never consumes the link).
 * Burn the link, re-route the identity, then open, reuse or recover this
 * intent's one hosted session. Any route other than a native signup gets the
 * start email for that route instead of a payment page, so the click reveals
 * nothing new. The same click arriving again within two minutes gets the first one's
 * payment page.
 */
export async function continueSignupCheckout(
  input: {
    readonly linkToken: unknown;
    readonly selection: SignupCheckoutSelection;
    /** Checks the posted offer again (startSignupQuote): its quote, `changed`, or
     * null with no discount posted. Asked only for a link that lost its offer. */
    readonly offer?: () => Promise<SignupQuote | "changed" | null>;
    /** The lesson or course they came from, for Stripe's page or a new email. */
    readonly returnTo?: string | null;
  },
  deps: SignupCheckoutDeps,
): Promise<SignupCheckoutOutcome> {
  // Read only: decides nothing until the offer is checked again below.
  if (await deps.lostOffer(input.linkToken, deps.now())) return reissueLostOffer(input, deps);
  // A team checkout this buyer left open would refuse the link for good.
  const team = await deps.settleTeam(input.linkToken, deps.now());
  if (team === "pending") return { kind: "refused", reason: "checkout-pending" };
  // The team order's own payment: never a second checkout. The thanks page
  // says no payment is needed, with Support's address.
  if (team === "paid") return { kind: "refused", reason: "already-paid" };
  const claimed = await deps.claim(input.linkToken, deps.now());
  if (!claimed)
    return (
      (await deps.repeat(input.linkToken, input.selection, deps.now(), deps.route)) ?? {
        kind: "link_invalid",
      }
    );
  const route = await deps.route(claimed.emailNormalized);
  if (!NATIVE_ROUTES.has(route.kind)) {
    await deps.restart({
      emailNormalized: claimed.emailNormalized,
      plan: input.selection.plan,
      returnTo: input.returnTo,
    });
    return { kind: "check_email" };
  }
  const opened = await deps.open(claimed, { ...input.selection, returnTo: input.returnTo });
  if (opened.kind === "refused") return opened;
  return { kind: "redirect", url: opened.session.url };
}

/**
 * A discounted link sent while this guest's team checkout held the row: its
 * offer was never stored, so its claim can never match. The page showed the
 * current offer instead. In this order:
 * 1. that offer must still hold exactly as shown (plan, amount, country,
 *    coupon), or it is `offer-changed` and the team checkout is left alone;
 * 2. the team attempt is settled as for any link: `pending` and `paid` as there;
 * 3. one click spends the link (a second click at once gets `checkout-pending`).
 *    A link nobody spent that still can't be taken, because the row has no
 *    address to send to (cleared when the team session expired), gets
 *    `checkout-retry`: waiting would never help, and a new start from pricing
 *    asks for the address again;
 * 4. the new link, with the offer stored, is sent now. `check_email` only once
 *    it went; otherwise `checkout-retry`, and a failure logs a fixed line with no
 *    address and no cause. The row is then an ordinary closed team attempt, so a
 *    new start from pricing stores the offer and works. Past the limit of three
 *    emails in 15 minutes neither this link nor that start sends one, until the
 *    window frees up.
 */
async function reissueLostOffer(
  input: {
    readonly linkToken: unknown;
    readonly selection: SignupCheckoutSelection;
    readonly offer?: () => Promise<SignupQuote | "changed" | null>;
    readonly returnTo?: string | null;
  },
  deps: SignupCheckoutDeps,
): Promise<SignupCheckoutOutcome> {
  const offer = await input.offer?.();
  const plan = input.selection.plan;
  if (!offer || offer === "changed" || !plan || offer.interval !== plan)
    return { kind: "refused", reason: "offer-changed" };
  const team = await deps.settleTeam(input.linkToken, deps.now());
  if (team === "pending") return { kind: "refused", reason: "checkout-pending" };
  if (team === "paid") return { kind: "refused", reason: "already-paid" };
  const emailNormalized = await deps.takeForReissue(input.linkToken, deps.now());
  if (!emailNormalized)
    return (await deps.lostOffer(input.linkToken, deps.now()))
      ? { kind: "refused", reason: "checkout-retry" }
      : { kind: "refused", reason: "checkout-pending" };
  const sent = await deps
    .reissue({ emailNormalized, plan, quote: offer, returnTo: input.returnTo })
    .catch(() => {
      console.error(SIGNUP_NEW_LINK_FAILURE);
      return "refused" as const;
    });
  return sent === "sent" ? { kind: "check_email" } : { kind: "refused", reason: "checkout-retry" };
}

/** A repeat looks this often for the first click's session, */
export const REPEAT_LOOK_MS = 500;
/** and in all, reads included, for this long. In an individual checkout a database read
 * counts, but isn't cut off. */
export const REPEAT_WAIT_MS = 8000;
/** Reading the session at Stripe may take this long, */
export const REPEAT_READ_MS = 2000;
/** and checking the order, which reads the price and the product there, this long. */
export const REPEAT_ORDER_MS = 4000;

/** `work`, or an error after `limitMs`. What was asked goes on, and nobody waits for it. */
export async function within<Result>(limitMs: number, work: Promise<Result>): Promise<Result> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Checkout check took too long")), limitMs);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export type SignupRepeatPorts = {
  readonly live: boolean;
  /** repeatedSignupClick, as of the moment this repeat arrived. */
  readonly click: () => Promise<RepeatedSignupClick | null>;
  /** Stripe's current view, or an error after `limitMs`. */
  readonly retrieve: (sessionId: string, limitMs: number) => Promise<SignupStripeSession>;
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  /** What the first click's own checks (signupOrder) say now about the offer the session
   * was made for, or an error after `limitMs`. The clicked link's own offer isn't known
   * any more: the claim took it off the row. */
  readonly order: (
    session: SignupStripeSession,
    limitMs: number,
  ) => Promise<SignupCheckoutOrder | SignupRefused>;
  readonly pause: (ms: number) => Promise<void>;
  /** Milliseconds that only go forward. */
  readonly clock: () => number;
  /** This repeat ended without an answer, and this is the last error it got. */
  readonly unread: (error: unknown) => void;
};

/**
 * Chromium resends a POST by itself when the connection drops before the answer
 * arrives, up to twice, and people click twice. The link is spent by then, but its
 * payment page exists. This only reads: it opens, closes and replaces nothing.
 * - paid: already paid;
 * - the recorded session is open, this intent's and at the price on the button: the
 *   first click's checks once more. A route that isn't a native signup got its email
 *   instead (`check_email`), and a price that no longer holds is refused as it was there.
 *   Then that page, if those checks return its plan and its Stripe Price;
 * - otherwise the first click may still be opening it, or replacing an earlier one
 *   that expired or was for another order or offer, or a read failed. Look again for up
 *   to eight seconds;
 * - then `check_email` for such a route; `offer-changed` if the session's offer no longer
 *   holds; `checkout-pending` if the first click is still opening it or a read failed;
 *   null for a session that can't be used, and the link has expired.
 */
export async function repeatedSignupCheckout(
  selection: SignupCheckoutSelection,
  ports: SignupRepeatPorts,
): Promise<SignupCheckoutOutcome | null> {
  const deadline = ports.clock() + REPEAT_WAIT_MS;
  const left = () => deadline - ports.clock();
  const limit = (most: number) => Math.max(1, Math.min(most, Math.floor(left())));
  const elsewhere = async (emailNormalized: string) =>
    !NATIVE_ROUTES.has((await ports.route(emailNormalized)).kind);

  const look = async (): Promise<SignupCheckoutOutcome | null> => {
    const click = await ports.click();
    if (!click) return null;
    if (click.state === "paid") return refused("already-paid");
    const errors: unknown[] = [];
    // Of this look. A sale that was extended has a new key, so the first click may be
    // replacing this session with one under the same sale.
    let ended: SignupRefused | null = null;
    const failed = (error: unknown) => {
      // One of our own checks said no, as it did to the first click.
      if (error instanceof FixedMessageError) throw error;
      errors.push(error);
      return null;
    };
    if (click.state === "open") {
      const session = await ports
        .retrieve(click.sessionId, limit(REPEAT_READ_MS))
        .catch((error: unknown) => failed(error));
      if (session && (session.id !== click.sessionId || session.livemode !== ports.live))
        throw new Error("Invalid Stripe checkout session");
      const ours =
        session?.clientReferenceId === click.intentId &&
        session.metadataIntentId === click.intentId;
      if (ours && session.status === "complete") return refused("already-paid");
      if (
        ours &&
        session.status === "open" &&
        session.url &&
        // A stamp it doesn't charge: no offer to check, and the first click replaces it.
        session.discountKey !== null &&
        String(session.totalCents) === selection.quotedCents &&
        !closesSoon(session, click.clickedAt.getTime())
      ) {
        if (click.emailNormalized === null) return null;
        if (await elsewhere(click.emailNormalized)) return { kind: "check_email" };
        const order = await ports
          .order(session, limit(REPEAT_ORDER_MS))
          .catch((error: unknown) => failed(error));
        if (order && "kind" in order) {
          if (order.reason !== "offer-changed") return order;
          ended = order;
        } else if (order && sells(session, order)) return { kind: "redirect", url: session.url };
      }
    }
    // Time for a pause and another look.
    if (left() >= 2 * REPEAT_LOOK_MS) {
      await ports.pause(REPEAT_LOOK_MS);
      return look();
    }
    if (click.emailNormalized !== null && (await elsewhere(click.emailNormalized)))
      return { kind: "check_email" };
    if (ended) return ended;
    if (errors.length > 0) ports.unread(errors.at(-1));
    return errors.length > 0 || click.state === "opening" ? refused("checkout-pending") : null;
  };
  return look();
}

/** One Stripe create per attempt: retries of an attempt reuse its keys. */
export function signupCheckoutIdempotencyKey(intentId: string, attempt: number) {
  return `egghead-signup-checkout:${intentId}:${attempt}`;
}

export function signupCustomerIdempotencyKey(intentId: string, attempt: number) {
  return `egghead-signup-customer:${intentId}:${attempt}`;
}

/** The fields of a Stripe Checkout Session this flow reads. */
export type SignupStripeSession = {
  readonly id: string;
  readonly url: string | null;
  readonly status: "open" | "complete" | "expired" | null;
  readonly clientReferenceId: string | null;
  readonly metadataIntentId: string | null;
  /** The CB price the session sells, from its metadata. */
  readonly metadataPriceId: string | null;
  readonly discountKey?: string | null;
  /** The offer it was made for, if it charges exactly that one. */
  readonly quote?: SignupQuote;
  /** What it charges today. */
  readonly totalCents: number | null;
  /** The Stripe Price the session was created with, from its metadata (Sol r3 pay p3). */
  readonly metadataStripePriceId: string | null;
  /** Unix seconds. */
  readonly expiresAt: number;
  /** Stripe has a subscription or payment for it: a card was tried. */
  readonly paymentStarted: boolean;
  readonly livemode: boolean;
};

/** `checkout-retry`: too little of the reserved expiry is left for Stripe. */
export type SignupCreateRefusal =
  | typeof signupDebitRefusal
  | { readonly kind: "refused"; readonly reason: "checkout-retry" };

export type SignupSessionPorts = {
  readonly live: boolean;
  /** Stripe's current view. A create's own reply can be a cached replay. */
  readonly retrieve: (sessionId: string) => Promise<SignupStripeSession>;
  /** Create, or replay, the session for this attempt under its idempotency
   * keys with exactly this order and reserved expiry. Returns the session id.
   * No expiry replays an attempt from before full price reserved one.
   */
  readonly create: (
    owner: ClaimedSignupCheckout,
    order: SignupCheckoutOrder,
    expiresAt: number | undefined,
  ) => Promise<string | null | SignupCreateRefusal>;
  /** Finds this attempt's own session at Stripe when its create cannot be
   * replayed: the coupon changed, or too little time is left for a create. A
   * `paid` one may be an earlier attempt's, so it is never recorded here.
   */
  readonly recoverSession: (
    owner: ClaimedSignupCheckout,
    pinned: SignupCheckoutOrder,
  ) => Promise<FoundSignupSession | null>;
  /** Close an open, unpaid session of this intent (live: through the builder).
   * `complete` means the buyer paid before it closed (Sol r3 pay p2).
   */
  readonly expire: (sessionId: string) => Promise<"expired" | "complete">;
  readonly billingElsewhere: (emailNormalized: string) => Promise<boolean>;
  /** beginSignupCheckoutAttempt: a new attempt, or null if another click moved
   * first. `unpinned` also requires the attempt still `opening` with no order
   * (Sol r3 pay p1): a recovery that saw no order never passes a claimant that
   * pinned since. `unsent` competes with reserving the Stripe expiry.
   */
  readonly begin: (
    claimed: ClaimedSignupCheckout,
    condition?: "unpinned" | "unsent",
  ) => Promise<ClaimedSignupCheckout | null>;
  /** reserveSignupSessionExpiry: false if the attempt moved or already has one. */
  readonly reserveExpiry: (owner: ClaimedSignupCheckout, deadline: number) => Promise<boolean>;
  /** pinSignupCheckoutOrder: false if the attempt moved or is already pinned. */
  readonly pin: (owner: ClaimedSignupCheckout, order: SignupCheckoutOrder) => Promise<boolean>;
  /** recordSignupCheckoutSession: compare-and-set on the attempt and `opening`. */
  readonly record: (owner: ClaimedSignupCheckout, session: OpenedSignupSession) => Promise<boolean>;
  /** The intent's recorded session after a lost record, if any. */
  readonly current: (
    claimed: ClaimedSignupCheckout,
  ) => Promise<{ readonly sessionId: string | null } | null>;
  /** Value-free: a fixed code and the session's support reference only. */
  readonly alert: (code: string, sessionId: string) => void;
};

const refused = (reason: SignupCheckoutRefusal) => ({ kind: "refused", reason }) as const;
/** Bounds the new attempts one click may begin (expired or wrong-plan sessions). */
const MAX_NEW_ATTEMPTS = 2;
/** A buyer sent to a session needs time to pay there, and their link is spent.
 * One about to close is replaced instead.
 */
const MIN_REUSE_SECONDS = 10 * 60;
/** Under that limit when the link was clicked, unless a card was tried there. A repeat
 * asks for the moment the link was spent, so it judges the session as the first click did
 * to within a few seconds: that one looks at the clock after its other checks.
 */
function closesSoon(session: SignupStripeSession, clickedAt: number) {
  return !session.paymentStarted && session.expiresAt < clickedAt / 1000 + MIN_REUSE_SECONDS;
}
/** The session charges exactly this order: its plan, its Stripe Price and its offer. On a
 * repeat the order's offer is the session's own, so only the first click compares offers. */
function sells(session: SignupStripeSession, order: SignupCheckoutOrder) {
  return (
    session.discountKey === order.discountKey &&
    session.metadataPriceId === order.priceId &&
    session.metadataStripePriceId === order.stripePriceId
  );
}
/** Clock skew plus a create already on its way, past the last moment Stripe accepts one. */
const CREATE_SETTLE_SECONDS = 60;

/**
 * Turn a claim into exactly one recorded, payable session for the intent, at
 * the price this click validated (`order`). Every session the click reaches,
 * recorded or created, is checked against Stripe's current view:
 * - another intent's metadata on this intent's session: closed, alerted,
 *   refused (Sol r2 pay p3);
 * - paid: already paid;
 * - expired: a new attempt;
 * - open for another CB price or Stripe Price: closed, then a new attempt
 *   (p4; r3 p3). A close that finds it paid is already paid (r3 p2), and one
 *   that fails throws: never a second session beside one that may be open;
 * - open with under ten minutes left: the same as another price, unless a card
 *   was tried. A payment may be in progress, and builder refuses to close it,
 *   so it is used as it is;
 * - open for this price: used.
 * Steps:
 * - `open`: check billing, reserve the expiry, pin the order (p2), create,
 *   record by compare-and-set. A session Stripe gave another expiry is closed
 *   and refused: the builder must send the one reserved. A lost record closes
 *   the session just created unless it is the one recorded, then reuses the
 *   recorded one (p1).
 * - `reuse`: the recorded session, checked as above.
 * - `recover`: an attempt another click owns. No pinned order means nothing
 *   was created under it, so begin a new attempt, but only while it is still
 *   unpinned (r3 p1); otherwise wait. A pinned order is replayed under the
 *   attempt's own idempotency key with its reserved expiry, so Stripe returns
 *   the original session. Only the lesson to go back to isn't pinned: if this
 *   click has another one, the builder finds the original page. A changed
 *   discount, or an expiry too near for Stripe to accept a create, looks up the
 *   original session instead.
 */
export async function openSignupSession(
  claimed: ClaimedSignupCheckout,
  order: SignupCheckoutOrder,
  ports: SignupSessionPorts,
): Promise<SignupCheckoutOpen> {
  const ours = (session: SignupStripeSession) =>
    session.clientReferenceId === claimed.intentId && session.metadataIntentId === claimed.intentId;
  const opened = (session: SignupStripeSession) => {
    if (session.livemode !== ports.live || !session.url)
      throw new Error("Invalid Stripe checkout session");
    return {
      kind: "opened",
      session: { id: session.id, url: session.url, expiresAt: new Date(session.expiresAt * 1000) },
    } as const;
  };
  const closeIfOpen = async (session: SignupStripeSession) =>
    session.status === "open" ? ports.expire(session.id) : session.status;

  type Check =
    | { readonly kind: "use"; readonly session: SignupStripeSession }
    | { readonly kind: "replace" }
    | SignupCheckoutOpen;
  /** Stripe's current view of a session this click reached. `own` is false
   * for another click's recorded session: that click's checkout is never closed
   * from here, so a price mismatch waits and a short one is used. `reserved` is
   * the expiry its create carried, if this click knows it.
   */
  const check = async (id: string, own = true, reserved?: number): Promise<Check> => {
    const session = await ports.retrieve(id);
    if (session.id !== id || session.livemode !== ports.live)
      throw new Error("Invalid Stripe checkout session");
    if (!ours(session)) {
      // Only a session naming this intent can be closed from here.
      if (session.clientReferenceId === claimed.intentId) await closeIfOpen(session);
      ports.alert("signup-session-mismatch", session.id);
      return refused("needs-support");
    }
    if (session.status === "complete") return refused("already-paid");
    // Sol r4 pay p4: an open session without a URL is closed before replacing.
    if (session.status === "open" && !session.url) {
      if ((await ports.expire(session.id)) === "complete") return refused("already-paid");
      return { kind: "replace" };
    }
    if (session.status === "expired") return { kind: "replace" };
    if (session.status !== "open" || !session.url) return refused("checkout-pending");
    // Recovery relies on Stripe refusing a late create, which holds only if
    // the create really carried the reserved expiry.
    if (reserved !== undefined && session.expiresAt !== reserved) {
      ports.alert("signup-session-expiry-mismatch", session.id);
      return refused(
        (await ports.expire(session.id)) === "complete" ? "already-paid" : "checkout-closed",
      );
    }
    const otherPrice = !sells(session, order);
    if (otherPrice && !own) return refused("checkout-pending");
    if (otherPrice || (closesSoon(session, Date.now()) && own)) {
      if ((await ports.expire(session.id)) === "complete") return refused("already-paid");
      return { kind: "replace" };
    }
    return { kind: "use", session };
  };

  const replace = async (
    from: ClaimedSignupCheckout,
    left: number,
    condition?: "unpinned" | "unsent",
  ): Promise<SignupCheckoutOpen> => {
    if (left <= 0) return refused("checkout-pending");
    const next = await ports.begin(from, condition);
    return next ? fresh(next, left - 1) : refused("checkout-pending");
  };
  /** After a lost record: reuse what is recorded if it fits, else wait. */
  const recorded = async (created: SignupStripeSession): Promise<SignupCheckoutOpen> => {
    const current = await ports.current(claimed);
    if (current?.sessionId === created.id) return opened(created);
    if ((await closeIfOpen(created)) === "complete") return refused("already-paid");
    if (!current?.sessionId) return refused("checkout-pending");
    const result = await check(current.sessionId, false);
    if (result.kind === "use") return opened(result.session);
    return result.kind === "replace" ? refused("checkout-pending") : result;
  };
  /** Check the created or recovered session before recording or replacing it. */
  const settle = async (
    owner: ClaimedSignupCheckout,
    id: string | null | SignupCreateRefusal,
    left: number,
    reserved: number | undefined,
  ): Promise<SignupCheckoutOpen> => {
    if (!id) return refused("checkout-pending");
    if (typeof id !== "string") return id;
    const result = await check(id, true, reserved);
    if (result.kind === "replace") return replace(owner, left);
    if (result.kind !== "use") return result;
    if (await ports.record(owner, opened(result.session).session)) return opened(result.session);
    return recorded(result.session);
  };
  async function fresh(owner: ClaimedSignupCheckout, left: number): Promise<SignupCheckoutOpen> {
    if (await ports.billingElsewhere(owner.emailNormalized)) return refused("billing-elsewhere");
    // Reserve, then pin: a pinned order without an expiry is then always an
    // attempt from before full price reserved one, never a click paused here.
    const reserved = Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_SECONDS;
    if (!(await ports.reserveExpiry(owner, reserved)) || !(await ports.pin(owner, order)))
      return refused("checkout-pending");
    return settle(owner, await ports.create(owner, order, reserved), left, reserved);
  }

  const step = claimed.step;
  if (step.kind === "open") return fresh(claimed, MAX_NEW_ATTEMPTS);
  if (step.kind === "reuse") {
    const result = await check(step.sessionId);
    if (result.kind === "use") return opened(result.session);
    return result.kind === "replace" ? replace(claimed, MAX_NEW_ATTEMPTS) : result;
  }
  if (!step.order) return replace(claimed, MAX_NEW_ATTEMPTS, "unpinned");
  // The catalog may no longer sell the pinned coupon, and Stripe refuses a
  // create this close to its expiry. Reconcile the original session without
  // creating it again or sending today's offer under its key.
  // A full-price order without a reserved expiry predates them. Its create may
  // be in flight and would last 24 hours, so only its own key is safe: replay
  // the request as it was sent, without an expiry.
  const now = Date.now() / 1000;
  const legacy = !step.order.discountKey && !step.deadline;
  if (
    !legacy &&
    ((step.order.discountKey && step.order.discountKey !== order.discountKey) ||
      !step.deadline ||
      step.deadline <= now + MIN_STRIPE_SESSION_SECONDS)
  ) {
    const found = await ports.recoverSession(claimed, step.order);
    if (found?.paid) return refused("already-paid");
    if (found) return settle(claimed, found.id, MAX_NEW_ATTEMPTS, step.deadline);
    // No list result alone can rule out a create still in flight. Either win
    // the race before dispatch (a discounted create always reserved first), or
    // wait until Stripe would refuse that create: it carries the reserved
    // expiry, now under Stripe's 30-minute minimum.
    if (!step.deadline) return replace(claimed, MAX_NEW_ATTEMPTS, "unsent");
    if (step.deadline > now + MIN_STRIPE_SESSION_SECONDS - CREATE_SETTLE_SECONDS)
      return refused("checkout-pending");
    return replace(claimed, MAX_NEW_ATTEMPTS);
  }
  // A replay can create the attempt's first session: billing first.
  if (await ports.billingElsewhere(claimed.emailNormalized)) return refused("billing-elsewhere");
  return settle(
    claimed,
    await ports.create(claimed, step.order, step.deadline),
    MAX_NEW_ATTEMPTS,
    step.deadline,
  );
}
