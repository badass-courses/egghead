import type { Connection, RowDataPacket } from "mysql2/promise";
import { z } from "zod";

import { getEnv } from "../env";
import {
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
} from "../subscriptions/access";
import {
  NOT_CONFIGURED,
  reportSubscriptionReceipt,
  reportUnreadable,
} from "../subscriptions/alerts";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { IMPORTED_GRANT_SOURCE } from "../subscriptions/grants/policy";
import { getGrantPeriodEnd, getGrantPeriodStart } from "../subscriptions/grants/provider-period";
import { ACCESS_COLUMNS_SQL, ACCESS_HOLDER_SQL, ACCESS_ROWS_FROM_SQL } from "./entitlement-rows";
import type { AccessEntitlementRow } from "./evaluate";

/**
 * A plan's date is the end of the period that Stripe last told us about. When the plan renews,
 * Stripe's message about the next period comes a little after that moment, and until then the
 * member would be refused. So for a plan whose date passed a moment ago, ask Stripe itself.
 * This only reads. The stored date changes when the message comes, as it always has.
 */

/** A member waits for the answer, and no answer is a no. */
const ANSWER_MS = 1000;
/** A page and its video ask for the same plan, seconds apart. */
const KEEP_MS = 20_000;
/** The window of the query below. */
const WINDOW_MS = 15 * 60_000;

/** Only a date that passed in the last 15 minutes leads to a question. */
export const JUST_ENDED_PLANS_SQL = `
  SELECT ${ACCESS_COLUMNS_SQL},
    entitlement.sourceId,
    JSON_UNQUOTE(JSON_EXTRACT(entitlement.metadata, '$.stripeSubscriptionId')) AS stripeId,
    FLOOR(UNIX_TIMESTAMP(entitlement.expiresAt)) AS endedAt
  ${ACCESS_ROWS_FROM_SQL}
  WHERE entitlement.deletedAt IS NULL
    AND entitlement.entitlementType = '${EGGHEAD_SUBSCRIPTION_ENTITLEMENT}'
    AND entitlement.sourceType IN ('${STRIPE_SUBSCRIPTION_SOURCE}', '${IMPORTED_GRANT_SOURCE}')
    AND entitlement.expiresAt <= CURRENT_TIMESTAMP(3)
    AND entitlement.expiresAt > CURRENT_TIMESTAMP(3) - INTERVAL 15 MINUTE
    AND ${ACCESS_HOLDER_SQL}
  LIMIT 10
`;

const PLAN_OF_SOURCE_SQL =
  "SELECT stripeSubscriptionId FROM GrantSubscriptionMap WHERE sourceId = ? LIMIT 1";

type JustEndedRow = AccessEntitlementRow & {
  sourceId: string;
  stripeId: string | null;
  endedAt: number | string;
};
type PlanRow = RowDataPacket & { stripeSubscriptionId: string };
export type JustEndedPlan = { row: AccessEntitlementRow; stripeId: string; endedAt: number };

/** Not the ids that the old site made up for a gift or an invoice by hand (`sub_gift_…`). */
const STRIPE_PLAN_ID = /^sub_[A-Za-z0-9]+$/;

/** The plans to ask about, which is none for nearly everybody. */
export async function readJustEndedPlans(
  connection: Pick<Connection, "execute">,
  userId: string,
): Promise<JustEndedPlan[]> {
  if (getEnv("EGGHEAD_RENEWAL_BRIDGE") === "off") return [];
  try {
    const [ended] = await connection.execute<JustEndedRow[]>(JUST_ENDED_PLANS_SQL, [
      userId,
      userId,
      userId,
    ]);
    const plans = await mapInOrder(ended, async ({ sourceId, stripeId, endedAt, ...row }) => {
      let id = stripeId;
      if (row.sourceType === IMPORTED_GRANT_SOURCE) {
        const [mapped] = await connection.execute<PlanRow[]>(PLAN_OF_SOURCE_SQL, [sourceId]);
        id = mapped[0]?.stripeSubscriptionId ?? null;
      }
      return id && STRIPE_PLAN_ID.test(id) ? { row, stripeId: id, endedAt: Number(endedAt) } : null;
    });
    return plans.filter((plan) => plan !== null);
  } catch (error) {
    // Then the answer is what it was without this look: no access.
    unread(error);
    return [];
  }
}

const planSchema = z.object({
  status: z.string(),
  cancel_at_period_end: z.boolean(),
  cancel_at: z.number().nullable(),
  pause_collection: z.unknown(),
});

/** Why a plan stays closed, or `open`. `endedAt` has to be where one of Stripe's periods
 * meets the next: the one that just began, or the one that Stripe is about to close. A date
 * set by hand, or by us after a failed payment, is neither, and it stays as it was set. */
export function renewalAnswer(raw: unknown, endedAt: number) {
  const plan = planSchema.parse(raw);
  if (plan.status !== "active") return "not-active";
  if (plan.cancel_at_period_end || plan.cancel_at !== null) return "ends";
  if (plan.pause_collection) return "paused";
  if (getGrantPeriodStart(raw) !== endedAt && getGrantPeriodEnd(raw) !== endedAt)
    return "other-date";
  return "open";
}

/** A log line that fails changes no answer, and no page breaks over it. */
function quietly(report: () => void) {
  try {
    report();
  } catch {
    // There is nowhere left to say so.
  }
}
const unread = (error: unknown) => quietly(() => reportUnreadable("renewal-bridge-unread", error));

/** Stripe's yes or no. Null, or an error, is no answer. */
async function askStripe({ stripeId, endedAt }: JustEndedPlan): Promise<boolean | null> {
  // Live has the first key only. The second is a developer's own, in test mode.
  const key = process.env["SUBSCRIPTION_STRIPE_READ_KEY"] || getEnv("STRIPE_SECRET_TOKEN");
  if (!key) {
    unread(NOT_CONFIGURED);
    return false;
  }
  const response = await fetch(
    `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(stripeId)}`,
    {
      redirect: "error",
      cache: "no-store",
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
      signal: AbortSignal.timeout(ANSWER_MS),
    },
  );
  if (!response.ok) {
    const refused = response.status === 401 || response.status === 403;
    unread({
      name: "StripeAnswer",
      type: refused ? "StripePermissionError" : "other",
      code: `http-${response.status}`,
    });
    return response.status === 429 || response.status >= 500 ? null : false;
  }
  const answer = renewalAnswer(await response.json(), endedAt);
  quietly(() => reportSubscriptionReceipt("renewal-bridge", { answer }));
  return answer === "open";
}

const kept = new Map<string, { asked: number; open: Promise<boolean> }>();

/** One question per plan and date for a while, also when several come at once. When a later
 * question gets no answer, the last one counts, so a member doesn't lose the lesson they are
 * in. A cancellation does count: Stripe's message about it can leave a passed date as it is. */
function stillRuns(plan: JustEndedPlan): Promise<boolean> {
  const now = Date.now();
  for (const [key, { asked }] of kept) if (asked + WINDOW_MS <= now) kept.delete(key);
  const key = `${plan.stripeId} ${plan.endedAt}`;
  const before = kept.get(key);
  if (before && now < before.asked + KEEP_MS) return before.open;
  const open = askStripe(plan)
    .catch((error: unknown) => {
      unread(error);
      return null;
    })
    .then((answer) => answer ?? before?.open ?? false);
  kept.set(key, { asked: now, open });
  return open;
}

/** The rows of those plans that Stripe says go on. */
export async function rowsOfRunningPlans(
  plans: readonly JustEndedPlan[],
): Promise<AccessEntitlementRow[]> {
  const open = await Promise.all(plans.map(stillRuns));
  return plans.filter((_, index) => open[index]).map(({ row }) => row);
}
