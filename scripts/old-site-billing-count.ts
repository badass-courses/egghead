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
import { EGGHEAD_SUBSCRIPTION_ENTITLEMENT } from "../apps/web/src/subscriptions/access";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { IMPORTED_GRANT_SOURCE } from "../apps/web/src/subscriptions/grants/policy";
import { snapshotMysqlOptions } from "../apps/web/src/subscriptions/grants/read-snapshot";
import { replayGetFetch } from "../apps/web/src/subscriptions/grants/replay-fetch";
import {
  importedPlanOwner,
  importedPortal,
  type ImportedPortal,
  type ImportedRefusal,
  type ReadStripe,
  type StripePlan,
} from "../apps/web/src/subscriptions/imported-portal";
import type { RenewalSql } from "../apps/web/src/subscriptions/renewal/journal";
import { scopedStripeFetch } from "../apps/web/src/subscriptions/shadow/stripe-reader";
import { getStripeSubscriptionCurrentPeriodEnd } from "../apps/web/src/subscriptions/stripe";
import { privateBridgePath, writeBridgePrivate } from "./access-bridge-private";

const DAY = 86_400;
const LANES = 6;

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
    const parsed = page.safeParse(await response.json());
    if (!parsed.success) throw new Error("stripe_plan_shape_unknown");
    const last = parsed.data.data.at(-1);
    if (!parsed.data.has_more) return parsed.data.data;
    if (!last || last.id === after) throw new Error("stripe_pages_stuck");
    return [...parsed.data.data, ...(await pages(query, last.id))];
  };
}

/** Every plan on one customer, ended ones too. */
export async function readCustomerPlanIds(
  key: string,
  customer: string,
  request: typeof fetch = fetch,
): Promise<string[]> {
  const pages = stripePlans(key, request, runningPlan.pick({ id: true }));
  return (await pages({ customer, status: "all" })).map((plan) => plan.id);
}

/** Every running plan on the Stripe account, with its customer, by status. */
export async function readRunningPlans(
  key: string,
  request: typeof fetch = fetch,
): Promise<RunningPlan[]> {
  const pages = stripePlans(key, request, runningPlan);
  const found = await mapInOrder(RUNNING_PLAN_STATUSES, (status) =>
    pages({ status, "expand[]": "data.customer" }),
  );
  // A plan can change status between two lists.
  return [...new Map(found.flat().map((plan) => [plan.id, plan])).values()];
}

export type CountReason =
  | ImportedRefusal
  /** The button's lookup doesn't lead from the owner back to this plan. */
  | "lookup_missed"
  /** This plan is fine, but another plan of the same member is refused. */
  | "other_plan_refused"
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

const mapRows = z.tuple([z.array(z.object({ id: z.string() })), z.unknown()]);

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

async function hasOwnSeat(db: RenewalSql, userId: string, subscriptionId: string) {
  const seats = mapRows.parse(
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
  customerPlanIds: (customerId: string) => Promise<string[]>;
  now: number;
  /** Null when no key was given, so nobody was checked. */
  blocked: ((email: string) => Promise<boolean>) | null;
}) {
  const { db, now } = input;
  const mapped = new Set(
    mapRows
      .parse(await db.execute("SELECT stripeSubscriptionId AS id FROM GrantSubscriptionMap", []))[0]
      .map((row) => row.id),
  );
  const newSite = (plan: RunningPlan) =>
    customerOwner(plan.customer["metadata"], now) === "new_site_owner";
  const ours = input.plans.filter((plan) => egghead(plan) || mapped.has(plan.id));
  const oldSite = ours.filter((plan) => !newSite(plan));
  const running = new Map(
    input.plans.map((plan): [string, StripePlan] => [
      plan.id,
      { id: plan.id, customerId: plan.customer.id, customer: plan.customer, plan },
    ]),
  );
  const portals = new Map<string, Promise<ImportedPortal>>();
  const emails = new Map<string, string>();
  /** Plans on a button's customer that no map row knows: whose they were is not on
   * record here, so somebody has to ask Rails. */
  const unknownPlans: { customerId: string; subscriptionId: string }[] = [];
  const stripe: ReadStripe = {
    runningPlan: async (id) => running.get(id) ?? null,
    customerPlanIds: async (customerId) => {
      const ids = await input.customerPlanIds(customerId);
      unknownPlans.push(
        ...ids
          .filter((id) => !mapped.has(id))
          .map((subscriptionId) => ({ customerId, subscriptionId })),
      );
      return ids;
    },
  };
  function portalFor(userId: string) {
    const known = portals.get(userId);
    if (known) return known;
    const portal = importedPortal(db, stripe, userId, now);
    portals.set(userId, portal);
    return portal;
  }
  async function outcomeFor(
    plan: RunningPlan,
  ): Promise<Pick<Counted, "outcome" | "userId" | "severalPlans">> {
    if (!egghead(plan)) return { outcome: "not_in_catalogue", userId: null, severalPlans: false };
    const owner = await importedPlanOwner(db, plan.id, plan.customer.id);
    if ("refusal" in owner) return { outcome: owner.refusal, userId: null, severalPlans: false };
    const { userId } = owner;
    const portal = await portalFor(userId);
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
    emails.set(userId, owner.email);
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
    const facts = {
      subscriptionId: plan.id,
      customerId: plan.customer.id,
      status: plan.status,
      renewsAt: getStripeSubscriptionCurrentPeriodEnd(plan),
      ending: plan.cancel_at_period_end || plan.cancel_at !== null,
    };
    try {
      return { ...facts, ...(await outcomeFor(plan)) };
    } catch (error) {
      // A bad row is one plan's answer. A failed read ends the count.
      if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
      return { ...facts, outcome: "row_unreadable", userId: null, severalPlans: false };
    }
  });
  const { blocked } = input;
  const listed = blocked ? await inLanes([...emails.values()], (email) => blocked(email)) : null;
  const buttons = counted.filter((plan) => plan.outcome.startsWith("button_"));
  const refusals = counted.filter((plan) => !plan.outcome.startsWith("button_"));
  const others = input.plans.filter((plan) => !egghead(plan) && !mapped.has(plan.id));
  return {
    report: {
      countedAt: new Date(now * 1000).toISOString(),
      running: {
        onStripe: input.plans.length,
        otherSites: others.length,
        newSite: ours.length - oldSite.length,
        oldSite: oldSite.length,
      },
      button: {
        plans: buttons.length,
        members: emails.size,
        individual: tally(buttons, "button_individual"),
        teamOwnerWithSeat: tally(buttons, "button_team_with_seat"),
        teamOwnerWithoutSeat: tally(buttons, "button_team_without_seat"),
        membersWithSeveralPlans: new Set(
          buttons.filter((plan) => plan.severalPlans).map((plan) => plan.userId),
        ).size,
        /** They have a plan we have no record of. Rails says whose it was. */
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
      /** Running plans taken for another site's. Look for an egghead product here. */
      otherSiteProducts: [
        ...new Set(others.flatMap((plan) => plan.items.data.map((item) => item.price.product))),
      ].toSorted((a, b) => a.localeCompare(b)),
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
  const plans = await readRunningPlans(key);
  const pool = mysql.createPool({ ...snapshotMysqlOptions(reader), connectionLimit: LANES });
  try {
    const db: RenewalSql = { execute: (sql, values) => pool.execute(sql, values) };
    const blockKey = env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
    const { report, ids } = await countOldSiteBilling({
      db,
      plans,
      customerPlanIds: (customerId) => readCustomerPlanIds(key, customerId),
      now: Math.floor(Date.now() / 1000),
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
    console.info(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

const HINTS: Record<string, string> = {
  usage_ids_file: "pass --ids-file and one absolute path",
  reader_or_stripe_key_missing: "set GRANT_REPLAY_CB_READER_URL and GRANT_REPLAY_STRIPE_KEY",
  ids_file_path_refused: "use an absolute path in an existing folder outside the repository",
  ids_file_exists: "it is never overwritten; name a new file",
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
