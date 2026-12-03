import type { ImportEpochCheck, SourceRecordCreatedAt } from "@egghead/core/erasure-suppression";
import type { RailsAccessExport } from "./rails-access-delta";

/** Run-owned predicates compiled from the tombstone snapshot, never key bytes.
 * Source predicates include both the Rails identity and its matched CB target.
 * Active-target refusal remains the separate whole-run preflight.
 */
export interface AccessImportEpochPolicy {
  readonly byRailsUserId: ReadonlyMap<string, ImportEpochCheck>;
  readonly byCbUserId: ReadonlyMap<string, ImportEpochCheck>;
}

export function erasureRecordBlocked(
  policy: AccessImportEpochPolicy | undefined,
  input: { railsUserId?: string | null; userId?: string | null; createdAt: SourceRecordCreatedAt },
) {
  return Boolean(
    (input.railsUserId && policy?.byRailsUserId.get(input.railsUserId)?.(input.createdAt)) ||
    (input.userId && policy?.byCbUserId.get(input.userId)?.(input.createdAt)),
  );
}

/** A derived planning view, not a replacement/export of the frozen evidence.
 * Users remain lookup evidence. Profile writes are independently forbidden for
 * every lifted identity, including when a genuine new grant has no CB identity.
 */
export function accessEvidenceAfterLift(
  source: RailsAccessExport,
  policy: AccessImportEpochPolicy,
) {
  const excluded = { roles: 0, basic: 0, purchases: 0, backing: 0, subscriptionMemberships: 0 };
  const allowed = (
    railsUserId: string,
    createdAt: SourceRecordCreatedAt,
    kind: keyof typeof excluded,
  ) => {
    const blocked = erasureRecordBlocked(policy, { railsUserId, createdAt });
    if (blocked) excluded[kind]++;
    return !blocked;
  };
  const projected: RailsAccessExport = {
    ...source,
    // The existing HABTM role/basic sources have no original association
    // creation timestamp. User birth, sign-in and export clocks are not substitutes.
    roleGrants: source.roleGrants.filter((row) => allowed(row.railsUserId, undefined, "roles")),
    basicGrants: source.basicGrants.filter((row) => allowed(row.railsUserId, undefined, "basic")),
    purchases: source.purchases.filter((row) =>
      allowed(row.railsUserId, row.createdAt, "purchases"),
    ),
    backingGrants: source.backingGrants.filter((row) =>
      allowed(row.railsUserId, row.createdAt, "backing"),
    ),
    subscriptions: source.subscriptions.flatMap((subscription) => {
      const members = subscription.members.filter((member) => {
        const blocked =
          erasureRecordBlocked(policy, {
            railsUserId: member.railsUserId,
            createdAt: subscription.createdAt,
          }) ||
          erasureRecordBlocked(policy, {
            railsUserId: member.railsUserId,
            createdAt: member.createdAt,
          });
        if (blocked) excluded.subscriptionMemberships++;
        return !blocked;
      });
      // Do not create an empty organization for withheld erased members.
      return subscription.members.length > 0 && members.length === 0
        ? []
        : [{ ...subscription, members }];
    }),
    // proHolders is current read-only law evidence for a new backing record,
    // not permission to import a historical standalone pro role. The planner
    // separately excludes these identities from bare-pro grants/diagnostics.
  };
  return { projected, excluded };
}
