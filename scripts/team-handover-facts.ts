// Team seats S5 runner: one fresh snapshot per customer (s5-runner-scoping.svx §1).
//
// Every fact is read fresh for every step: the live marker, every subscription
// on the customer (ended ones included), billing in flight, the newest Stripe
// event, Rails' rows and holders. Nothing comes from a cache or a stored row,
// and nothing is defaulted: a fact that can't be read makes the whole gather
// `ok: false` with a value-free code, which the loop treats as a hold.
//
// The same gather feeds the machine (`TransitionFacts`), adoption (its input)
// and the canary rules (`CanaryFacts`), so eligibility and the run agree.
import { z } from "zod";
import type { SubscriptionSnapshot } from "../apps/web/src/subscriptions/lifecycle";
import { readBillingInFlight } from "../apps/web/src/subscriptions/ownership/billing-in-flight";
import type { StripeSubscriptionStatus } from "../apps/web/src/subscriptions/ownership/access-rule";
import type {
  SubscriptionFacts,
  TransitionFacts,
} from "../apps/web/src/subscriptions/ownership/machine";
import {
  getStripeSubscriptionCurrentPeriodEnd,
  getStripeSubscriptionQuantity,
} from "../apps/web/src/subscriptions/stripe";
import { normalizeStripeBillingSnapshot } from "../apps/web/src/subscriptions/stripe-billing";
import type { CanaryFacts } from "./team-handover-canary";
import type { Gathered } from "./team-handover-loop";
import { rosterDrift } from "../apps/web/src/subscriptions/handover-adoption";
import type { RosterFacts } from "../apps/web/src/subscriptions/handover-adoption";
import { RailsReadError, type RailsSubscriptionFacts } from "./team-handover-rails";
import { RunnerStripeReadError, type RunnerStripe } from "./team-handover-stripe";

/** How far back the newest-event read looks; far past the 10-minute settle guard. */
export const EVENT_LOOKBACK_SECONDS = 60 * 60;

/** Adoption's input, as `previewHandover` and `adoptHandedOver` take it. */
export type AdoptionInput = {
  readonly stripeSubscriptionId: string;
  readonly stripeCustomerId: string;
  readonly productId: string;
  readonly railsHolders: number;
  /** Rails' holders' user ids, for adoption's identity check (M1). */
  readonly railsHolderIds: readonly string[];
  readonly billingInFlight: boolean;
  readonly scheduleActive: boolean;
  readonly snapshot: SubscriptionSnapshot;
  /** The reviewed map's Rails source for this subscription, checked against the Rails row. */
  readonly railsSourceId: string;
};

/** The canary facts this gather can know; the preview adds guards and holds. */
export type CanaryBase = Omit<
  CanaryFacts,
  "guards" | "holds" | "mapRows" | "addedHere" | "takenOffHere"
>;

export type CustomerFacts = Gathered<AdoptionInput> & { readonly canary?: CanaryBase };

export type FactsPorts = {
  readonly stripe: Pick<
    RunnerStripe,
    | "readLive"
    | "customer"
    | "subscriptions"
    | "lastEventAt"
    | "invoiceStatus"
    | "defaultPortalPrices"
    | "billing"
  >;
  readonly rails: (
    stripeSubscriptionIds: readonly string[],
  ) => Promise<ReadonlyMap<string, RailsSubscriptionFacts>>;
  /** Who is on the imported team here, for a Rails source; null when truncated (M1). */
  readonly roster: (railsSourceId: string) => Promise<RosterFacts | null>;
  /** How many of these Rails users have no account here. */
  readonly withoutAccount: (railsUserIds: readonly string[]) => Promise<number>;
  /** Stripe's clock is the marker's; this one only names the snapshot's event. */
  readonly now: () => number;
};

export type Candidate = {
  readonly customerId: string;
  readonly stripeSubscriptionId: string;
  /** The reviewed map row's Rails source. */
  readonly railsSourceId: string;
  readonly productId: string;
};

const STATUSES: ReadonlySet<string> = new Set<StripeSubscriptionStatus>([
  "active",
  "past_due",
  "trialing",
  "unpaid",
  "canceled",
  "paused",
  "incomplete",
  "incomplete_expired",
]);
const isStatus = (value: unknown): value is StripeSubscriptionStatus =>
  typeof value === "string" && STATUSES.has(value);

const subscriptionSchema = z
  .object({
    id: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
    status: z.string(),
    customer: z.union([z.string(), z.object({ id: z.string() }).passthrough()]),
    schedule: z.unknown().optional(),
    pending_update: z.unknown().optional(),
    discount: z.unknown().optional(),
    discounts: z.array(z.unknown()).optional(),
    latest_invoice: z
      .union([z.string(), z.object({ id: z.string() }).passthrough()])
      .nullable()
      .optional(),
    items: z.object({
      data: z.array(
        z
          .object({
            price: z
              .object({
                id: z.string(),
                recurring: z.object({ interval: z.string() }).passthrough().nullable().optional(),
              })
              .passthrough(),
          })
          .passthrough(),
      ),
    }),
  })
  .passthrough();
const customerDiscount = z.object({ discount: z.unknown().optional() }).passthrough();

const present = (value: unknown) => value !== undefined && value !== null;
const idOf = (value: string | { id: string } | null | undefined) =>
  value === null || value === undefined ? null : typeof value === "string" ? value : value.id;

/** A value-free code for whatever stopped the gather. */
function missingCode(error: unknown) {
  if (error instanceof RunnerStripeReadError) return `stripe-${error.code}`;
  if (error instanceof RailsReadError) return `rails-${error.code}`;
  if (error instanceof z.ZodError) return "facts-shape";
  return "facts-unreadable";
}

let snapshotSequence = 0;

/** Gather everything for one candidate. Never throws: a missing fact is `ok: false`. */
export async function gatherCustomer(
  ports: FactsPorts,
  candidate: Candidate,
): Promise<CustomerFacts> {
  try {
    return await gatherOrThrow(ports, candidate);
  } catch (error) {
    return { ok: false, missing: missingCode(error) };
  }
}

async function gatherOrThrow(ports: FactsPorts, candidate: Candidate): Promise<CustomerFacts> {
  const { stripe } = ports;
  const { customerId, stripeSubscriptionId } = candidate;
  const [live, rawSubscriptions, billing, customer] = await Promise.all([
    stripe.readLive(customerId),
    stripe.subscriptions(customerId),
    readBillingInFlight(stripe.billing, customerId),
    stripe.customer(customerId),
  ]);
  const subscriptions = rawSubscriptions.map((raw) => ({
    raw,
    parsed: subscriptionSchema.parse(raw),
  }));
  // The event lookback and the snapshot are Stripe time; without it, unreadable.
  const readAt = live.landedAt;
  if (readAt === null) return { ok: false, missing: "stripe-time-missing" };
  const team = subscriptions.find(({ parsed }) => parsed.id === stripeSubscriptionId);
  if (!team) return { ok: false, missing: "team-subscription-missing" };
  if (subscriptions.some(({ parsed }) => idOf(parsed.customer) !== customerId))
    return { ok: false, missing: "subscription-customer-mismatch" };
  const [lastStripeEventAt, rails, portalPrices] = await Promise.all([
    stripe.lastEventAt(customerId, readAt - EVENT_LOOKBACK_SECONDS),
    ports.rails(subscriptions.map(({ parsed }) => parsed.id)),
    stripe.defaultPortalPrices(),
  ]);
  const railsTeam = rails.get(stripeSubscriptionId);
  if (!railsTeam) return { ok: false, missing: "rails-row-missing" };
  if (railsTeam.sourceId !== candidate.railsSourceId)
    return { ok: false, missing: "rails-source-mismatch" };
  const roster = await ports.roster(candidate.railsSourceId);
  if (roster === null) return { ok: false, missing: "roster-truncated" };
  // The roster CourseBuilder would adopt is Rails' members, by identity (M1). Whoever an
  // operator changed here is left out on both sides, as adoption does: Rails doesn't know.
  const changedIds = new Set(roster.changedIds);
  const projected = !rosterDrift(
    railsTeam.holderIds.filter((railsId) => !changedIds.has(railsId)),
    roster.rosterIds,
  );
  // Why it differs, for whoever reads the list: Rails may list somebody deleted here.
  const known = new Set(roster.rosterIds);
  const withoutAccount = projected
    ? 0
    : await ports.withoutAccount(
        railsTeam.holderIds.filter((railsId) => !changedIds.has(railsId) && !known.has(railsId)),
      );
  // Then the team is who is on it here, not whom Rails still lists.
  const here =
    roster.changed > 0
      ? { people: roster.people, ownerIsMember: roster.ownerIsMember }
      : { people: railsTeam.holders, ownerIsMember: railsTeam.ownerHolders > 0 };

  const facts: SubscriptionFacts[] = subscriptions.map(({ raw, parsed }) => {
    if (!isStatus(parsed.status)) throw new RunnerStripeReadError("status-unknown");
    const quantity = getStripeSubscriptionQuantity(raw);
    if (quantity === null) throw new RunnerStripeReadError("quantity-unreadable");
    const railsRow = rails.get(parsed.id);
    const isTeam = parsed.id === stripeSubscriptionId;
    return {
      subscriptionId: parsed.id,
      status: parsed.status,
      paidThroughAt: getStripeSubscriptionCurrentPeriodEnd(raw),
      // Holders on the side that owns it now: Rails' account_member users, or for
      // this team the people on it here, once an operator changed one of them.
      seats: { quantity, holders: isTeam ? here.people : (railsRow?.holders ?? 0) },
      // No Rails row means Rails grants nothing from it.
      railsEnabled: railsRow?.railsEnabled ?? false,
      team: isTeam
        ? {
            // The imported roster is Rails' members, person for person (M1).
            seatsProjectedToCb: projected,
            pendingSeatChange: present(parsed.pending_update),
          }
        : null,
    };
  });
  const transition: TransitionFacts = {
    billingInFlight: billing,
    liveMarker: live.marker,
    subscriptions: facts,
    lastStripeEventAt,
    acceptAccessChange: false,
  };
  snapshotSequence += 1;
  const snapshot = normalizeStripeBillingSnapshot(team.raw, {
    id: `handover-runner-${readAt}-${snapshotSequence}`,
    createdAt: readAt,
    observedAt: ports.now() * 1000,
    kind: "subscription_update",
  });
  const inFlight =
    !billing.complete ||
    billing.openInvoices > 0 ||
    billing.pendingInvoiceItems > 0 ||
    billing.openDisputes > 0 ||
    billing.refundsInFlight > 0;
  const adoption: AdoptionInput = {
    stripeSubscriptionId,
    stripeCustomerId: customerId,
    productId: candidate.productId,
    railsHolders: railsTeam.holders,
    railsHolderIds: railsTeam.holderIds,
    billingInFlight: inFlight,
    scheduleActive: billing.activeSubscriptionSchedules > 0,
    snapshot,
    railsSourceId: candidate.railsSourceId,
  };
  const { parsed } = team;
  const [item] = parsed.items.data;
  const latestInvoice = idOf(parsed.latest_invoice);
  const lastInvoicePaid =
    latestInvoice !== null && (await stripe.invoiceStatus(latestInvoice)) === "paid";
  const interval = item?.price.recurring?.interval;
  const canary: CanaryBase = {
    customerId,
    subscriptionId: stripeSubscriptionId,
    people: here.people,
    seats: snapshot.seatsReported === true ? snapshot.seats : null,
    ownerOnly: here.people === 0 || (here.people === 1 && here.ownerIsMember),
    ownerIsMember: here.ownerIsMember,
    withoutAccount,
    // Every member mapped is adoption's `roster_unmapped` hold; the preview supplies it.
    membersMapped: true,
    hasDiscount:
      present(parsed.discount) ||
      (parsed.discounts?.length ?? 0) > 0 ||
      present(customerDiscount.parse(customer).discount),
    scheduleAttached: present(parsed.schedule) || billing.activeSubscriptionSchedules > 0,
    billingInFlight: inFlight,
    interval: interval === "month" || interval === "year" ? interval : "other",
    priceInPortal: item !== undefined && portalPrices.has(item.price.id),
    lastInvoicePaid,
    renewsAt: getStripeSubscriptionCurrentPeriodEnd(team.raw),
    railsTeams: facts.filter((entry) => entry.railsEnabled).length,
  };
  return { ok: true, transition, adoption, canary };
}
