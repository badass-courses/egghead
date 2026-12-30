import { createHash } from "node:crypto";

// Orchestration shared by the access-delta CLI and its tests: read CourseBuilder,
// compute the plan, simulate it, shadow-compare before and after, build the
// receipt, and (on apply) execute and verify.

import {
  ACCESS_DELTA_LAW,
  ALL_ACCESS_TYPE,
  changedByHandPeople,
  computeDeltaPlan,
  BACKING_SOURCE_TYPES,
  COVER_MARGIN_MS,
  COVERED_BY_ACCOUNT_GRANT,
  MANAGED_EARLIER_END,
  MANAGED_FIRST_END,
  MANAGED_TEAM_NOT_PAID,
  DEFAULT_BARE_PRO_ACTIVE_DAYS,
  DEFAULT_LEGACY_STALE_DAYS,
  DELTA_OP_KINDS,
  exportProEquivalent,
  emailKeyFor,
  heldPeople,
  IDENTITY_OP_KINDS,
  identityConflicts,
  legacyGrantName,
  resolveIdentities,
  simulateApply,
  SUBSCRIPTION_SOURCE_TYPE,
  BARE_PRO_ACTIVE_SOURCE_TYPE,
  type BackingSourceType,
  type CbEntitlement,
  type CbSnapshot,
  type CoveredLegacyGrant,
  type GatedSourceType,
  type DeltaOp,
  type DeltaOpKind,
  type DeltaPlan,
  membershipGrants,
  type RailsAccessExport,
  type RailsBackingGrant,
  type RailsProHolder,
  type SeatFlagRuling,
  railsTimestampToIso,
  withoutPeople,
} from "../apps/web/src/access/rails-access-delta";
import {
  planSha256,
  type ApplyCursor,
  type GateInputs,
  type ManagedOtherRemoval,
} from "../apps/web/src/access/rails-access-delta-plan";
import { selectUserOps } from "../apps/web/src/access/rails-access-delta-canary";
import {
  applyDeltaOps,
  assertBlockedAreHeld,
  blockListRefusals,
  type BlockListRefusals,
  type BatchTiming,
  DEFAULT_READ_OPTIONS,
  readCbSnapshot,
  type EggheadDatabase,
  type SnapshotReadOptions,
} from "../apps/web/src/access/rails-access-delta-store";
import {
  compareShadow,
  type ShadowResult,
  type UserShadow,
  usersWithAllAccess,
} from "../apps/web/src/access/rails-access-shadow";
import {
  NO_WRITER_PLAN_OPTIONS,
  type WriterPlanOptions,
} from "../apps/web/src/access/writer-plans";

import {
  keptManagedGrants,
  openManagedRows,
  type OpenManagedRow,
} from "./access-delta-managed-rows";
import {
  activeAccess,
  carriedWithGrant,
  carryProblems,
  type ActiveWithoutAccess,
} from "./access-delta-active-access";
import { canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { noneMatches } from "../apps/web/src/access/blocked-people";
import {
  blockedAccess,
  blockedOps,
  blockedPeople,
  accountsOfBlocked,
  type AccessChange,
  type BlockedAccess,
  type BlockedAccount,
  type BlockedOps,
  type BlockedPerson,
} from "./access-delta-blocked";
import { missedChanges, type MissedChange } from "./access-delta-changed-by-hand";
import type { CarryList, CarryProblem } from "../apps/web/src/access/bare-pro-carry";
import { subscriptionBoundaryLoss } from "../apps/web/src/access/subscription-boundary-loss";

export const RECEIPT_FORMAT = "egghead-access-delta-receipt/v1";
const SAMPLE_SIZE = 20;

/**
 * `full` plans everything. `identity` plans only email updates and links, so a
 * later full run sees the moved emails (an X->Y move freeing X for a new user).
 */
export type DeltaPass = "full" | "identity";

export interface AnalyzeOptions {
  readonly pass?: DeltaPass;
  readonly seatFlagRulings?: ReadonlyMap<string, SeatFlagRuling>;
  /** Default 45 days. */
  readonly legacyStaleDays?: number;
  /** Default 365 days. */
  readonly bareProActiveDays?: number;
  readonly giveLegacyGrants?: ReadonlySet<string>;
  /** Plans Stripe gave up on, and a person's rulings on single plans. */
  readonly writerPlans?: WriterPlanOptions;
  /** `--carry-bare-pro`: people, and their plans somebody saw are over. */
  readonly carryBarePro?: CarryList;
  /** `--accept-carry-not-signed-in`: the sha256 of exactly those people on that list. */
  readonly acceptCarryNotSignedIn?: string | null;
  /** How long after the export an apply may still run. Default `DEFAULT_MAX_EXPORT_AGE_MS`. */
  readonly maxExportAgeMs?: number;
}

/** Somebody Rails calls paid whom this plan leaves without access, until a person rules. */
export interface PaidWithoutAccess {
  readonly railsUserId: string;
  readonly railsAccountSubscriptionIds: readonly string[];
  /** Stripe gave up on one of these plans: a ruling for Rails gives nothing back. */
  readonly exhausted: boolean;
}

/** Default for `--max-identity-ops`: email updates plus links in one plan. */
export const DEFAULT_MAX_IDENTITY_OPS = 50;

export interface EmailMoveCollisions {
  /** Two ops (email updates or creates) writing the same email key. */
  readonly sameTarget: number;
  /** An email update or create onto an email another CourseBuilder user holds now. */
  readonly targetHeld: number;
  /** Two links onto one user, or a link onto a user tied to another Rails id. */
  readonly linkConflicts: number;
  readonly total: number;
}

/**
 * Collisions among the plan's identity writes, checked on the ops themselves
 * (independent of `resolveIdentities`, which should never produce one). Emails
 * compare by the column collation's key when the store read it.
 */
export function emailMoveCollisions(
  ops: readonly DeltaOp[],
  snapshot: Pick<CbSnapshot, "users" | "exportEmailKeys">,
): EmailMoveCollisions {
  const keyFor = emailKeyFor(snapshot);
  const holders = new Map<string, Set<string>>();
  for (const user of snapshot.users) {
    for (const key of [
      keyFor(user.email),
      ...user.matchedExportEmails.map((email) => keyFor(email)),
    ]) {
      const set = holders.get(key) ?? new Set<string>();
      set.add(user.id);
      holders.set(key, set);
    }
  }
  const legacyById = new Map(snapshot.users.map((user) => [user.id, user.legacyRailsUserId]));
  const targets = new Map<string, number>();
  let targetHeld = 0;
  let linkConflicts = 0;
  const linked = new Set<string>();
  for (const op of ops) {
    if (op.kind === "user_email_update" || op.kind === "user_create") {
      const writer = op.kind === "user_create" ? op.user.id : op.userId;
      const key = keyFor(op.kind === "user_create" ? op.user.email : op.email);
      targets.set(key, (targets.get(key) ?? 0) + 1);
      if ([...(holders.get(key) ?? [])].some((holder) => holder !== writer)) targetHeld++;
    } else if (op.kind === "user_link") {
      const legacy = legacyById.get(op.userId) ?? null;
      if (linked.has(op.userId) || (legacy !== null && legacy !== op.railsUserId)) linkConflicts++;
      linked.add(op.userId);
    }
  }
  const sameTarget = [...targets.values()].reduce((sum, n) => sum + Math.max(0, n - 1), 0);
  return { sameTarget, targetHeld, linkConflicts, total: sameTarget + targetHeld + linkConflicts };
}

export interface DeltaAnalysis {
  readonly pass: DeltaPass;
  readonly snapshot: CbSnapshot;
  readonly subscriptionBoundaryLoss: ReturnType<typeof subscriptionBoundaryLoss>;
  /** The plan for this pass (`ops` holds only this pass's ops). */
  readonly plan: DeltaPlan;
  /** Identity pass only: the full plan's verdict once the identity ops land. */
  readonly afterIdentityPass: {
    readonly underGrantUsers: number;
    readonly overGrantUsers: number;
    readonly identityConflicts: number;
    readonly fullPlanOps: number;
  } | null;
  readonly before: ShadowResult;
  readonly after: ShadowResult;
  /** Ops a second pass would still want after simulating this plan. Must be 0. */
  readonly remainingAfterSimulation: number;
  /**
   * Covered legacy grants whose person would have no live account grant after
   * this plan, whether or not the plan closes a row. Read from the simulated
   * rows, apart from the rule that chose them. Must be empty.
   */
  readonly coveredWithoutAccountGrant: readonly string[];
  /**
   * Rails says active and paid (or `pro`), the plan is mapped or exhausted, no
   * grant is given, and nothing else gives them access. The gate fails until
   * each plan has a `--mapped-plan` ruling.
   */
  readonly paidWithoutAccess: readonly PaidWithoutAccess[];
  /** Why somebody on `--carry-bare-pro` can't be carried. The gate fails on any. */
  readonly carryProblems: readonly CarryProblem[];
  /** Who on the list has their grant after this plan. */
  readonly carriedWithGrant: readonly string[];
  /** People on the block list, whom this plan leaves alone. */
  readonly blockedPeople: readonly BlockedPerson[];
  /** Rails ids of whoever an operator put on an old team or took off one: left alone too. */
  readonly changedByHand: readonly string[];
  /** What Rails changed for them beside that team, which this plan leaves out. */
  readonly missedChanges: readonly MissedChange[];
  /** Ops that touch anybody left alone, or an account an erasure emptied. The gate fails on any. */
  readonly blockedOps: BlockedOps;
  /** The moment it was made for. */
  readonly nowMs: number;
  /** The accounts here that one of them could be. */
  readonly blockedAccounts: readonly BlockedAccount[];
  /** Pro access that one of them gains or loses by the plan. The gate fails on a gain. */
  readonly blockedAccess: BlockedAccess;
  /** What an apply would refuse before its first write. Only a read of the database knows. */
  readonly refusedAtApply: BlockListRefusals;
  /** Active Pro holders without any live grant after this plan, and not on that list. None in an identity pass. */
  readonly activeWithoutAccess: readonly ActiveWithoutAccess[];
  /** Active Pro holders with access on one account of theirs and none on another. For information. */
  readonly partlyServed: readonly ActiveWithoutAccess[];
  /** Every managed row without an end, and what this plan does with it. None in an identity pass. */
  readonly openManagedRows: readonly OpenManagedRow[];
  readonly largeRevoke: {
    /** Every op that removes, moves or shortens access, except covered legacy grants. */
    readonly revokes: number;
    readonly entitlementRevokes: number;
    readonly membershipRevokes: number;
    /** `entitlement_update` that changes the user, type or organization. */
    readonly entitlementMoves: number;
    /** `membership_update` that clears `hasAccountMemberRole`. */
    readonly seatClearsByUpdate: number;
    /** `entitlement_expire` on a subscription row (formerly exempt from expiry). */
    readonly subscriptionExpires: number;
    /** Grants whose end date moves earlier, except managed grants (their own approval). */
    readonly datesMovedEarlier: number;
    readonly threshold: number;
    readonly tripped: boolean;
  };
  readonly proCrossCheck: ProCrossCheck;
  /** `user_email_update` plus `user_link` in this pass, and collisions among identity writes. */
  readonly identityOps: {
    readonly emailUpdates: number;
    readonly links: number;
    readonly count: number;
    readonly collisions: EmailMoveCollisions;
  };
}

export interface ProCrossCheck {
  /** Rails users holding the global `pro` role. */
  readonly railsProHolders: number;
  /** Export users granted all access without `pro`: roles, basic, seats, membership purchases, live backing. */
  readonly exportProEquivalent: number;
  /**
   * Bare `pro` held for a person: Rails says pro, nothing else in the export
   * grants the user, and they did not sign in within `--bare-pro-active-days`.
   */
  readonly bareProHolders: {
    readonly count: number;
    /** sha256 of the sorted ids, one per line: what `--accept-bare-pro` names. */
    readonly sha256: string;
    /** 20 ids spread across the sorted list, for checking by hand in Rails. */
    readonly sample: readonly string[];
    readonly railsUserIds: readonly string[];
  };
  /** Bare `pro` granted (`rails_bare_pro_active`): signed in inside the window, or keeping an earlier row. */
  readonly bareProActive: {
    readonly count: number;
    readonly keptFromEarlierRun: number;
    readonly railsUserIds: readonly string[];
  };
  /** Every bare holder (granted or held) by latest sign-in before the export. */
  readonly bareProSignIn: {
    readonly within90Days: number;
    readonly within1Year: number;
    readonly within3Years: number;
    readonly older: number;
    readonly never: number;
  };
  /** The export grants pro-equivalent access, Rails has no `pro` (sync lag; reported). */
  readonly exportHasRailsLacks: number;
  readonly exportHasRailsLacksSample: readonly string[];
}

/** Up to 20 ids spread evenly across a sorted list (first and last included). */
export function spreadSample(sorted: readonly string[], size = SAMPLE_SIZE): string[] {
  if (sorted.length <= size) return [...sorted];
  return Array.from({ length: size }, (_, index) => {
    const at = Math.round((index * (sorted.length - 1)) / (size - 1));
    return sorted[at] ?? "";
  });
}

const byRailsId = (a: string, b: string) => Number(a) - Number(b) || a.localeCompare(b);

/** sha256 of Rails user ids, sorted, one per line. */
export function railsIdListSha256(railsUserIds: readonly string[]) {
  return createHash("sha256")
    .update([...railsUserIds].toSorted(byRailsId).join("\n"))
    .digest("hex");
}

/** Holders by latest sign-in before `nowMs`. */
export function signInBuckets(holders: readonly RailsProHolder[], nowMs: number) {
  const buckets = { within90Days: 0, within1Year: 0, within3Years: 0, older: 0, never: 0 };
  for (const holder of holders) {
    const iso = railsTimestampToIso(holder.lastSignInOn);
    const days = iso === null ? Number.NaN : (nowMs - Date.parse(iso)) / 86_400_000;
    if (Number.isNaN(days)) buckets.never++;
    else if (days <= 90) buckets.within90Days++;
    else if (days <= 365) buckets.within1Year++;
    else if (days <= 3 * 365) buckets.within3Years++;
    else buckets.older++;
  }
  return buckets;
}

/**
 * Compare the export with Rails' own decision. Rails gates lessons on `is_pro?`
 * (`Ability#lesson_permissions`, which also unlocks `is_basic?` and
 * `is_instructor?`). The plan's `barePro` split holds the pro holders nothing
 * else grants; held stale legacy subscriptions and orphans have their own lists.
 */
export function proCrossCheck(
  railsExport: RailsAccessExport,
  plan: Pick<DeltaPlan, "liveBackingGrants" | "barePro">,
  nowMs: number,
): ProCrossCheck {
  const exportPro = exportProEquivalent(railsExport, plan.liveBackingGrants);
  const railsPro = new Set(railsExport.proHolders.map((holder) => holder.railsUserId));
  // Granted without `pro` by Rails itself: roles, basic, membership purchases.
  const withoutProByRails = new Set([
    ...railsExport.roleGrants.map((grant) => grant.railsUserId),
    ...railsExport.basicGrants.map((grant) => grant.railsUserId),
    ...railsExport.purchases
      .filter((purchase) => purchase.sellableType === "Resource::Membership")
      .map((purchase) => purchase.railsUserId),
  ]);
  const held = plan.barePro.held.map((holder) => holder.railsUserId);
  const extra = [...exportPro]
    .filter((railsUserId) => !railsPro.has(railsUserId) && !withoutProByRails.has(railsUserId))
    .toSorted(byRailsId);
  const buckets = signInBuckets(plan.barePro.all, nowMs);
  return {
    railsProHolders: railsPro.size,
    exportProEquivalent: exportPro.size,
    bareProHolders: {
      count: held.length,
      sha256: railsIdListSha256(held),
      sample: spreadSample(held),
      railsUserIds: held,
    },
    bareProActive: {
      count: plan.barePro.active.length,
      keptFromEarlierRun: plan.barePro.kept.length,
      railsUserIds: plan.barePro.active.map((holder) => holder.railsUserId),
    },
    bareProSignIn: buckets,
    exportHasRailsLacks: extra.length,
    exportHasRailsLacksSample: extra.slice(0, SAMPLE_SIZE),
  };
}

function bySource(grants: readonly RailsBackingGrant[]): Record<BackingSourceType, number> {
  const counts: Record<BackingSourceType, number> = {
    rails_gift: 0,
    rails_managed_subscription: 0,
    rails_legacy_subscription: 0,
  };
  for (const grant of grants) counts[BACKING_SOURCE_TYPES[grant.source]]++;
  return counts;
}

/**
 * Backed-`pro` rows per source type (granted rows only), backing for users
 * Rails does not grant as pro (counted, not granted), and granted legacy
 * subscriptions already past their period end (inside the stale window).
 */
export function backingCounts(railsExport: RailsAccessExport, plan: DeltaPlan, nowMs: number) {
  // The SQL counts these without exporting them; any that reach the export anyway add on.
  const inExport = bySource(plan.backingWithoutPro);
  const counted = railsExport.manifest.backedWithoutPro;
  return {
    bySourceType: plan.expected.policy.backingGrants,
    backedWithoutPro: {
      rails_gift: inExport.rails_gift + (counted?.gift ?? 0),
      rails_managed_subscription:
        inExport.rails_managed_subscription + (counted?.managed_subscription ?? 0),
      rails_legacy_subscription:
        inExport.rails_legacy_subscription + (counted?.legacy_subscription ?? 0),
    },
    legacySubscriptionsPastPeriodEnd: plan.liveBackingGrants.filter((grant) => {
      if (grant.source !== "legacy_subscription") return false;
      const iso = railsTimestampToIso(grant.currentPeriodEnd);
      return iso !== null && Date.parse(iso) < nowMs;
    }).length,
  };
}

function idsOf(list: readonly { railsUserId: string }[]) {
  return new Set(list.map((entry) => entry.railsUserId));
}

/**
 * Where every user with a pro-eligible stale legacy subscription lands, counts
 * only. Each user is in exactly one bucket (`held`, `grantedInWindow`,
 * `orphan`, `grantedAnotherWay`, `other`), so the buckets add up to `users`.
 * `grantedAnotherWay` is split by the first reason in `byReason` order; each
 * reason also has a non-exclusive count. `other` should be 0.
 */
export function staleLegacyReconciliation(
  railsExport: RailsAccessExport,
  plan: Pick<
    DeltaPlan,
    | "staleLegacyAll"
    | "heldLegacySubscriptions"
    | "heldManagedSubscriptions"
    | "barePro"
    | "liveBackingGrants"
  >,
  after: ShadowResult,
  nowMs: number,
  activeDays: number,
) {
  const users = [...new Set(plan.staleLegacyAll.map((held) => held.railsUserId))];
  const held = new Set(
    [...plan.heldLegacySubscriptions, ...plan.heldManagedSubscriptions].map(
      (entry) => entry.railsUserId,
    ),
  );
  const inWindow = new Set(plan.barePro.active.map((holder) => holder.railsUserId));
  const orphans = new Set(railsExport.orphanRailsUserIds);
  const reasons = {
    role: idsOf(railsExport.roleGrants),
    basic: idsOf(railsExport.basicGrants),
    seat: new Set(
      railsExport.subscriptions.flatMap((sub) =>
        sub.members.filter((member) => member.hasMemberRole).map((member) => member.railsUserId),
      ),
    ),
    membershipPurchase: idsOf(
      railsExport.purchases.filter((purchase) => purchase.sellableType === "Resource::Membership"),
    ),
    gift: idsOf(plan.liveBackingGrants.filter((grant) => grant.source === "gift")),
    managedSubscription: idsOf(
      plan.liveBackingGrants.filter((grant) => grant.source === "managed_subscription"),
    ),
    liveLegacySubscription: idsOf(
      plan.liveBackingGrants.filter((grant) => grant.source === "legacy_subscription"),
    ),
  };
  const reasonNames = Object.keys(reasons).filter(
    (name): name is keyof typeof reasons => name in reasons,
  );
  const signIn = new Map(
    railsExport.proHolders.map((holder) => [holder.railsUserId, holder.lastSignInOn]),
  );
  const cutoffMs = nowMs - activeDays * 86_400_000;
  const withinWindow = (id: string) => {
    const iso = railsTimestampToIso(signIn.get(id) ?? null);
    return iso !== null && Date.parse(iso) >= cutoffMs;
  };
  const allAccessAfter = new Set(
    after.users
      .filter((user) => "all_access" in user.railsSays)
      .flatMap((user) => user.railsUserIds),
  );
  const buckets = { held: 0, grantedInWindow: 0, orphan: 0, grantedAnotherWay: 0, other: 0 };
  const firstReason: Record<string, number> = {};
  const anyReason: Record<string, number> = {};
  for (const name of reasonNames) {
    firstReason[name] = 0;
    anyReason[name] = 0;
  }
  let anotherWayWithinWindow = 0;
  let anotherWayWithoutProLine = 0;
  let anotherWayWithoutAllAccess = 0;
  for (const id of users) {
    if (held.has(id)) buckets.held++;
    else if (inWindow.has(id)) buckets.grantedInWindow++;
    else if (orphans.has(id)) buckets.orphan++;
    else {
      const matched = reasonNames.filter((name) => reasons[name].has(id));
      if (matched.length === 0) {
        buckets.other++;
        continue;
      }
      buckets.grantedAnotherWay++;
      const first = matched[0] ?? "";
      firstReason[first] = (firstReason[first] ?? 0) + 1;
      for (const name of matched) anyReason[name] = (anyReason[name] ?? 0) + 1;
      if (!signIn.has(id)) anotherWayWithoutProLine++;
      else if (withinWindow(id)) anotherWayWithinWindow++;
      if (!allAccessAfter.has(id)) anotherWayWithoutAllAccess++;
    }
  }
  return {
    users: users.length,
    subscriptions: plan.staleLegacyAll.length,
    ...buckets,
    grantedAnotherWayByFirstReason: firstReason,
    grantedAnotherWayByAnyReason: anyReason,
    /** Granted another way and signed in within the window (counted in a raw Rails sign-in query, not as in-window grants). */
    grantedAnotherWaySignedInWithinWindow: anotherWayWithinWindow,
    /** Granted another way with no `pro_holder` line (role or basic without `pro`): no sign-in date in the export. */
    grantedAnotherWayWithoutProLine: anotherWayWithoutProLine,
    /** Should be 0: granted another way, yet the plan's Rails side has no all access for them. */
    grantedAnotherWayWithoutAllAccess: anotherWayWithoutAllAccess,
  };
}

/**
 * For each op, the Rails ids it takes access from: revokes and expiries of a
 * row (its `railsUserId`, its user's link, or, for an organization row, every
 * member whose seat flag grants), an `entitlement_update` that moves a row to
 * another user or organization or brings its expiry forward, membership
 * revokes, seat-flag clears, and a `membership_update` that moves a seat. A
 * managed row taking exactly the end date the plan lists for it reaches nobody:
 * it has its own approval (`managedEnds`).
 */
function removalReach(plan: Pick<DeltaPlan, "managedEnds">, snapshot: CbSnapshot) {
  const managedEnds = new Map(
    plan.managedEnds.map((ended) => [ended.entitlementId, ended.expiresAt]),
  );
  const railsIdByUser = new Map(
    snapshot.users.flatMap((user): [string, string][] =>
      user.legacyRailsUserId === null ? [] : [[user.id, user.legacyRailsUserId]],
    ),
  );
  const railsIdsOf = (cbUserId: string | null, railsUserId: unknown) =>
    [
      typeof railsUserId === "string" ? railsUserId : null,
      cbUserId === null ? null : (railsIdByUser.get(cbUserId) ?? null),
    ].filter((id): id is string => id !== null);
  const membershipsById = new Map(snapshot.memberships.map((row) => [row.id, row]));
  const entitlementsById = new Map(snapshot.entitlements.map((row) => [row.id, row]));
  const seatHolders = (organizationId: string) =>
    snapshot.memberships
      .filter((row) => row.organizationId === organizationId && membershipGrants(row))
      .flatMap((row) => railsIdsOf(row.userId, row.fields["legacyRailsUserId"]));
  const entitlementReach = (row: CbEntitlement) => [
    ...railsIdsOf(row.userId, row.metadata["railsUserId"]),
    ...(row.organizationId === null ? [] : seatHolders(row.organizationId)),
  ];
  /** Rails ids the op takes from, or null when its row is not in the snapshot. */
  return (op: DeltaOp): string[] | null => {
    switch (op.kind) {
      case "entitlement_revoke":
      case "entitlement_expire": {
        const row = entitlementsById.get(op.entitlementId);
        return row ? entitlementReach(row) : null;
      }
      case "entitlement_update": {
        const row = entitlementsById.get(op.entitlement.id);
        if (!row) return null;
        const next = op.entitlement;
        const moved = next.userId !== row.userId || next.organizationId !== row.organizationId;
        const shortened =
          next.expiresAt !== null &&
          (row.expiresAt === null || Date.parse(next.expiresAt) < Date.parse(row.expiresAt));
        const listedEnd = next.expiresAt === managedEnds.get(row.id);
        return moved || (shortened && !listedEnd) ? entitlementReach(row) : [];
      }
      case "membership_revoke":
      case "membership_update": {
        const id = op.kind === "membership_revoke" ? op.membershipId : op.membership.id;
        const row = membershipsById.get(id);
        if (!row) return null;
        const takes =
          op.kind === "membership_revoke" ||
          (membershipGrants(row) && !membershipGrants(op.membership)) ||
          op.membership.userId !== row.userId ||
          op.membership.organizationId !== row.organizationId;
        return takes ? railsIdsOf(row.userId, row.fields["legacyRailsUserId"]) : [];
      }
      default:
        return [];
    }
  };
}

/**
 * Join every op that takes access away (`removalReach`) to held users (held
 * bare `pro` and held stale-only holders). An op whose row is not in the
 * snapshot counts as `missingTargets`: it reaches someone we cannot name.
 * The gate fails unless `ops` and `missingTargets` are 0. Written apart from
 * the plan's own hold so a regression there shows here.
 */
export function revokesOnHeldUsers(
  plan: Pick<
    DeltaPlan,
    "ops" | "barePro" | "heldLegacySubscriptions" | "heldManagedSubscriptions" | "managedEnds"
  >,
  snapshot: CbSnapshot,
) {
  const held = new Set([
    ...plan.barePro.held.map((holder) => holder.railsUserId),
    ...plan.heldLegacySubscriptions.map((entry) => entry.railsUserId),
    ...plan.heldManagedSubscriptions.map((entry) => entry.railsUserId),
  ]);
  const reached = removalReach(plan, snapshot);
  const users = new Set<string>();
  const byKind: Record<string, number> = {};
  let ops = 0;
  let missingTargets = 0;
  for (const op of plan.ops) {
    const ids = reached(op);
    if (ids === null) {
      missingTargets++;
      continue;
    }
    const hits = ids.filter((id) => held.has(id));
    if (hits.length === 0) continue;
    ops++;
    byKind[op.kind] = (byKind[op.kind] ?? 0) + 1;
    for (const id of hits) users.add(id);
  }
  return { heldUsers: held.size, ops, users: users.size, byKind, missingTargets };
}

/** What a changed row becomes, or null for one that is closed. */
function changedTo(op: DeltaOp): ManagedOtherRemoval["to"] {
  if (op.kind === "entitlement_update") {
    const { userId, organizationId, entitlementType, expiresAt } = op.entitlement;
    return { userId, organizationId, entitlementType, expiresAt };
  }
  if (op.kind === "membership_update") {
    const { userId, organizationId } = op.membership;
    return { userId, organizationId, seat: membershipGrants(op.membership) };
  }
  return null;
}

/**
 * The reviewed removals and what is left of them, in one list. Once part of a
 * plan is written, a removal can reach fewer people than it did, so the
 * reviewed entry counts, unless the rest does something the review didn't show.
 */
function wholeRemovals(
  reviewed: readonly ManagedOtherRemoval[],
  remaining: readonly ManagedOtherRemoval[],
): ManagedOtherRemoval[] {
  const byKey = new Map(reviewed.map((removal) => [removal.key, removal]));
  for (const removal of remaining) {
    const known = byKey.get(removal.key);
    const shown =
      known !== undefined &&
      JSON.stringify(known.to) === JSON.stringify(removal.to) &&
      removal.railsUserIds.every((id) => known.railsUserIds.includes(id));
    if (!shown) byKey.set(removal.key, removal);
  }
  return [...byKey.values()].toSorted((a, b) => (a.key < b.key ? -1 : 1));
}

/**
 * What else this plan takes from people on an ended managed team, apart from
 * the managed row itself. They aren't held, so the normal rules apply to their
 * other rows; this keeps those removals from passing unseen. A covered legacy
 * grant isn't one: that person keeps the account grant.
 */
export function managedOtherRemovals(
  plan: Pick<DeltaPlan, "ops" | "managedEnds" | "endedManagedUserIds">,
  snapshot: CbSnapshot,
): ManagedOtherRemoval[] {
  const reached = removalReach(plan, snapshot);
  return plan.ops.flatMap((op) => {
    if (op.kind === "entitlement_revoke" && op.reason) return [];
    const railsUserIds = [...new Set(reached(op))]
      .filter((id) => plan.endedManagedUserIds.has(id))
      .toSorted(byRailsId);
    return railsUserIds.length === 0
      ? []
      : [{ key: op.key, kind: op.kind, railsUserIds, to: changedTo(op) }];
  });
}

/**
 * Non-held users the after-apply shadow shows over-granted through an
 * organization row kept only because a held member's seat holds it.
 */
export function heldOrganizationReach(
  plan: Pick<
    DeltaPlan,
    | "barePro"
    | "heldLegacySubscriptions"
    | "heldManagedSubscriptions"
    | "heldForMemberEntitlementIds"
  >,
  after: ShadowResult,
  snapshot: CbSnapshot,
) {
  const held = new Set([
    ...plan.barePro.held.map((holder) => holder.railsUserId),
    ...plan.heldLegacySubscriptions.map((entry) => entry.railsUserId),
    ...plan.heldManagedSubscriptions.map((entry) => entry.railsUserId),
  ]);
  // Rails grants these users nothing, so the shadow may carry no Rails id:
  // name them through the user link, or the Rails id on their own seats and rows.
  const railsIdByCbUser = new Map<string, string>();
  for (const user of snapshot.users) {
    if (user.legacyRailsUserId !== null) railsIdByCbUser.set(user.id, user.legacyRailsUserId);
  }
  for (const row of snapshot.memberships) {
    const id = row.fields["legacyRailsUserId"];
    if (typeof id === "string" && !railsIdByCbUser.has(row.userId)) {
      railsIdByCbUser.set(row.userId, id);
    }
  }
  for (const row of snapshot.entitlements) {
    const id = row.metadata["railsUserId"];
    if (row.userId !== null && typeof id === "string" && !railsIdByCbUser.has(row.userId)) {
      railsIdByCbUser.set(row.userId, id);
    }
  }
  const railsIdOf = (user: UserShadow) =>
    user.railsUserIds[0] ??
    (user.cbUserId === null ? null : (railsIdByCbUser.get(user.cbUserId) ?? null));
  const ids = after.users
    .filter((user) => {
      const id = railsIdOf(user);
      return (
        user.overGrant.length > 0 &&
        !(id !== null && held.has(id)) &&
        !user.railsUserIds.some((railsId) => held.has(railsId)) &&
        user.overGrantPaths.some((path) => plan.heldForMemberEntitlementIds.has(path.entitlementId))
      );
    })
    .map((user) => railsIdOf(user) ?? `cb:${user.cbUserId ?? ""}`);
  return { ...heldList(ids), ids: [...ids].toSorted(byRailsId) };
}

function plansIn(list: readonly { readonly railsAccountSubscriptionId: string }[]) {
  return new Set(list.map((entry) => entry.railsAccountSubscriptionId)).size;
}

/** A held list with the sha256 a person accepts it by. */
function heldList(ids: readonly string[]) {
  const sorted = [...ids].toSorted(byRailsId);
  return { count: sorted.length, sha256: railsIdListSha256(sorted) };
}

/** Source types whose count more than doubled since the previous receipt. */
export function backingGrowth(
  current: Record<GatedSourceType, number>,
  previous: Partial<Record<string, number>> | null,
) {
  if (previous === null) return [];
  const types: readonly GatedSourceType[] = [
    ...Object.values(BACKING_SOURCE_TYPES),
    BARE_PRO_ACTIVE_SOURCE_TYPE,
  ];
  return types.flatMap((sourceType) => {
    const before = previous[sourceType] ?? 0;
    const now = current[sourceType];
    return now > 2 * before ? [{ sourceType, previous: before, current: now }] : [];
  });
}

const paidKey = (userId: string, sourceId: string) => JSON.stringify([userId, sourceId]);

/** The CourseBuilder users linked to each Rails user. */
function usersByRailsId(snapshot: CbSnapshot): ReadonlyMap<string, readonly string[]> {
  const linked = new Map<string, string[]>();
  for (const user of snapshot.users) {
    if (user.legacyRailsUserId === null) continue;
    linked.set(user.legacyRailsUserId, [...(linked.get(user.legacyRailsUserId) ?? []), user.id]);
  }
  return linked;
}

/** The row gives one of these users access at that moment. */
function givesAccess(
  row: CbSnapshot["entitlements"][number] | undefined,
  users: readonly string[],
  nowMs: number,
) {
  return (
    row !== undefined &&
    row.deletedAt === null &&
    row.userId !== null &&
    users.includes(row.userId) &&
    (row.expiresAt === null || Date.parse(row.expiresAt) > nowMs)
  );
}

/**
 * Entitlement ids of covered legacy grants whose person has no live grant from
 * that same account subscription. `after` is the simulated state in a dry run,
 * and the real rows after an apply. The owner of a row in `closing` needs a
 * grant that lasts past the margin. Everyone else covered needs one that is live
 * now, unless their legacy row still gives them access because the plan holds it.
 * Somebody without a CourseBuilder user gets nothing from either rule: the
 * receipt has them as `withoutUser`.
 */
export function coveredWithoutAccountGrant(
  covered: readonly CoveredLegacyGrant[],
  after: CbSnapshot,
  nowMs: number,
  closing: ReadonlySet<string>,
): string[] {
  if (covered.length === 0) return [];
  const paidUntil = new Map<string, number>();
  for (const row of after.entitlements) {
    if (
      row.deletedAt !== null ||
      row.sourceType !== SUBSCRIPTION_SOURCE_TYPE ||
      row.entitlementType !== ALL_ACCESS_TYPE ||
      row.userId === null ||
      row.expiresAt === null
    )
      continue;
    const key = paidKey(row.userId, row.sourceId);
    paidUntil.set(key, Math.max(paidUntil.get(key) ?? 0, Date.parse(row.expiresAt)));
  }
  const rowById = new Map(after.entitlements.map((row) => [row.id, row]));
  const linked = usersByRailsId(after);
  return covered.flatMap((entry) => {
    const paidPast = (userId: string | null, moment: number) =>
      userId !== null &&
      (paidUntil.get(paidKey(userId, entry.railsAccountSubscriptionId)) ?? 0) > moment;
    const row = rowById.get(entry.entitlementId);
    const users = linked.get(entry.railsUserId) ?? [];
    const holds = closing.has(entry.entitlementId)
      ? paidPast(row?.userId ?? null, nowMs + COVER_MARGIN_MS)
      : givesAccess(row, users, nowMs) || users.every((userId) => paidPast(userId, nowMs));
    return holds ? [] : [entry.entitlementId];
  });
}

/** The covered legacy grants of the chosen people, or of everybody. */
function coveredForUsers(
  plan: Pick<DeltaPlan, "coveredLegacy">,
  onlyUsers: readonly string[] | undefined,
): readonly CoveredLegacyGrant[] {
  return onlyUsers === undefined
    ? plan.coveredLegacy
    : plan.coveredLegacy.filter((entry) => onlyUsers.includes(entry.railsUserId));
}

function activeForUsers(
  people: readonly ActiveWithoutAccess[],
  onlyUsers: readonly string[] | undefined,
): readonly ActiveWithoutAccess[] {
  return onlyUsers === undefined
    ? people
    : people.filter((person) => onlyUsers.includes(person.railsUserId));
}

/** The list a person accepts: who, and nothing that changes from day to day. */
function activeWithoutAccessList(people: readonly ActiveWithoutAccess[]) {
  return heldList(people.map((person) => person.railsUserId));
}

/**
 * The analysis as a run for chosen people reviews it: their ops, and only their
 * missing account grants. Somebody else's doesn't stop the run.
 */
export function analysisForUsers(
  analysis: DeltaAnalysis,
  onlyUsers: readonly string[] | undefined,
): DeltaAnalysis {
  if (onlyUsers === undefined) return analysis;
  const chosen = new Set(
    coveredForUsers(analysis.plan, onlyUsers).map((entry) => entry.entitlementId),
  );
  const ops = selectUserOps(analysis.plan.ops, analysis.snapshot, onlyUsers);
  const keys = new Set(ops.map((op) => op.key));
  const inRun = (list: readonly string[]) => list.filter((key) => keys.has(key));
  return {
    ...analysis,
    plan: {
      ...analysis.plan,
      ops,
      endlessManaged: analysis.plan.endlessManaged.filter((grant) =>
        onlyUsers.includes(grant.railsUserId),
      ),
      writerPlans: {
        ...analysis.plan.writerPlans,
        closed: analysis.plan.writerPlans.closed.filter(
          (grant) => grant.railsUserId === null || onlyUsers.includes(grant.railsUserId),
        ),
      },
    },
    coveredWithoutAccountGrant: analysis.coveredWithoutAccountGrant.filter((id) => chosen.has(id)),
    paidWithoutAccess: analysis.paidWithoutAccess.filter((entry) =>
      onlyUsers.includes(entry.railsUserId),
    ),
    activeWithoutAccess: activeForUsers(analysis.activeWithoutAccess, onlyUsers),
    partlyServed: activeForUsers(analysis.partlyServed, onlyUsers),
    blockedPeople: analysis.blockedPeople.filter((person) =>
      onlyUsers.includes(person.railsUserId),
    ),
    changedByHand: analysis.changedByHand.filter((railsUserId) => onlyUsers.includes(railsUserId)),
    missedChanges: analysis.missedChanges.filter((change) =>
      onlyUsers.includes(change.railsUserId),
    ),
    blockedOps: {
      onBlocked: inRun(analysis.blockedOps.onBlocked),
      onShared: analysis.blockedOps.onShared.map((account) =>
        Object.assign({}, account, { opKeys: inRun(account.opKeys) }),
      ),
      onEmptied: inRun(analysis.blockedOps.onEmptied),
      onChangedByHand: inRun(analysis.blockedOps.onChangedByHand),
    },
    // Of this run's ops alone, for everybody on the list: a team's renewal can reach them.
    blockedAccess: blockedAccess(
      analysis.blockedAccounts,
      analysis.snapshot,
      simulateApply(analysis.snapshot, ops, new Date(analysis.nowMs).toISOString()),
      analysis.nowMs,
    ),
    refusedAtApply: {
      ...analysis.refusedAtApply,
      opKeys: inRun(analysis.refusedAtApply.opKeys),
      accountOpKeys: inRun(analysis.refusedAtApply.accountOpKeys),
    },
  };
}

/**
 * People Rails calls paid who would have no access, on plans nobody has accepted
 * that for. The apply can run up to `maxExportAgeMs` after the export, so access
 * has to last past that moment and the cover margin, not just past the export.
 *
 * Open retries (`past_due`) don't count: there the writer's cap is the rule. A
 * trial or a cancelled plan never gets this far, because Rails' side gives it no
 * grant either (`subscriptionPaidThrough`). For the same reason each of these
 * grants has an end in Rails.
 */
export function paidWithoutAccess(
  railsExport: RailsAccessExport,
  plan: Pick<DeltaPlan, "writerPlans">,
  after: CbSnapshot,
  servedAtMs: number,
  options: WriterPlanOptions,
): PaidWithoutAccess[] {
  const status = new Map(
    railsExport.subscriptions.map((sub) => [sub.railsAccountSubscriptionId, sub.status]),
  );
  const linked = usersByRailsId(after);
  const notGiven = new Set(plan.writerPlans.notGiven.map((row) => row.id));
  const mapped = new Set(after.mappedSourceIds);
  const wanted = [
    ...plan.writerPlans.lessThanRails.flatMap((row) => {
      // The team's own row: every member with a seat has a row of their own here.
      if (row.userId === null || status.get(row.sourceId) === "past_due") return [];
      const railsUserId = row.metadata["railsUserId"];
      if (typeof railsUserId !== "string") {
        throw new Error(`account grant ${row.id} names no Rails user`);
      }
      if (row.expiresAt === null) throw new Error(`account grant ${row.id} has no end in Rails`);
      // The writer moves the end of an open grant, on a mapped plan only. It never opens
      // one that isn't given. Otherwise their access must last as long as Rails says they paid.
      const writerMovesIt = !notGiven.has(row.id) && mapped.has(row.sourceId);
      const paidUntilMs = writerMovesIt ? 0 : Date.parse(row.expiresAt) - 1;
      const untilMs = Math.max(servedAtMs, paidUntilMs);
      return [{ railsUserId, planIds: [row.sourceId], userIds: [row.userId], untilMs }];
    }),
    ...plan.writerPlans.barePro.map((holder) => ({
      railsUserId: holder.railsUserId,
      planIds: holder.railsAccountSubscriptionIds,
      userIds: linked.get(holder.railsUserId) ?? [],
      // Rails has no end for a bare `pro` role.
      untilMs: Number.POSITIVE_INFINITY,
    })),
    // Only `writer` accepts that somebody has no access. After `rails` they must have it.
  ].filter((person) => person.planIds.some((id) => options.rulings.get(id) !== "writer"));
  if (wanted.length === 0) return [];
  const everyone = wanted.flatMap((person) => person.userIds);
  const servedUntil = new Map(
    [...new Set(wanted.map((person) => person.untilMs))].map(
      (untilMs) => [untilMs, usersWithAllAccess(after, everyone, untilMs)] as const,
    ),
  );
  /** An open grant of the plan itself, which the writer keeps moving. */
  const hasPlanGrant = (planIds: readonly string[], userIds: readonly string[]) => {
    const entitlements = after.entitlements.filter(
      (row) =>
        row.sourceType === SUBSCRIPTION_SOURCE_TYPE &&
        planIds.includes(row.sourceId) &&
        !options.exhausted.has(row.sourceId),
    );
    return usersWithAllAccess({ ...after, entitlements }, userIds, servedAtMs).size > 0;
  };
  return wanted
    .filter(
      (person) =>
        !person.userIds.some((userId) => servedUntil.get(person.untilMs)?.has(userId)) &&
        !hasPlanGrant(person.planIds, person.userIds),
    )
    .map((person) => ({
      railsUserId: person.railsUserId,
      railsAccountSubscriptionIds: person.planIds,
      exhausted: person.planIds.some((id) => options.exhausted.has(id)),
    }));
}

/** Everything left to the grant writer, for the saved plan. An apply must find the same. */
export function keptForWriterSha256(
  report: Pick<DeltaPlan["writerPlans"], "keptOpenIds" | "keptEndedIds" | "keptMembershipIds">,
): string {
  return railsIdListSha256(
    [
      ...[...report.keptOpenIds].map((id) => `open:${id}`),
      ...[...report.keptEndedIds].map((id) => `ended:${id}`),
      ...[...report.keptMembershipIds].map((id) => `seat:${id}`),
    ].toSorted(),
  );
}

/** Entitlement ids the ops close because an account grant covers them. */
function coveredRemovalIds(ops: readonly DeltaOp[]): ReadonlySet<string> {
  return new Set(
    ops.flatMap((op) =>
      op.kind === "entitlement_revoke" && op.reason === COVERED_BY_ACCOUNT_GRANT
        ? [op.entitlementId]
        : [],
    ),
  );
}

/** The receipt's line for a first or an earlier end on a team that pays or is in the grace. */
export const MANAGED_TEAM_DATED = "managed_team_dated";
/** The receipt's line for other removals from people on an ended managed team. */
export const MANAGED_TEAM_OTHER_REMOVAL = "managed_team_other_removal";

const MANAGED_END_REASONS = [MANAGED_FIRST_END, MANAGED_EARLIER_END];
function hasReason(op: DeltaOp, reasons: readonly string[]) {
  return "reasons" in op && op.reasons.some((reason) => reasons.includes(reason));
}

export function analyze(
  railsExport: RailsAccessExport,
  snapshot: CbSnapshot,
  nowMs: number,
  options: AnalyzeOptions = {},
): DeltaAnalysis {
  const pass = options.pass ?? "full";
  // The planner holds them itself; the comparisons below must not miss them either.
  const unblocked = withoutPeople(railsExport, heldPeople(railsExport, snapshot));
  const listOptions = {
    ...(options.seatFlagRulings === undefined ? {} : { seatFlagRulings: options.seatFlagRulings }),
    ...(options.legacyStaleDays === undefined ? {} : { legacyStaleDays: options.legacyStaleDays }),
    ...(options.bareProActiveDays === undefined
      ? {}
      : { bareProActiveDays: options.bareProActiveDays }),
    ...(options.giveLegacyGrants === undefined
      ? {}
      : { giveLegacyGrants: options.giveLegacyGrants }),
    ...(options.writerPlans === undefined ? {} : { writerPlans: options.writerPlans }),
    ...(options.carryBarePro === undefined ? {} : { carryBarePro: options.carryBarePro }),
  };
  const nowIso = new Date(nowMs).toISOString();
  const listPlan = computeDeltaPlan(railsExport, snapshot, nowMs, listOptions);
  const { notSignedIn } = listPlan.carry;
  const withNotSignedIn = { ...listOptions, carryNotSignedIn: true };
  // The plan with them. Made without a yes too, to find what else is against them.
  const theirPlan =
    notSignedIn.length === 0
      ? null
      : computeDeltaPlan(railsExport, snapshot, nowMs, withNotSignedIn);
  const isAccepted =
    theirPlan !== null && options.acceptCarryNotSignedIn === railsIdListSha256(notSignedIn);
  const fullPlan = isAccepted ? theirPlan : listPlan;
  const planOptions = isAccepted ? withNotSignedIn : listOptions;
  const forPass = (ops: readonly DeltaOp[]) =>
    pass === "identity" ? ops.filter((op) => IDENTITY_OP_KINDS.has(op.kind)) : ops;
  const plan: DeltaPlan = { ...fullPlan, ops: forPass(fullPlan.ops) };
  // The shadow's Rails side is what the plan grants: held and pro-less backing
  // removed, bare-active `pro` added, dormant pro-only users out of scope.
  const projected = fullPlan.projectedExport;
  const extra = fullPlan.barePro.active.map((holder) => ({
    railsUserId: holder.railsUserId,
    why: `bare pro, last sign-in ${holder.lastSignInOn ?? "never"}`,
  }));
  const compared = fullPlan.shadowExport;
  const before = compareShadow(compared, snapshot, plan.identities, nowMs, extra);
  const simulated = simulateApply(snapshot, plan.ops, nowIso);
  const afterIdentities = resolveIdentities(projected, simulated);
  const after = compareShadow(compared, simulated, afterIdentities, nowMs, extra);
  const nextPlan = computeDeltaPlan(railsExport, simulated, nowMs, planOptions);
  const remainingAfterSimulation = forPass(nextPlan.ops).length;

  let afterIdentityPass: DeltaAnalysis["afterIdentityPass"] = null;
  if (pass === "identity") {
    const fullSimulated = simulateApply(simulated, nextPlan.ops, nowIso);
    const fullAfter = compareShadow(
      compared,
      fullSimulated,
      resolveIdentities(projected, fullSimulated),
      nowMs,
      extra,
    );
    afterIdentityPass = {
      underGrantUsers: fullAfter.summary.underGrantUsers,
      overGrantUsers: fullAfter.summary.overGrantUsers,
      identityConflicts: identityConflicts(nextPlan.identities).total,
      fullPlanOps: nextPlan.ops.length,
    };
  }

  // Without the yes: the sign-in for each of them, and what their grant would run into.
  const carryRefusals = () => {
    if (theirPlan === null || isAccepted) return carryProblems(railsExport, plan, simulated, nowMs);
    const theirs = new Set(notSignedIn);
    // One person's reasons together.
    return [
      ...listPlan.carry.problems.filter((problem) => theirs.has(problem.railsUserId)),
      ...carryProblems(
        railsExport,
        theirPlan,
        simulateApply(snapshot, theirPlan.ops, nowIso),
        nowMs,
      ),
    ].toSorted((a, b) => byRailsId(a.railsUserId, b.railsUserId));
  };
  const active =
    pass === "identity"
      ? { without: [], partly: [] }
      : activeAccess(unblocked, plan, simulated, nowMs, options.bareProActiveDays);
  const count = (test: (op: DeltaOp) => boolean) => plan.ops.filter(test).length;
  // None in an identity pass, which closes nothing.
  const removals = coveredRemovalIds(plan.ops);
  const subscriptionRows = new Set(
    snapshot.entitlements
      .filter((row) => row.sourceType === "rails_account_subscription")
      .map((row) => row.id),
  );
  const entitlementRevokes = count((op) => op.kind === "entitlement_revoke" && !op.reason);
  const membershipRevokes = count((op) => op.kind === "membership_revoke");
  const isMove = (op: DeltaOp) =>
    op.kind === "entitlement_update" &&
    hasReason(op, ["userId_changed", "entitlementType_changed", "organizationId_changed"]);
  const entitlementMoves = count(isMove);
  const datesMovedEarlier = count(
    (op) =>
      op.kind === "entitlement_update" &&
      hasReason(op, ["expires_at_earlier"]) &&
      !hasReason(op, MANAGED_END_REASONS) &&
      !isMove(op),
  );
  const seatClearsByUpdate = count(
    (op) =>
      op.kind === "membership_update" &&
      op.membership.fields["hasAccountMemberRole"] === false &&
      hasReason(op, ["fields_hasAccountMemberRole_changed"]),
  );
  const subscriptionExpires = count(
    (op) => op.kind === "entitlement_expire" && subscriptionRows.has(op.entitlementId),
  );
  const revokes =
    entitlementRevokes +
    membershipRevokes +
    entitlementMoves +
    seatClearsByUpdate +
    subscriptionExpires +
    datesMovedEarlier;
  const blockedAccounts = accountsOfBlocked(railsExport, snapshot);
  const threshold = Math.max(
    50,
    Math.ceil((plan.activeOwnedEntitlements + plan.activeRailsSeatFlags) * 0.01),
  );
  return {
    pass,
    snapshot,
    plan,
    afterIdentityPass,
    before,
    after,
    remainingAfterSimulation,
    // An identity pass writes no grants, so it can't leave anybody without one.
    coveredWithoutAccountGrant:
      pass === "identity"
        ? []
        : coveredWithoutAccountGrant(plan.coveredLegacy, simulated, nowMs, removals),
    openManagedRows: pass === "identity" ? [] : openManagedRows(unblocked, plan, snapshot),
    carryProblems: pass === "identity" ? [] : carryRefusals(),
    carriedWithGrant: carriedWithGrant(railsExport, plan, simulated, nowMs),
    blockedPeople: blockedPeople(railsExport, snapshot, nowMs, options.bareProActiveDays),
    changedByHand: [...changedByHandPeople(railsExport, snapshot)].toSorted(
      (a, b) => Number(a) - Number(b),
    ),
    missedChanges: missedChanges(railsExport, snapshot, nowMs, planOptions).filter(
      (change) => pass === "full" || IDENTITY_OP_KINDS.has(change.kind),
    ),
    blockedOps: blockedOps(railsExport, plan.ops, snapshot),
    nowMs,
    blockedAccounts,
    blockedAccess: blockedAccess(blockedAccounts, snapshot, simulated, nowMs),
    refusedAtApply: { railsUserIds: [], opKeys: [], accountOpKeys: [] },
    activeWithoutAccess: active.without,
    partlyServed: active.partly,
    paidWithoutAccess:
      pass === "identity"
        ? []
        : paidWithoutAccess(
            unblocked,
            plan,
            simulated,
            nowMs + (options.maxExportAgeMs ?? DEFAULT_MAX_EXPORT_AGE_MS) + COVER_MARGIN_MS,
            options.writerPlans ?? NO_WRITER_PLAN_OPTIONS,
          ),
    largeRevoke: {
      revokes,
      entitlementRevokes,
      membershipRevokes,
      entitlementMoves,
      seatClearsByUpdate,
      subscriptionExpires,
      datesMovedEarlier,
      threshold,
      tripped: revokes > threshold,
    },
    subscriptionBoundaryLoss: subscriptionBoundaryLoss(
      unblocked,
      snapshot,
      simulateApply(snapshot, fullPlan.ops, nowIso),
      nowMs,
    ),
    proCrossCheck: proCrossCheck(unblocked, fullPlan, nowMs),
    identityOps: {
      emailUpdates: count((op) => op.kind === "user_email_update"),
      links: count((op) => op.kind === "user_link"),
      count: count((op) => IDENTITY_OP_KINDS.has(op.kind)),
      collisions: emailMoveCollisions(plan.ops, snapshot),
    },
  };
}

export async function analyzeDatabase(
  db: EggheadDatabase,
  railsExport: RailsAccessExport,
  nowMs: number,
  readOptions: SnapshotReadOptions = DEFAULT_READ_OPTIONS,
  options: AnalyzeOptions = {},
): Promise<DeltaAnalysis> {
  const snapshot = await readCbSnapshot(db, railsExport, readOptions);
  const analysis = analyze(railsExport, snapshot, nowMs, options);
  const held = new Set(snapshot.blocked.railsUserIds);
  const refusals = await blockListRefusals(db, railsExport, analysis.plan.ops, held, readOptions);
  // Without the key nobody was looked up, and the gate says that itself.
  return refusals === null ? analysis : { ...analysis, refusedAtApply: refusals };
}
/**
 * The clock the analysis uses. Rails decided "expired" at export time, so the
 * default is the manifest's `exportedAt`; an explicit override wins.
 */
export function analysisClockMs(railsExport: RailsAccessExport, overrideMs: number | null) {
  if (overrideMs !== null) return overrideMs;
  const exported = Date.parse(railsExport.manifest.exportedAt);
  if (Number.isNaN(exported)) throw new Error("manifest exportedAt is not a timestamp");
  return exported;
}

/** Parse `90m`, `2h`, `1d` or bare seconds into milliseconds. */
export function parseDurationMs(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(value.trim());
  if (!match?.[1]) return null;
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? "s"] ?? 1000;
  return Number(match[1]) * unit;
}

export const DEFAULT_MAX_EXPORT_AGE_MS = 2 * 3_600_000;

/** The way out of a refused or failed apply. A locked --out cannot take a new dry run. */
export const NEW_OUT_ADVICE =
  "dry-run into a NEW --out folder, review that receipt, and --apply that plan. " +
  "Any partial apply in the old folder is safe to leave: every write is idempotent and the new plan accounts for it";
/** Clock skew tolerated before an export counts as from the future. */
const EXPORT_CLOCK_SKEW_MS = 5 * 60_000;

export interface ApplyPreconditions {
  readonly expectPlan: string | undefined;
  readonly reviewedPlan: {
    readonly planSha256: string;
    readonly exportSha256: string;
    readonly database: string;
    readonly hostSha256: string;
    readonly databaseUserSha256: string;
  };
  readonly exportSha256: string;
  readonly database: string;
  readonly hostSha256: string;
  readonly databaseUserSha256: string;
  /** The manifest's `exportedAt`, and the wall clock at apply. */
  readonly exportedAtMs: number;
  readonly nowMs: number;
  readonly maxExportAgeMs: number;
  /** When Stripe's exhausted-retry list was captured. Null: an identity pass, which needs none. */
  readonly exhaustedCapturedAtMs: number | null;
  /** Plan sha computed from CourseBuilder right now. */
  readonly freshPlanSha256: string;
  /** The rows and seats left to the grant writer (`keptForWriterSha256`). Null: an older plan. */
  readonly keptForWriter: { readonly reviewed: string | null; readonly now: string };
  /** Which key the block list was read with (`blockListKeyMark`). Null: an older plan, or no key. */
  readonly keyMark: { readonly reviewed: string | null; readonly now: string | null };
  /**
   * What the fresh plan must be: the reviewed plan's sha for `--apply`. For
   * `--resume`, the fresh ops must all be in the plan's unapplied tail
   * (`freshOpsOutsidePlan` must be 0; ops already applied may be missing).
   */
  readonly resume?: { readonly freshOpsOutsidePlan: number };
  readonly gate: { readonly pass: boolean; readonly failures: readonly string[] };
}

/** Every reason `--apply` must refuse. Empty means go. */
export function applyRefusals(input: ApplyPreconditions): string[] {
  const refusals: string[] = [];
  if (!input.expectPlan) {
    refusals.push("--apply needs --expect-plan <planSha256> from the reviewed dry run receipt");
  } else if (input.expectPlan !== input.reviewedPlan.planSha256) {
    refusals.push(
      `--expect-plan ${input.expectPlan} does not match the saved plan ${input.reviewedPlan.planSha256}`,
    );
  }
  if (input.reviewedPlan.exportSha256 !== input.exportSha256) {
    refusals.push("the saved plan was computed from a different export file");
  }
  if (input.reviewedPlan.database !== input.database) {
    refusals.push(`the saved plan targets ${input.reviewedPlan.database}, not ${input.database}`);
  }
  if (input.reviewedPlan.hostSha256 !== input.hostSha256) {
    refusals.push("the saved plan was computed against a different database host");
  }
  if (input.reviewedPlan.databaseUserSha256 !== input.databaseUserSha256) {
    refusals.push(
      "the saved plan was computed as a different database user (another branch's password?); " +
        "dry-run against this database and review that plan",
    );
  }
  const ageMs = input.nowMs - input.exportedAtMs;
  if (ageMs > input.maxExportAgeMs) {
    refusals.push(
      `the export is ${Math.round(ageMs / 60_000)} minutes old, over --max-export-age ` +
        `${Math.round(input.maxExportAgeMs / 60_000)} minutes; export Rails again and rerun the dry run`,
    );
  } else if (ageMs < -EXPORT_CLOCK_SKEW_MS) {
    refusals.push("the export's exportedAt is in the future; check the clocks");
  }
  if (input.exhaustedCapturedAtMs !== null) {
    const listAgeMs = input.nowMs - input.exhaustedCapturedAtMs;
    if (listAgeMs > input.maxExportAgeMs) {
      refusals.push(
        `the exhausted-retry list is ${Math.round(listAgeMs / 60_000)} minutes old, over --max-export-age ` +
          `${Math.round(input.maxExportAgeMs / 60_000)} minutes; capture it again, export Rails again and rerun the dry run`,
      );
    }
  }
  const drifted = input.resume
    ? input.resume.freshOpsOutsidePlan > 0
    : input.freshPlanSha256 !== input.reviewedPlan.planSha256;
  if (drifted) {
    refusals.push(
      `CourseBuilder changed since the reviewed dry run${input.resume ? ` (${input.resume.freshOpsOutsidePlan} ops the saved plan does not have)` : ""}; ` +
        NEW_OUT_ADVICE,
    );
  }
  // They are no ops, so the plan's sha doesn't cover them.
  if (input.keptForWriter.reviewed === null) {
    refusals.push(
      `the saved plan is from an older version, without what it leaves to the grant writer; ${NEW_OUT_ADVICE}`,
    );
  } else if (input.keptForWriter.reviewed !== input.keptForWriter.now) {
    refusals.push(
      `the grants and seats left to the grant writer changed since the reviewed dry run; ${NEW_OUT_ADVICE}`,
    );
  }
  if (input.keyMark.reviewed === null) {
    refusals.push(
      `the saved plan is from an older version, without a mark of the block list's key; ${NEW_OUT_ADVICE}`,
    );
  } else if (input.keyMark.reviewed !== input.keyMark.now) {
    refusals.push(
      "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY isn't the key the reviewed dry run looked people up with; " +
        "set the one the live site has. If the reviewed run had that one, run the same command again. " +
        `If it had another one, ${NEW_OUT_ADVICE}`,
    );
  }
  if (!input.gate.pass) {
    refusals.push(...input.gate.failures.map((failure) => `gate: ${failure}`));
  }
  return refusals;
}

function sampleOp(op: DeltaOp): Record<string, unknown> {
  switch (op.kind) {
    case "user_create":
      return { kind: op.kind, userId: op.user.id, railsUserId: op.railsUserId, role: op.user.role };
    case "user_link":
    case "user_email_update":
      // No emails in samples: the receipt stays free of customer data.
      return { kind: op.kind, userId: op.userId, railsUserId: op.railsUserId };
    case "organization_create":
      return { kind: op.kind, organizationId: op.organization.id };
    case "membership_create":
    case "membership_update":
      return {
        kind: op.kind,
        membershipId: op.membership.id,
        organizationId: op.membership.organizationId,
        userId: op.membership.userId,
        role: op.membership.role,
        hasAccountMemberRole: op.membership.fields["hasAccountMemberRole"],
        reasons: op.reasons,
      };
    case "membership_revoke":
      return { kind: op.kind, membershipId: op.membershipId };
    case "entitlement_grant":
    case "entitlement_extend":
    case "entitlement_update":
      return {
        kind: op.kind,
        entitlementId: op.entitlement.id,
        entitlementType: op.entitlement.entitlementType,
        userId: op.entitlement.userId,
        organizationId: op.entitlement.organizationId,
        sourceType: op.entitlement.sourceType,
        sourceId: op.entitlement.sourceId,
        status: op.entitlement.metadata["status"],
        expiresAt: op.entitlement.expiresAt,
        currentPeriodEnd: op.entitlement.metadata["currentPeriodEnd"],
        reasons: op.reasons,
      };
    default:
      return {
        kind: op.kind,
        entitlementId: op.entitlementId,
        ...(op.reason === undefined ? {} : { reason: op.reason }),
      };
  }
}

/** Up to 20 ops, round-robin across change classes so every class shows up. */
export function sampleOps(ops: readonly DeltaOp[], size = SAMPLE_SIZE) {
  const byKind = new Map<DeltaOpKind, DeltaOp[]>();
  for (const op of ops) {
    const list = byKind.get(op.kind);
    if (list) list.push(op);
    else byKind.set(op.kind, [op]);
  }
  const samples: Record<string, unknown>[] = [];
  for (let round = 0; samples.length < size; round++) {
    let added = false;
    for (const kind of DELTA_OP_KINDS) {
      const op = byKind.get(kind)?.[round];
      if (!op || samples.length >= size) continue;
      samples.push(sampleOp(op));
      added = true;
    }
    if (!added) break;
  }
  return samples;
}

function countBy<T, K extends string>(values: readonly T[], key: (value: T) => K) {
  const counts: Partial<Record<K, number>> = {};
  for (const value of values) counts[key(value)] = (counts[key(value)] ?? 0) + 1;
  return counts;
}

function shadowSample(user: UserShadow) {
  return {
    cbUserId: user.cbUserId,
    railsUserIds: user.railsUserIds,
    identity: user.identity,
    underGrant: user.underGrant,
    overGrant: user.overGrant,
  };
}

function shadowBlock(shadow: ShadowResult) {
  return {
    ...shadow.summary,
    underGrantSamples: shadow.users
      .filter((user) => user.underGrant.length > 0)
      .slice(0, SAMPLE_SIZE)
      .map(shadowSample),
    overGrantSamples: shadow.users
      .filter((user) => user.overGrant.length > 0)
      .slice(0, SAMPLE_SIZE)
      .map(shadowSample),
  };
}

export interface ReceiptContext {
  readonly mode: "dry-run" | "apply" | "resume";
  readonly generatedAt: string;
  /** The host is stored hashed (`hostSha256`), never as written. */
  readonly target: {
    readonly runtime: string;
    readonly hostSha256: string;
    readonly databaseUserSha256: string;
    readonly database: string;
  };
  /**
   * Every flag that moves the gate, as the plan records them. Held lists are
   * accepted by the sha256 of the exact id set, so a changed list fails again
   * even at the same size.
   */
  readonly gateInputs: GateInputs;
  /** On a resume: the reviewed plan's ops written before the stop. */
  readonly appliedOps?: readonly DeltaOp[];
  /** On a resume: the reviewed plan's other removals, before and after the stop. */
  readonly reviewedOtherRemovals?: readonly ManagedOtherRemoval[];
  /** On a resume: who the reviewed plan says loses access, before and after the stop. */
  readonly reviewedBlockedLosses?: readonly AccessChange[];
  /** Backed-`pro` counts from the previous run's receipt, for the growth alarm. */
  readonly previousBackingCounts: Partial<Record<string, number>> | null;
}

/**
 * Why a `--previous-receipt` file is not a plausible earlier run: another
 * receipt format, an export not strictly earlier than this one, another
 * target, or a gate that did not pass. Empty means usable.
 */
export function previousReceiptProblems(
  json: unknown,
  exportedAt: string,
  target: ReceiptContext["target"],
): string[] {
  const record = typeof json === "object" && json !== null ? json : {};
  const problems: string[] = [];
  const format = Reflect.get(record, "format");
  if (format !== RECEIPT_FORMAT) {
    problems.push(`format ${String(format)} is not ${RECEIPT_FORMAT}`);
  }
  const exported = Reflect.get(record, "export");
  const previousAt =
    typeof exported === "object" && exported !== null ? Reflect.get(exported, "exportedAt") : null;
  const previousMs = typeof previousAt === "string" ? Date.parse(previousAt) : Number.NaN;
  if (Number.isNaN(previousMs)) {
    problems.push("it has no export.exportedAt");
  } else if (previousMs >= Date.parse(exportedAt)) {
    problems.push(
      `its export (${String(previousAt)}) is not earlier than this one (${exportedAt})`,
    );
  }
  const previousTarget = Reflect.get(record, "target");
  const sameTarget =
    typeof previousTarget === "object" &&
    previousTarget !== null &&
    Reflect.get(previousTarget, "runtime") === target.runtime &&
    Reflect.get(previousTarget, "database") === target.database &&
    Reflect.get(previousTarget, "hostSha256") === target.hostSha256 &&
    Reflect.get(previousTarget, "databaseUserSha256") === target.databaseUserSha256;
  if (!sameTarget) problems.push("it is for another target (runtime, database, host or user)");
  const previousGate = Reflect.get(record, "gate");
  const passed =
    typeof previousGate === "object" &&
    previousGate !== null &&
    Reflect.get(previousGate, "pass") === true;
  if (!passed) problems.push("its gate did not pass");
  return problems;
}

/**
 * D3: a non-local URL needs a database user, or the plan's user binding
 * means nothing.
 */
export function databaseUserProblem(runtime: string, user: string): string | null {
  return runtime !== "local" && user === ""
    ? `the ${runtime} DATABASE_URL has no user name; the plan binds to it, so refusing`
    : null;
}

/** Gate inputs with nothing accepted: a first dry run. */
export function defaultGateInputs(overrides: Partial<GateInputs> = {}): GateInputs {
  return Object.assign(
    {
      allowLargeRevoke: false,
      acceptBarePro: null,
      acceptStaleLegacy: null,
      acceptStaleManaged: null,
      acceptOrphanGrants: null,
      acceptHeldOrgReach: null,
      acceptCoveredByAccountGrant: null,
      acceptManagedEnds: null,
      acceptLegacyNotGiven: null,
      giveLegacyGrants: [],
      exhaustedSha256: null,
      mappedPlanRulings: {},
      carryBareProSha256: null,
      carryBareProCount: 0,
      acceptCarryNotSignedIn: null,
      acceptActiveWithoutAccess: null,
      acceptBlockedPeople: null,
      acceptChangedByHand: null,
      acceptNoBlockListMatch: null,
      acceptFirstBacking: {},
      previousReceiptSha256: null,
      allowBackingGrowth: false,
      seatFlagRulings: {},
      maxIdentityOps: DEFAULT_MAX_IDENTITY_OPS,
      legacyStaleDays: DEFAULT_LEGACY_STALE_DAYS,
      bareProActiveDays: DEFAULT_BARE_PRO_ACTIVE_DAYS,
    },
    overrides,
  );
}

/** The CLI's run fields on every receipt it writes. */
export type CliReceiptRun = {
  /** The analysis clock, ISO. */
  readonly analysisClock: string;
  /** Whether the snapshot read ran in one consistent transaction. */
  readonly snapshotTransaction: boolean;
};
/** What an apply or resume records about itself in the receipt. */
export type CliApplyRecord = {
  readonly cursor: object;
  readonly rollbackRows: number;
  readonly cursorFile: string;
  readonly planFile: string;
  readonly batchSize: number;
  readonly timing: object;
  readonly verify: object;
};
/**
 * The apply record exactly as the CLI writes it: these keys and no others. The
 * team handover runner's precondition takes its key set from here (PR 189 r1
 * Sol B1), so the two can't drift.
 */
export function cliApplyRecord(record: CliApplyRecord): CliApplyRecord {
  return {
    cursor: record.cursor,
    rollbackRows: record.rollbackRows,
    cursorFile: record.cursorFile,
    planFile: record.planFile,
    batchSize: record.batchSize,
    timing: record.timing,
    verify: record.verify,
  };
}
/** A dry run names its reviewed plan file; an apply or resume records its apply. */
export type CliReceiptOutcome = { readonly planFile: string } | { readonly apply: CliApplyRecord };

/**
 * The receipt exactly as the access-delta CLI serializes it: the built receipt,
 * the run's fields, and the dry run's plan file or the apply's record. The one
 * shape the CLI writes and the team handover runner's precondition checks
 * (PR 189 M2), so the two can't drift.
 */
export function assembleCliReceipt(
  built: ReturnType<typeof buildReceipt>,
  run: CliReceiptRun,
  outcome: CliReceiptOutcome,
): Readonly<Record<string, unknown>> {
  return {
    ...built,
    analysisClock: run.analysisClock,
    snapshotTransaction: run.snapshotTransaction,
    ...outcome,
  };
}

export function buildReceipt(
  railsExport: RailsAccessExport,
  analysis: DeltaAnalysis,
  context: ReceiptContext,
) {
  const { plan, before, after } = analysis;
  const byClass: Record<string, number> = {};
  for (const kind of DELTA_OP_KINDS) byClass[kind] = 0;
  // Covered legacy grants on a line of their own: those people keep Pro.
  byClass[COVERED_BY_ACCOUNT_GRANT] = 0;
  // Managed rows dated because their team stopped paying: those people can lose Pro.
  byClass[MANAGED_TEAM_NOT_PAID] = 0;
  // Managed rows of paying teams that get a first or an earlier end.
  byClass[MANAGED_TEAM_DATED] = 0;
  // Anything else the plan takes from the same people.
  byClass[MANAGED_TEAM_OTHER_REMOVAL] = 0;
  const remainingRemovals = managedOtherRemovals(plan, analysis.snapshot);
  const otherRemovalKeys = new Set(remainingRemovals.map((removal) => removal.key));
  const otherRemovals = wholeRemovals(context.reviewedOtherRemovals ?? [], remainingRemovals);
  // A resume shows the whole approved lists, with the rows written before the stop.
  const approvedOps = [...(context.appliedOps ?? []), ...plan.ops];
  const removed = coveredRemovalIds(approvedOps);
  const dated = new Map(
    approvedOps.flatMap((op): [string, "first" | "earlier"][] =>
      "entitlement" in op && hasReason(op, MANAGED_END_REASONS)
        ? [[op.entitlement.id, hasReason(op, [MANAGED_FIRST_END]) ? "first" : "earlier"]]
        : [],
    ),
  );
  for (const op of plan.ops) {
    const name = hasReason(op, MANAGED_END_REASONS)
      ? hasReason(op, [MANAGED_TEAM_NOT_PAID])
        ? MANAGED_TEAM_NOT_PAID
        : MANAGED_TEAM_DATED
      : op.kind === "entitlement_revoke" && op.reason
        ? op.reason
        : otherRemovalKeys.has(op.key)
          ? MANAGED_TEAM_OTHER_REMOVAL
          : op.kind;
    byClass[name] = (byClass[name] ?? 0) + 1;
  }
  const coveredGrants = plan.coveredLegacy
    .filter((entry) => removed.has(entry.entitlementId))
    .toSorted((a, b) => byRailsId(a.railsSourceId, b.railsSourceId));
  const closing = new Set([
    ...plan.coveredByAccountGrant.map((entry) => entry.entitlementId),
    ...removed,
  ]);
  const live = new Set(
    analysis.snapshot.entitlements.flatMap((row) => (row.deletedAt === null ? [row.id] : [])),
  );
  const linkedNow = usersByRailsId(analysis.snapshot);
  const hasUser = (railsUserId: string) =>
    linkedNow.has(railsUserId) ||
    (plan.identities.get(railsUserId)?.kind ?? "unresolved") !== "unresolved";
  const notClosing = plan.coveredLegacy
    .filter((entry) => !closing.has(entry.entitlementId) && !live.has(entry.entitlementId))
    .toSorted((a, b) => byRailsId(a.railsSourceId, b.railsSourceId));
  const noLiveGrant = notClosing.filter((entry) => hasUser(entry.railsUserId));
  const withoutUser = notClosing.filter((entry) => !hasUser(entry.railsUserId));
  const covered = {
    ...heldList(
      coveredGrants.map(
        (entry) =>
          `${entry.railsSourceId}:${entry.railsUserId}:${entry.railsAccountSubscriptionId}`,
      ),
    ),
    grants: coveredGrants,
    acceptedSha256: context.gateInputs.acceptCoveredByAccountGrant,
    /** Covered too, but their old grant was closed before or never made: nothing to approve. */
    noLiveGrant: { count: noLiveGrant.length, grants: noLiveGrant },
    /** Covered, but the plan can't match or make a CourseBuilder user: they get no grant at all. */
    withoutUser: { count: withoutUser.length, grants: withoutUser },
    withoutAccountGrant: analysis.coveredWithoutAccountGrant,
  };
  const endOf = new Map(
    analysis.snapshot.entitlements.map((row) => [
      row.id,
      row.expiresAt === null ? null : Date.parse(row.expiresAt),
    ]),
  );
  const datedGrants = [...plan.endedManaged, ...plan.paidManaged].flatMap((grant) => {
    const end = dated.get(grant.entitlementId);
    return end === undefined ? [] : [Object.assign({}, grant, { end })];
  });
  const alreadyEnded = plan.endedManaged.filter(
    (ended) =>
      !dated.has(ended.entitlementId) &&
      endOf.get(ended.entitlementId) === Date.parse(ended.expiresAt),
  );
  const managedEnds = {
    count: datedGrants.length,
    // One approval for the dates and for what else goes from people on ended teams.
    sha256: heldList([
      ...datedGrants.map(
        (grant) => `${grant.railsSourceId}:${grant.railsUserId}:${grant.expiresAt}`,
      ),
      ...otherRemovals.map(
        ({ key, railsUserIds, to }) => `other:${JSON.stringify([key, railsUserIds, to])}`,
      ),
    ]).sha256,
    grants: datedGrants,
    /** On a team that no longer pays, with their end from an earlier run: nothing to approve. */
    alreadyEnded: { count: alreadyEnded.length, grants: alreadyEnded },
    otherRemovals: { count: otherRemovals.length, ops: otherRemovals },
    acceptedSha256: context.gateInputs.acceptManagedEnds,
  };
  const accountReview = {
    count: plan.legacyAccountReview.length,
    byReason: countBy(plan.legacyAccountReview, (entry) => entry.reason),
    byRow: countBy(plan.legacyAccountReview, (entry) => entry.row),
    subscriptions: plan.legacyAccountReview,
  };
  // No live grant, and giving one would never end: a person checks each in Stripe.
  const withheld = plan.legacyAccountReview.filter((entry) => entry.row === "not_given");
  const legacyNotGiven = {
    // The reason and the plans are in the hash: a changed one needs a new look.
    ...heldList(
      withheld.map((entry) =>
        [
          legacyGrantName(entry),
          entry.reason,
          entry.railsAccountSubscriptionIds.join("+"),
          entry.alsoCheck.join("+"),
        ].join(":"),
      ),
    ),
    grants: withheld,
    byReason: countBy(withheld, (entry) => entry.reason),
    alsoCheck: countBy(
      withheld.flatMap((entry) => entry.alsoCheck),
      (check) => check,
    ),
    acceptedSha256: context.gateInputs.acceptLegacyNotGiven,
    givenByName: context.gateInputs.giveLegacyGrants,
  };
  const reasons = countBy(
    plan.ops.flatMap((op) =>
      "reasons" in op ? op.reasons.map((reason) => `${op.kind}:${reason}`) : [],
    ),
    (reason) => reason,
  );
  const identity = countBy([...plan.identities.values()], (outcome) =>
    outcome.kind === "unresolved"
      ? `unresolved:${outcome.reason}`
      : outcome.kind === "matched" && outcome.emailUpdate
        ? "matched:email_update"
        : outcome.kind === "matched" && outcome.emailHeld
          ? "matched:email_update_held"
          : outcome.kind,
  );
  const conflicts = identityConflicts(plan.identities);
  const pro = analysis.proCrossCheck;
  const gate = context.gateInputs;
  const backing = backingCounts(railsExport, plan, Date.parse(railsExport.manifest.exportedAt));
  const growth = backingGrowth(backing.bySourceType, context.previousBackingCounts);
  const managedKept = keptManagedGrants(
    plan,
    analysis.snapshot,
    Date.parse(railsExport.manifest.exportedAt),
  );
  const heldManaged = {
    // What the grant is worth to the person is in the hash: a changed one needs a new look.
    ...heldList(
      managedKept.map((held) =>
        [
          held.railsSourceId,
          held.railsUserId,
          held.reason,
          held.liveRow ? (held.expiresAt ?? "no_end") : "no_row",
          held.proElsewhere ? "pro_elsewhere" : "no_other_pro",
        ].join(":"),
      ),
    ),
    subscriptions: managedKept,
  };
  const unexplainedRows = analysis.openManagedRows.filter((row) => row.outcome === "unexplained");
  const heldLegacy = {
    ...heldList(plan.heldLegacySubscriptions.map((held) => held.railsSourceId)),
    staleDays: gate.legacyStaleDays,
    subscriptions: plan.heldLegacySubscriptions,
    /** Every holder whose only backing is a stale legacy subscription, granted or held. */
    holderSignIn: signInBuckets(
      plan.barePro.staleOnly,
      Date.parse(railsExport.manifest.exportedAt),
    ),
    grantedInWindow: plan.barePro.staleOnly.filter((holder) =>
      plan.barePro.active.some((active) => active.railsUserId === holder.railsUserId),
    ).length,
    rowsKept: plan.revokeHeldForStaleLegacy,
  };
  // Orphans (grant lines, no user line: deleted in Rails) are revoked, not held.
  const orphans = {
    ...heldList(railsExport.orphanRailsUserIds),
    railsUserIds: railsExport.orphanRailsUserIds,
    rowsRevoked: plan.orphanRowsRevoked,
  };
  const orgReach = heldOrganizationReach(plan, after, analysis.snapshot);
  const heldRevokes = revokesOnHeldUsers(plan, analysis.snapshot);
  // An over-grant is accepted only when every owned row behind it is one a
  // hold keeps, or reaches the user through a seat a person ruled `keep`.
  const keptMemberships = new Set(
    plan.heldSeatFlags.filter((held) => held.ruling === "keep").map((held) => held.membershipId),
  );
  // A mapped plan's team grant that stays doesn't settle a held seat: that still needs its ruling.
  const unruledSeats = new Set(
    plan.heldSeatFlags.filter((held) => held.ruling === null).map((held) => held.membershipId),
  );
  const pathAccepted = (path: UserShadow["overGrantPaths"][number]) =>
    (plan.heldEntitlementIds.has(path.entitlementId) &&
      !(
        plan.writerPlans.keptOpenIds.has(path.entitlementId) &&
        path.membershipId !== null &&
        unruledSeats.has(path.membershipId)
      )) ||
    (path.membershipId !== null &&
      (keptMemberships.has(path.membershipId) || plan.heldMembershipIds.has(path.membershipId)));
  const overGranted = after.users.filter((user) => user.overGrant.length > 0);
  const accepted = overGranted.filter(
    (user) => user.overGrantPaths.length > 0 && user.overGrantPaths.every(pathAccepted),
  );
  const overGrantAccepted = accepted.filter((user) =>
    user.overGrantPaths.some(
      (path) => path.membershipId !== null && keptMemberships.has(path.membershipId),
    ),
  ).length;
  const overGrantAcceptedByHold = accepted.length - overGrantAccepted;
  const { differences } = plan.writerPlans;
  const exhaustedOnly = differences.filter((entry) => entry.exhausted);
  const writerPlans = {
    mapped: analysis.snapshot.mappedSourceIds.length,
    /** Mapped plans Rails says something else about. The grant writer's date stands. */
    differences: {
      count: differences.length,
      plans: plansIn(differences),
      byOutcome: countBy(differences, (entry) => entry.outcome),
      grants: differences,
    },
    /** Plans whose renewal Stripe gave up on: never a new grant, never a later end. */
    exhausted: {
      grants: exhaustedOnly.length,
      plans: plansIn(exhaustedOnly),
      byOutcome: countBy(exhaustedOnly, (entry) => entry.outcome),
      listSha256: gate.exhaustedSha256,
    },
    /** Grants of a mapped plan this import does close: the seat is gone in Rails, or a person ruled. */
    closed: { count: plan.writerPlans.closed.length, grants: plan.writerPlans.closed },
    /** Rows and seats that stay as they are for the writer, although Rails doesn't back them. */
    kept: {
      sha256: keptForWriterSha256(plan.writerPlans),
      openIds: [...plan.writerPlans.keptOpenIds].toSorted(),
      endedIds: [...plan.writerPlans.keptEndedIds].toSorted(),
      membershipIds: [...plan.writerPlans.keptMembershipIds].toSorted(),
    },
    /** Exhausted plans that nothing here knows, and nobody has looked at. */
    unknownExhausted: plan.writerPlans.unknownExhausted.filter(
      (planId) => gate.mappedPlanRulings[planId] !== "writer",
    ),
    bareProNotGiven: {
      count: plan.writerPlans.barePro.length,
      people: plan.writerPlans.barePro,
    },
    paidWithoutAccess: {
      count: analysis.paidWithoutAccess.length,
      people: analysis.paidWithoutAccess,
    },
    rulings: gate.mappedPlanRulings,
  };
  const carried = {
    /** The file's bytes, and how many people it names. */
    sha256: gate.carryBareProSha256,
    count: gate.carryBareProCount,
    /** Counted from the grants as they are after this plan. */
    given: analysis.carriedWithGrant.length,
    railsUserIds: plan.carry.listed,
    problems: {
      count: analysis.carryProblems.length,
      byReason: countBy(analysis.carryProblems, (problem) => problem.reason),
      people: analysis.carryProblems,
    },
    /** They pass every check of the list but the sign-in; `problems` has what their grant would run into. */
    notSignedIn: {
      count: plan.carry.notSignedIn.length,
      sha256: railsIdListSha256(plan.carry.notSignedIn),
      acceptedSha256: gate.acceptCarryNotSignedIn,
      railsUserIds: plan.carry.notSignedIn,
    },
    /** Named as over, but neither the export nor any grant knows them. They open nothing. */
    unknownPlans: {
      count: plan.carry.unknownPlans.length,
      railsAccountSubscriptionIds: plan.carry.unknownPlans,
    },
  };
  const withoutAccess = {
    ...activeWithoutAccessList(analysis.activeWithoutAccess),
    acceptedSha256: gate.acceptActiveWithoutAccess,
    people: analysis.activeWithoutAccess,
  };
  const partlyServed = {
    ...activeWithoutAccessList(analysis.partlyServed),
    people: analysis.partlyServed,
  };
  const { blocked: blockList } = analysis.snapshot;
  const blockedRunning = analysis.blockedPeople.filter((person) => person.runningPlans.length > 0);
  const blockedOnSeats = analysis.blockedPeople.filter(
    (person) => person.seatsOnRunningPlans.length > 0,
  );
  const blockedWithOpen = analysis.blockedPeople.filter((person) => person.openGrants.length > 0);
  const sharedGains = new Set(analysis.blockedAccess.sharedGains.map(({ cbUserId }) => cbUserId));
  const sharedInPlan = analysis.blockedOps.onShared.filter(
    (account) => account.opKeys.length > 0 || sharedGains.has(account.cbUserId),
  );
  const onPlansWithOthers = blockedRunning.filter(
    (person) => person.runningPlansWithOthers.length > 0,
  );
  const withoutOwner = blockedOnSeats.filter((person) => person.seatsWithoutOwner.length > 0);
  const blockedOnManaged = analysis.blockedPeople.filter(
    (person) => person.managedSubscriptionIds.length > 0,
  );
  // Each person once, from the earlier date. On a resume a reviewed loss may have happened
  // already, and one still to come can have moved up.
  const lossesFrom = new Map<string, string>();
  for (const { railsUserId, at } of [
    ...(context.reviewedBlockedLosses ?? []),
    ...analysis.blockedAccess.losses,
  ]) {
    const known = lossesFrom.get(railsUserId);
    if (known === undefined || Date.parse(at) < Date.parse(known)) lossesFrom.set(railsUserId, at);
  }
  const blockedLosses = [...lossesFrom].map(([railsUserId, at]) => ({ railsUserId, at }));
  const blocked = {
    /** False: there was no key to look anybody up with. */
    checked: blockList.checked,
    /** Entries on the list, and whether nobody in the whole export is on it. */
    entries: blockList.entries,
    noneMatches: noneMatches(blockList),
    /** The yes names the key it is for (`blockListKeyMark`). */
    acceptedNoneMatches:
      blockList.keyMark !== null && gate.acceptNoBlockListMatch === blockList.keyMark,
    count: analysis.blockedPeople.length,
    // One yes for who is left alone and for who loses access by this plan. Without the
    // dates: the receipt and the message show those.
    sha256: railsIdListSha256([
      ...analysis.blockedPeople.map((person) => person.railsUserId),
      ...blockedLosses.map((loss) => `loses:${loss.railsUserId}`),
    ]),
    acceptedSha256: gate.acceptBlockedPeople,
    withRunningPlan: blockedRunning.length,
    onColleaguesPlan: blockedOnSeats.length,
    withOpenGrants: blockedWithOpen.length,
    ops: analysis.blockedOps,
    access: { ...analysis.blockedAccess, losses: blockedLosses },
    refusedAtApply: analysis.refusedAtApply,
    onPaidManagedTeams: {
      count: blockedOnManaged.length,
      people: blockedOnManaged.map(({ railsUserId, managedSubscriptionIds }) => ({
        railsUserId,
        managedSubscriptionIds,
      })),
    },
    activePro: analysis.blockedPeople.filter((person) => person.activePro).length,
    people: analysis.blockedPeople,
    /** On the block list too, but lifted for exactly their Rails account: treated like anybody else. */
    lifted: {
      count: blockList.liftedRailsUserIds.length,
      railsUserIds: blockList.liftedRailsUserIds,
    },
  };
  const changedByHand = {
    count: analysis.changedByHand.length,
    railsUserIds: analysis.changedByHand,
    /** Rails' other changes for them, which this plan leaves out. One yes covers exactly these. */
    missed: analysis.missedChanges,
    sha256: railsIdListSha256(analysis.missedChanges.map(canonicalBridge)),
    acceptedSha256: gate.acceptChangedByHand,
  };
  const identityOps = {
    ...analysis.identityOps,
    max: gate.maxIdentityOps,
    tripped: analysis.identityOps.count > gate.maxIdentityOps,
  };

  const failures: string[] = [];
  if (analysis.remainingAfterSimulation > 0) {
    failures.push(
      `plan does not converge: ${analysis.remainingAfterSimulation} ops remain after simulation`,
    );
  }
  // ShadowResult.users is the complete list; the summary is counted from it.
  for (const shadow of [before, after]) {
    const under = shadow.users.filter((user) => user.underGrant.length > 0).length;
    const over = shadow.users.filter((user) => user.overGrant.length > 0).length;
    if (under !== shadow.summary.underGrantUsers || over !== shadow.summary.overGrantUsers) {
      failures.push("the shadow summary disagrees with its user list; refusing to trust either");
    }
  }
  if (heldRevokes.missingTargets > 0) {
    failures.push(
      `${heldRevokes.missingTargets} ops target rows not in the CourseBuilder snapshot (revokesOnHeldUsers.missingTargets); ` +
        "refusing to guess whom they reach. This is a bug: do not apply",
    );
  }
  if (heldRevokes.ops > 0) {
    failures.push(
      `${heldRevokes.ops} ops revoke, expire or clear a seat for ${heldRevokes.users} held users ` +
        "(revokesOnHeldUsers); held means nothing revoked. This is a bug: do not apply",
    );
  }
  // In an identity pass too: it writes addresses.
  if (!blocked.checked) {
    failures.push(
      "nobody was looked up on the block list, because EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY isn't set; set it and run the same command again",
    );
  }
  if (gate.acceptNoBlockListMatch !== null && !blocked.acceptedNoneMatches) {
    failures.push(
      "--accept-no-block-list-match was given for another EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY than this run has",
    );
  }
  if (blocked.noneMatches && !blocked.acceptedNoneMatches) {
    failures.push(
      `the block list has ${blocked.entries} entries and nobody in the export is on it (proCrossCheck.blocked.noneMatches). ` +
        "That is what a wrong EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY looks like. First compare it with the live site's (scripts/access-delta.md says how). " +
        "If it is another one, set the live one and dry-run again into a NEW --out folder. " +
        `Only if it is the same, pass --accept-no-block-list-match ${blockList.keyMark}`,
    );
  }
  if (analysis.blockedOps.onBlocked.length > 0) {
    failures.push(
      `${analysis.blockedOps.onBlocked.length} ops touch people on the block list. This is a bug: do not apply, and report it`,
    );
  }
  if (analysis.blockedOps.onChangedByHand.length > 0) {
    failures.push(
      `${analysis.blockedOps.onChangedByHand.length} ops touch people an operator changed on an old team ` +
        "(proCrossCheck.blocked.ops.onChangedByHand). This is a bug: do not apply, and report it",
    );
  }
  if (sharedInPlan.length > 0) {
    failures.push(
      `${sharedInPlan.length} CourseBuilder accounts could belong to somebody on the block list or to somebody else, and the plan writes to them or gives them Pro access: ${sharedInPlan
        .map((account) => `${account.cbUserId} (users ${account.railsUserIds.join(" and ")})`)
        .join(", ")}. A person has to say whose each one is and link it, then dry-run again`,
    );
  }
  if (analysis.blockedOps.onEmptied.length > 0) {
    failures.push(
      `${analysis.blockedOps.onEmptied.length} ops are for an account that an erasure emptied, or bring the address it leaves ` +
        "(proCrossCheck.blocked.ops.onEmptied). Never put the old address back: find what Rails or this site still has for them, have that removed there, then export and dry-run again",
    );
  }
  if (blocked.access.gains.length > 0) {
    failures.push(
      `${blocked.access.gains.length} people on the block list would get Pro access, or keep it longer, through a seat they still have here: users ${blocked.access.gains
        .map((change) => change.railsUserId)
        .join(
          ", ",
        )} (proCrossCheck.blocked.access.gains). Take that person's seat away on this site and leave the team's own grant alone, then dry-run again`,
    );
  }
  const { refusedAtApply } = blocked;
  if (refusedAtApply.railsUserIds.length > 0) {
    failures.push(
      `an apply would refuse this plan before its first write: ${refusedAtApply.railsUserIds.length} people came onto the block list while it was made (proCrossCheck.blocked.refusedAtApply.railsUserIds). Dry-run again`,
    );
  }
  if (refusedAtApply.opKeys.length > 0) {
    failures.push(
      `an apply would refuse this plan before its first write: ${refusedAtApply.opKeys.length} ops are for an address on the block list (proCrossCheck.blocked.refusedAtApply.opKeys). ` +
        "Dry-run again; if they are still there, somebody's address is lifted and the op doesn't name their Rails account, so report it",
    );
  }
  if (refusedAtApply.accountOpKeys.length > 0) {
    failures.push(
      `an apply would refuse this plan before its first write: ${refusedAtApply.accountOpKeys.length} ops are for an account that is gone, was emptied by an erasure or has no address (proCrossCheck.blocked.refusedAtApply.accountOpKeys). ` +
        "Dry-run again. If an account still only lacks its address, give it the one Rails has, but not when that person is on the block list or is being erased; report the others",
    );
  }
  if (blocked.withRunningPlan > 0) {
    failures.push(
      `${blocked.withRunningPlan} people on the block list have a running plan in Rails (runningPlans in proCrossCheck.blocked.people). ` +
        "No flag accepts that: find out what they asked for. End a plan only if nobody else is on it, and lift their address only if they have asked to come back. " +
        (onPlansWithOthers.length === 0
          ? ""
          : `Other people are on the plans of ${onPlansWithOthers.length} of them (runningPlansWithOthers: users ${onPlansWithOthers
              .map((person) => person.railsUserId)
              .join(
                ", ",
              )}): don't end those, give the plan another owner in Rails and take this person off it. `) +
        "Then export and dry-run again",
    );
  }
  if (blocked.onColleaguesPlan > 0) {
    failures.push(
      `${blocked.onColleaguesPlan} people on the block list have a seat on a running plan that other people are on (seatsOnRunningPlans in proCrossCheck.blocked.people). ` +
        `No flag accepts that. Don't end the plan: Rails ${
          withoutOwner.length === 0
            ? "shows somebody else as its owner"
            : `doesn't show this person as its owner, and shows no owner at all for ${withoutOwner.length} of them (seatsWithoutOwner)`
        }. Take their seat away in Rails, or lift their address if they have asked to come back, then export and dry-run again`,
    );
  }
  if (blocked.count > 0 && blocked.sha256 !== blocked.acceptedSha256) {
    failures.push(
      `${blocked.count} people have an address on the block list, so the import changes nothing for them ` +
        `(proCrossCheck.blocked); ${
          blockedOnManaged.length === 0
            ? ""
            : `${blockedOnManaged.length} of them are on managed teams that are paid, and don't get that seat: ${blockedOnManaged
                .map(
                  (person) =>
                    `user ${person.railsUserId} on managed subscription ${person.managedSubscriptionIds.join(" and ")}`,
                )
                .join(", ")}; `
        }${
          blockedWithOpen.length === 0
            ? ""
            : `${blockedWithOpen.length} have other grants or purchases that haven't ended (openGrants): users ${blockedWithOpen
                .map((person) => person.railsUserId)
                .join(", ")}; `
        }${
          blocked.access.losses.length === 0
            ? ""
            : `${blocked.access.losses.length} lose Pro access by this plan (access.losses): users ${blocked.access.losses
                .map((change) => `${change.railsUserId} from ${change.at}`)
                .join(", ")}; `
        }check the list, then pass --accept-blocked-people with its sha256`,
    );
  }
  if (changedByHand.missed.length > 0 && changedByHand.sha256 !== changedByHand.acceptedSha256) {
    const byPerson = new Set(changedByHand.missed.map((change) => change.railsUserId));
    failures.push(
      `${changedByHand.missed.length} changes in Rails don't reach people an operator changed on an old team ` +
        `(proCrossCheck.changedByHand.missed): users ${[...byPerson].join(", ")}. To let them through, undo that change ` +
        "(pnpm old-team:member --undo), import, and make it again. If the change's folder is deleted there is no undo: " +
        "then do by hand what they should have. Otherwise check the list, then pass --accept-changed-by-hand with its sha256",
    );
  }
  if (identityOps.tripped) {
    failures.push(
      `${identityOps.count} identity ops (${identityOps.emailUpdates} email updates, ${identityOps.links} links) ` +
        `exceed --max-identity-ops ${gate.maxIdentityOps}; review them, then raise --max-identity-ops`,
    );
  }
  if (identityOps.collisions.total > 0) {
    failures.push(
      `${identityOps.collisions.total} identity writes collide (${identityOps.collisions.sameTarget} onto the same email, ` +
        `${identityOps.collisions.targetHeld} onto an email another user holds, ${identityOps.collisions.linkConflicts} conflicting links); ` +
        "the store would refuse them; resolve the accounts by hand",
    );
  }
  if (analysis.pass === "full") {
    if (after.summary.underGrantUsers > 0) {
      failures.push(
        `${after.summary.underGrantUsers} users would still be under-granted after apply`,
      );
    }
    const overGrantHeld = overGranted.length - accepted.length;
    if (overGrantHeld > 0) {
      failures.push(`${overGrantHeld} users would still be over-granted after apply`);
    }
    if (conflicts.total > 0) {
      failures.push(
        `${conflicts.total} identity conflicts (${conflicts.duplicateEmail} duplicate Rails emails, ` +
          `${conflicts.emailOwnedByOtherRailsUser} emails owned by another Rails user, ` +
          `${conflicts.emailUpdateHeld} email updates held); if the plan has user_email_update or user_link ops, ` +
          "run the identity pass (--identity-pass) first, then the full dry run again",
      );
    }
    if (pro.bareProHolders.count > 0 && pro.bareProHolders.sha256 !== gate.acceptBarePro) {
      failures.push(
        `${pro.bareProHolders.count} bare pro holders (pro role, no special role, seat or live backing; ids in proCrossCheck.bareProHolders); ` +
          "rule on them, then pass --accept-bare-pro with proCrossCheck.bareProHolders.sha256",
      );
    }
    if (carried.count !== carried.railsUserIds.length) {
      failures.push(
        `--carry-bare-pro names ${carried.count} people, but the plan read ${carried.railsUserIds.length}. This is a bug: do not apply`,
      );
    }
    const { notSignedIn } = carried;
    const hasYes = notSignedIn.acceptedSha256 !== null;
    if (hasYes ? notSignedIn.sha256 !== notSignedIn.acceptedSha256 : notSignedIn.count > 0) {
      failures.push(
        `${notSignedIn.count} people on --carry-bare-pro pass every check of the list but the sign-in (proCrossCheck.carried.notSignedIn)` +
          (hasYes
            ? ", and the yes is to another list, so none of them is given; "
            : ". They are given only if somebody says yes to exactly them; ") +
          "first settle what their grant would run into (carried.problems), then check the list and pass --accept-carry-not-signed-in with its sha256",
      );
    }
    if (carried.problems.count > 0) {
      failures.push(
        `${carried.problems.count} problems with people on --carry-bare-pro: ${Object.entries(
          carried.problems.byReason,
        )
          .map(([reason, count]) => `${reason} ${count}`)
          .join(", ")} (proCrossCheck.carried.problems); ` +
          "take them off the list or settle each one, then dry-run again",
      );
    }
    if (withoutAccess.count > 0 && withoutAccess.sha256 !== withoutAccess.acceptedSha256) {
      failures.push(
        `${withoutAccess.count} people Rails calls pro signed in within ${gate.bareProActiveDays} days and would have no access ` +
          "(proCrossCheck.activeWithoutAccess); check each one, put those who keep Pro on --carry-bare-pro, " +
          "then pass --accept-active-without-access with its sha256 for the rest",
      );
    }
    if (orphans.count > 0 && orphans.sha256 !== gate.acceptOrphanGrants) {
      failures.push(
        `${orphans.count} Rails users have grant lines but no user line (ids in orphanGrants); ` +
          `their ${orphans.rowsRevoked} rows and seats would be revoked. Check the export did not drop user lines, ` +
          "then pass --accept-orphan-grants with orphanGrants.sha256",
      );
    }
    if (orgReach.count > 0 && orgReach.sha256 !== gate.acceptHeldOrgReach) {
      failures.push(
        `${orgReach.count} users keep all access only through an organization row held for a held member's seat ` +
          "(heldOrganizationReach); rule on them, then pass --accept-held-org-reach with heldOrganizationReach.sha256",
      );
    }
    if (heldManaged.count > 0 && heldManaged.sha256 !== gate.acceptStaleManaged) {
      failures.push(
        `${heldManaged.count} managed subscriptions held or kept without current paid-through backing; pass --accept-stale-managed with heldManagedSubscriptions.sha256`,
      );
    }
    if (plan.endlessManaged.length > 0) {
      failures.push(
        `${plan.endlessManaged.length} managed grants would never end, because their team's paid-to date is too late to store ` +
          "(backingGrants.endlessManagedGrants); correct the date in Rails and export again",
      );
    }
    if (unexplainedRows.length > 0) {
      failures.push(
        `${unexplainedRows.length} managed grants without an end are not accounted for (backingGrants.openManagedRows, outcome "unexplained"); ` +
          "do not apply, find out why first",
      );
    }
    if (
      managedEnds.count + managedEnds.otherRemovals.count > 0 &&
      managedEnds.sha256 !== managedEnds.acceptedSha256
    ) {
      failures.push(
        `${managedEnds.count} managed grants would get a first or an earlier end, and ${managedEnds.otherRemovals.count} other removals reach people whose team cancelled or stopped paying (backingGrants.managedEnds); ` +
          "check each one, then pass --accept-managed-ends with its sha256",
      );
    }
    if (heldLegacy.count > 0 && heldLegacy.sha256 !== gate.acceptStaleLegacy) {
      failures.push(
        `${heldLegacy.count} legacy subscriptions held as stale (period end over ${gate.legacyStaleDays} days past, or none, ` +
          `and no sign-in within ${gate.bareProActiveDays} days; ` +
          "ids in heldLegacySubscriptions); rule on them, then pass --accept-stale-legacy with heldLegacySubscriptions.sha256",
      );
    }
    if (covered.withoutAccountGrant.length > 0) {
      failures.push(
        `${covered.withoutAccountGrant.length} legacy grants are left out because an account grant pays for the same plan, but the plan leaves no live account grant for that person ` +
          "(backingGrants.coveredByAccountGrant.withoutAccountGrant). They would have neither: do not apply, find out why first",
      );
    }
    if (covered.count > 0 && covered.sha256 !== covered.acceptedSha256) {
      failures.push(
        `${covered.count} legacy grants would be closed because the same person's account grant pays for the same plan ` +
          "(backingGrants.coveredByAccountGrant); check that list against Stripe, " +
          "then pass --accept-covered-by-account-grant with its sha256",
      );
    }
    if (legacyNotGiven.count > 0 && legacyNotGiven.sha256 !== legacyNotGiven.acceptedSha256) {
      failures.push(
        `${legacyNotGiven.count} old subscriptions are not given: a closed row, or an account plan on the same customer that ended or isn't paid ` +
          "(backingGrants.legacyNotGiven.grants); check each one in Stripe, name the people who pay through the old plan with " +
          "--give-legacy-grant <legacySubscriptionId>:<railsUserId>, dry-run again, " +
          "then pass --accept-legacy-not-given with backingGrants.legacyNotGiven.sha256",
      );
    }
    if (writerPlans.paidWithoutAccess.count > 0) {
      failures.push(
        `Rails says ${writerPlans.paidWithoutAccess.count} people have paid access, but the grant writer or Stripe's exhausted list says their plan ended or is about to ` +
          "(writerPlans.paidWithoutAccess), so they would have none; check each plan in Stripe, then pass " +
          "--mapped-plan <railsAccountSubscriptionId>=rails (take Rails' answer) or =writer (leave it, and accept that they have no access). " +
          "For a plan on the exhausted list =rails gives nothing back: if they paid, capture the list again, export again and dry-run again",
      );
    }
    if (writerPlans.unknownExhausted.length > 0) {
      failures.push(
        `the exhausted list names plans that CourseBuilder doesn't know and the export lacks, or has without an account: ${writerPlans.unknownExhausted.join(", ")}; ` +
          "check in Stripe whose they are and that nobody gets access by another way, then pass --mapped-plan <railsAccountSubscriptionId>=writer for each",
      );
    }
    const unruledPlans = (
      grants: readonly DeltaPlan["writerPlans"]["closed"][number][],
    ): readonly string[] =>
      [...new Set(grants.map((grant) => grant.railsAccountSubscriptionId))]
        .filter((planId) => gate.mappedPlanRulings[planId] !== "rails")
        .toSorted();
    const deletedPayers = unruledPlans(
      plan.writerPlans.closed.filter((grant) => grant.openAndDeletedInRails),
    );
    if (deletedPayers.length > 0) {
      failures.push(
        `accounts deleted in Rails still have an open grant on a mapped plan, so somebody may still be paying: ${deletedPayers.join(", ")}; ` +
          "check each plan in Stripe, then pass --mapped-plan <railsAccountSubscriptionId>=rails to close the grant",
      );
    }
    const ownersClosed = unruledPlans(
      plan.writerPlans.closed.filter((grant) => grant.openAndOwner),
    );
    if (ownersClosed.length > 0) {
      failures.push(
        `the owner of a mapped plan has no seat on it in Rails, so this would close their open grant: ${ownersClosed.join(", ")}; ` +
          "check in Rails and Stripe whether they are the one paying (a plan without an owner in Rails or here is listed too), then pass --mapped-plan <railsAccountSubscriptionId>=rails to close it",
      );
    }
    const replacedSooner = [
      ...new Set(
        plan.writerPlans.closed
          .filter((grant) => grant.openAndReplacedSooner)
          .map((grant) => grant.railsAccountSubscriptionId),
      ),
    ]
      // Either ruling settles it: somebody knows until when they paid.
      .filter((planId) => gate.mappedPlanRulings[planId] === undefined)
      .toSorted();
    if (replacedSooner.length > 0) {
      failures.push(
        `an open grant on a mapped plan would make way for one of the same person that ends sooner: ${replacedSooner.join(", ")}; ` +
          "check in Stripe until when they paid, then pass --mapped-plan <railsAccountSubscriptionId>=writer to accept the plan's own end, or =rails to take Rails' end. " +
          "For a plan on the exhausted list neither gives a later end: if they paid, capture the list again, export again and dry-run again",
      );
    }
    if (plan.writerPlans.unusedRulings.length > 0) {
      failures.push(
        `--mapped-plan names plans that are neither mapped nor on the exhausted list: ${plan.writerPlans.unusedRulings.join(", ")}`,
      );
    }
    if (plan.unusedLegacyGives.length > 0) {
      failures.push(
        `--give-legacy-grant names old subscriptions that are not on the not-given list: ${plan.unusedLegacyGives.join(", ")}`,
      );
    }
    for (const [sourceType, current] of Object.entries(backing.bySourceType)) {
      const acceptedCount = gate.acceptFirstBacking[sourceType];
      if (acceptedCount !== undefined && acceptedCount !== current) {
        failures.push(
          `--accept-first-backing ${sourceType}=${acceptedCount} but the plan grants ${current}`,
        );
      } else if (
        context.previousBackingCounts === null &&
        current > 0 &&
        acceptedCount === undefined
      ) {
        failures.push(
          `first run: ${current} ${sourceType} grants and no --previous-receipt; review them, then pass --accept-first-backing ${sourceType}=${current}`,
        );
      }
    }
    for (const sourceType of Object.keys(gate.acceptFirstBacking)) {
      if (!(sourceType in backing.bySourceType)) {
        failures.push(`--accept-first-backing names an unknown source type: ${sourceType}`);
      }
    }
    for (const item of growth) {
      if (gate.allowBackingGrowth) break;
      failures.push(
        `${item.sourceType} grew from ${item.previous} to ${item.current} (over 2x the previous run); review, then pass --allow-backing-growth`,
      );
    }
    if (plan.unusedSeatFlagOverrides.length > 0) {
      failures.push(
        `--held-seat-flag names memberships that are not held: ${plan.unusedSeatFlagOverrides.join(", ")}`,
      );
    }
    if (analysis.largeRevoke.tripped && !gate.allowLargeRevoke) {
      failures.push(
        `${analysis.largeRevoke.revokes} revokes, access moves and earlier end dates (${analysis.largeRevoke.datesMovedEarlier} of them earlier dates) exceed the alarm threshold ${analysis.largeRevoke.threshold}; review samples, then pass --allow-large-revoke`,
      );
    }
  }

  return {
    format: RECEIPT_FORMAT,
    mode: context.mode,
    pass: analysis.pass,
    generatedAt: context.generatedAt,
    law: ACCESS_DELTA_LAW,
    target: context.target,
    export: {
      sha256: railsExport.sha256,
      exportedAt: railsExport.manifest.exportedAt,
      counts: railsExport.manifest.counts,
      manifestVerified: true,
    },
    cbSnapshot: {
      usersMatched: analysis.snapshot.users.length,
      entitlementsRead: analysis.snapshot.entitlements.length,
      activeOwnedEntitlements: plan.activeOwnedEntitlements,
      membershipsRead: analysis.snapshot.memberships.length,
      organizationsFound: analysis.snapshot.organizationIds.length,
    },
    changes: {
      total: plan.ops.length,
      byClass,
      reasons,
      planSha256: planSha256(plan.ops),
    },
    identity: {
      ...identity,
      created: (identity["created"] ?? 0) - plan.skippedGrantless.users,
      skippedGrantless: plan.skippedGrantless,
    },
    identityConflicts: conflicts,
    gateInputs: gate,
    // Inside this block: the team handover checks a receipt's top-level keys.
    proCrossCheck: {
      ...pro,
      acceptedBareProSha256: gate.acceptBarePro,
      carried,
      activeWithoutAccess: withoutAccess,
      partlyServed,
      blocked,
      changedByHand,
    },
    backingGrants: {
      ...backing,
      growth,
      previous: context.previousBackingCounts,
      coveredByAccountGrant: covered,
      managedEnds,
      endlessManagedGrants: { count: plan.endlessManaged.length, grants: plan.endlessManaged },
      /** To compare, row by row, with the same rows read straight from the database. */
      openManagedRows: {
        count: analysis.openManagedRows.length,
        byOutcome: countBy(analysis.openManagedRows, (row) => row.outcome),
        rows: analysis.openManagedRows,
      },
      legacyAccountReview: accountReview,
      legacyNotGiven,
    },
    writerPlans,
    subscriptionBoundaryLoss: analysis.subscriptionBoundaryLoss,
    heldLegacySubscriptions: heldLegacy,
    heldManagedSubscriptions: heldManaged,
    staleLegacyReconciliation: staleLegacyReconciliation(
      railsExport,
      plan,
      after,
      Date.parse(railsExport.manifest.exportedAt),
      gate.bareProActiveDays,
    ),
    orphanGrants: orphans,
    revokesOnHeldUsers: heldRevokes,
    heldOrganizationReach: orgReach,
    identityOps,
    heldSeatFlags: plan.heldSeatFlags,
    /** R5: ops withheld because CourseBuilder owns the team (the `handed_over` count). */
    handedOver: plan.handedOver,
    overGrantAcceptedBySeatFlagKeep: overGrantAccepted,
    overGrantAcceptedByHold,
    afterIdentityPass: analysis.afterIdentityPass,
    policy: {
      ...plan.expected.policy,
      revokeHeldForIdentity: plan.revokeHeldForIdentity,
      membershipRevokeHeldForIdentity: plan.membershipRevokeHeldForIdentity,
      membershipFlagHeldForNativeOrganization: plan.membershipFlagHeldForNativeOrganization,
      revokeHeldForHeldUser: plan.revokeHeldForHeldUser,
      membershipRevokeHeldForHeldUser: plan.membershipRevokeHeldForHeldUser,
    },
    samples: sampleOps(plan.ops),
    shadow: {
      before: shadowBlock(before),
      afterSimulatedApply: shadowBlock(after),
      remainingOpsAfterSimulation: analysis.remainingAfterSimulation,
    },
    largeRevoke: analysis.largeRevoke,
    gate: { pass: failures.length === 0, failures },
  };
}

export type DeltaReceipt = ReturnType<typeof buildReceipt>;

export interface ApplyRunOptions {
  readonly onlyUsers?: readonly string[];
  readonly undoRows?: readonly import("../apps/web/src/access/rails-access-delta-rollback").UndoRow[];
  readonly batchSize: number;
  /** Analysis clock for the post-apply verification (the export's time). */
  readonly analysisNowMs: number;
  readonly readOptions?: SnapshotReadOptions;
  readonly maxBatches?: number;
  readonly now: () => Date;
  readonly saveCursor: (cursor: ApplyCursor) => Promise<void>;
  /** Rails ids on the block list that the reviewed plan holds. Anybody else on it stops the run. */
  readonly blockedRailsUserIds?: readonly string[];
  /** Passed through to the verification re-read (seat-flag rulings, pass). */
  readonly analyzeOptions?: AnalyzeOptions;
}

/**
 * R5 r3 B2: an error from the re-read after the apply batches. Every batch
 * before it committed and cursor.json records them; the message is the cause's.
 */
export class VerificationReadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "VerificationReadError";
  }
}

/** An error from an apply batch; the CLI wraps applyAndVerify's errors in it. */
export class ApplyBatchError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ApplyBatchError";
  }
}

/** The error and what caused it, outermost first. */
export function errorChain(error: unknown, depth = 0): object[] {
  if (typeof error !== "object" || error === null || depth > 8) return [];
  return [error, ...errorChain(Reflect.get(error, "cause"), depth + 1)];
}

/**
 * R5 r2 B3, r3 B2: a MySQL deadlock (1213) or lock wait timeout (1205) anywhere
 * in the cause chain is retryable; what to rerun depends on where it hit.
 * Exit 75 when nothing of the failed step was written, 76 when the writes
 * committed and only verification is left.
 */
export function lockConflictReport(error: unknown): { exitCode: number; message: string } | null {
  const chain = errorChain(error);
  const errno = chain
    .map((link) => Reflect.get(link, "errno"))
    .find((value) => value === 1213 || value === 1205);
  if (errno === undefined) return null;
  const conflict = `access-delta: lock conflict (MySQL ${String(errno)})`;
  if (chain.some((link) => link instanceof VerificationReadError)) {
    return {
      exitCode: 76,
      message:
        `${conflict} while verifying; retryable. Every batch that ran committed and cursor.json records it ` +
        "(batches left by --max-batches are still pending). Rerun with the same flags and --resume in place " +
        "of --apply: it applies any pending batches, then verifies.",
    };
  }
  if (chain.some((link) => link instanceof ApplyBatchError)) {
    return {
      exitCode: 75,
      message:
        `${conflict}; retryable. This batch rolled back and wrote nothing. ` +
        "Rerun with the same flags and --resume in place of --apply to continue from cursor.json.",
    };
  }
  return {
    exitCode: 75,
    message: `${conflict} while reading; retryable. Nothing was written. Rerun the same command.`,
  };
}

/** Execute ops from a cursor, then re-read CourseBuilder and verify. */
export async function applyAndVerify(
  db: EggheadDatabase,
  railsExport: RailsAccessExport,
  ops: readonly DeltaOp[],
  cursor: ApplyCursor,
  options: ApplyRunOptions,
) {
  // Refuse the reviewed run, rather than silently omit dependent grants or alter its signed plan.
  await assertBlockedAreHeld(
    db,
    railsExport,
    ops,
    new Set(options.blockedRailsUserIds),
    options.readOptions ?? DEFAULT_READ_OPTIONS,
  );
  const batchTimings: BatchTiming[] = [];
  const finalCursor = await applyDeltaOps(db, ops, cursor, {
    batchSize: options.batchSize,
    ...(options.undoRows ? { undoRows: options.undoRows } : {}),
    ...(options.maxBatches === undefined ? {} : { maxBatches: options.maxBatches }),
    now: options.now,
    saveCursor: options.saveCursor,
    onBatch: (timing) => {
      batchTimings.push(timing);
    },
  });
  const verify = await analyzeDatabase(
    db,
    railsExport,
    options.analysisNowMs,
    options.readOptions ?? DEFAULT_READ_OPTIONS,
    options.analyzeOptions ?? {},
  ).catch((error: unknown) => {
    throw new VerificationReadError(error);
  });
  const remainingOps = selectUserOps(verify.plan.ops, verify.snapshot, options.onlyUsers);
  // The rows this plan closed as covered, checked again on what the database holds now.
  const removals = coveredRemovalIds(ops);
  const closed = new Set(
    verify.snapshot.entitlements.flatMap((row) => (row.deletedAt === null ? [] : [row.id])),
  );
  const coveredNow = new Map(
    verify.plan.coveredLegacy.map((entry) => [entry.entitlementId, entry] as const),
  );
  const closedAsCovered = [...removals].filter((id) => closed.has(id));
  // Everyone else covered gets their account grant from this plan, if it isn't
  // there yet. So they are checked once the whole plan is in.
  const checked = new Set([
    ...closedAsCovered,
    ...(finalCursor.complete && verify.pass === "full"
      ? coveredForUsers(verify.plan, options.onlyUsers).map((entry) => entry.entitlementId)
      : []),
  ]);
  const withoutGrant = new Set(
    coveredWithoutAccountGrant(
      [...checked].flatMap((id) => coveredNow.get(id) ?? []),
      verify.snapshot,
      options.analysisNowMs,
      new Set(closedAsCovered),
    ),
  );
  // What the database holds now, not what a new plan would still make of it.
  const full = verify.pass === "full";
  const { carry } = verify.plan;
  const withoutAccess = activeForUsers(
    full
      ? activeAccess(
          withoutPeople(railsExport, heldPeople(railsExport, verify.snapshot)),
          verify.plan,
          verify.snapshot,
          options.analysisNowMs,
          options.analyzeOptions?.bareProActiveDays,
        ).without
      : [],
    options.onlyUsers,
  );
  const withCarried = new Set(
    carriedWithGrant(railsExport, verify.plan, verify.snapshot, options.analysisNowMs),
  );
  const carriedWithout = [...(full ? carry.listed : [])].filter(
    (id) => !withCarried.has(id) && (options.onlyUsers?.includes(id) ?? true),
  );
  const totalMs = batchTimings.reduce((sum, timing) => sum + timing.ms, 0);
  return {
    cursor: finalCursor,
    timing: {
      batches: batchTimings.length,
      totalMs,
      maxMs: batchTimings.reduce((max, timing) => Math.max(max, timing.ms), 0),
      perBatch: batchTimings,
    },
    verify: {
      remainingOps: remainingOps.length,
      remainingByClass: countBy(remainingOps, (op) => op.kind),
      underGrantUsers: verify.before.summary.underGrantUsers,
      overGrantUsers: verify.before.summary.overGrantUsers,
      missingIdentityUsers: verify.before.summary.missingIdentityUsers,
      coveredClosed: closedAsCovered.length,
      /** Covered people looked at: the closed rows, and everyone else once the plan is in. */
      coveredChecked: checked.size,
      /** Covered, but the account grant that covers it isn't there. */
      coveredWithoutAccountGrant: [...checked].filter(
        (id) => !coveredNow.has(id) || withoutGrant.has(id),
      ),
      /** Active Pro holders without a live grant in the database. Whole only once every batch is in. */
      activeWithoutAccess: activeWithoutAccessList(withoutAccess),
      /** People on `--carry-bare-pro` whose grant isn't in the database. */
      carriedWithoutGrant: carriedWithout,
      /** Why somebody on it couldn't be carried now, for example a purchase during the apply. */
      carryProblems: verify.carryProblems,
    },
    verifyAnalysis: verify,
  };
}
