// Team seats S5 runner: what must be true before it moves any customer
// (s5-runner-scoping.svx §2 step 1 and §6, rulings 5 and 6).
//
// The harm: one pre-R5 `pnpm access:delta` apply after an adoption reopens the
// team's closed imported grants and resets its member flags, which restores
// Rails access beside CourseBuilder's. The runner therefore refuses unless:
//   1. this build's import planner withholds an adopted team (a self-test on
//      synthetic data, with its own control so it can't pass vacuously);
//   2. production's newest access-delta receipt is R5-era: it carries the
//      `handedOver` counts and was generated after PR 186 merged, within 7 days;
//   3. the alert drain is proven: a receipt file from the desk that saw a test
//      alert (S3 gate).
// Every refusal is a code; the alert carries codes only, never values.
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  parseRailsAccessExport,
  projectionIds,
  simulateApply,
  SUBSCRIPTION_SOURCE_TYPE,
  type CbSnapshot,
  type DeltaOp,
  type DeltaPlan,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import { reportSubscriptionAlert } from "../apps/web/src/subscriptions/alerts";
import { analyze, RECEIPT_FORMAT } from "./access-delta-run";

/** PR 186 (R5), merge commit 8b010f8 on main, committed 2026-12-17T03:49:49Z. */
export const R5_MERGED_AT = Date.parse("2026-12-17T03:49:49Z");
/** Ruling 5: the production receipt must be at most 7 days old. */
export const ACCESS_DELTA_RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A receipt dated a little ahead of this host's clock is skew, not the future. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const ALERT_DRAIN_PROOF_FORMAT = "egghead-alert-drain-proof/v1";

export const RUNNER_REFUSALS = [
  "r5-self-test-failed",
  "r5-self-test-inconclusive",
  "access-delta-receipt-missing",
  "access-delta-receipt-unreadable",
  "access-delta-receipt-format",
  "access-delta-receipt-not-production",
  "access-delta-receipt-pre-r5",
  "access-delta-receipt-before-r5-merge",
  "access-delta-receipt-stale",
  "alert-drain-unproven",
] as const;
export type RunnerRefusal = (typeof RUNNER_REFUSALS)[number];

// ---------------------------------------------------------------------------
// 1. The R5 self-test

const SELF_TEST_NOW = Date.parse("2026-11-19T12:00:00.000Z");
const SELF_TEST_SOURCE = "9001";
const SELF_TEST_ACCOUNT = "7001";

const syntheticUser = (railsUserId: string) => ({
  kind: "user",
  railsUserId,
  email: `self-test-${railsUserId}@example.invalid`,
  firstName: "Self",
  lastName: "Test",
  avatarUrl: null,
  confirmedAt: "2025-01-02 03:04:05.123",
  createdAt: "2025-01-01 00:00:00",
  isBanned: false,
  signInCount: 1,
  hasAuthenticationToken: false,
});

/** One Rails team (owner plus one member) on an active subscription. */
function syntheticExport(): RailsAccessExport {
  const users = [syntheticUser("1"), syntheticUser("2")];
  const subscription = {
    kind: "subscription",
    railsAccountSubscriptionId: SELF_TEST_SOURCE,
    railsAccountId: SELF_TEST_ACCOUNT,
    accountName: "Self-test team",
    accountSlug: null,
    accountGuid: null,
    status: "active",
    quantity: 3,
    currentPeriodStart: null,
    currentPeriodEnd: "2026-12-31T00:00:00Z",
    cancelAtPeriodEnd: false,
    createdAt: "2025-02-01 00:00:00",
    stripeCustomerIdPresent: true,
    stripeSubscriptionIdPresent: true,
    members: [
      {
        railsAccountUserId: "8001",
        railsUserId: "1",
        hasMemberRole: true,
        hasOwnerRole: true,
        createdAt: "2025-02-01 00:00:00",
      },
      {
        railsAccountUserId: "8002",
        railsUserId: "2",
        hasMemberRole: true,
        hasOwnerRole: false,
        createdAt: "2025-02-01 00:00:00",
      },
    ],
  };
  const proHolders = ["1", "2"].map((railsUserId) => ({ kind: "pro_holder", railsUserId }));
  const manifest = {
    kind: "manifest",
    format: "egghead-rails-access-export/v3",
    exportedAt: "2026-11-19T11:00:00.000Z",
    counts: {
      user: users.length,
      role_grant: 0,
      basic_grant: 0,
      subscription: 1,
      purchase: 0,
      pro_holder: proHolders.length,
      backing_grant: 0,
    },
    backedWithoutPro: { gift: 0, managed_subscription: 0, legacy_subscription: 0 },
  };
  const lines = [...users, subscription, ...proHolders, manifest].map((line) =>
    JSON.stringify(line),
  );
  return parseRailsAccessExport(`${lines.join("\n")}\n`);
}

const EMPTY_SNAPSHOT: CbSnapshot = {
  users: [],
  exportEmailKeys: {},
  entitlements: [],
  memberships: [],
  organizationIds: [],
  handedOver: [],
};

/** True when an op writes into the team (its organization, source or rows). */
function touchesTeam(op: DeltaOp, snapshot: CbSnapshot, organizationId: string) {
  const teamRows = new Set([
    ...snapshot.entitlements
      .filter(
        (row) =>
          row.organizationId === organizationId ||
          (row.sourceType === SUBSCRIPTION_SOURCE_TYPE && row.sourceId === SELF_TEST_SOURCE),
      )
      .map((row) => row.id),
    ...snapshot.memberships
      .filter((row) => row.organizationId === organizationId)
      .map((row) => row.id),
  ]);
  switch (op.kind) {
    case "membership_create":
    case "membership_update":
      return op.membership.organizationId === organizationId;
    case "entitlement_grant":
    case "entitlement_extend":
    case "entitlement_update":
      return (
        op.entitlement.organizationId === organizationId ||
        op.entitlement.sourceId === SELF_TEST_SOURCE
      );
    case "membership_revoke":
      return teamRows.has(op.membershipId);
    case "entitlement_revoke":
    case "entitlement_expire":
      return teamRows.has(op.entitlementId);
    case "organization_create":
      return op.organization.id === organizationId;
    default:
      return false;
  }
}

/** The plan an import would make; the runner passes this build's planner. */
export type ImportPlanner = (railsExport: RailsAccessExport, snapshot: CbSnapshot) => DeltaPlan;
export const thisBuildsPlanner: ImportPlanner = (railsExport, snapshot) =>
  analyze(railsExport, snapshot, SELF_TEST_NOW).plan;

const withheldSchema = z.object({
  teams: z.number().int(),
  entitlementOps: z.number().int(),
  membershipOps: z.number().int(),
  organizationOps: z.number().int(),
});

export type SelfTestResult =
  | { readonly ok: true; readonly withheld: z.infer<typeof withheldSchema> }
  | { readonly ok: false; readonly refusal: RunnerRefusal };

/**
 * Import the synthetic team, adopt it as S5 would (close its imported grants,
 * clear its member flags, list it as handed over) and plan again.
 * - Control: the same plan without the handed-over list must reopen the team;
 *   otherwise the synthetic data proves nothing (`r5-self-test-inconclusive`).
 * - Check: with the list, the plan withholds exactly one team, counts the
 *   withheld ops, and no op touches the team (`r5-self-test-failed`).
 */
export function r5SelfTest(plan: ImportPlanner = thisBuildsPlanner): SelfTestResult {
  const railsExport = syntheticExport();
  const nowIso = new Date(SELF_TEST_NOW).toISOString();
  const imported = simulateApply(EMPTY_SNAPSHOT, plan(railsExport, EMPTY_SNAPSHOT).ops, nowIso);
  const organizationId = projectionIds.organization(SELF_TEST_ACCOUNT);
  const adopted: CbSnapshot = {
    ...imported,
    entitlements: imported.entitlements.map((row) =>
      row.sourceType === SUBSCRIPTION_SOURCE_TYPE && row.sourceId === SELF_TEST_SOURCE
        ? { ...row, deletedAt: nowIso }
        : row,
    ),
    memberships: imported.memberships.map((row) =>
      row.organizationId === organizationId
        ? { ...row, fields: { ...row.fields, hasAccountMemberRole: false } }
        : row,
    ),
    handedOver: [{ sourceId: SELF_TEST_SOURCE, organizationId }],
  };
  const unprotected = plan(railsExport, { ...adopted, handedOver: [] });
  if (
    !imported.organizationIds.includes(organizationId) ||
    !unprotected.ops.some((op) => touchesTeam(op, adopted, organizationId))
  )
    return { ok: false, refusal: "r5-self-test-inconclusive" };
  const protectedPlan = plan(railsExport, adopted);
  const withheld = withheldSchema.safeParse(Reflect.get(protectedPlan, "handedOver"));
  if (
    !withheld.success ||
    withheld.data.teams !== 1 ||
    withheld.data.entitlementOps + withheld.data.membershipOps === 0 ||
    protectedPlan.ops.some((op) => touchesTeam(op, adopted, organizationId))
  )
    return { ok: false, refusal: "r5-self-test-failed" };
  return { ok: true, withheld: withheld.data };
}

// ---------------------------------------------------------------------------
// 2. Production's access-delta receipt is R5-era

const receiptSchema = z.object({
  format: z.string(),
  mode: z.enum(["dry-run", "apply", "resume"]),
  generatedAt: z.string(),
  target: z.object({ runtime: z.string() }),
  // Absent on a pre-R5 receipt; checked below so the refusal names it.
  handedOver: z.unknown().optional(),
});

export type ReceiptCheck =
  | { readonly ok: true; readonly generatedAt: string; readonly mode: string }
  | { readonly ok: false; readonly refusal: RunnerRefusal };

/** Check the newest production dry run or apply receipt (`--access-delta-receipt`). */
export function checkAccessDeltaReceipt(text: string, nowMs: number): ReceiptCheck {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, refusal: "access-delta-receipt-unreadable" };
  }
  const parsed = receiptSchema.safeParse(json);
  if (!parsed.success) return { ok: false, refusal: "access-delta-receipt-unreadable" };
  const receipt = parsed.data;
  if (receipt.format !== RECEIPT_FORMAT)
    return { ok: false, refusal: "access-delta-receipt-format" };
  if (receipt.target.runtime !== "production")
    return { ok: false, refusal: "access-delta-receipt-not-production" };
  if (!withheldSchema.safeParse(receipt.handedOver).success)
    return { ok: false, refusal: "access-delta-receipt-pre-r5" };
  const generated = Date.parse(receipt.generatedAt);
  if (Number.isNaN(generated)) return { ok: false, refusal: "access-delta-receipt-unreadable" };
  if (generated <= R5_MERGED_AT)
    return { ok: false, refusal: "access-delta-receipt-before-r5-merge" };
  if (generated < nowMs - ACCESS_DELTA_RECEIPT_MAX_AGE_MS || generated > nowMs + CLOCK_SKEW_MS)
    return { ok: false, refusal: "access-delta-receipt-stale" };
  return { ok: true, generatedAt: receipt.generatedAt, mode: receipt.mode };
}

// ---------------------------------------------------------------------------
// 3. The alert drain is proven (S3 gate, ruling 6)

const drainProofSchema = z.object({
  format: z.literal(ALERT_DRAIN_PROOF_FORMAT),
  /** The test alert's request id, as the desk saw it. */
  requestId: z.string().min(1).max(200),
  /** The desk (Rat King name) that saw it. */
  desk: z.string().min(1).max(200),
  seenAt: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
});

/** The `--alert-drain-proven` receipt: written once the test alert reached the desk. */
export function checkAlertDrainProof(text: string): boolean {
  try {
    return drainProofSchema.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// All three, as the runner calls them

export type PreconditionInput = {
  readonly accessDeltaReceipt: string | undefined;
  readonly alertDrainProven: string | undefined;
  readonly now: number;
  readonly read?: (path: string) => Promise<string>;
  readonly plan?: ImportPlanner;
};

export type Preconditions =
  | { readonly ok: true; readonly selfTest: SelfTestResult; readonly receipt: ReceiptCheck }
  | { readonly ok: false; readonly refusals: readonly RunnerRefusal[] };

async function readOrNull(read: (path: string) => Promise<string>, path: string | undefined) {
  if (path === undefined) return null;
  try {
    return await read(path);
  } catch {
    return null;
  }
}

/**
 * Check every precondition and report every refusal at once, so one run tells
 * the operator everything to fix. A refusal raises one value-free
 * `alert=handover-runner-refused` naming the codes.
 */
export async function checkRunnerPreconditions(input: PreconditionInput): Promise<Preconditions> {
  const read = input.read ?? ((path: string) => readFile(path, "utf8"));
  const [receiptText, drainText] = await Promise.all([
    readOrNull(read, input.accessDeltaReceipt),
    readOrNull(read, input.alertDrainProven),
  ]);
  const refusals: RunnerRefusal[] = [];
  const selfTest = r5SelfTest(input.plan);
  if (!selfTest.ok) refusals.push(selfTest.refusal);
  const receipt: ReceiptCheck =
    receiptText === null
      ? {
          ok: false,
          refusal:
            input.accessDeltaReceipt === undefined
              ? "access-delta-receipt-missing"
              : "access-delta-receipt-unreadable",
        }
      : checkAccessDeltaReceipt(receiptText, input.now);
  if (!receipt.ok) refusals.push(receipt.refusal);
  if (drainText === null || !checkAlertDrainProof(drainText)) refusals.push("alert-drain-unproven");
  if (refusals.length === 0) return { ok: true, selfTest, receipt };
  reportSubscriptionAlert("handover-runner-refused", { reasons: refusals.join(",") });
  return { ok: false, refusals };
}
