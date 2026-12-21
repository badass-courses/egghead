import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { eq } from "drizzle-orm";
import { users } from "../db/schema";
import { normalizeLegacyIdentityEmail } from "../signup/legacy-identity-hmac";
import { isAsciiEmail, storedEmailIs } from "../signup/stored-email";
import {
  mysqlSignupRouteReaders,
  resolveMembershipIdentity,
  type SignupRoute,
  type SignupRouteReaders,
} from "../signup/signup-route";
import type { SqlQueryClient } from "../signup/legacy-identity-index";
import { getMembershipDatabase, getMembershipSqlClient } from "./database";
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
    // The collation folds case and accents, so only an exact stored address
    // names the account (PR 172 H3), as in routing's cbUserExists.
    cbUserIdForEmail: async (emailNormalized) => {
      const rows = await database()
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.email, emailNormalized))
        .limit(1);
      return rows.find((row) => storedEmailIs(row.email, emailNormalized))?.id ?? null;
    },
  };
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
    default: {
      const unhandled: never = route;
      return unhandled;
    }
  }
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
  const emailNormalized = normalizeSuppressionEmail(email);
  // ASCII is checked before lowercasing too: U+212A KELVIN SIGN lowercases to "k".
  if (
    !Array.from(email).every((char) => char.charCodeAt(0) <= 0x7f) ||
    !emailNormalized ||
    !isAsciiEmail(emailNormalized) ||
    normalizeLegacyIdentityEmail(emailNormalized) !== emailNormalized
  )
    return false;
  const route = await resolveMembershipIdentity({ emailNormalized, now }, readers);
  return routeClears(route, buyer, emailNormalized, readers);
}

/**
 * The billing check for an individual fresh-customer checkout, at its start
 * and again at fulfilment, signed-in or guest. True refuses: live or owing
 * egghead billing, or an ended-only history that routing's checks do not
 * clear at this moment. Rails can come back alive between start and payment,
 * so fulfilment passes the paid subscription and asks again.
 *
 * Team checkout and every other caller use the strict hasOverlappingBilling.
 */
export async function checkoutBillingRefused(
  stripe: StripePaymentAdapter["stripe"],
  email: string,
  buyer: LapsedBuyer,
  options: {
    readonly customerId?: string | undefined;
    readonly paidSubscriptionId?: string | undefined;
    /** Built only for an ended-only history: no other answer reads routing. */
    readonly readers: () => LapsedReturnerReaders;
    readonly now?: number;
  },
): Promise<boolean> {
  const billing = await billingOverlap(
    stripe,
    email,
    options.customerId,
    options.paidSubscriptionId,
  );
  if (billing !== "ended") return billing === "overlap";
  return !(await lapsedReturnerCleared(email, buyer, options.readers(), options.now ?? Date.now()));
}
