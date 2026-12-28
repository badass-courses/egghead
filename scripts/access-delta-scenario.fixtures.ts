// One import at a time for one or a few made-up people, for the pure access-delta tests.
import assert from "node:assert/strict";
import {
  membershipGrants,
  parseRailsAccessExport,
  simulateApply,
  type CbSnapshot,
  type DeltaOp,
  type DeltaOpKind,
} from "../apps/web/src/access/rails-access-delta";
import { NOBODY_BLOCKED } from "../apps/web/src/access/blocked-people";
import { parseCarryBarePro } from "../apps/web/src/access/bare-pro-carry";
import type { PlanRuling } from "../apps/web/src/access/writer-plans";
import type { ManagedOtherRemoval } from "../apps/web/src/access/rails-access-delta-plan";
import { proHolder, railsUser } from "./access-delta.fixtures";
import {
  analyze,
  buildReceipt,
  defaultGateInputs,
  railsIdListSha256,
  type DeltaAnalysis,
  type ReceiptContext,
} from "./access-delta-run";

export const NOW = Date.parse("2026-11-19T11:00:00.000Z");
export const DAY = 86_400_000;
export const at = (days: number) => new Date(NOW + days * DAY).toISOString();

export type Line = { kind: string; [key: string]: unknown };
export const PERSON = "301";
/** Rails says pro, signed in yesterday: the bare-pro window would grant them. */
const activePro = (person = PERSON): Line => ({
  ...proHolder(person),
  lastSignInOn: at(-1).slice(0, 10),
});

export function railsExport(
  lines: readonly Line[],
  atMs = NOW,
  people: readonly string[] = [PERSON],
  pro = people,
) {
  const all = [
    ...people.map((id): Line => railsUser(id)),
    ...lines,
    ...pro.map((id) => activePro(id)),
  ];
  const counts: Record<string, number> = {
    user: 0,
    role_grant: 0,
    basic_grant: 0,
    subscription: 0,
    purchase: 0,
    pro_holder: 0,
    backing_grant: 0,
  };
  for (const line of all) counts[line.kind] = (counts[line.kind] ?? 0) + 1;
  const manifest = {
    kind: "manifest",
    format: "egghead-rails-access-export/v4",
    exportedAt: new Date(atMs).toISOString(),
    counts,
  };
  return parseRailsAccessExport([...all, manifest].map((line) => JSON.stringify(line)).join("\n"));
}

export const EMPTY: CbSnapshot = {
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

/** One import: the plan, and CourseBuilder after it. */
export function run(
  lines: readonly Line[],
  snapshot: CbSnapshot = EMPTY,
  options: {
    atMs?: number;
    people?: readonly string[];
    pro?: readonly string[];
    give?: readonly string[];
    /** Plans Stripe gave up on. */
    exhausted?: readonly string[];
    rulings?: Readonly<Record<string, PlanRuling>>;
    /** Lines of `--carry-bare-pro`: a person, then their plans seen canceled at Stripe. */
    carry?: readonly string[];
    /** The people a yes to `--accept-carry-not-signed-in` names. */
    notSignedIn?: readonly string[];
  } = {},
) {
  const atMs = options.atMs ?? NOW;
  const source = railsExport(lines, atMs, options.people, options.pro);
  const analysis = analyze(source, snapshot, atMs, {
    ...(options.give ? { giveLegacyGrants: new Set(options.give) } : {}),
    writerPlans: {
      exhausted: new Set(options.exhausted),
      rulings: new Map(Object.entries(options.rulings ?? {})),
    },
    ...(options.carry ? { carryBarePro: parseCarryBarePro(options.carry.join("\n")) } : {}),
    ...(options.notSignedIn
      ? { acceptCarryNotSignedIn: railsIdListSha256(options.notSignedIn) }
      : {}),
  });
  assert.equal(analysis.remainingAfterSimulation, 0, "a second pass changes nothing");
  assert.equal(analysis.after.summary.underGrantUsers, 0);
  assert.deepEqual(analysis.coveredWithoutAccountGrant, []);
  const after = simulateApply(snapshot, analysis.plan.ops, new Date(atMs).toISOString());
  return { source, analysis, plan: analysis.plan, after };
}
export type Run = ReturnType<typeof run>;

export const isLive = (snapshot: CbSnapshot, id: string) =>
  snapshot.entitlements.some((row) => row.id === id && row.deletedAt === null);
/** Does CourseBuilder give this person Pro at that moment? */
export function hasPro(snapshot: CbSnapshot, atMs: number, person = PERSON) {
  const userId = snapshot.users.find((user) => user.legacyRailsUserId === person)?.id;
  assert.ok(userId);
  const teams = new Set(
    snapshot.memberships
      .filter((row) => row.userId === userId && membershipGrants(row))
      .map((row) => row.organizationId),
  );
  return snapshot.entitlements.some(
    (row) =>
      row.deletedAt === null &&
      (row.userId === userId || (row.organizationId !== null && teams.has(row.organizationId))) &&
      (row.expiresAt === null || Date.parse(row.expiresAt) > atMs),
  );
}
export function receipt(
  result: { source: Run["source"]; analysis: DeltaAnalysis },
  inputs = {},
  appliedOps: Run["plan"]["ops"] = [],
  reviewedOtherRemovals: readonly ManagedOtherRemoval[] = [],
  reviewedBlockedLosses: ReceiptContext["reviewedBlockedLosses"] = [],
) {
  return buildReceipt(result.source, result.analysis, {
    mode: "dry-run",
    generatedAt: new Date(NOW).toISOString(),
    target: { runtime: "local", hostSha256: "", databaseUserSha256: "", database: "fixture_test" },
    gateInputs: defaultGateInputs({
      allowBackingGrowth: true,
      carryBareProCount: result.analysis.plan.carry.listed.length,
      ...inputs,
    }),
    previousBackingCounts: {},
    appliedOps,
    reviewedOtherRemovals,
    reviewedBlockedLosses,
  });
}

/** One op of every kind for one account. A new kind doesn't compile until it is in here. */
export function opsOfEveryKind(who: {
  readonly userId: string;
  readonly railsUserId: string;
  readonly email: string;
  readonly grantId: string;
  readonly seatId: string;
  readonly organizationId: string;
  /** The address of the account `user_create` makes. */
  readonly madeEmail: string;
}): Readonly<Record<DeltaOpKind, DeltaOp>> {
  const { userId, railsUserId } = who;
  const membership = {
    id: who.seatId,
    organizationId: who.organizationId,
    userId,
    invitedById: userId,
    role: "member" as const,
    createdAt: null,
    fields: { legacyRailsUserId: railsUserId, hasAccountMemberRole: true },
  };
  const entitlement = {
    id: who.grantId,
    entitlementType: "egghead_all_access_subscription" as const,
    userId,
    organizationId: null,
    organizationMembershipId: null,
    sourceType: "rails_gift" as const,
    sourceId: who.grantId,
    metadata: { railsUserId },
    expiresAt: null,
    createdAt: null,
  };
  const reasons = ["made up"];
  return {
    user_create: {
      kind: "user_create",
      key: "1:user_create",
      railsUserId: "9901",
      user: {
        id: "made",
        email: who.madeEmail,
        name: "Made Up",
        role: "user",
        fields: { legacyRailsUserId: "9901" },
        emailVerified: null,
        image: null,
        createdAt: null,
      },
    },
    user_link: { kind: "user_link", key: "1:user_link", userId, railsUserId },
    user_email_update: {
      kind: "user_email_update",
      key: "1:user_email_update",
      userId,
      railsUserId,
      email: "new@example.test",
      previousEmail: who.email,
    },
    organization_create: {
      kind: "organization_create",
      key: "1:organization_create",
      organization: { id: "made-team", name: "Made Up", fields: {}, createdAt: null },
    },
    membership_create: {
      kind: "membership_create",
      membership,
      key: "1:membership_create",
      reasons,
    },
    membership_update: {
      kind: "membership_update",
      membership,
      key: "1:membership_update",
      reasons,
    },
    membership_revoke: {
      kind: "membership_revoke",
      key: "1:membership_revoke",
      membershipId: who.seatId,
    },
    entitlement_grant: {
      kind: "entitlement_grant",
      entitlement,
      key: "1:entitlement_grant",
      reasons,
    },
    entitlement_extend: {
      kind: "entitlement_extend",
      entitlement,
      key: "1:entitlement_extend",
      reasons,
    },
    entitlement_update: {
      kind: "entitlement_update",
      entitlement,
      key: "1:entitlement_update",
      reasons,
    },
    entitlement_revoke: {
      kind: "entitlement_revoke",
      key: "1:entitlement_revoke",
      entitlementId: who.grantId,
    },
    entitlement_expire: {
      kind: "entitlement_expire",
      key: "1:entitlement_expire",
      entitlementId: who.grantId,
    },
  };
}

/** What a check goes by. Every check that looks for somebody has to see all but the last. */
export const WHO_AN_OP_IS_ABOUT: Readonly<
  Record<DeltaOpKind, "whom it writes for" | "whose row it closes" | "nobody">
> = {
  user_create: "whom it writes for",
  user_link: "whom it writes for",
  user_email_update: "whom it writes for",
  membership_create: "whom it writes for",
  membership_update: "whom it writes for",
  entitlement_grant: "whom it writes for",
  entitlement_extend: "whom it writes for",
  entitlement_update: "whom it writes for",
  membership_revoke: "whose row it closes",
  entitlement_revoke: "whose row it closes",
  entitlement_expire: "whose row it closes",
  // Only a team's name. Nobody is on it before the ops for its seats.
  organization_create: "nobody",
};

/** Whether it writes to a grant or a seat, which can be somebody else's until then. */
export const changesARow = (kind: DeltaOpKind) => /^(membership|entitlement)_/.test(kind);
