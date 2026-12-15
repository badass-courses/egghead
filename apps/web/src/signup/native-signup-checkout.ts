import type { ProInterval } from "../subscriptions/public-offer";
import type { ClaimedSignupCheckout } from "./native-signup-intent-store";
import type { SignupRoute } from "./signup-route";

/** What the buyer picked on the click page. The quote is re-checked against
 * the live tiers before any Stripe write.
 */
export type SignupCheckoutSelection = {
  readonly priceId: string;
  readonly quotedCents: unknown;
  readonly plan: ProInterval | null;
  readonly origin: string;
  readonly country: string;
};

export type OpenedSignupSession = {
  readonly id: string;
  readonly url: string;
  readonly expiresAt: Date;
};

export type SignupCheckoutRefusal =
  | "checkout-closed"
  | "invalid-product"
  | "billing-elsewhere"
  | "already-paid"
  /** Another click owns the current attempt and has not shown its session yet. */
  | "checkout-pending"
  /** A recorded session is open but not this intent's: refused and alerted. */
  | "needs-support";

export type SignupCheckoutOpen =
  | {
      readonly kind: "opened";
      readonly session: OpenedSignupSession;
      /** The attempt that owns the session; the click records it under this. */
      readonly claimed: ClaimedSignupCheckout;
    }
  | { readonly kind: "refused"; readonly reason: SignupCheckoutRefusal };

export type SignupCheckoutDeps = {
  readonly claim: (linkToken: unknown, now: Date) => Promise<ClaimedSignupCheckout | null>;
  /** Slice 1's route, read fresh at the click: an identity can change since start. */
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  /** The neutral start again, deferred: the buyer gets the email for their route now. */
  readonly restart: (input: {
    readonly emailNormalized: string;
    readonly plan: ProInterval | null;
  }) => Promise<void>;
  readonly open: (
    claimed: ClaimedSignupCheckout,
    selection: SignupCheckoutSelection,
  ) => Promise<SignupCheckoutOpen>;
  readonly record: (
    claimed: ClaimedSignupCheckout,
    session: OpenedSignupSession,
    now: Date,
  ) => Promise<void>;
  readonly now: () => Date;
};

export type SignupCheckoutOutcome =
  | { readonly kind: "redirect"; readonly url: string }
  /** Unknown, used, expired or forged, or the intent is no longer open. */
  | { readonly kind: "link_invalid" }
  /** The identity no longer routes to a native signup; a fresh email is on its way. */
  | { readonly kind: "check_email" }
  | { readonly kind: "refused"; readonly reason: SignupCheckoutRefusal };

const NATIVE_ROUTES: ReadonlySet<SignupRoute["kind"]> = new Set(["cb_new", "cb_link"]);

/**
 * The continue-to-checkout click (POST only; a GET never consumes the link).
 * Burn the link, re-route the identity, then open, reuse or recover this
 * intent's one hosted session. Any route other than a native signup gets the
 * start email for that route instead of a payment page, so the click reveals
 * nothing new.
 */
export async function continueSignupCheckout(
  input: { readonly linkToken: unknown; readonly selection: SignupCheckoutSelection },
  deps: SignupCheckoutDeps,
): Promise<SignupCheckoutOutcome> {
  const claimed = await deps.claim(input.linkToken, deps.now());
  if (!claimed) return { kind: "link_invalid" };
  const route = await deps.route(claimed.emailNormalized);
  if (!NATIVE_ROUTES.has(route.kind)) {
    await deps.restart({ emailNormalized: claimed.emailNormalized, plan: input.selection.plan });
    return { kind: "check_email" };
  }
  const opened = await deps.open(claimed, input.selection);
  if (opened.kind === "refused") return opened;
  await deps.record(opened.claimed, opened.session, deps.now());
  return { kind: "redirect", url: opened.session.url };
}

/** One Stripe create per attempt: retries of an attempt reuse its keys. */
export function signupCheckoutIdempotencyKey(intentId: string, attempt: number) {
  return `egghead-signup-checkout:${intentId}:${attempt}`;
}

export function signupCustomerIdempotencyKey(intentId: string, attempt: number) {
  return `egghead-signup-customer:${intentId}:${attempt}`;
}

/** How long an `opening` attempt may show nothing before another click may
 * replace it. Far longer than any Stripe or builder call, so a create still
 * in flight finishes (and is then found) before a second attempt can start.
 */
export const SIGNUP_OPENING_GRACE_MS = 10 * 60 * 1000;

/** The fields of a Stripe Checkout Session this flow reads. */
export type SignupStripeSession = {
  readonly id: string;
  readonly url: string | null;
  readonly status: "open" | "complete" | "expired" | null;
  readonly clientReferenceId: string | null;
  readonly metadataIntentId: string | null;
  /** Unix seconds. */
  readonly expiresAt: number;
  readonly livemode: boolean;
};

export type SignupSessionPorts = {
  readonly live: boolean;
  readonly retrieve: (sessionId: string) => Promise<SignupStripeSession>;
  /** Sessions of any status created since `since` whose client_reference_id is
   * this intent: what an earlier click may have created without recording.
   */
  readonly findSessions: (intentId: string, since: Date) => Promise<readonly SignupStripeSession[]>;
  /** Create the session for this attempt, under its idempotency keys. */
  readonly create: (claimed: ClaimedSignupCheckout) => Promise<SignupStripeSession>;
  readonly billingElsewhere: (emailNormalized: string) => Promise<boolean>;
  /** beginSignupCheckoutAttempt: take over a dead attempt, or null if another click did. */
  readonly begin: (claimed: ClaimedSignupCheckout) => Promise<ClaimedSignupCheckout | null>;
  /** Value-free: a fixed code and the session's support reference only. */
  readonly alert: (code: string, sessionId: string) => void;
  readonly now: () => Date;
};

const refused = (reason: SignupCheckoutRefusal) => ({ kind: "refused", reason }) as const;

/**
 * Turn a claim into at most one payable session for the intent:
 * - `open`: this click owns a new attempt; check billing, then create.
 * - `reuse`: return the recorded session if it is still this intent's and
 *   open. A paid one means already paid. An open session for anything else
 *   is refused and alerted, never shadowed by a second. An expired one hands
 *   the intent to a new attempt.
 * - `recover`: an earlier click owns the attempt. If Stripe shows a paid
 *   session for the intent, it is already paid. Return an open one it created.
 *   Otherwise wait out the grace window, then take over with a new attempt.
 */
export async function openSignupSession(
  claimed: ClaimedSignupCheckout,
  ports: SignupSessionPorts,
): Promise<SignupCheckoutOpen> {
  const ours = (session: SignupStripeSession) =>
    session.status === "open" &&
    session.url !== null &&
    session.clientReferenceId === claimed.intentId &&
    session.metadataIntentId === claimed.intentId;
  const opened = (session: SignupStripeSession, owner: ClaimedSignupCheckout) => {
    if (session.livemode !== ports.live || !session.url)
      throw new Error("Invalid Stripe checkout session");
    return {
      kind: "opened",
      session: { id: session.id, url: session.url, expiresAt: new Date(session.expiresAt * 1000) },
      claimed: owner,
    } as const;
  };
  const fresh = async (owner: ClaimedSignupCheckout) => {
    if (await ports.billingElsewhere(owner.emailNormalized)) return refused("billing-elsewhere");
    const created = await ports.create(owner);
    if (!ours(created)) throw new Error("Invalid Stripe checkout session");
    return opened(created, owner);
  };
  const takeOver = async () => {
    const next = await ports.begin(claimed);
    return next ? fresh(next) : refused("checkout-pending");
  };

  const step = claimed.step;
  if (step.kind === "open") return fresh(claimed);
  if (step.kind === "reuse") {
    const prior = await ports.retrieve(step.sessionId);
    if (prior.status === "complete") return refused("already-paid");
    if (prior.status === "open") {
      if (ours(prior)) return opened(prior, claimed);
      ports.alert("signup-session-mismatch", prior.id);
      return refused("needs-support");
    }
    return takeOver();
  }
  const sessions = (await ports.findSessions(claimed.intentId, step.openingSince)).filter(
    (session) =>
      session.clientReferenceId === claimed.intentId &&
      session.metadataIntentId === claimed.intentId,
  );
  if (sessions.some((session) => session.status === "complete")) return refused("already-paid");
  const found = sessions.filter(ours);
  if (found.length > 1) {
    for (const session of found) ports.alert("signup-session-duplicate", session.id);
    return refused("needs-support");
  }
  const [only] = found;
  if (only) return opened(only, claimed);
  if (await ports.billingElsewhere(claimed.emailNormalized)) return refused("billing-elsewhere");
  if (ports.now().getTime() - step.openingSince.getTime() < SIGNUP_OPENING_GRACE_MS)
    return refused("checkout-pending");
  return takeOver();
}
