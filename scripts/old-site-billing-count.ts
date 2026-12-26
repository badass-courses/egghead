// Read-only count of running plans bought on the old site: who gets the billing
// button, and why the others don't. It asks the button's own lookup
// (`importedPortal`), so the count is what members would see.
//
//   GRANT_REPLAY_CB_READER_URL   SELECT-only database URL
//   GRANT_REPLAY_STRIPE_KEY      restricted key: read subscriptions, customers
//   EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY   optional; adds the block-list count
//
//   pnpm exec tsx --tsconfig apps/web/tsconfig.json \
//     scripts/old-site-billing-count.ts --ids-file /private/dir/ids.json
//
// It prints counts and dates only. Ids go to the private file (0600, outside the
// repository, must not exist yet), which holds no addresses. Stripe gets GETs
// and the database SELECTs. Errors carry a name, never a value.
import { lstat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isEggheadSubscription } from "@egghead/core/egghead-tenant";
import { createSuppressionCheck } from "@egghead/core/erasure-suppression";
import { customerOwner, RUNNING_PLAN_STATUSES } from "@egghead/core/rails-portal";
import mysql from "mysql2/promise";
import { z } from "zod";
import {
  ACCESS_ENTITLEMENT_ROWS_SQL,
  entitlementGrantsAccess,
} from "../apps/web/src/access/evaluate";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
} from "../apps/web/src/subscriptions/access";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { IMPORTED_GRANT_SOURCE } from "../apps/web/src/subscriptions/grants/policy";
import { getGrantPeriodEnd } from "../apps/web/src/subscriptions/grants/provider-period";
import { snapshotMysqlOptions } from "../apps/web/src/subscriptions/grants/read-snapshot";
import { replayGetFetch } from "../apps/web/src/subscriptions/grants/replay-fetch";
import {
  importedPlanOwner,
  importedPortal,
  isGiftPlan,
  isStandInPlan,
  planPayers,
  type CustomerPlan,
  type ImportedPortal,
  type ImportedRefusal,
  type ReadStripe,
  type StripePlan,
} from "../apps/web/src/subscriptions/imported-portal";
import type { RenewalSql } from "../apps/web/src/subscriptions/renewal/journal";
import { scopedStripeFetch } from "../apps/web/src/subscriptions/shadow/stripe-reader";
import { handoverState, isTeamSubscription } from "../apps/web/src/subscriptions/team-contracts";
import { privateBridgePath, writeBridgePrivate } from "./access-bridge-private";

const DAY = 86_400;
const LANES = 6;

/** What a listing needs before its running plans are read in full. */
const anyPlan = z.looseObject({ id: z.string(), status: z.string() });
const runs = ({ status }: { status: string }) =>
  RUNNING_PLAN_STATUSES.some((running) => running === status);
const customerPlan = z
  .object({ id: z.string(), metadata: z.record(z.string(), z.string()) })
  .transform(({ id, metadata }): CustomerPlan => ({ id, userId: metadata["userId"] ?? null }));
const runningPlan = z
  .object({
    id: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
    status: z.enum(RUNNING_PLAN_STATUSES),
    livemode: z.literal(true),
    customer: z.object({ id: z.string().regex(/^cus_[A-Za-z0-9_]+$/) }).passthrough(),
    metadata: z.record(z.string(), z.string()),
    cancel_at_period_end: z.boolean(),
    cancel_at: z.number().nullable(),
    items: z.object({
      data: z.array(
        z
          .object({
            quantity: z.number().optional(),
            price: z.object({ product: z.string() }).passthrough(),
          })
          .passthrough(),
      ),
    }),
  })
  .passthrough();
export type RunningPlan = z.infer<typeof runningPlan>;

/** A cut-off or garbled body ends the count. It is nobody's answer. */
async function stripeBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error("stripe_body_unreadable");
  }
}

/** Lists subscriptions, every page. */
function stripePlans<Plan extends { id: string }>(
  key: string,
  request: typeof fetch,
  row: z.ZodType<Plan>,
) {
  const page = z.object({ data: z.array(row), has_more: z.boolean() });
  const send = scopedStripeFetch(replayGetFetch(request), "projection");
  return async function pages(query: Record<string, string>, after?: string): Promise<Plan[]> {
    const params = new URLSearchParams({ ...query, limit: "100" });
    if (after) params.set("starting_after", after);
    const response = await send(`https://api.stripe.com/v1/subscriptions?${params}`, {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
      signal: AbortSignal.timeout(30_000),
    });
    // Never surface Stripe's body: it holds customer data.
    if (!response.ok) throw new Error(`stripe_read_failed_${response.status}`);
    const parsed = page.safeParse(await stripeBody(response));
    if (!parsed.success) throw new Error("stripe_plan_shape_unknown");
    const last = parsed.data.data.at(-1);
    if (!parsed.data.has_more) return parsed.data.data;
    if (!last || last.id === after) throw new Error("stripe_pages_stuck");
    return [...parsed.data.data, ...(await pages(query, last.id))];
  };
}

/** Every plan on one customer, ended ones too. */
export async function readCustomerPlans(
  key: string,
  customer: string,
  request: typeof fetch = fetch,
): Promise<CustomerPlan[]> {
  return stripePlans(key, request, customerPlan)({ customer, status: "all" });
}

const missingPlan = z.object({ error: z.object({ code: z.literal("resource_missing") }) });

/** Whether Stripe has this plan at all. Only its own "no such plan" is a no. It is
 * asked about plans the listing didn't have running. One that runs by now belongs in
 * the count, so the count ends and the next one has it.
 */
export async function knownToStripe(
  key: string,
  subscriptionId: string,
  request: typeof fetch = fetch,
): Promise<boolean> {
  const send = scopedStripeFetch(replayGetFetch(request), "projection");
  const response = await send(`https://api.stripe.com/v1/subscriptions/${subscriptionId}`, {
    method: "GET",
    redirect: "error",
    cache: "no-store",
    headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.ok) {
    const plan = anyPlan.safeParse(await stripeBody(response));
    if (!plan.success) throw new Error("stripe_plan_shape_unknown");
    if (runs(plan.data)) throw new Error("plan_started_during_count");
    return true;
  }
  if (response.status === 404 && missingPlan.safeParse(await stripeBody(response)).success)
    return false;
  throw new Error(`stripe_read_failed_${response.status}`);
}

/** Every running plan on the Stripe account, with its customer, and how many have
 * another status. One listing of everything that isn't canceled: with a listing for
 * each status, a plan that changed status in between would be in none.
 */
export async function readRunningPlans(
  key: string,
  request: typeof fetch = fetch,
): Promise<{ plans: RunningPlan[]; notRunning: Record<string, number> }> {
  const pages = stripePlans(key, request, anyPlan);
  const found = await pages({ "expand[]": "data.customer" });
  const parsed = z.array(runningPlan).safeParse(found.filter(runs));
  if (!parsed.success) throw new Error("stripe_plan_shape_unknown");
  const others = found.filter((plan) => !runs(plan)).map((plan) => plan.status);
  return {
    plans: parsed.data,
    notRunning: Object.fromEntries(
      [...new Set(others)].map((status) => [
        status,
        others.filter((other) => other === status).length,
      ]),
    ),
  };
}

export type CountReason =
  | ImportedRefusal
  /** The button's lookup doesn't lead from the owner back to this plan. */
  | "lookup_missed"
  /** Neither the catalogue nor the import knows it. */
  | "plan_unknown"
  /** Stripe says the new site bills this imported plan, and we have no record that
   * it moved. */
  | "adoption_not_recorded"
  /** Stripe says the new site bills it, but we never stored it. The import may have
   * missed an old plan. */
  | "new_site_not_recorded"
  /** Another plan of the same member is refused, and is named. This one may have
   * a problem of its own, which shows once the other is fixed. */
  | "other_plan_refused"
  /** The import ties another plan to this member, and Stripe doesn't know it. The page
   * asks for each of them, so it fails. */
  | "member_has_unknown_plan"
  /** A row this count reads isn't in the shape the site expects. */
  | "row_unreadable";
export type Outcome =
  | "button_individual"
  | "button_team_with_seat"
  | "button_team_without_seat"
  | CountReason;

type Counted = {
  subscriptionId: string;
  customerId: string;
  userId: string | null;
  status: string;
  renewsAt: number | null;
  /** Set to end, so it has no next renewal. */
  ending: boolean;
  severalPlans: boolean;
  outcome: Outcome;
};

const idRows = z.tuple([z.array(z.object({ id: z.string() })), z.unknown()]);
const mapRows = z.tuple([z.array(z.object({ id: z.string(), sourceId: z.string() })), z.unknown()]);

/** Keeps input order while a few reads run side by side. */
async function inLanes<T, R>(values: readonly T[], work: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Map<number, R>();
  const queue = values.map((value, index) => ({ value, index }));
  await Promise.all(
    Array.from({ length: LANES }, (_, lane) =>
      mapInOrder(
        queue.filter((item) => item.index % LANES === lane),
        async (item) => results.set(item.index, await work(item.value)),
      ),
    ),
  );
  return [...results].toSorted(([a], [b]) => a - b).map(([, result]) => result);
}

const egghead = (plan: RunningPlan) => isEggheadSubscription(plan, plan.metadata);

/** What the page's own read does for a plan Stripe doesn't know: it fails. */
class UnknownPlan extends Error {}

/** A bad row is one plan's answer. A failed read ends the count. */
const isBadRow = (error: unknown) => error instanceof z.ZodError || error instanceof SyntaxError;

const fieldRows = z.tuple([z.array(z.object({ fields: z.unknown() })), z.unknown()]);
const json = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : value);

/** Our own row says why the new site bills this plan: it moved over from the old
 * site, or it was bought here. The import's rows say neither, and an old row of an
 * ended plan or another customer says nothing about this one.
 */
async function isRecorded(db: RenewalSql, plan: RunningPlan, imported: boolean) {
  const stored = fieldRows.parse(
    await db.execute(
      `SELECT s.fields FROM egghead_MerchantSubscription ms
       JOIN egghead_MerchantCustomer mc
         ON ms.merchantCustomerId = mc.id COLLATE utf8mb4_unicode_ci
         AND ms.merchantCustomerId = CAST(mc.id AS BINARY)
       JOIN egghead_Subscription s ON s.merchantSubscriptionId = ms.id
       WHERE ms.identifier = ? AND mc.identifier = ?
         AND s.status IN (${CURRENT_SUBSCRIPTION_STATUSES.map(() => "?").join(", ")})`,
      [plan.id, plan.customer.id, ...CURRENT_SUBSCRIPTION_STATUSES],
    ),
  )[0];
  return stored.some((row) => {
    const fields = json(row.fields);
    return imported
      ? handoverState(fields) === "adopted"
      : z.object({ ownerId: z.string().min(1) }).safeParse(fields).success;
  });
}

/** Rails accounts whose imported grant still gives someone access. */
async function liveSources(db: RenewalSql, now: number) {
  const [grants] = idRows.parse(
    await db.execute(
      `SELECT DISTINCT sourceId AS id FROM egghead_Entitlement
       WHERE sourceType = ? AND entitlementType = ? AND deletedAt IS NULL
         AND (expiresAt IS NULL OR expiresAt > TIMESTAMPADD(SECOND, ?, '1970-01-01'))`,
      [IMPORTED_GRANT_SOURCE, EGGHEAD_SUBSCRIPTION_ENTITLEMENT, now],
    ),
  );
  return new Set(grants.map((grant) => grant.id));
}

/** They also have a seat on somebody else's team here, as the profile reads it. */
async function onAnothersTeam(db: RenewalSql, userId: string) {
  const teams = fieldRows.parse(
    await db.execute(
      `SELECT s.fields FROM egghead_Entitlement g
       JOIN egghead_Subscription s ON s.id = g.sourceId COLLATE utf8mb4_unicode_ci
       WHERE g.userId = ? AND g.sourceType = ? AND g.deletedAt IS NULL
         AND (g.expiresAt IS NULL OR g.expiresAt > CURRENT_TIMESTAMP(3))
         AND s.status IN (${CURRENT_SUBSCRIPTION_STATUSES.map(() => "?").join(", ")})`,
      [userId, STRIPE_SUBSCRIPTION_SOURCE, ...CURRENT_SUBSCRIPTION_STATUSES],
    ),
  )[0];
  return teams.some(({ fields }) => {
    const stored = json(fields);
    const owner = z.object({ ownerId: z.string() }).safeParse(stored);
    return isTeamSubscription(stored) && owner.success && owner.data.ownerId !== userId;
  });
}

const accessRows = z.tuple([
  z.array(
    z.object({
      entitlementType: z.string(),
      sellableId: z.string().nullable(),
      sellableType: z.string().nullable(),
      restrictedToCountry: z.string().nullable(),
    }),
  ),
  z.unknown(),
]);
/** The rule checkout asks before it sells someone a plan. */
async function hasLibraryAccess(db: RenewalSql, userId: string) {
  const [grants] = accessRows.parse(
    await db.execute(ACCESS_ENTITLEMENT_ROWS_SQL, [userId, userId, userId]),
  );
  return grants.some((grant) => entitlementGrantsAccess(grant, {}));
}
const sameAddress = (a: string, b: unknown) =>
  typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

async function hasOwnSeat(db: RenewalSql, userId: string, subscriptionId: string) {
  const seats = idRows.parse(
    await db.execute(
      `SELECT g.id FROM egghead_Entitlement g
       JOIN GrantSubscriptionMap map ON BINARY map.sourceId = BINARY g.sourceId
       WHERE g.userId = ? AND g.entitlementType = ? AND g.sourceType = ?
         AND g.deletedAt IS NULL AND g.organizationMembershipId IS NOT NULL
         AND map.stripeSubscriptionId = ?`,
      [userId, EGGHEAD_SUBSCRIPTION_ENTITLEMENT, IMPORTED_GRANT_SOURCE, subscriptionId],
    ),
  )[0];
  return seats.length > 0;
}

export async function countOldSiteBilling(input: {
  db: RenewalSql;
  plans: readonly RunningPlan[];
  /** Every plan on a customer, ended ones too. */
  customerPlans: (customerId: string) => Promise<CustomerPlan[]>;
  /** False when Stripe has no such plan. */
  known: (subscriptionId: string) => Promise<boolean>;
  now: number;
  /** Null when no key was given, so nobody was checked. */
  blocked: ((email: string) => Promise<boolean>) | null;
}) {
  const { db, now } = input;
  const [map] = mapRows.parse(
    await db.execute("SELECT stripeSubscriptionId AS id, sourceId FROM GrantSubscriptionMap", []),
  );
  const mapped = new Set(map.map((row) => row.id));
  const newSite = (plan: RunningPlan) =>
    customerOwner(plan.customer["metadata"], now) === "new_site_owner";
  // An imported plan stays in the map after it moves here.
  const moved = await inLanes(input.plans.filter(newSite), async (plan) => ({
    plan,
    imported: mapped.has(plan.id),
    recorded: await isRecorded(db, plan, mapped.has(plan.id)),
  }));
  const unrecorded = new Set(moved.filter((row) => !row.recorded).map((row) => row.plan.id));
  const oldSite = input.plans.filter((plan) => !newSite(plan) || unrecorded.has(plan.id));
  const running = new Map(
    input.plans.map((plan): [string, StripePlan] => [
      plan.id,
      { id: plan.id, customerId: plan.customer.id, customer: plan.customer, plan },
    ]),
  );
  // Unpaid, paused or ended on Stripe, or on another Stripe account than this key's.
  const live = await liveSources(db, now);
  const absent = map.filter((row) => !running.has(row.id));
  // With a closed grant too: the page asks for those as well.
  const lookedUp = await inLanes(
    absent.filter((row) => !isStandInPlan(row.id)),
    async (row) => ({ ...row, known: await input.known(row.id) }),
  );
  const unknown = new Set(lookedUp.filter((row) => !row.known).map((row) => row.id));
  const notOnStripe = lookedUp
    .filter((row) => row.known && live.has(row.sourceId))
    .map((row) => row.id);
  const standIns = absent
    .filter((row) => isStandInPlan(row.id) && live.has(row.sourceId))
    .map((row) => row.id);
  // Someone the old site invoices by hand pays, and the page can't tell. Without
  // library access it would say Subscribe.
  const invoiced = standIns.filter((id) => !isGiftPlan(id));
  const payersByPlan = await planPayers(db, invoiced);
  const invoicedWithoutPayer = invoiced.filter((id) => !payersByPlan.has(id));
  const invoicedPayers = [...payersByPlan].flatMap(([subscriptionId, payers]) =>
    payers.map((userId) => ({ subscriptionId, userId })),
  );
  const invoicedWithoutAccess = (
    await inLanes(invoicedPayers, async (payer) => ({
      ...payer,
      access: await hasLibraryAccess(db, payer.userId),
    }))
  ).filter((payer) => !payer.access);
  const owners = new Map<string, ReturnType<typeof importedPlanOwner>>();
  function ownerOf(plan: RunningPlan) {
    const known = owners.get(plan.id);
    if (known) return known;
    const owner = importedPlanOwner(db, plan.id, plan.customer.id);
    owners.set(plan.id, owner);
    return owner;
  }
  /** Null when the page can't read one of the member's plans. */
  const portals = new Map<string, Promise<ImportedPortal | null>>();
  const members = new Map<string, { email: string; billingAddress: unknown }>();
  /** Plans on a customer that name no payer, with a map row or without.
   * Whose they were is not on record here, so somebody has to ask Rails. */
  const nameless: { customerId: string; subscriptionId: string }[] = [];
  const stripe: ReadStripe = {
    runningPlan: async (id) => {
      if (unknown.has(id)) throw new UnknownPlan();
      return running.get(id) ?? null;
    },
    customerPlans: async (customerId) => {
      const found = await input.customerPlans(customerId);
      const payers = await planPayers(
        db,
        found.map((plan) => plan.id),
      );
      nameless.push(
        ...found
          .filter((plan) => !payers.has(plan.id))
          .map((plan) => ({ customerId, subscriptionId: plan.id })),
      );
      return found;
    },
  };
  function portalFor(userId: string) {
    const known = portals.get(userId);
    if (known) return known;
    const portal = importedPortal(db, stripe, userId, now).catch((error: unknown) => {
      if (error instanceof UnknownPlan) return null;
      throw error;
    });
    portals.set(userId, portal);
    return portal;
  }
  async function outcomeFor(
    plan: RunningPlan,
  ): Promise<Pick<Counted, "outcome" | "userId" | "severalPlans">> {
    if (unrecorded.has(plan.id))
      return {
        outcome: mapped.has(plan.id) ? "adoption_not_recorded" : "new_site_not_recorded",
        userId: null,
        severalPlans: false,
      };
    if (!egghead(plan))
      return {
        outcome: mapped.has(plan.id) ? "not_in_catalogue" : "plan_unknown",
        userId: null,
        severalPlans: false,
      };
    const owner = await ownerOf(plan);
    if ("refusal" in owner) return { outcome: owner.refusal, userId: null, severalPlans: false };
    const { userId } = owner;
    const portal = await portalFor(userId);
    if (!portal) return { outcome: "member_has_unknown_plan", userId, severalPlans: false };
    if (portal.state === "refused") {
      const elsewhere = portal.subscriptionId !== null && portal.subscriptionId !== plan.id;
      return {
        outcome: elsewhere ? "other_plan_refused" : portal.reason,
        userId,
        severalPlans: false,
      };
    }
    if (portal.state === "none" || !portal.plans.some((candidate) => candidate.id === plan.id))
      return { outcome: "lookup_missed", userId, severalPlans: false };
    members.set(userId, { email: owner.email, billingAddress: plan.customer["email"] });
    const severalPlans = portal.plans.length > 1;
    const seats = plan.items.data.reduce((sum, item) => sum + (item.quantity ?? 1), 0);
    if (seats <= 1) return { outcome: "button_individual", userId, severalPlans };
    return {
      outcome: (await hasOwnSeat(db, userId, plan.id))
        ? "button_team_with_seat"
        : "button_team_without_seat",
      userId,
      severalPlans,
    };
  }
  const counted = await inLanes(oldSite, async (plan): Promise<Counted> => {
    const renewsAt = getGrantPeriodEnd(plan);
    const facts = {
      subscriptionId: plan.id,
      customerId: plan.customer.id,
      status: plan.status,
      renewsAt,
      // One that ends later still renews before then.
      ending:
        plan.cancel_at_period_end ||
        (plan.cancel_at !== null && (renewsAt === null || plan.cancel_at <= renewsAt)),
    };
    try {
      return { ...facts, ...(await outcomeFor(plan)) };
    } catch (error) {
      if (!isBadRow(error)) throw error;
      return { ...facts, outcome: "row_unreadable", userId: null, severalPlans: false };
    }
  });
  // The lookup suggests these plans to them too, and then refuses. They read "We
  // couldn't load your billing", though somebody else pays, or nobody we know.
  const named = await planPayers(db, [...running.keys()]);
  const ownersNotPaying = (
    await inLanes(input.plans, async (plan) => {
      const people = [...new Set(named.get(plan.id))];
      if (people.length === 0) return [];
      const owner = await ownerOf(plan).catch((error: unknown) => {
        if (!isBadRow(error)) throw error;
        return null;
      });
      const payer = owner && "userId" in owner ? owner.userId : null;
      return people
        .filter((userId) => userId !== payer)
        .map((userId) => ({ subscriptionId: plan.id, userId }));
    })
  ).flat();
  const { blocked } = input;
  const listed = blocked
    ? await inLanes([...members.values()], ({ email }) => blocked(email))
    : null;
  const facts = await inLanes([...members], async ([userId, { email, billingAddress }]) => ({
    anothersTeam: await onAnothersTeam(db, userId),
    otherAddress: !sameAddress(email, billingAddress),
    access: await hasLibraryAccess(db, userId),
  }));
  const buttons = counted.filter((plan) => plan.outcome.startsWith("button_"));
  const refusals = counted.filter((plan) => !plan.outcome.startsWith("button_"));
  // The lookup reads a customer before it decides, so some have no button.
  const unknownPlans = nameless.filter((plan) =>
    buttons.some((button) => button.customerId === plan.customerId),
  );
  return {
    report: {
      countedAt: new Date(now * 1000).toISOString(),
      note: "Some numbers overlap, so don't add them up: newSiteImported is part of newSite, and a plan can be past due, set to end and renewing soon. A team's plan with one seat counts as individual.",
      running: {
        onStripe: input.plans.length,
        newSite: moved.length - unrecorded.size,
        /** Of those: imported plans that moved here, by our own record too. */
        newSiteImported: moved.filter((row) => row.imported && row.recorded).length,
        oldSite: oldSite.length,
        /** The import still gives access for these, and Stripe doesn't have them
         * running. Many at once: the key is for another Stripe account. */
        importedButNotRunning: notOnStripe.length,
        /** The import names these, and Stripe never heard of them, though the id isn't
         * one the old site made up. Their members get no page. Has to be 0. */
        unknownToStripe: unknown.size,
        /** Plans with an id the old site made up. They still give access. */
        importedWithoutStripe: {
          gifts: standIns.length - invoiced.length,
          invoicedByHand: invoiced.length,
          /** Their payers who'd be told to subscribe. */
          invoicedPayersWithoutAccess: new Set(invoicedWithoutAccess.map((row) => row.userId)).size,
          /** Nobody here is on record as their payer, so nobody was checked. */
          invoicedWithoutPayer: invoicedWithoutPayer.length,
        },
        /** Members with the owner role on a team, or a grant, whose running plan
         * somebody else pays for, or nobody we know. */
        ownersNotPaying: new Set(ownersNotPaying.map((row) => row.userId)).size,
      },
      button: {
        plans: buttons.length,
        members: members.size,
        individual: tally(buttons, "button_individual"),
        teamOwnerWithSeat: tally(buttons, "button_team_with_seat"),
        teamOwnerWithoutSeat: tally(buttons, "button_team_without_seat"),
        membersWithSeveralPlans: new Set(
          buttons.filter((plan) => plan.severalPlans).map((plan) => plan.userId),
        ).size,
        /** Their profile shows the team and this plan. */
        membersOnAnothersTeam: facts.filter((member) => member.anothersTeam).length,
        /** Checkout looks for a running plan by the account's address. */
        membersWithAnotherStripeAddress: facts.filter((member) => member.otherAddress).length,
        /** Of those: nothing else would stop a second purchase. */
        andWithoutLibraryAccess: facts.filter((member) => member.otherAddress && !member.access)
          .length,
        /** They have a plan that names no payer here. Rails says whose it was. */
        customersWithUnknownPlans: new Set(unknownPlans.map((plan) => plan.customerId)).size,
        /** They can't sign in to press it. */
        membersOnBlockList: listed ? listed.filter(Boolean).length : "not checked: no key",
        renewals: renewals(buttons, now),
      },
      noButton: {
        plans: refusals.length,
        reasons: Object.fromEntries(
          [...new Set(refusals.map((plan) => plan.outcome))]
            .toSorted((a, b) => tally(refusals, b) - tally(refusals, a) || a.localeCompare(b))
            .map((reason) => {
              const group = refusals.filter((plan) => plan.outcome === reason);
              return [reason, { plans: group.length, ...renewals(group, now) }];
            }),
        ),
      },
    },
    /** For the private file: ids, no addresses. */
    ids: {
      plans: counted,
      unknownPlans,
      importedButNotRunning: notOnStripe,
      unknownToStripe: [...unknown],
      invoicedPayersWithoutAccess: invoicedWithoutAccess.map(({ subscriptionId, userId }) => ({
        subscriptionId,
        userId,
      })),
      invoicedWithoutPayer,
      ownersNotPaying,
      newSitePlans: moved.map(({ plan, imported, recorded }) => ({
        subscriptionId: plan.id,
        customerId: plan.customer.id,
        imported,
        recorded,
      })),
    },
  };
}

function tally(plans: readonly Counted[], outcome: Outcome) {
  return plans.filter((plan) => plan.outcome === outcome).length;
}

/** Plans set to end don't renew, so they're counted apart. Dates are UTC. */
function renewals(plans: readonly Counted[], now: number) {
  const dates = plans
    .flatMap((plan) => (plan.ending || plan.renewsAt === null ? [] : [plan.renewsAt]))
    .toSorted((a, b) => a - b);
  const [earliest] = dates;
  const within = (days: number) => dates.filter((date) => date <= now + days * DAY).length;
  return {
    earliestRenewal:
      earliest === undefined ? null : new Date(earliest * 1000).toISOString().slice(0, 10),
    renewingWithin7Days: within(7),
    renewingWithin30Days: within(30),
    renewalDateUnknown: plans.filter((plan) => !plan.ending && plan.renewsAt === null).length,
    pastDue: plans.filter((plan) => plan.status === "past_due").length,
    setToEnd: plans.filter((plan) => plan.ending).length,
  };
}

const blockRows = z.tuple([z.array(z.object({ hmac: z.string() })), z.unknown()]);

async function main(argv: readonly string[], env: Record<string, string | undefined>) {
  const [flag, path] = argv;
  if (argv.length !== 2 || flag !== "--ids-file" || !path) throw new Error("usage_ids_file");
  const reader = env["GRANT_REPLAY_CB_READER_URL"];
  const key = env["GRANT_REPLAY_STRIPE_KEY"];
  if (!reader || !key) throw new Error("reader_or_stripe_key_missing");
  const file = await privateBridgePath(path).catch(() => {
    throw new Error("ids_file_path_refused");
  });
  if (await lstat(file).catch(() => null)) throw new Error("ids_file_exists");
  // A plan bought while the listing runs may be missing from it, so the count is for
  // the moment before.
  const now = Math.floor(Date.now() / 1000);
  const { plans, notRunning } = await readRunningPlans(key);
  const pool = mysql.createPool({ ...snapshotMysqlOptions(reader), connectionLimit: LANES });
  try {
    const db: RenewalSql = { execute: (sql, values) => pool.execute(sql, values) };
    const blockKey = env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
    const { report, ids } = await countOldSiteBilling({
      db,
      plans,
      customerPlans: (customerId) => readCustomerPlans(key, customerId),
      known: (subscriptionId) => knownToStripe(key, subscriptionId),
      now,
      blocked: blockKey
        ? createSuppressionCheck({
            purpose: "access",
            key: () => blockKey,
            contains: async (hmac) =>
              blockRows.parse(
                await db.execute(
                  "SELECT hmac FROM egghead_ErasureSuppression WHERE hmac = ? AND liftedAt IS NULL",
                  [hmac],
                ),
              )[0].length > 0,
          })
        : null,
    });
    await writeBridgePrivate(file, `${JSON.stringify(ids, null, 2)}\n`);
    console.info(JSON.stringify({ ...report, notRunning }, null, 2));
  } finally {
    await pool.end();
  }
}

const HINTS: Record<string, string> = {
  usage_ids_file: "pass --ids-file and one absolute path",
  reader_or_stripe_key_missing: "set GRANT_REPLAY_CB_READER_URL and GRANT_REPLAY_STRIPE_KEY",
  ids_file_path_refused: "use an absolute path in an existing folder outside the repository",
  ids_file_exists: "it is never overwritten; name a new file",
  plan_started_during_count: "a plan became active while this ran; run it again",
  stripe_read_failed_401: "Stripe refused the key",
  stripe_read_failed_403: "the key needs read access to Subscriptions and Customers",
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2), process.env);
  } catch (error) {
    // Our own names only: a driver's or parser's message can quote a value.
    const own = error instanceof Error && /^[a-z0-9_]+$/.test(error.message) ? error.message : "";
    const code = z.object({ code: z.string().regex(/^[A-Z_]+$/) }).safeParse(error);
    const name = own || (code.success ? code.data.code : "failed");
    const hint = HINTS[name];
    console.error(`old-site-billing-count: ${name}${hint ? ` (${hint})` : ""}`);
    process.exitCode = 1;
  }
}
