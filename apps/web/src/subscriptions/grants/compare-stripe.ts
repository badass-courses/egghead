import { open as openFile, type FileHandle } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import mysql from "mysql2/promise";
import { z } from "zod";
import { adoptedTeam } from "../../access/handed-over";
import { createShadowStripeReader, type ShadowStripeReader } from "../shadow/stripe-reader";
import { mapInOrder } from "./in-order";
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
  latest_invoice: z.object({ status: z.string().nullable() }).nullable(),
});
export type RunningPlan = z.infer<typeof runningPlanSchema>;

/**
 * Only `behind` is a fault. The others are also earlier than Stripe, for a known
 * reason: the writer caps a past due plan, a trial isn't paid, an unpaid invoice
 * gives no new period, and CourseBuilder owns an adopted team's access.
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
  stripeEnd: number;
  /** Latest end among the open grants. "none": no grant is open. "no end": one never ends. */
  ourEnd: number | "none" | "no end";
  /** The account's owner has a grant, but it ends earlier than Stripe's period. */
  ownerBehind: boolean;
  /** The latest grant of each person who ends earlier, or has ended, while the plan's
   * latest one is right. The owner's is a fault; the others are only listed. */
  earlierGrantIds: string[];
};
export type GrantComparison = {
  counts: {
    mapped: number;
    running: number;
    groups: Record<CompareGroup, number>;
    behindWithoutOpenGrant: number;
    /** Somebody else's grant is right, the owner's isn't. */
    behindOwnerOnly: number;
    plansWithEarlierGrants: number;
  };
  plans: ComparedPlan[];
};

type ComparedGrant = Pick<
  GrantBoundary,
  "id" | "sourceId" | "beneficiary" | "expiresAt" | "deleted" | "payerEvidence"
>;
const beneficiarySchema = z.tuple([z.string().nullable(), z.unknown(), z.unknown()]);
type Holder = { id: string; end: number; owner: boolean };

/**
 * Per plan, each person's latest grant, also if it has ended: a new seat can leave an
 * old row behind. The team's own grant has no user and counts as one holder.
 */
function latestPerHolder(grants: readonly ComparedGrant[]) {
  const plans = new Map<string, Map<string | null, Holder>>();
  for (const grant of grants) {
    if (grant.deleted) continue;
    const [userId] = beneficiarySchema.parse(JSON.parse(grant.beneficiary));
    const people = plans.get(grant.sourceId) ?? new Map<string | null, Holder>();
    plans.set(grant.sourceId, people);
    const before = people.get(userId);
    const end = grant.expiresAt ?? Infinity;
    const latest = before && before.end >= end ? before : { id: grant.id, end };
    people.set(userId, {
      id: latest.id,
      end: latest.end,
      owner: before?.owner === true || grant.payerEvidence === "owner",
    });
  }
  return plans;
}

/** Mapped plans that run in Stripe, against the grants we have. Epoch seconds. */
export function compareGrantEnds(input: {
  running: readonly RunningPlan[];
  /** Stripe subscription id to Rails account subscription id. */
  map: ReadonlyMap<string, string>;
  grants: readonly ComparedGrant[];
  adoptedSourceIds: ReadonlySet<string>;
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
    const ownerBehind = early.some((person) => person.owner);
    const invoiceStatus = plan.latest_invoice?.status ?? null;
    const ourEnd = Math.max(...open.map((person) => person.end));
    return [
      {
        stripeSubscriptionId: plan.id,
        sourceId,
        group:
          right.length === 0 || ownerBehind
            ? groupOf(plan, invoiceStatus, input.adoptedSourceIds.has(sourceId))
            : "upToDate",
        invoiceStatus,
        stripeEnd: plan.current_period_end,
        ourEnd: open.length === 0 ? "none" : ourEnd === Infinity ? "no end" : ourEnd,
        ownerBehind,
        earlierGrantIds: right.length === 0 ? [] : early.map((person) => person.id),
      },
    ];
  });
  const count = (group: CompareGroup) => plans.filter((plan) => plan.group === group).length;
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
      behindWithoutOpenGrant: plans.filter(
        (plan) => plan.group === "behind" && plan.ourEnd === "none",
      ).length,
      behindOwnerOnly: plans.filter(
        (plan) => plan.group === "behind" && plan.earlierGrantIds.length > 0,
      ).length,
      plansWithEarlierGrants: plans.filter((plan) => plan.earlierGrantIds.length > 0).length,
    },
    plans,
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
  "map" | "grants" | "adoptedSourceIds"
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
      grants: await readImportedGrants(reader),
    };
  } finally {
    await db.end();
  }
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
 * Checks the settings and creates the private file, so a caller that writes
 * first can stop before its write. Then `run` compares, saves and prints.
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
    /** Prints counts only. Returns the exit code: 0 fine, 2 plans are behind, 1 not compared. */
    run: async (): Promise<0 | 1 | 2> => {
      try {
        const comparison = await compareWithStripe({
          stripe: createShadowStripeReader(key, replayGetFetch()),
          rows: () => readCompareRows(reader),
        });
        await saveComparison(file, comparison);
        const { behind } = comparison.counts.groups;
        console.info(
          JSON.stringify({ name: "subscription.grants.compared", ...comparison.counts }),
        );
        return behind === 0 ? 0 : 2;
      } catch (error) {
        reportNotCompared(error);
        return 1;
      } finally {
        await file.close();
      }
    },
  };
}

/** Every plan that isn't simply up to date, for the person who has to look. */
async function saveComparison(file: FileHandle, comparison: GrantComparison) {
  const plans = comparison.plans
    .filter((plan) => plan.group !== "upToDate" || plan.earlierGrantIds.length > 0)
    .map((plan) =>
      Object.assign({}, plan, { stripeEnd: iso(plan.stripeEnd), ourEnd: iso(plan.ourEnd) }),
    );
  await file.writeFile(`${JSON.stringify({ counts: comparison.counts, plans }, null, 2)}\n`);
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
