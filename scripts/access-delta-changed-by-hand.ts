// What an import leaves out for people `pnpm old-team:member` changed. It holds them whole,
// so a change in Rails that has nothing to do with that team doesn't reach them either.
import { changedByHand, OLD_TEAM_MARK } from "../apps/web/src/access/old-team-mark";
import {
  accountsOf,
  changedByHandPeople,
  computeDeltaPlan,
  ownAccounts,
  type CbSnapshot,
  type DeltaOp,
  type DeltaOpKind,
  type DeltaPlanOptions,
  type RailsAccessExport,
} from "../apps/web/src/access/rails-access-delta";
import { opsTouching } from "./access-delta-blocked";

export interface MissedChange {
  readonly railsUserId: string;
  readonly kind: DeltaOpKind;
  /** The op the import would have had, with the row's id in it. */
  readonly key: string;
  /** Where a grant comes from, like `rails_gift:12`. Null for a seat or an account. */
  readonly source: string | null;
  /** The end a grant would have after it. Null for none, and for everything but a grant. */
  readonly until: string | null;
}

/** As if nobody had been changed by hand. */
const withoutMarks = (snapshot: CbSnapshot): CbSnapshot => ({
  ...snapshot,
  memberships: snapshot.memberships.map((row) =>
    changedByHand(row.fields)
      ? Object.assign({}, row, {
          fields: Object.fromEntries(
            Object.entries(row.fields).filter(([name]) => name !== OLD_TEAM_MARK),
          ),
        })
      : row,
  ),
});

/** The plan without the marks has it, and it isn't about the team they were changed on. */
export function missedChanges(
  railsExport: RailsAccessExport,
  snapshot: CbSnapshot,
  nowMs: number,
  options: DeltaPlanOptions,
): readonly MissedChange[] {
  const people = changedByHandPeople(railsExport, snapshot);
  if (people.size === 0) return [];
  const { ops } = computeDeltaPlan(railsExport, withoutMarks(snapshot), nowMs, options);
  const byKey = new Map(ops.map((op) => [op.key, op]));
  const grants = new Map(snapshot.entitlements.map((row) => [row.id, row]));
  const seats = new Map(snapshot.memberships.map((row) => [row.id, row]));
  const marked = snapshot.memberships.filter((row) => changedByHand(row.fields));
  const teamOf = (op: DeltaOp) => {
    if ("entitlement" in op) return op.entitlement.organizationId;
    if ("entitlementId" in op) return grants.get(op.entitlementId)?.organizationId ?? null;
    if ("membership" in op) return op.membership.organizationId;
    if ("membershipId" in op) return seats.get(op.membershipId)?.organizationId ?? null;
    return null;
  };
  const grantOf = (op: DeltaOp) => {
    if ("entitlement" in op) return op.entitlement;
    return "entitlementId" in op ? grants.get(op.entitlementId) : undefined;
  };
  return [...ownAccounts(accountsOf(railsExport, snapshot, people), snapshot)].flatMap(
    ([railsUserId, accounts]) => {
      const theirTeams = new Set(
        marked.flatMap((row) =>
          accounts.has(row.userId) || row.fields["legacyRailsUserId"] === railsUserId
            ? [row.organizationId]
            : [],
        ),
      );
      return opsTouching(ops, snapshot, accounts, new Set([railsUserId])).flatMap((key) => {
        const op = byKey.get(key);
        if (op === undefined) return [];
        const team = teamOf(op);
        if (team !== null && theirTeams.has(team)) return [];
        const grant = grantOf(op);
        const source = grant === undefined ? null : `${grant.sourceType}:${grant.sourceId}`;
        const until = "entitlement" in op ? op.entitlement.expiresAt : null;
        return [{ railsUserId, kind: op.kind, key, source, until }];
      });
    },
  );
}
