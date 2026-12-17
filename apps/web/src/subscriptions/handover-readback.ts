// Team seats S5 runner, step 7: read an adoption back in a separate read
// (s5-runner-scoping.svx §2). Read-only, through the site reader, after the
// adoption transaction has committed. It checks what a member and the owner will
// see, not what adoption said it did:
//   - CourseBuilder's live grants for the row are exactly the roster;
//   - the imported grants adoption recorded are closed, and none is live for
//     the source;
//   - the member flags adoption recorded are cleared;
//   - the handover record decodes as `adopted`;
//   - `/team` resolves this row for the owner.
// It returns mismatch names only, never values. An empty list is a pass.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { getEggheadDatabase } from "../db/adapter";
import {
  entitlements,
  merchantSubscription,
  organizationMemberships,
  subscription,
} from "../db/schema";
import { STRIPE_SUBSCRIPTION_SOURCE } from "./access";
import { IMPORTED_SUBSCRIPTION_SOURCE } from "./handover-adoption";
import { subscriptionBeneficiaries, subscriptionStateSchema } from "./lifecycle";
import { getOwnedTeamSubscription } from "./team";
import { handoverRecordSchema, MAX_TEAM_SEATS } from "./team-contracts";

export const READBACK_MISMATCHES = [
  "row-missing",
  "record-not-adopted",
  "state-undecodable",
  "grants-not-roster",
  "imported-grants-open",
  "member-flags-set",
  "team-unresolved",
] as const;
export type ReadBackMismatch = (typeof READBACK_MISMATCHES)[number];

type SiteReader = ReturnType<typeof getEggheadDatabase>;
export type ReadBackPorts = {
  readonly db: SiteReader;
  /** What `/team` shows the owner: the row id and its Stripe subscription. */
  readonly resolveTeam: (
    ownerId: string,
  ) => Promise<{ readonly id: string; readonly stripeSubscriptionId: string } | null>;
  /** Milliseconds, as the lifecycle's paid-through rule takes it. */
  readonly now: () => number;
};

const READ_LIMIT = MAX_TEAM_SEATS * 4;
const flagsSchema = z.object({ hasAccountMemberRole: z.unknown().optional() }).passthrough();
const ownerSchema = z.object({ ownerId: z.string().min(1) }).passthrough();

const defaultPorts = (): ReadBackPorts => ({
  db: getEggheadDatabase(),
  resolveTeam: getOwnedTeamSubscription,
  now: Date.now,
});

const sameSet = (a: readonly string[], b: readonly string[]) => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((value) => right.has(value));
};

/** Read one adopted team back. Mismatch names, in a fixed order; empty is a pass. */
export async function readBackHandover(
  stripeSubscriptionId: string,
  ports: ReadBackPorts = defaultPorts(),
): Promise<readonly ReadBackMismatch[]> {
  const { db } = ports;
  const merchants = await db
    .select({ id: merchantSubscription.id })
    .from(merchantSubscription)
    .where(eq(merchantSubscription.identifier, stripeSubscriptionId))
    .limit(2);
  const merchant = merchants.length === 1 ? merchants[0] : undefined;
  if (!merchant) return ["row-missing"];
  const rows = await db
    .select({ id: subscription.id, fields: subscription.fields })
    .from(subscription)
    .where(eq(subscription.merchantSubscriptionId, merchant.id))
    .limit(2);
  const row = rows.length === 1 ? rows[0] : undefined;
  if (!row) return ["row-missing"];
  const fields = z.record(z.string(), z.unknown()).safeParse(row.fields ?? {});
  const record = handoverRecordSchema.safeParse(fields.success ? fields.data["handover"] : null);
  if (!record.success || record.data.state !== "adopted") return ["record-not-adopted"];
  const state = subscriptionStateSchema.safeParse(
    fields.success ? fields.data["membershipState"] : null,
  );
  const owner = ownerSchema.safeParse(fields.success ? fields.data : null);
  if (!state.success || !owner.success) return ["state-undecodable"];
  const { closedGrants, clearedMemberships, sourceId } = record.data;

  const [granted, recordedClosed, liveImported, flags, team] = await Promise.all([
    db
      .select({ userId: entitlements.userId })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
          eq(entitlements.sourceId, row.id),
          isNull(entitlements.deletedAt),
        ),
      )
      .limit(READ_LIMIT),
    closedGrants.length
      ? db
          .select({ id: entitlements.id, deletedAt: entitlements.deletedAt })
          .from(entitlements)
          .where(
            inArray(
              entitlements.id,
              closedGrants.map((grant) => grant.id),
            ),
          )
      : Promise.resolve([]),
    db
      .select({ id: entitlements.id })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.sourceType, IMPORTED_SUBSCRIPTION_SOURCE),
          eq(entitlements.sourceId, sourceId),
          isNull(entitlements.deletedAt),
        ),
      )
      .limit(1),
    clearedMemberships.length
      ? db
          .select({ id: organizationMemberships.id, fields: organizationMemberships.fields })
          .from(organizationMemberships)
          .where(
            inArray(
              organizationMemberships.id,
              clearedMemberships.map((membership) => membership.id),
            ),
          )
      : Promise.resolve([]),
    ports.resolveTeam(owner.data.ownerId),
  ]);

  const mismatches: ReadBackMismatch[] = [];
  const roster = subscriptionBeneficiaries(state.data, ports.now());
  const grantedUsers = granted.map((grant) => grant.userId ?? "(organization)");
  if (granted.length >= READ_LIMIT || !sameSet(grantedUsers, roster))
    mismatches.push("grants-not-roster");
  if (
    liveImported.length > 0 ||
    recordedClosed.length !== closedGrants.length ||
    recordedClosed.some((grant) => grant.deletedAt === null)
  )
    mismatches.push("imported-grants-open");
  if (
    flags.length !== clearedMemberships.length ||
    flags.some((membership) => {
      const parsed = flagsSchema.safeParse(membership.fields ?? {});
      return !parsed.success || parsed.data.hasAccountMemberRole !== false;
    })
  )
    mismatches.push("member-flags-set");
  if (!team || team.id !== row.id || team.stripeSubscriptionId !== stripeSubscriptionId)
    mismatches.push("team-unresolved");
  return mismatches;
}
