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
  | "already-paid";

export type SignupCheckoutOpen =
  | { readonly kind: "opened"; readonly session: OpenedSignupSession }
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
 * Burn the link, re-route the identity, then open one hosted session for this
 * intent. Any route other than a native signup gets the start email for that
 * route instead of a payment page, so the click reveals nothing new.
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
  await deps.record(claimed, opened.session, deps.now());
  return { kind: "redirect", url: opened.session.url };
}

/** One Stripe write per click: the attempt is new on every claim. */
export function signupCheckoutIdempotencyKey(intentId: string, attempt: number) {
  return `egghead-signup-checkout:${intentId}:${attempt}`;
}

export function signupCustomerIdempotencyKey(intentId: string, attempt: number) {
  return `egghead-signup-customer:${intentId}:${attempt}`;
}
