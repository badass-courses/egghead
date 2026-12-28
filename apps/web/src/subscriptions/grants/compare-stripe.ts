import { open as openFile, type FileHandle } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { isEggheadSubscription } from "@egghead/core/egghead-tenant";
import mysql from "mysql2/promise";
import { z } from "zod";
import { adoptedTeam } from "../../access/handed-over";
import { createShadowStripeReader, type ShadowStripeReader } from "../shadow/stripe-reader";
import { handoverState } from "../team-contracts";
import { mapInOrder } from "./in-order";
import type { PayerEvidence } from "./payer-evidence";
import type { GrantBoundary } from "./policy";
import { readImportedGrants, snapshotMysqlOptions } from "./read-snapshot";
import { replayGetFetch } from "./replay-fetch";

/** Our end may be this much earlier than Stripe's, in seconds. */
export const COMPARE_TOLERANCE = 3600;

const runningPlanSchema = z.object({
  id: z.string().regex(/^sub_\w+$/),
  status: z.enum(["active", "past_due", "trialing"]),
  current_period_end: z.number().int().positive(),
  // Expanded. An id instead of the invoice fails the parse, so it is "not compared".
  latest_invoice: z
    .object({ status: z.string().nullable(), billing_reason: z.string().nullable() })
    .nullable(),
  metadata: z.record(z.string(), z.string()),
  items: z.unknown(),
});
export type RunningPlan = z.infer<typeof runningPlanSchema>;

/**
 * Only `behind` is a fault. The others are also earlier than Stripe, for a likely
 * reason: the writer caps a past due plan, a trial isn't paid, the writer limits the
 * end while the latest invoice is unpaid, and CourseBuilder owns an adopted team's
 * access. A newer unpaid invoice, for an extra seat say, can still hide a renewal that
 * was paid and skipped. So somebody looks at each `invoiceNotPaid` plan, and at each
 * `pastDue` one whose `billingReason` isn't `subscription_cycle`.
 */
export const COMPARE_GROUPS = [
  "upToDate",
  "behind",
  "pastDue",
  "trialing",
  "invoiceNotPaid",
  "adoptedTeam",
] as const;
export type CompareGroup = (typeof COMPARE_GROUPS)[number];
export type ComparedPlan = {
  stripeSubscriptionId: string;
  sourceId: string;
  group: CompareGroup;
  invoiceStatus: string | null;
  billingReason: string | null;
  stripeEnd: number;
  /** Latest end among the open grants. "none": no grant is open. "no end": one never ends. */
  ourEnd: number | "none" | "no end";
  /** Whether the owner, who pays, ends earlier than Stripe's period. "possible": somebody
   * ends earlier, we can't tell if they are the owner, and nobody else on the plan is. */
  ownerBehind: "proven" | "possible" | "no";
  /** The latest grant of each person who ends earlier, or has ended, while the plan's
   * latest one is right. Only a proven or possible owner's is a fault. */
  earlierGrantIds: string[];
};
/**
 * A running plan the grant writer skips, because it has no map row. Only `unexplained`
 * is a fault. `newSite`: CourseBuilder sold or adopted it. `otherProduct`: not an
 * egghead plan by the writer's own rule.
 */
export type UnmappedPlan = {
  stripeSubscriptionId: string;
  reason: "newSite" | "otherProduct" | "unexplained";
  status: RunningPlan["status"];
  stripeEnd: number;
  /** Only for `otherProduct`: what the rule looked at. Ids only; null items weren't readable. */
  soldAs: SoldAs | null;
};
type SoldAs = {
  site: string | null;
  items: { price: string; product: string | null }[] | null;
};
/** Imported grants whose Rails subscription has no map row. A managed plan has none. */
export type UnmappedSource = { sourceId: string; open: boolean; grantIds: string[] };
export type GrantComparison = {
  counts: {
    mapped: number;
    running: number;
    groups: Record<CompareGroup, number>;
    behindWithoutOpenGrant: number;
    /** Stripe still runs the plan, but access is already closed. */
    pastDueWithoutOpenGrant: number;
    /** Somebody else's grant is right, the owner's isn't. */
    behindOwnerOnly: number;
    /** The same, but the one who ends earlier may or may not be the owner. */
    behindOwnerUnknown: number;
    plansWithEarlierGrants: number;
    plansWithoutMapRow: Record<UnmappedPlan["reason"], number>;
    sourcesWithoutMapRow: { all: number; withOpenGrant: number };
  };
  plans: ComparedPlan[];
  unmappedPlans: UnmappedPlan[];
  unmappedSources: UnmappedSource[];
};

type ComparedGrant = Pick<
  GrantBoundary,
  "id" | "sourceId" | "beneficiary" | "expiresAt" | "deleted" | "payerEvidence"
>;
const beneficiarySchema = z.tuple([z.string().nullable(), z.unknown(), z.string().nullable()]);
type Holder = { id: string; end: number; evidence: PayerEvidence };

/**
 * Per plan, each person's latest grant, also if it has ended: a new seat can leave an
 * old row behind. Without a user, each beneficiary is a holder of its own.
 */
function latestPerHolder(grants: readonly ComparedGrant[]) {
  const plans = new Map<string, Map<string, Holder>>();
  for (const grant of grants) {
    if (grant.deleted) continue;
    const [userId, , membershipId] = beneficiarySchema.parse(JSON.parse(grant.beneficiary));
    const people = plans.get(grant.sourceId) ?? new Map<string, Holder>();
    plans.set(grant.sourceId, people);
    const holder = userId ?? grant.beneficiary;
    const before = people.get(holder);
    const end = grant.expiresAt ?? Infinity;
    const latest = before && before.end >= end ? before : { id: grant.id, end };
    // The team's own grant names no person, so it can't be the owner's.
    const teamGrant = userId === null && membershipId === null;
    const evidence = teamGrant ? "not-owner" : (grant.payerEvidence ?? "unknown");
    people.set(holder, {
      id: latest.id,
      end: latest.end,
      evidence: before ? strongerEvidence(before.evidence, evidence) : evidence,
    });
  }
  return plans;
}

/** One person's rows can differ: proof on any of them counts, then doubt. */
function strongerEvidence(a: PayerEvidence, b: PayerEvidence): PayerEvidence {
  if (a === "owner" || b === "owner") return "owner";
  return a === "unknown" || b === "unknown" ? "unknown" : "not-owner";
}

function whetherOwnerBehind(people: readonly Holder[], early: readonly Holder[]) {
  if (early.some((person) => person.evidence === "owner")) return "proven";
  const ownerKnown = people.some((person) => person.evidence === "owner");
  return !ownerKnown && early.some((person) => person.evidence === "unknown") ? "possible" : "no";
}

function sourcesWithoutMapRow(
  grants: readonly ComparedGrant[],
  map: ReadonlyMap<string, string>,
  now: number,
) {
  const mapped = new Set(map.values());
  const sources = new Map<string, UnmappedSource>();
  for (const grant of grants) {
    if (grant.deleted || mapped.has(grant.sourceId)) continue;
    const source = sources.get(grant.sourceId) ?? {
      sourceId: grant.sourceId,
      open: false,
      grantIds: [],
    };
    sources.set(grant.sourceId, source);
    source.open ||= (grant.expiresAt ?? Infinity) > now;
    source.grantIds.push(grant.id);
  }
  return [...sources.values()];
}

/** Plans that run in Stripe, against the grants we have. Epoch seconds. */
export function compareGrantEnds(input: {
  running: readonly RunningPlan[];
  /** Stripe subscription id to Rails account subscription id. */
  map: ReadonlyMap<string, string>;
  grants: readonly ComparedGrant[];
  adoptedSourceIds: ReadonlySet<string>;
  /** Stripe subscription ids that CourseBuilder sold or adopted, and still owns. */
  newSitePlanIds: ReadonlySet<string>;
  now: number;
}): GrantComparison {
  const holders = latestPerHolder(input.grants);
  const plans = input.running.flatMap((plan): ComparedPlan[] => {
    const sourceId = input.map.get(plan.id);
    if (sourceId === undefined) return [];
    const people = [...(holders.get(sourceId)?.values() ?? [])];
    const open = people.filter((person) => person.end > input.now);
    const right = open.filter(
      (person) => person.end >= plan.current_period_end - COMPARE_TOLERANCE,
    );
    const early = people.filter((person) => !right.includes(person));
    // A colleague's right grant says nothing about the owner, who is the one paying.
    const ownerBehind = whetherOwnerBehind(people, early);
    const invoiceStatus = plan.latest_invoice?.status ?? null;
    const ourEnd = Math.max(...open.map((person) => person.end));
    return [
      {
        stripeSubscriptionId: plan.id,
        sourceId,
        group:
          right.length === 0 || ownerBehind !== "no"
            ? groupOf(plan, invoiceStatus, input.adoptedSourceIds.has(sourceId))
            : "upToDate",
        invoiceStatus,
        billingReason: plan.latest_invoice?.billing_reason ?? null,
        stripeEnd: plan.current_period_end,
        ourEnd: open.length === 0 ? "none" : ourEnd === Infinity ? "no end" : ourEnd,
        ownerBehind,
        earlierGrantIds: right.length === 0 ? [] : early.map((person) => person.id),
      },
    ];
  });
  const unmappedPlans = input.running
    .filter((plan) => !input.map.has(plan.id))
    .map((plan): UnmappedPlan => {
      const reason = unmappedReason(plan, input.newSitePlanIds);
      return {
        stripeSubscriptionId: plan.id,
        reason,
        status: plan.status,
        stripeEnd: plan.current_period_end,
        soldAs: reason === "otherProduct" ? soldAs(plan) : null,
      };
    });
  const unmappedSources = sourcesWithoutMapRow(input.grants, input.map, input.now);
  const count = (group: CompareGroup) => plans.filter((plan) => plan.group === group).length;
  const withoutOpenGrant = (group: CompareGroup) =>
    plans.filter((plan) => plan.group === group && plan.ourEnd === "none").length;
  const behindBesideRight = (owner: ComparedPlan["ownerBehind"]) =>
    plans.filter(
      (plan) =>
        plan.group === "behind" && plan.earlierGrantIds.length > 0 && plan.ownerBehind === owner,
    ).length;
  const unmapped = (reason: UnmappedPlan["reason"]) =>
    unmappedPlans.filter((plan) => plan.reason === reason).length;
  return {
    counts: {
      mapped: input.map.size,
      running: plans.length,
      groups: {
        upToDate: count("upToDate"),
        behind: count("behind"),
        pastDue: count("pastDue"),
        trialing: count("trialing"),
        invoiceNotPaid: count("invoiceNotPaid"),
        adoptedTeam: count("adoptedTeam"),
      },
      behindWithoutOpenGrant: withoutOpenGrant("behind"),
      pastDueWithoutOpenGrant: withoutOpenGrant("pastDue"),
      behindOwnerOnly: behindBesideRight("proven"),
      behindOwnerUnknown: behindBesideRight("possible"),
      plansWithEarlierGrants: plans.filter((plan) => plan.earlierGrantIds.length > 0).length,
      plansWithoutMapRow: {
        newSite: unmapped("newSite"),
        otherProduct: unmapped("otherProduct"),
        unexplained: unmapped("unexplained"),
      },
      sourcesWithoutMapRow: {
        all: unmappedSources.length,
        withOpenGrant: unmappedSources.filter((source) => source.open).length,
      },
    },
    plans,
    unmappedPlans,
    unmappedSources,
  };
}

function unmappedReason(
  plan: RunningPlan,
  newSitePlanIds: ReadonlySet<string>,
): UnmappedPlan["reason"] {
  if (newSitePlanIds.has(plan.id)) return "newSite";
  return isEggheadSubscription(plan, plan.metadata) ? "unexplained" : "otherProduct";
}

const soldItemsSchema = z.object({
  data: z.array(z.object({ price: z.object({ id: z.string(), product: z.string().nullish() }) })),
});
function soldAs(plan: RunningPlan): SoldAs {
  const items = soldItemsSchema.safeParse(plan.items);
  return {
    site: plan.metadata["site"] ?? null,
    items: items.success
      ? items.data.data.map(({ price }) => ({ price: price.id, product: price.product ?? null }))
      : null,
  };
}

function groupOf(plan: RunningPlan, invoiceStatus: string | null, adopted: boolean): CompareGroup {
  if (adopted) return "adoptedTeam";
  if (plan.status === "past_due") return "pastDue";
  if (plan.status === "trialing") return "trialing";
  // No invoice at all: nothing explains the difference, so somebody has to look.
  return plan.latest_invoice === null || invoiceStatus === "paid" ? "behind" : "invoiceNotPaid";
}

export type NotComparedStage = "configuration" | "stripe" | "database" | "no_running_plans";
/** Holds no ids, addresses or provider text: the CLI prints the stage. */
export class NotCompared extends Error {
  override readonly name = "NotCompared";
  constructor(readonly stage: NotComparedStage) {
    super(`Grants were not compared with Stripe: ${stage}`);
  }
}
const stage = async <T>(name: NotComparedStage, work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch {
    throw new NotCompared(name);
  }
};

/**
 * One failed page fails the whole read. `past_due` comes first and again last: a
 * plan can be paid, or miss a payment, between two lists, and is still in one of
 * them. The last list that has a plan wins.
 */
export async function readRunningPlans(
  stripe: Pick<ShadowStripeReader, "subscriptions">,
): Promise<RunningPlan[]> {
  const lists = await mapInOrder(
    ["past_due", "trialing", "active", "past_due"] as const,
    async (status) =>
      z
        .array(runningPlanSchema)
        .parse(await stripe.subscriptions(undefined, { status, expand: "data.latest_invoice" })),
  );
  return [...new Map(lists.flat().map((plan) => [plan.id, plan])).values()];
}

type CompareRows = Pick<
  Parameters<typeof compareGrantEnds>[0],
  "map" | "grants" | "adoptedSourceIds" | "newSitePlanIds"
>;
/** Fixed SELECTs only. The map comes before the grants, which only gain newer ends. */
export async function readCompareRows(reader: string): Promise<CompareRows> {
  const db = await mysql.createConnection(snapshotMysqlOptions(reader));
  try {
    const [mapRows] = await db.query(
      "SELECT stripeSubscriptionId, sourceId FROM GrantSubscriptionMap",
    );
    const [marked] = await db.query(
      "SELECT organizationId, fields FROM egghead_Subscription WHERE JSON_EXTRACT(fields, '$.handover') IS NOT NULL OR JSON_TYPE(fields) = 'STRING'",
    );
    const [sold] = await db.query(
      "SELECT ms.identifier, s.fields FROM egghead_MerchantSubscription ms JOIN egghead_Subscription s ON s.merchantSubscriptionId = ms.id WHERE ms.identifier IS NOT NULL",
    );
    return {
      map: new Map(
        z
          .array(z.object({ stripeSubscriptionId: z.string(), sourceId: z.string() }))
          .parse(mapRows)
          .map((row) => [row.stripeSubscriptionId, row.sourceId]),
      ),
      adoptedSourceIds: new Set(
        z
          .array(z.object({ organizationId: z.string().nullable(), fields: z.unknown() }))
          .parse(marked)
          .flatMap((row) => adoptedTeam(row.fields, row.organizationId)?.sourceId ?? []),
      ),
      newSitePlanIds: new Set(
        z
          .array(z.object({ identifier: z.string(), fields: z.unknown() }))
          .parse(sold)
          .filter((row) => ownedByNewSite(row.fields))
          .map((row) => row.identifier),
      ),
      grants: await readImportedGrants(reader),
    };
  } finally {
    await db.end();
  }
}

/** A team handed back to Rails keeps its row, but its plan needs a map row again. */
function ownedByNewSite(fields: unknown) {
  const value: unknown = typeof fields === "string" ? JSON.parse(fields) : fields;
  const state = handoverState(value);
  return state === "none" || state === "adopted";
}

/**
 * Stripe first, then our rows: a renewal in between makes our side newer, never
 * falsely behind. Every failure throws NotCompared; none passes as "fine".
 */
export async function compareWithStripe(input: {
  stripe: Pick<ShadowStripeReader, "subscriptions">;
  rows: () => Promise<CompareRows>;
  now?: () => number;
}): Promise<GrantComparison> {
  const running = await stage("stripe", () => readRunningPlans(input.stripe));
  const rows = await stage("database", input.rows);
  const comparison = compareGrantEnds({
    running,
    ...rows,
    now: Math.floor((input.now ?? Date.now)() / 1000),
  });
  // A key for the wrong account or mode finds no mapped plan: that proves nothing.
  if (comparison.counts.running === 0) throw new NotCompared("no_running_plans");
  return comparison;
}

const iso = (seconds: number | string) =>
  typeof seconds === "number" ? new Date(seconds * 1000).toISOString() : seconds;

/**
 * Checks that the settings are there, not that the key works, and creates the private
 * file, so a caller that writes first can stop before its write. Then `run` compares,
 * saves and prints. A caller that never gets to `run` closes the file with `close`.
 */
export async function prepareComparison(
  env: Record<string, string | undefined>,
  out: string | undefined,
) {
  const key = env["STRIPE_SHADOW_READ_KEY"];
  const reader = env["GRANT_REPLAY_CB_READER_URL"];
  if (!key || !reader || !out) throw new NotCompared("configuration");
  // Never overwrites: an earlier list may be the only record of a finding.
  const file = await stage("configuration", () => openFile(out, "wx", 0o600));
  return {
    close: () => file.close(),
    /** Prints counts only. Returns the exit code: 0 fine, 1 not compared, 2 a plan is
     * behind, or runs without a map row and nothing explains why. */
    run: async (): Promise<0 | 1 | 2> => {
      try {
        const comparison = await compareWithStripe({
          stripe: createShadowStripeReader(key, replayGetFetch()),
          rows: () => readCompareRows(reader),
        });
        await saveComparison(file, comparison);
        const { groups, plansWithoutMapRow } = comparison.counts;
        console.info(
          JSON.stringify({ name: "subscription.grants.compared", ...comparison.counts }),
        );
        return groups.behind === 0 && plansWithoutMapRow.unexplained === 0 ? 0 : 2;
      } catch (error) {
        reportNotCompared(error);
        return 1;
      } finally {
        await file.close();
      }
    },
  };
}

/** Everything that isn't simply up to date, for the person who has to look. */
async function saveComparison(file: FileHandle, comparison: GrantComparison) {
  const plans = comparison.plans
    .filter((plan) => plan.group !== "upToDate" || plan.earlierGrantIds.length > 0)
    .map((plan) =>
      Object.assign({}, plan, { stripeEnd: iso(plan.stripeEnd), ourEnd: iso(plan.ourEnd) }),
    );
  const saved = {
    counts: comparison.counts,
    plans,
    plansWithoutMapRow: comparison.unmappedPlans.map((plan) =>
      Object.assign({}, plan, { stripeEnd: iso(plan.stripeEnd) }),
    ),
    sourcesWithoutMapRow: comparison.unmappedSources,
  };
  await file.writeFile(`${JSON.stringify(saved, null, 2)}\n`);
}

export function reportNotCompared(error: unknown) {
  console.error(
    JSON.stringify({
      name: "subscription.grants.not_compared",
      stage: error instanceof NotCompared ? error.stage : "unknown",
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { out: { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    process.exitCode = await (await prepareComparison(process.env, values.out)).run();
  } catch (error) {
    reportNotCompared(error);
    process.exitCode = 1;
  }
}
