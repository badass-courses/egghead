import type { SignupQuote } from "./signup-discount";
import { teamPricing, type TeamSelection } from "../subscriptions/team-pricing";
import type { ProInterval } from "../subscriptions/public-offer";
import {
  classicPricing,
  discountQuery,
  individualPricing,
} from "../subscriptions/individual-pricing";
import type { IssueCheckoutLink } from "./native-signup-intent-store";
import type { SignupLinkEmailKind } from "./signup-emails";
import type { SignupRoute } from "./signup-route";

export type SignupStartPlanDeps = {
  /** Slice 1's start-time route, read fresh. Throws on a suppression or CB read failure. */
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  /** False while egghead_NativeSignupIntent is absent: route to Rails, never error. */
  readonly intentStoreReady: () => Promise<boolean>;
  readonly identityHmac: (emailNormalized: string) => Promise<string>;
  /** True while a paid order for this identity waits on access, Support or a
   * retry. Throws when it can't be read, so nothing is sent. */
  readonly hasHeldPayment: (identityHmac: string) => Promise<boolean>;
  readonly issueCheckoutLink: (input: {
    readonly identityHmac: string;
    readonly quote?: SignupQuote;
    readonly emailNormalized: string;
    readonly now: Date;
  }) => Promise<IssueCheckoutLink>;
  readonly existingUserId: (emailNormalized: string) => Promise<string | null>;
  readonly issueSignInLink: (input: {
    readonly userId: string;
    readonly now: Date;
  }) => Promise<string>;
  /** The origin sign-in links are built on: the one the click check uses. */
  readonly signInOrigin: () => Promise<string>;
  readonly now: () => Date;
};

export type SignupStartPlan =
  | { readonly kind: SignupLinkEmailKind; readonly url: string }
  /** No link and no token: Support owns a parked paid intent (Sol r2 a3). */
  | { readonly kind: "payment_received" };

/** Where a continue-to-checkout click lands. The token is the only identity. */
export function signupCheckoutUrl(
  origin: string,
  linkToken: string,
  plan: ProInterval | null,
  team?: TeamSelection,
  selection?: string,
) {
  const url = new URL("/signup/checkout", origin);
  url.searchParams.set("t", linkToken);
  if (team) {
    url.searchParams.set("checkout", "team");
    url.searchParams.set("quantity", String(team.quantity));
    url.searchParams.set("plan", team.interval);
  } else if (plan) url.searchParams.set("plan", plan);
  return team ? url.href : url.href + discountQuery(selection);
}

/** Where a sign-in click lands; after sign-in it returns to the pricing page. */
export function signInLinkUrl(
  origin: string,
  secret: string,
  plan: ProInterval | null,
  team?: TeamSelection,
  selection?: string,
) {
  const url = new URL("/signin/link", origin);
  url.searchParams.set("t", secret);
  url.searchParams.set(
    "next",
    team
      ? teamPricing(team) + "&resume=1"
      : individualPricing(plan, "resume") + discountQuery(selection),
  );
  return url.href;
}

/**
 * Off the request path: choose exactly one email for a confirmed start and
 * mint its token. The browser already has its neutral response. A buyer whose
 * payment arrived but isn't finished gets a plain payment-received note with no
 * link, whatever the address's route is now: nobody who has paid is sent to pay
 * again. No URL ever carries the email or its HMAC. The Rails mail
 * points at the public classic pricing page: no token, identity or capability.
 */
export async function planSignupStartEmail(
  input: {
    readonly emailNormalized: string;
    readonly plan: ProInterval | null;
    readonly team?: TeamSelection;
    readonly quote?: SignupQuote;
    readonly origin: string;
  },
  deps: SignupStartPlanDeps,
): Promise<SignupStartPlan> {
  const paid = async () => deps.hasHeldPayment(await deps.identityHmac(input.emailNormalized));
  const rails = async (): Promise<SignupStartPlan> => {
    if (await paid()) return { kind: "payment_received" };
    return input.team
      ? { kind: "team_support", url: new URL("/checkout/support", input.origin).href }
      : { kind: "rails_checkout", url: classicPricing(input.plan) };
  };
  const route = await deps.route(input.emailNormalized);
  if (route.kind === "rails") return rails();
  const now = deps.now();
  const signIn = async (): Promise<SignupStartPlan> => {
    const userId = await deps.existingUserId(input.emailNormalized);
    if (!userId) return rails();
    if (await paid()) return { kind: "payment_received" };
    const secret = await deps.issueSignInLink({ userId, now });
    return {
      kind: "sign_in",
      // The sign-in link alone is built on the sign-in origin; the checkout
      // and support links stay on input.origin, the site URL.
      url: signInLinkUrl(
        await deps.signInOrigin(),
        secret,
        input.plan,
        input.team,
        input.quote?.selection,
      ),
    };
  };
  if (route.kind === "existing_cb_account") return signIn();
  if (!(await deps.intentStoreReady())) return rails();
  if (await paid()) return { kind: "payment_received" };
  const issued = await deps.issueCheckoutLink({
    identityHmac: await deps.identityHmac(input.emailNormalized),
    ...(input.quote ? { quote: input.quote } : {}),
    emailNormalized: input.emailNormalized,
    now,
  });
  // Held since that check.
  if (issued.kind === "parked") return { kind: "payment_received" };
  // M7: paid and fulfilled since the route read. Its own account gets a
  // sign-in link; an address that account no longer has goes to Rails.
  if (issued.kind === "fulfilled") return signIn();
  return {
    kind: "continue_checkout",
    url: signupCheckoutUrl(
      input.origin,
      issued.linkToken,
      input.plan,
      input.team,
      input.quote?.selection,
    ),
  };
}

/** The pricing page offers the native start only to a signed-out individual
 * buyer with the flag on. Anything else renders exactly what main renders.
 */
export function nativeSignupOffered(input: {
  readonly individual: boolean;
  readonly signedIn: boolean;
  readonly enabled: boolean;
}) {
  return input.individual && !input.signedIn && input.enabled;
}
