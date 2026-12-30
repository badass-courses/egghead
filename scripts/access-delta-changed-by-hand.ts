// What an import leaves out for people `pnpm old-team:member` changed. It holds them whole,
// so a change in Rails that has nothing to do with that team doesn't reach them either.
import { createHash } from "node:crypto";
import { canonicalBridge } from "../apps/web/src/access/access-bridge-model";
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
  /** What it would do to that grant. Null for a seat or an account. */
  readonly grant: "opens" | "changes" | "closes" | null;
  /** The end the grant would have after it. Null for none, and when it closes. */
  readonly until: string | null;
  /** Whether they'd start or stop running that team. Null when that stays as it is. */
  readonly owner: "starts" | "stops" | null;
  /** Of the whole op: a yes is for this one, and not for another with the same key. */
  readonly opSha256: string;
}
const grantChange = (kind: DeltaOpKind): MissedChange["grant"] => {
  if (!kind.startsWith("entitlement_")) return null;
  if (kind === "entitlement_grant") return "opens";
  return kind === "entitlement_revoke" || kind === "entitlement_expire" ? "closes" : "changes";
};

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

/**
 * The plan without the marks has it, and it's more than their own place on the team they
 * were changed on: that place is what the operator decided. Who runs the team isn't.
 */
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
  const ownerChange = (op: DeltaOp): MissedChange["owner"] => {
    const id =
      "membership" in op ? op.membership.id : "membershipId" in op ? op.membershipId : null;
    if (id === null) return null;
    const runs = seats.get(id)?.fields["hasAccountOwnerRole"] === true;
    const wouldRun = "membership" in op && op.membership.fields["hasAccountOwnerRole"] === true;
    if (runs === wouldRun) return null;
    return wouldRun ? "starts" : "stops";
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
        const owner = ownerChange(op);
        if (owner === null && team !== null && theirTeams.has(team)) return [];
        const row = grantOf(op);
        return [
          {
            railsUserId,
            kind: op.kind,
            key,
            source: row === undefined ? null : `${row.sourceType}:${row.sourceId}`,
            grant: grantChange(op.kind),
            until: "entitlement" in op ? op.entitlement.expiresAt : null,
            owner,
            opSha256: createHash("sha256").update(canonicalBridge(op)).digest("hex"),
          },
        ];
      });
    },
  );
}
