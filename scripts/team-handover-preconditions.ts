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
import { NOBODY_BLOCKED } from "../apps/web/src/access/blocked-people";
import {
  analyze,
  assembleCliReceipt,
  cliApplyRecord,
  buildReceipt,
  defaultGateInputs,
  RECEIPT_FORMAT,
} from "./access-delta-run";

/** PR 186 (R5), merge commit 8b010f8 on main, committed 2026-12-17T03:49:49Z. */
export const R5_MERGED_AT = Date.parse("2026-12-17T03:49:49Z");
/** Ruling 5: the production receipt must be at most 7 days old. */
export const ACCESS_DELTA_RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A receipt dated a little ahead of this host's clock is skew, not the future. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const ALERT_DRAIN_PROOF_FORMAT = "egghead-alert-drain-proof/v1";

export const RUNNER_REFUSALS = [
  "runner-clock-invalid",
  "r5-self-test-failed",
  "r5-self-test-inconclusive",
  "r5-self-test-error",
  "access-delta-receipt-missing",
  "access-delta-receipt-unreadable",
  "access-delta-receipt-format",
  "access-delta-receipt-not-production",
  "access-delta-receipt-target-mismatch",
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
export function syntheticExport(): RailsAccessExport {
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
    format: "egghead-rails-access-export/v4",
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

export const EMPTY_SNAPSHOT: CbSnapshot = {
  users: [],
  exportEmailKeys: {},
  entitlements: [],
  memberships: [],
  organizationIds: [],
  handedOver: [],
  mappedSourceIds: [],
  movedOffExportEmail: [],
  blocked: NOBODY_BLOCKED,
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

const count = z.number().int().nonnegative();
const withheldSchema = z
  .object({ teams: count, entitlementOps: count, membershipOps: count, organizationOps: count })
  .strict();

/** ISO-8601 with `Z` or an explicit offset; a zoneless time would read as local (Sol B2). */
const isoInstant = z.iso.datetime({ offset: true });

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

/**
 * The receipt's target, as the writer records it (`ReceiptContext.target`,
 * access-delta-run.ts). The user hash is not compared: the import and the
 * runner connect as different database users by design.
 */
const receiptTargetSchema = z
  .object({
    runtime: z.string(),
    hostSha256: z.string().regex(/^[0-9a-f]{64}$/),
    databaseUserSha256: z.string().regex(/^[0-9a-f]{64}$/),
    database: z.string().min(1),
  })
  .strict();

const receiptSchema = z.object({
  format: z.string(),
  mode: z.enum(["dry-run", "apply", "resume"]),
  generatedAt: z.string(),
  target: receiptTargetSchema,
  // Absent on a pre-R5 receipt; checked below so the refusal names it.
  handedOver: z.unknown().optional(),
});

/** The runner's own database, hashed as the receipt writer hashes it (`hostSha256`). */
export type RunnerTarget = { readonly hostSha256: string; readonly database: string };

const writerKeys = new Map<"dry-run" | "apply", ReadonlySet<string>>();
/** An apply record built by the CLI's own `cliApplyRecord`, for its keys only. */
const SHAPE_OF_APPLY = cliApplyRecord({
  cursor: {},
  rollbackRows: 0,
  cursorFile: "",
  planFile: "",
  batchSize: 0,
  timing: {},
  verify: {},
});
/** Each key's `typeof`, from the CLI's own record (PR 189 r2 S1). */
const APPLY_KINDS: ReadonlyMap<string, string> = new Map(
  Object.entries(SHAPE_OF_APPLY).map(([key, value]) => [key, typeof value] as const),
);

/**
 * An apply or resume receipt's `apply` has exactly the CLI's keys (PR 189 r1
 * Sol B1), each of the kind the CLI writes: a string, a number or a plain
 * object, never null or an array (r2 S1).
 */
function applyShaped(apply: unknown): boolean {
  if (typeof apply !== "object" || apply === null || Array.isArray(apply)) return false;
  const keys = Object.keys(apply);
  return (
    keys.length === APPLY_KINDS.size &&
    keys.every((key) => {
      const value: unknown = Reflect.get(apply, key);
      return APPLY_KINDS.get(key) === typeof value && value !== null && !Array.isArray(value);
    })
  );
}
/**
 * The top-level keys this build's access-delta CLI writes for a mode, from a
 * receipt assembled by the CLI's own `assembleCliReceipt` over the synthetic
 * export (PR 189 M2). A receipt with any other top-level shape is not this
 * format (Sol B1), and the list can't drift from the writer.
 */
function receiptWriterKeys(mode: "dry-run" | "apply" | "resume"): ReadonlySet<string> {
  const outcome = mode === "dry-run" ? "dry-run" : "apply";
  const known = writerKeys.get(outcome);
  if (known) return known;
  const railsExport = syntheticExport();
  const built = buildReceipt(railsExport, analyze(railsExport, EMPTY_SNAPSHOT, SELF_TEST_NOW), {
    mode,
    generatedAt: new Date(SELF_TEST_NOW).toISOString(),
    target: { runtime: "local", hostSha256: "", databaseUserSha256: "", database: "" },
    gateInputs: defaultGateInputs(),
    previousBackingCounts: null,
  });
  const keys = new Set(
    Object.keys(
      assembleCliReceipt(
        built,
        { analysisClock: "", snapshotTransaction: true },
        outcome === "dry-run" ? { planFile: "" } : { apply: SHAPE_OF_APPLY },
      ),
    ),
  );
  writerKeys.set(outcome, keys);
  return keys;
}

/** Same keys, ignoring `handedOver`, so a pre-R5 receipt refuses as pre-r5. */
function writerShaped(json: object, mode: "dry-run" | "apply" | "resume") {
  const expected = [...receiptWriterKeys(mode)].filter((key) => key !== "handedOver");
  const actual = Object.keys(json).filter((key) => key !== "handedOver");
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(json, key)) &&
    (mode === "dry-run" || applyShaped(Reflect.get(json, "apply")))
  );
}

export type ReceiptCheck =
  | { readonly ok: true; readonly generatedAt: string; readonly mode: string }
  | { readonly ok: false; readonly refusal: RunnerRefusal };

/** Check the newest production dry run or apply receipt (`--access-delta-receipt`). */
export function checkAccessDeltaReceipt(
  text: string,
  nowMs: number,
  target: RunnerTarget,
): ReceiptCheck {
  // Sol B3: a broken clock must not skip the age bounds.
  if (!Number.isFinite(nowMs)) return { ok: false, refusal: "runner-clock-invalid" };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, refusal: "access-delta-receipt-unreadable" };
  }
  const parsed = receiptSchema.safeParse(json);
  if (!parsed.success || !isoInstant.safeParse(parsed.data.generatedAt).success)
    return { ok: false, refusal: "access-delta-receipt-unreadable" };
  const receipt = parsed.data;
  if (
    receipt.format !== RECEIPT_FORMAT ||
    typeof json !== "object" ||
    json === null ||
    !writerShaped(json, receipt.mode)
  )
    return { ok: false, refusal: "access-delta-receipt-format" };
  if (receipt.target.runtime !== "production")
    return { ok: false, refusal: "access-delta-receipt-not-production" };
  if (
    receipt.target.hostSha256 !== target.hostSha256 ||
    receipt.target.database !== target.database
  )
    return { ok: false, refusal: "access-delta-receipt-target-mismatch" };
  if (receipt.handedOver === undefined)
    return { ok: false, refusal: "access-delta-receipt-pre-r5" };
  // Present but malformed (a negative or missing count): not a usable receipt.
  if (!withheldSchema.safeParse(receipt.handedOver).success)
    return { ok: false, refusal: "access-delta-receipt-unreadable" };
  const generated = Date.parse(receipt.generatedAt);
  if (!Number.isFinite(generated)) return { ok: false, refusal: "access-delta-receipt-unreadable" };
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
  requestId: z.string().trim().min(1).max(200),
  /** The desk (Rat King name) that saw it. */
  desk: z.string().trim().min(1).max(200),
  seenAt: isoInstant,
});

/**
 * The `--alert-drain-proven` receipt: written once the test alert reached the
 * desk. Blank fields, a zoneless time or one in the future do not prove it
 * (Sol B4); the future allows the same clock skew as the receipt.
 */
export function checkAlertDrainProof(text: string, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return false;
  }
  const proof = drainProofSchema.safeParse(json);
  return proof.success && Date.parse(proof.data.seenAt) <= nowMs + CLOCK_SKEW_MS;
}

// ---------------------------------------------------------------------------
// All three, as the runner calls them

export type PreconditionInput = {
  readonly accessDeltaReceipt: string | undefined;
  readonly alertDrainProven: string | undefined;
  /** Milliseconds since the epoch, as `Date.now()` gives (item 13). */
  readonly nowMs: number;
  /** The database the runner writes, hashed as the receipt records it. */
  readonly target: RunnerTarget;
  readonly read?: (path: string) => Promise<string>;
  readonly plan?: ImportPlanner;
};

export type Preconditions =
  | { readonly ok: true; readonly selfTest: SelfTestResult; readonly receipt: ReceiptCheck }
  | { readonly ok: false; readonly refusals: readonly RunnerRefusal[] };

/** A check that throws is a refusal, never a skipped check. Value-free: no message kept. */
function guarded<T>(
  check: () => T,
  refusal: RunnerRefusal,
): T | { ok: false; refusal: RunnerRefusal } {
  try {
    return check();
  } catch {
    return { ok: false, refusal };
  }
}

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
 * the operator everything to fix. Value-free codes only; the runner alerts.
 */
export async function checkRunnerPreconditions(input: PreconditionInput): Promise<Preconditions> {
  const read = input.read ?? ((path: string) => readFile(path, "utf8"));
  const [receiptText, drainText] = await Promise.all([
    readOrNull(read, input.accessDeltaReceipt),
    readOrNull(read, input.alertDrainProven),
  ]);
  const refusals: RunnerRefusal[] = [];
  if (!Number.isFinite(input.nowMs)) refusals.push("runner-clock-invalid");
  // Sol B5: a planner that throws refuses with the rest still checked.
  const selfTest = guarded((): SelfTestResult => r5SelfTest(input.plan), "r5-self-test-error");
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
      : guarded(
          () => checkAccessDeltaReceipt(receiptText, input.nowMs, input.target),
          "access-delta-receipt-unreadable",
        );
  if (!receipt.ok && !refusals.includes(receipt.refusal)) refusals.push(receipt.refusal);
  if (drainText === null || !checkAlertDrainProof(drainText, input.nowMs))
    refusals.push("alert-drain-unproven");
  if (refusals.length === 0 && selfTest.ok && receipt.ok) return { ok: true, selfTest, receipt };
  // The runner raises the one `handover-runner-refused` alert for these (item 6).
  return { ok: false, refusals };
}

/**
 * The preconditions exactly as the CLI wires them (item 13): the clock is
 * `Date.now`, in milliseconds, unless a test supplies another.
 */
export function runnerPreconditions(wiring: {
  readonly target: RunnerTarget;
  readonly read?: (path: string) => Promise<string>;
  readonly plan?: ImportPlanner;
  readonly clockMs?: () => number;
}) {
  const clockMs = wiring.clockMs ?? Date.now;
  return (args: {
    readonly accessDeltaReceipt: string | undefined;
    readonly alertDrainProven: string | undefined;
  }) =>
    checkRunnerPreconditions({
      accessDeltaReceipt: args.accessDeltaReceipt,
      alertDrainProven: args.alertDrainProven,
      nowMs: clockMs(),
      target: wiring.target,
      ...(wiring.read === undefined ? {} : { read: wiring.read }),
      ...(wiring.plan === undefined ? {} : { plan: wiring.plan }),
    });
}
