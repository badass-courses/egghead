import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { eq } from "drizzle-orm";
import { users } from "../db/schema";
import { normalizeLegacyIdentityEmail } from "../signup/legacy-identity-hmac";
import { isAsciiEmail, storedEmailIs } from "../signup/stored-email";
import {
  mysqlSignupRouteReaders,
  resolveMembershipIdentity,
  SignupRouteReadFailed,
  type RailsRouteReason,
  type SignupRoute,
  type SignupRouteReaders,
} from "../signup/signup-route";
import type { SqlQueryClient } from "../signup/legacy-identity-index";
import { getMembershipDatabase, getMembershipSqlClient } from "./database";
import type { PlanOwner } from "@egghead/core/own-plan";
import { billingOverlap } from "./pilot";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";

/** Who is buying: a guest, or the signed-in CB user with this id. */
export type LapsedBuyer =
  | { readonly kind: "guest" }
  | { readonly kind: "signed-in"; readonly userId: string };

export type LapsedReturnerReaders = SignupRouteReaders & {
  /** The id of the CB account stored under exactly this address, or null. */
  readonly cbUserIdForEmail: (emailNormalized: string) => Promise<string | null>;
};

type MembershipDatabase = ReturnType<typeof getMembershipDatabase>;

/**
 * Routing's own readers over `client`, plus the account lookup on `database`,
 * opened only when a route names an existing account.
 */
export function lapsedReturnerReaders(
  client: SqlQueryClient,
  database: () => MembershipDatabase,
): LapsedReturnerReaders {
  return {
    ...mysqlSignupRouteReaders(client),
    cbUserIdForEmail: async (emailNormalized) => {
      try {
        // A few rows, in case the live index lets the collation fold more than
        // one onto this address. If more than five rows fold onto this
        // address and the exact one isn't among the first five, this gives
        // null: no account, so the signed-in buyer is refused (fails closed).
        const rows = await database()
          .select({ id: users.id, email: users.email })
          .from(users)
          .where(eq(users.email, emailNormalized))
          .limit(5);
        return exactAccountId(rows, emailNormalized);
      } catch {
        throw new SignupRouteReadFailed("cb_user_read_failed");
      }
    },
  };
}

/** The collation folds case and accents, so only an exact stored address
 * names the account (PR 172 H3), as in routing's cbUserExists. */
export function exactAccountId(
  rows: readonly { readonly id: string; readonly email: string }[],
  emailNormalized: string,
): string | null {
  return rows.find((row) => storedEmailIs(row.email, emailNormalized))?.id ?? null;
}

/** Production readers: the membership writer's primary pool. */
export function runtimeLapsedReturnerReaders(): LapsedReturnerReaders {
  return lapsedReturnerReaders(getMembershipSqlClient(), getMembershipDatabase);
}

/**
 * Whether routing's answer lets this buyer take a fresh CB customer. An
 * explicit allowlist over every route kind:
 * - a guest only when routing would send the address to CB as a new or linked
 *   account. An existing CB account signs in and buys signed in instead;
 * - a signed-in buyer only when the address is their own CB account;
 * - `rails` never.
 */
async function routeClears(
  route: SignupRoute,
  buyer: LapsedBuyer,
  emailNormalized: string,
  readers: LapsedReturnerReaders,
): Promise<boolean> {
  switch (route.kind) {
    case "rails":
      return false;
    case "cb_new":
    case "cb_link":
      return buyer.kind === "guest";
    case "existing_cb_account":
      return (
        buyer.kind === "signed-in" &&
        (await readers.cbUserIdForEmail(emailNormalized)) === buyer.userId
      );
    default:
      return neverClears(route);
  }
}

/** Compile-time exhaustiveness: an unknown route kind at runtime never clears. */
function neverClears(_route: never): false {
  return false;
}

/**
 * The second half of a lapsed Rails payer's fresh-customer checkout, run only
 * when billingOverlap found ended egghead subscriptions and nothing else.
 * Stripe says the old plan ended; this asks the same questions routing asks:
 * - any suppression row, lifted or not (a lift restores Rails access, not a
 *   CB purchase);
 * - the legacy index, read only from a fresh, completed run under this key.
 *   It is the tiebreaker: a live Rails subscription there refuses even when
 *   Stripe shows the plan ended, and an unavailable or ambiguous index
 *   refuses too.
 * Then routeClears decides by route kind and buyer.
 *
 * Normalisation differs from billingOverlap on purpose. Stripe is searched by
 * the address as given and trimmed and lowercased, to find every old
 * customer. Clearance is stricter: a non-ASCII address, or one routing would
 * normalise differently, refuses, because the index and suppression rows are
 * keyed by routing's normalisation.
 * Read failures throw a value-free SignupRouteReadFailed; never a clearance.
 */
export async function lapsedReturnerCleared(
  email: string,
  buyer: LapsedBuyer,
  readers: LapsedReturnerReaders,
  now: number,
): Promise<boolean> {
  const emailNormalized = routableEmail(email);
  if (emailNormalized === null) return false;
  const route = await resolveMembershipIdentity({ emailNormalized, now }, readers);
  return routeClears(route, buyer, emailNormalized, readers);
}

/** The address as routing keys it, or null for one it can't look up. */
function routableEmail(email: string): string | null {
  const emailNormalized = normalizeSuppressionEmail(email);
  // ASCII is checked before lowercasing too: U+212A KELVIN SIGN lowercases to "k".
  if (
    !Array.from(email).every((char) => char.charCodeAt(0) <= 0x7f) ||
    !emailNormalized ||
    !isAsciiEmail(emailNormalized) ||
    normalizeLegacyIdentityEmail(emailNormalized) !== emailNormalized
  )
    return null;
  return emailNormalized;
}

/** Why an account the import never linked may not buy, or null when it may. */
export type UnlinkedRefusal =
  | RailsRouteReason
  /** Routing can't look this address up. */
  | "address_unsupported"
  /** Routing finds no account stored under exactly this address. */
  | "account_not_found";

/**
 * An account with no Rails id: made by a purchase here or a team invite.
 * paysOnOldSite finds plans through the import, so it can't see one that the
 * same person has on the old site. This asks by address instead, with routing's
 * own reads. Read failures throw a value-free SignupRouteReadFailed.
 */
export async function unlinkedBuyerRefusal(
  email: string,
  readers: SignupRouteReaders,
  now: number,
): Promise<UnlinkedRefusal | null> {
  const emailNormalized = routableEmail(email);
  if (emailNormalized === null) return "address_unsupported";
  const route = await resolveMembershipIdentity({ emailNormalized, now }, readers);
  if (route.kind === "rails") return route.reason;
  return route.kind === "existing_cb_account" ? null : "account_not_found";
}

/** Why the billing check refused, for the log: `owes` is an ended plan whose
 * customer still owes money, `disputed` one of their own whose payment was ever
 * disputed, `unmatched-plan` one on their customer that we can't tie to them,
 * `stripe-history` anything else. */
export type BillingRefusal = {
  readonly refused: "owes" | "disputed" | "unmatched-plan" | "stripe-history";
};
/** The billing check's answer: `lapsed` is a clearance that needed routing. */
export type CheckoutBilling = BillingRefusal | "clear" | "lapsed";

/**
 * The billing check for an individual fresh-customer checkout, at its start
 * and again at fulfilment, signed-in or guest:
 * - a refusal: live or owing egghead billing, or a history routing's checks
 *   do not clear at this moment;
 * - `lapsed`: an ended-only history routing cleared. A signed-in start stamps
 *   its session (LAPSED_RETURNER_MARK) so fulfilment routes again;
 * - `clear`: no egghead billing, and no stamp.
 * Rails can come back alive between start and payment, so fulfilment passes
 * the paid subscription and asks again. A stamped session (`stamped`) routes
 * even when the old customers no longer show up and the history reads
 * `none`: the start's clearance rested on routing, so fulfilment's must too.
 *
 * Team checkout and every other caller use the stricter strictBilling.
 */
export async function checkoutBilling(
  stripe: StripePaymentAdapter["stripe"],
  email: string,
  buyer: LapsedBuyer,
  options: {
    readonly customerId?: string | undefined;
    readonly paidSubscriptionId?: string | undefined;
    /** Built only when routing runs: no other answer reads it. */
    readonly readers: () => LapsedReturnerReaders;
    /** Fulfilment of a session its start stamped as a lapsed returner. */
    readonly stamped?: boolean;
    /** The customers `email` reaches, when the caller already listed them. */
    readonly reached?: ReadonlySet<string> | undefined;
    /** Lets this person buy again after their own plan on `customerId` ended. */
    readonly owner?: PlanOwner | undefined;
    readonly now?: number;
  },
): Promise<CheckoutBilling> {
  const billing = await billingOverlap(
    stripe,
    email,
    options.customerId,
    options.paidSubscriptionId,
    options.reached,
    options.owner,
  );
  if (billing === "owes" || billing === "disputed") return { refused: billing };
  if (billing === "unmatched") return { refused: "unmatched-plan" };
  if (billing === "overlap") return { refused: "stripe-history" };
  if (billing === "none" && !options.stamped) return "clear";
  const cleared = await lapsedReturnerCleared(
    email,
    buyer,
    options.readers(),
    options.now ?? Date.now(),
  );
  return cleared ? "lapsed" : { refused: "stripe-history" };
}

/** True refuses: the guest ports' view of checkoutBilling. */
export async function checkoutBillingRefused(
  ...input: Parameters<typeof checkoutBilling>
): Promise<boolean> {
  return typeof (await checkoutBilling(...input)) === "object";
}
