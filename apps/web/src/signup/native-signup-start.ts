import { returnQuery } from "@egghead/core/content-return";
import type { SignupQuote } from "./signup-discount";
import { teamPricing, type TeamSelection } from "../subscriptions/team-pricing";
import type { ProInterval } from "../subscriptions/public-offer";
import { discountQuery } from "@egghead/core/membership-offer";
import { classicPricing, individualPricing } from "../subscriptions/individual-pricing";
import type { HoldLift, LimitedEmail } from "../coursebuilder/send-window";
import type { IssueCheckoutLink } from "./native-signup-intent-store";
import type { SignupLinkEmailKind } from "./signup-emails";
import type { RailsRouteReason, SignupRoute } from "./signup-route";
import { knownErrorCode } from "../db/known-error-code";
import { reportSubscriptionWarning } from "../subscriptions/alerts";

export type SignupStartPlanDeps = {
  /** Slice 1's start-time route, read fresh. Throws on a suppression or CB read failure. */
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  /** False while egghead_NativeSignupIntent is absent: route to Rails, never error. */
  readonly intentStoreReady: () => Promise<boolean>;
  readonly identityHmac: (emailNormalized: string) => Promise<string>;
  /** True while a paid order for this identity waits on access, Support or a
   * retry. Throws when it can't be read, so nothing is sent. */
  readonly hasHeldPayment: (identityHmac: string) => Promise<boolean>;
  /** True while egghead.io still runs the classic checkout. */
  readonly classicSells: () => boolean;
  /** One held-signup email per address in a short window. */
  readonly reserveSend: (emailNormalized: string, now: Date) => Promise<boolean>;
  /** Three checkout links, three sign-in links and three payment notes per address
   * in 15 minutes, each counted on its own. */
  readonly allowEmail: (kind: LimitedEmail, emailNormalized: string, now: Date) => Promise<boolean>;
  /** False when this press of the button has been here already: a browser sent the same
   * request again, and the first one's email is on its way. */
  readonly firstRequest: (press: string, emailNormalized: string, now: Date) => Promise<boolean>;
  /** This start's email goes now, so the same press sends no other. Never throws. */
  readonly emailSent: () => Promise<void>;
  /** This start's email certainly didn't go, so it doesn't count. Never throws. */
  readonly giveBackEmail: () => Promise<void>;
  /** Today's one lift of Postmark's hold on this address. */
  readonly liftHold: HoldLift;
  readonly issueCheckoutLink: (input: {
    readonly identityHmac: string;
    readonly quote?: SignupQuote;
    readonly emailNormalized: string;
    readonly now: Date;
  }) => Promise<IssueCheckoutLink>;
  /** For a blocked address: the link that lets its owner back in and then leads to `next`,
   * or why they can't be taken, or null when nothing is to be sent. No function at all
   * while nobody may lift a block, and then nothing is read for one. */
  readonly blockedReturn:
    | ((emailNormalized: string, next: string, now: Date) => Promise<BlockedReturn | null>)
    | null;
  readonly existingUserId: (emailNormalized: string) => Promise<string | null>;
  readonly issueSignInLink: (input: {
    readonly userId: string;
    readonly now: Date;
  }) => Promise<string>;
  /** The origin sign-in links are built on: the one the click check uses. */
  readonly signInOrigin: () => Promise<string>;
  readonly now: () => Date;
};

export type BlockedReturn =
  | { readonly kind: "link"; readonly url: string }
  | { readonly kind: "held"; readonly reason: RailsRouteReason };

export type SignupStartPlan =
  /** `blocked`: to an address that is blocked, which no other email here may reach. */
  | { readonly kind: SignupLinkEmailKind; readonly url: string; readonly blocked?: true }
  /** No link and no token: Support owns a parked paid intent (Sol r2 a3). */
  | { readonly kind: "payment_received" };

/** Why native signup can't take this start: a route's reason, or one found here. */
type HeldReason = RailsRouteReason | "account_moved" | "intent_store_missing";

/** A member was moved off this address, or paid here and moved since. */
const MOVED: ReadonlySet<HeldReason> = new Set(["former_address", "account_moved"]);

/** These pass on their own or once we fix something, so trying again later makes sense. */
const UNAVAILABLE: ReadonlySet<HeldReason> = new Set([
  "index_unavailable",
  "old_plan_unread",
  "flag_off",
  "intent_store_missing",
]);

/** Where a continue-to-checkout click lands. The token is the only identity. */
export function signupCheckoutUrl(
  origin: string,
  linkToken: string,
  plan: ProInterval | null,
  team?: TeamSelection,
  selection?: string,
  returnTo?: string | null,
) {
  const url = new URL("/signup/checkout", origin);
  url.searchParams.set("t", linkToken);
  if (team) {
    url.searchParams.set("checkout", "team");
    url.searchParams.set("quantity", String(team.quantity));
    url.searchParams.set("plan", team.interval);
  } else if (plan) url.searchParams.set("plan", plan);
  return team ? url.href : url.href + discountQuery(selection) + returnQuery(returnTo);
}

/** Back to the plan they chose, once they are signed in. */
const signInNext = (
  plan: ProInterval | null,
  team?: TeamSelection,
  selection?: string,
  returnTo?: string | null,
) =>
  team
    ? teamPricing(team) + "&resume=1"
    : individualPricing(plan, "resume", returnTo) + discountQuery(selection);

/** Where a sign-in click lands; after sign-in it returns to the pricing page. */
export function signInLinkUrl(
  origin: string,
  secret: string,
  plan: ProInterval | null,
  team?: TeamSelection,
  selection?: string,
  returnTo?: string | null,
) {
  const url = new URL("/signin/link", origin);
  url.searchParams.set("t", secret);
  url.searchParams.set("next", signInNext(plan, team, selection, returnTo));
  return url.href;
}

/**
 * Off the request path: choose exactly one email for a confirmed start and
 * mint its token. The browser already has its neutral response. A buyer whose
 * payment arrived but isn't finished gets a plain payment-received note with no
 * link, whatever the address's route is now: nobody who has paid is sent to pay
 * again. No URL ever carries the email or its HMAC.
 *
 * Someone native signup can't take is held. While classic checkout sells, the
 * mail points at its public pricing page: no token, identity or capability. An
 * address a member was moved off is the exception, because their membership is
 * here. Once this site is egghead.io, a held address with an account gets a
 * sign-in link, and any other gets a short note with Support's address. The note
 * never says which other address an account might use.
 *
 * A blocked address gets nothing, unless its owner may lift the block: then the sign-in
 * link that does it, whatever else is true of the address, and it leads back to the plan.
 *
 * The links made here and the payment note have a limit for their address, checked
 * before a link is made. Past it nothing is sent, and the last link emailed still
 * works. Nor is anything sent for a press of the button that was here already.
 */
export async function planSignupStartEmail(
  input: {
    readonly emailNormalized: string;
    readonly plan: ProInterval | null;
    readonly team?: TeamSelection;
    readonly quote?: SignupQuote;
    /** The lesson or course they came from. */
    readonly returnTo?: string | null | undefined;
    readonly origin: string;
    /** The form's name for this press of "Send the link", when a form started this. */
    readonly press?: string | undefined;
  },
  deps: SignupStartPlanDeps,
): Promise<SignupStartPlan | null> {
  const started = deps.now();
  const route = await deps.route(input.emailNormalized);
  // Taken after that read, so a server that dies in it holds nothing. The seconds count
  // from before it: a slow read must not hold the press past the browser's next request.
  if (
    input.press !== undefined &&
    !(await deps.firstRequest(input.press, input.emailNormalized, started))
  )
    return null;
  const page = (path: string) => new URL(path, input.origin).href;
  const hasPaid = async () => deps.hasHeldPayment(await deps.identityHmac(input.emailNormalized));
  const now = deps.now();
  const signInAs = async (userId: string): Promise<SignupStartPlan> => {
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
        input.returnTo,
      ),
    };
  };
  /** Anyone who is sent this has paid, so the first one always goes. */
  const received = async (): Promise<SignupStartPlan | null> =>
    (await deps.allowEmail("payment", input.emailNormalized, now))
      ? { kind: "payment_received" }
      : null;
  /** The payment is read after the account, so one that lands meanwhile is seen. If the
   * account can't be read, someone who has paid still hears that we have it. An order
   * finished between the two reads made the account and is no longer a held payment, so
   * with neither found, the account is read once more. If that read fails, the start
   * fails with nothing sent or counted, and they can try again: guessing "no account"
   * could tell someone who has just paid that they can't buy. */
  const accountUnlessPaid = async (): Promise<{ readonly userId: string | null } | "paid"> => {
    const account = await deps.existingUserId(input.emailNormalized).then(
      (userId) => ({ userId }),
      (error: unknown) => ({ error }),
    );
    if (await hasPaid()) {
      if ("error" in account)
        try {
          reportSubscriptionWarning("signup-account-unread", {
            code: knownErrorCode(account.error),
          });
        } catch {
          // A logging failure must not cost them the note.
        }
      return "paid";
    }
    if ("error" in account) throw account.error;
    return account.userId ? account : { userId: await deps.existingUserId(input.emailNormalized) };
  };
  const signInWithin = async (userId: string): Promise<SignupStartPlan | null> =>
    (await deps.allowEmail("signin", input.emailNormalized, now)) ? signInAs(userId) : null;
  const held = async (reason: HeldReason): Promise<SignupStartPlan | null> => {
    // Delivery refuses an erased address, so read, mint and count nothing for it.
    if (reason === "suppressed") return null;
    const support = { kind: "team_support", url: page("/checkout/support") } as const;
    if (deps.classicSells()) {
      if (await hasPaid()) return received();
      if (input.team) return support;
      if (!MOVED.has(reason)) return { kind: "rails_checkout", url: classicPricing(input.plan) };
    }
    try {
      reportSubscriptionWarning("signup-held", { reason, team: input.team ? "yes" : "no" });
    } catch {
      // A logging failure must not cost them the email.
    }
    // Both are read before the window is taken: a failed read must not use it up. A
    // payment doesn't wait for the window: the email that took it may have said they
    // can't buy.
    if (input.team) {
      if (await hasPaid()) return received();
      return (await deps.reserveSend(input.emailNormalized, now)) ? support : null;
    }
    const account = await accountUnlessPaid();
    if (account === "paid") return received();
    // Counted with their other sign-in links, and like those it goes when the count fails.
    if (account.userId) return signInWithin(account.userId);
    if (!(await deps.reserveSend(input.emailNormalized, now))) return null;
    return UNAVAILABLE.has(reason)
      ? { kind: "checkout_unavailable", url: page("/pricing") }
      : { kind: "checkout_help", url: page("/login") };
  };
  const signIn = async (): Promise<SignupStartPlan | null> => {
    const account = await accountUnlessPaid();
    if (account === "paid") return received();
    return account.userId ? signInWithin(account.userId) : held("account_moved");
  };
  const blocked = async (): Promise<SignupStartPlan | null> => {
    // Whoever paid and was blocked since is Support's.
    if (!deps.blockedReturn || deps.classicSells() || (await hasPaid())) return null;
    const next = signInNext(input.plan, input.team, input.quote?.selection, input.returnTo);
    const back = await deps.blockedReturn(input.emailNormalized, next, now);
    if (!back) return null;
    if (back.kind === "link") return { kind: "sign_in", url: back.url, blocked: true };
    const note = await held(back.reason);
    return note && "url" in note ? { ...note, blocked: true } : null;
  };
  if (route.kind === "rails") return route.reason === "suppressed" ? blocked() : held(route.reason);
  if (route.kind === "existing_cb_account") return signIn();
  if (!(await deps.intentStoreReady())) return held("intent_store_missing");
  if (await hasPaid()) return received();
  // Before it is made: a new link ends the last one, which must still work.
  if (!(await deps.allowEmail("checkout", input.emailNormalized, now)))
    // Someone at the limit has a link open, so they may have paid since that check.
    return (await hasPaid()) ? received() : null;
  const issued = await deps.issueCheckoutLink({
    identityHmac: await deps.identityHmac(input.emailNormalized),
    ...(input.quote ? { quote: input.quote } : {}),
    emailNormalized: input.emailNormalized,
    now,
  });
  // Held since that check.
  if (issued.kind === "parked") return received();
  // M7: paid and fulfilled since the route read. Its own account gets a
  // sign-in link; an address that account no longer has is held.
  if (issued.kind === "fulfilled") return signIn();
  return {
    kind: "continue_checkout",
    url: signupCheckoutUrl(
      input.origin,
      issued.linkToken,
      input.plan,
      input.team,
      input.quote?.selection,
      input.returnTo,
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
