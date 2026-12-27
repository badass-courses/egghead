// Managed team grants the import keeps or has to account for. Pure: the receipt
// shows both lists to the people who approve a plan.
import {
  BACKING_SOURCE_TYPES,
  managedRowId,
  railsProEligible,
  simulateApply,
  type CbSnapshot,
  type DeltaPlan,
  type HeldLegacySubscription,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import { usersWithAllAccess } from "../apps/web/src/access/rails-access-shadow";

/** A managed grant the import leaves as it is, and what it is worth to the person. */
export interface KeptManagedGrant extends HeldLegacySubscription {
  readonly entitlementId: string;
  readonly liveRow: boolean;
  /** The live row's end. Null is no end, or no live row. */
  readonly expiresAt: string | null;
  /** Something besides these grants gives the person Pro after this plan. */
  readonly proElsewhere: boolean;
}

export function keptManagedGrants(
  plan: Pick<DeltaPlan, "ops" | "heldManagedSubscriptions" | "keptManagedSubscriptions">,
  snapshot: CbSnapshot,
  nowMs: number,
): KeptManagedGrant[] {
  const kept = [...plan.heldManagedSubscriptions, ...plan.keptManagedSubscriptions];
  if (kept.length === 0) return [];
  const after = simulateApply(snapshot, plan.ops, new Date(nowMs).toISOString());
  const rowIds = new Set(kept.map(managedRowId));
  const live = new Map(
    after.entitlements.flatMap((row) =>
      row.deletedAt === null && rowIds.has(row.id) ? [[row.id, row] as const] : [],
    ),
  );
  const userIds = new Map(
    after.users.flatMap((user) =>
      user.legacyRailsUserId === null ? [] : [[user.legacyRailsUserId, user.id] as const],
    ),
  );
  const elsewhere = usersWithAllAccess(
    { ...after, entitlements: after.entitlements.filter((row) => !rowIds.has(row.id)) },
    [...userIds.values()],
    nowMs,
  );
  return kept.map((held) => {
    const entitlementId = managedRowId(held);
    const row = live.get(entitlementId);
    return Object.assign({}, held, {
      entitlementId,
      liveRow: row !== undefined,
      expiresAt: row?.expiresAt ?? null,
      proElsewhere: elsewhere.has(userIds.get(held.railsUserId) ?? ""),
    });
  });
}

export type OpenManagedOutcome =
  | "gets_an_end"
  | "kept"
  | "date_too_late"
  | "removed_deleted_in_rails"
  | "removed_not_pro_in_rails"
  | "removed_not_on_an_active_team"
  | "unexplained";

export interface OpenManagedRow {
  readonly entitlementId: string;
  /** `<railsManagedSubscriptionId>:<railsUserId>`. */
  readonly sourceId: string;
  readonly outcome: OpenManagedOutcome;
}

/**
 * Every live managed row without an end, and what the plan does with it. A row
 * whose id isn't the one the import works out for its team and person would
 * miss the plan's lists, so it is `unexplained`, whatever happens to it.
 */
export function openManagedRows(
  railsExport: RailsAccessExport,
  plan: Pick<
    DeltaPlan,
    "ops" | "managedEnds" | "endlessManaged" | "heldEntitlementIds" | "identities"
  >,
  snapshot: CbSnapshot,
): OpenManagedRow[] {
  const ends = new Set(plan.managedEnds.map((entry) => entry.entitlementId));
  const endless = new Set(plan.endlessManaged.map((entry) => entry.entitlementId));
  const closed = new Set(
    plan.ops.flatMap((op) =>
      op.kind === "entitlement_revoke" || op.kind === "entitlement_expire"
        ? [op.entitlementId]
        : [],
    ),
  );
  const orphans = new Set(railsExport.orphanRailsUserIds);
  const eligible = railsProEligible(railsExport);
  const onTeam = new Set(
    railsExport.backingGrants
      .filter((grant) => grant.source === "managed_subscription")
      .map(managedRowId),
  );
  const outcomeOf = (id: string, railsUserId: string): OpenManagedOutcome => {
    if (ends.has(id)) return "gets_an_end";
    if (endless.has(id)) return "date_too_late";
    if (closed.has(id)) {
      if (orphans.has(railsUserId)) return "removed_deleted_in_rails";
      if (!eligible.has(railsUserId)) return "removed_not_pro_in_rails";
      return onTeam.has(id) ? "unexplained" : "removed_not_on_an_active_team";
    }
    // Kept for its own sake, for its person's, or because the person can't be matched.
    const unmatched = plan.identities.get(railsUserId)?.kind === "unresolved";
    return plan.heldEntitlementIds.has(id) || unmatched ? "kept" : "unexplained";
  };
  return snapshot.entitlements
    .filter(
      (row) =>
        row.sourceType === BACKING_SOURCE_TYPES.managed_subscription &&
        row.deletedAt === null &&
        row.expiresAt === null,
    )
    .map((row) => {
      const [railsSourceId = "", railsUserId = ""] = row.sourceId.split(":");
      const known = managedRowId({ railsSourceId, railsUserId }) === row.id;
      return {
        entitlementId: row.id,
        sourceId: row.sourceId,
        outcome: known ? outcomeOf(row.id, railsUserId) : ("unexplained" as const),
      };
    });
}
