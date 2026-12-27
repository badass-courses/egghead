import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { railsPortalRefusal, type RailsPortalRefusal } from "@egghead/core/rails-portal";
import { z } from "zod";
import { CURRENT_SUBSCRIPTION_STATUSES, EGGHEAD_SUBSCRIPTION_ENTITLEMENT } from "./access";
import { activeUser } from "./adopted-portal";
import { mapInOrder } from "./grants/in-order";
import { IMPORTED_GRANT_SOURCE } from "./grants/policy";
import type { RenewalSql } from "./renewal/journal";
import { renewalRecipient } from "./renewal/recipient";

/**
 * Billing for a plan bought on the old site, which Rails still bills. The
 * lookup goes from the member to their Stripe plans and back again: imported
 * memberships and grants suggest plans, and each plan must then name this same
 * member as its one owner. A grant's end date is ignored on purpose. The grant
 * writer ends it when a payment fails for good, and that member needs billing
 * most.
 */
export type OwnerRefusal =
  | "no_map_row"
  | "grants_closed"
  | "only_seat_grants"
  | "several_teams"
  | "no_owner"
  | "several_owners"
  | "owner_no_account"
  | "owner_erased"
  | "owner_banned"
  | "owner_no_address"
  | "owner_mismatch";
export type ImportedRefusal =
  | OwnerRefusal
  | RailsPortalRefusal
  | "other_member"
  | "several_customers"
  | "shared_customer"
  | "new_site_plan";

/** One plan as Stripe has it now. */
export type StripePlan<Plan = unknown> = {
  id: string;
  customerId: string;
  customer: unknown;
  plan: Plan;
};
/** `userId` is the member the plan's own metadata names, if any. */
export type CustomerPlan = { id: string; userId: string | null };
export type ReadStripe<Plan = unknown> = {
  /** Null when Stripe has no running plan with this id. */
  runningPlan: (subscriptionId: string) => Promise<StripePlan<Plan> | null>;
  /** Every plan on this customer, ended ones too. */
  customerPlans: (customerId: string) => Promise<CustomerPlan[]>;
};

export type ImportedPortal<Plan = unknown> =
  | { state: "none" }
  /** `subscriptionId` names the plan at fault; null when no single plan is. */
  | { state: "refused"; reason: ImportedRefusal; subscriptionId: string | null }
  | { state: "open"; customerId: string; plans: StripePlan<Plan>[] };

function rows<T extends z.ZodType>(row: T) {
  return z.tuple([z.array(row), z.unknown()]);
}
const sourceRows = rows(z.object({ sourceId: z.string() }));
const planRows = rows(z.object({ stripeSubscriptionId: z.string() }));
const nativeRows = rows(z.object({ identifier: z.string().nullable() }));
const grantRows = rows(
  z.object({ userId: z.string().nullable(), organizationId: z.string().nullable() }),
);
const memberRows = rows(z.object({ userId: z.string() }));
const userRows = rows(z.object({ id: z.string(), email: z.string().nullable() }));

function marks(values: readonly string[]) {
  return values.map(() => "?").join(", ");
}

/** An id the old site made up for a gift, or for a customer it invoiced by hand.
 * Stripe never had it, and none of Stripe's own ids look like it.
 */
export function isStandInPlan(id: string) {
  return /^(?:sub_gift|sub|cus)_not_in_stripe(?:_|$)/.test(id);
}

/** Of those, a gift: nobody pays for it. */
export function isGiftPlan(id: string) {
  return isStandInPlan(id) && id.startsWith("sub_gift_");
}

/** Stripe plans the import ties to this member as the payer, not as a teammate.
 * For a team's owner any grant of the team counts, a seat's too. One plan with only
 * seat grants names no payer, and has to be refused, not taken for no plan.
 * A closed grant still counts: its plan may be running, and leaving it out would
 * give this member a button that hides it. Made-up ids are left out: asking Stripe
 * for one fails, and would hide a plan they do pay for.
 */
export async function importedPlanIds(db: RenewalSql, userId: string): Promise<string[]> {
  const grant = [IMPORTED_GRANT_SOURCE, EGGHEAD_SUBSCRIPTION_ENTITLEMENT];
  const owned = sourceRows
    .parse(
      await db.execute(
        `SELECT g.sourceId
     FROM egghead_OrganizationMembership m
     JOIN egghead_Entitlement g ON g.organizationId = m.organizationId
     WHERE m.userId = ? AND JSON_EXTRACT(m.fields, '$.hasAccountOwnerRole') = TRUE
       AND g.sourceType = ? AND g.entitlementType = ?
     UNION
     SELECT g.sourceId
     FROM egghead_Entitlement g
     WHERE g.userId = ? AND g.sourceType = ? AND g.entitlementType = ?
       AND g.organizationMembershipId IS NULL`,
        [userId, ...grant, userId, ...grant],
      ),
    )[0]
    .map((row) => row.sourceId);
  if (owned.length === 0) return [];
  return planRows
    .parse(
      await db.execute(
        `SELECT stripeSubscriptionId FROM GrantSubscriptionMap
       WHERE sourceId IN (${marks(owned)}) ORDER BY stripeSubscriptionId`,
        owned,
      ),
    )[0]
    .map((row) => row.stripeSubscriptionId)
    .filter((id) => !isStandInPlan(id));
}

/** Says why nobody may open billing for a plan. It explains a refusal that has
 * already been made and can never grant anything.
 */
async function explainOwner(db: RenewalSql, subscriptionId: string): Promise<OwnerRefusal> {
  const sourceId = sourceRows.parse(
    await db.execute("SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ?", [
      subscriptionId,
    ]),
  )[0][0]?.sourceId;
  if (sourceId === undefined) return "no_map_row";
  const grants = grantRows.parse(
    await db.execute(
      `SELECT userId, organizationId FROM egghead_Entitlement
       WHERE sourceType = ? AND sourceId = ? AND entitlementType = ?
         AND deletedAt IS NULL AND organizationMembershipId IS NULL`,
      [IMPORTED_GRANT_SOURCE, sourceId, EGGHEAD_SUBSCRIPTION_ENTITLEMENT],
    ),
  )[0];
  if (grants.length === 0) {
    // They have access through a seat, but no grant names who pays for the plan.
    const [seat] = sourceRows.parse(
      await db.execute(
        `SELECT sourceId FROM egghead_Entitlement
         WHERE sourceType = ? AND sourceId = ? AND entitlementType = ?
           AND deletedAt IS NULL AND organizationMembershipId IS NOT NULL LIMIT 1`,
        [IMPORTED_GRANT_SOURCE, sourceId, EGGHEAD_SUBSCRIPTION_ENTITLEMENT],
      ),
    )[0];
    return seat ? "only_seat_grants" : "grants_closed";
  }
  const teams = new Set(grants.map((grant) => grant.organizationId));
  if (teams.size > 1) return "several_teams";
  const [team] = teams;
  const named = team
    ? memberRows
        .parse(
          await db.execute(
            `SELECT userId FROM egghead_OrganizationMembership
             WHERE organizationId = ? AND JSON_EXTRACT(fields, '$.hasAccountOwnerRole') = TRUE`,
            [team],
          ),
        )[0]
        .map((row) => row.userId)
    : grants.flatMap((grant) => (grant.userId === null ? [] : [grant.userId]));
  const [ownerId, ...others] = new Set(named);
  if (ownerId === undefined) return "no_owner";
  if (others.length > 0) return "several_owners";
  const user = userRows.parse(
    await db.execute("SELECT id, email FROM egghead_User WHERE id = ?", [ownerId]),
  )[0][0];
  if (!user) return "owner_no_account";
  if (isErasureSentinelUser(user)) return "owner_erased";
  if (!(await activeUser(db, user.id))) return "owner_banned";
  return z.email().safeParse(user.email).success ? "owner_mismatch" : "owner_no_address";
}

/** The one member who may open billing for this plan, or why there isn't one. */
export async function importedPlanOwner(
  db: RenewalSql,
  subscriptionId: string,
  customerId: string,
): Promise<{ userId: string; email: string } | { refusal: OwnerRefusal }> {
  const owner = await renewalRecipient(db, subscriptionId, customerId);
  if (!owner) return { refusal: await explainOwner(db, subscriptionId) };
  if (isErasureSentinelUser({ id: owner.userId, email: owner.email }))
    return { refusal: "owner_erased" };
  if (!(await activeUser(db, owner.userId))) return { refusal: "owner_banned" };
  return { userId: owner.userId, email: owner.email };
}

/** A running plan this member bought on the new site. One billing button can't
 * serve both, so either site's plan would be hidden behind the other's.
 */
async function hasNewSitePlan(db: RenewalSql, userId: string, imported: readonly string[]) {
  const native = nativeRows.parse(
    await db.execute(
      `SELECT ms.identifier
     FROM egghead_MerchantCustomer mc
     JOIN egghead_MerchantSubscription ms
       ON ms.merchantCustomerId = mc.id COLLATE utf8mb4_unicode_ci
       AND ms.merchantCustomerId = CAST(mc.id AS BINARY)
     JOIN egghead_Subscription s ON s.merchantSubscriptionId = ms.id
     WHERE mc.userId = ? AND s.status IN (${marks(CURRENT_SUBSCRIPTION_STATUSES)})
       AND (JSON_EXTRACT(s.fields, '$.ownerId') IS NOT NULL
         OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(s.fields, '$.source')), '') <> ?)`,
      [userId, ...CURRENT_SUBSCRIPTION_STATUSES, IMPORTED_GRANT_SOURCE],
    ),
  )[0];
  return native.some((row) => row.identifier === null || !imported.includes(row.identifier));
}

const mapRows = rows(z.object({ stripeSubscriptionId: z.string(), sourceId: z.string() }));
const payerRows = rows(z.object({ sourceId: z.string(), userId: z.string() }));

/** Who the import says pays, or paid, for each of these plans. A plan without
 * anyone is left out: it has no map row, or nothing that names its payer.
 */
export async function planPayers(
  db: RenewalSql,
  planIds: readonly string[],
): Promise<Map<string, string[]>> {
  if (planIds.length === 0) return new Map();
  const mapped = mapRows.parse(
    await db.execute(
      `SELECT stripeSubscriptionId, sourceId FROM GrantSubscriptionMap
       WHERE stripeSubscriptionId IN (${marks(planIds)})`,
      [...planIds],
    ),
  )[0];
  if (mapped.length === 0) return new Map();
  const sources = mapped.map((row) => row.sourceId);
  const grants = [IMPORTED_GRANT_SOURCE, ...sources];
  const payers = payerRows.parse(
    await db.execute(
      `SELECT g.sourceId, g.userId
     FROM egghead_Entitlement g
     WHERE g.sourceType = ? AND g.sourceId IN (${marks(sources)})
       AND g.organizationId IS NULL AND g.userId IS NOT NULL
     UNION
     SELECT g.sourceId, m.userId
     FROM egghead_Entitlement g
     JOIN egghead_OrganizationMembership m ON m.organizationId = g.organizationId
     WHERE g.sourceType = ? AND g.sourceId IN (${marks(sources)})
       AND JSON_EXTRACT(m.fields, '$.hasAccountOwnerRole') = TRUE`,
      [...grants, ...grants],
    ),
  )[0];
  return new Map(
    mapped.flatMap(({ stripeSubscriptionId, sourceId }) => {
      const named = payers.filter((row) => row.sourceId === sourceId).map((row) => row.userId);
      return named.length > 0 ? [[stripeSubscriptionId, named] as const] : [];
    }),
  );
}

/** Whether anybody else is on the account of one of these plans. It goes by the
 * account's members, not by seats: some old plans are billed for one seat or none and
 * still have other people on them, and a failed payment can close a seat's grant.
 */
export async function othersOnAccount(
  db: RenewalSql,
  userId: string,
  planIds: readonly string[],
): Promise<boolean> {
  if (planIds.length === 0) return false;
  const sources = sourceRows
    .parse(
      await db.execute(
        `SELECT sourceId FROM GrantSubscriptionMap
         WHERE stripeSubscriptionId IN (${marks(planIds)})`,
        [...planIds],
      ),
    )[0]
    .map((row) => row.sourceId);
  if (sources.length === 0) return false;
  const others = memberRows.parse(
    await db.execute(
      `SELECT m.userId
       FROM egghead_Entitlement g
       JOIN egghead_OrganizationMembership m ON m.organizationId = g.organizationId
       WHERE g.sourceType = ? AND g.sourceId IN (${marks(sources)}) AND m.userId <> ? LIMIT 1`,
      [IMPORTED_GRANT_SOURCE, ...sources, userId],
    ),
  )[0];
  return others.length > 0;
}

/** Stripe's page shows every plan, card and invoice on the customer, so another
 * member's ended plan on it is enough to keep it closed. A plan that names nobody,
 * here or in Stripe, doesn't count; `old-site-billing-count.ts` lists those.
 */
async function hasOtherMember(
  db: RenewalSql,
  userId: string,
  customerId: string,
  plans: readonly CustomerPlan[],
) {
  if (plans.some((plan) => plan.userId !== null && plan.userId !== userId)) return true;
  const stored = memberRows.parse(
    await db.execute("SELECT userId FROM egghead_MerchantCustomer WHERE identifier = ?", [
      customerId,
    ]),
  )[0];
  if (stored.some((row) => row.userId !== userId)) return true;
  const payers = await planPayers(
    db,
    plans.map((plan) => plan.id),
  );
  return [...payers.values()].flat().some((payer) => payer !== userId);
}

/** What the billing button does for this member. The profile and the button both
 * ask this, and so does the count of who gets one. A failed read throws; it is
 * never "none".
 */
export async function importedPortal<Plan>(
  db: RenewalSql,
  stripe: ReadStripe<Plan>,
  userId: string,
  now = Math.floor(Date.now() / 1000),
): Promise<ImportedPortal<Plan>> {
  const ids = await importedPlanIds(db, userId);
  const plans = (await mapInOrder(ids, (id) => stripe.runningPlan(id))).filter(
    (plan) => plan !== null,
  );
  const [first] = plans;
  if (!first) return { state: "none" };
  const checked = await mapInOrder(plans, async (plan): Promise<ImportedPortal<Plan> | null> => {
    const refuse = (reason: ImportedRefusal): ImportedPortal<Plan> => ({
      state: "refused",
      reason,
      subscriptionId: plan.id,
    });
    const owner = await importedPlanOwner(db, plan.id, plan.customerId);
    if ("refusal" in owner) return refuse(owner.refusal);
    if (owner.userId !== userId) return refuse("other_member");
    const refusal = railsPortalRefusal({
      customer: plan.customer,
      subscription: plan.plan,
      userId,
      now,
    });
    return refusal ? refuse(refusal) : null;
  });
  const refused = checked.find((result) => result !== null);
  if (refused) return refused;
  if (plans.some((plan) => plan.customerId !== first.customerId))
    return { state: "refused", reason: "several_customers", subscriptionId: null };
  if (
    await hasOtherMember(db, userId, first.customerId, await stripe.customerPlans(first.customerId))
  )
    return { state: "refused", reason: "shared_customer", subscriptionId: null };
  if (await hasNewSitePlan(db, userId, ids))
    return { state: "refused", reason: "new_site_plan", subscriptionId: null };
  return { state: "open", customerId: first.customerId, plans };
}

/** Whether the old site still bills this member, for checkout to ask before it sells
 * them a second plan. The import knows, whatever address the plan's Stripe customer
 * has. A running plan counts unless the import says somebody else pays for it. Most
 * buyers have no old plan, and then Stripe isn't asked. A failed read throws.
 */
export async function paysForImportedPlan(
  db: RenewalSql,
  runningPlan: ReadStripe["runningPlan"],
  userId: string,
): Promise<boolean> {
  const ids = await importedPlanIds(db, userId);
  const running = (await Promise.all(ids.map((id) => runningPlan(id)))).filter(
    (plan) => plan !== null,
  );
  const owners = await mapInOrder(running, (plan) =>
    importedPlanOwner(db, plan.id, plan.customerId),
  );
  return owners.some((owner) => "refusal" in owner || owner.userId === userId);
}
