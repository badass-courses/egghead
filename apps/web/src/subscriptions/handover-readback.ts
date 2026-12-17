// Team seats S5 runner, step 7: read an adoption back in a separate read
// (s5-runner-scoping.svx §2). After the adoption transaction has committed, in
// a read-only transaction of its own (chunk 3 r1 item 16): the site pool is
// read-write, so the server, not the code, refuses any write here. `/team`'s
// resolver runs the page's own read, outside it, since that is what the owner
// will see. It checks what a member and the owner will
// see, not what adoption said it did:
//   - CourseBuilder's live grants for the row are exactly the roster;
//   - the imported grants adoption recorded are closed, and none is live for
//     the source;
//   - the member flags adoption recorded are cleared;
//   - the handover record decodes as `adopted`;
//   - `/team` resolves this row for the owner.
// It returns mismatch names only, never values. An empty list is a pass.
//
// `readBackRelease` is the same for a planned handback's release (chunk 4): the
// record decodes as `released`, every imported grant adoption closed is live
// again, and every member flag adoption cleared is set again. Booleans only.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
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
/** A read-only transaction on the site pool. */
type Reader = Parameters<Parameters<SiteReader["transaction"]>[0]>[0];

/** Run one read-back in `START TRANSACTION READ ONLY` (item 16). */
function readOnly<T>(db: SiteReader, read: (reader: Reader) => Promise<T>): Promise<T> {
  return db.transaction(read, {
    // As the access delta's snapshot read: one state for every query below.
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}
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

/** The one subscription row for a Stripe subscription, through its merchant row; null unless exactly one. */
async function handoverRow(db: Reader, stripeSubscriptionId: string) {
  const merchants = await db
    .select({ id: merchantSubscription.id })
    .from(merchantSubscription)
    .where(eq(merchantSubscription.identifier, stripeSubscriptionId))
    .limit(2);
  const merchant = merchants.length === 1 ? merchants[0] : undefined;
  if (!merchant) return null;
  const rows = await db
    .select({ id: subscription.id, fields: subscription.fields })
    .from(subscription)
    .where(eq(subscription.merchantSubscriptionId, merchant.id))
    .limit(2);
  return rows.length === 1 ? (rows[0] ?? null) : null;
}

/** Read one adopted team back. Mismatch names, in a fixed order; empty is a pass. */
export async function readBackHandover(
  stripeSubscriptionId: string,
  ports: ReadBackPorts = defaultPorts(),
): Promise<readonly ReadBackMismatch[]> {
  return readOnly(ports.db, (db) => readHandover(db, stripeSubscriptionId, ports));
}

async function readHandover(
  db: Reader,
  stripeSubscriptionId: string,
  ports: ReadBackPorts,
): Promise<readonly ReadBackMismatch[]> {
  const row = await handoverRow(db, stripeSubscriptionId);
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

/**
 * The adopted row's `membershipState.currentPeriodEnd` (epoch seconds), for the
 * renewal confirmation (chunk 4c). Null unless the row is there, its record
 * decodes as adopted, and its state decodes. Read-only, as the others.
 */
export function readAdoptedPeriodEnd(
  stripeSubscriptionId: string,
  ports: Pick<ReadBackPorts, "db"> = defaultPorts(),
): Promise<number | null> {
  return readOnly(ports.db, async (db) => {
    const row = await handoverRow(db, stripeSubscriptionId);
    if (!row) return null;
    const fields = z.record(z.string(), z.unknown()).safeParse(row.fields ?? {});
    if (!fields.success) return null;
    const record = handoverRecordSchema.safeParse(fields.data["handover"]);
    if (!record.success || record.data.state !== "adopted") return null;
    const state = subscriptionStateSchema.safeParse(fields.data["membershipState"]);
    return state.success ? state.data.currentPeriodEnd : null;
  });
}

const countRow = z.tuple([
  z.tuple([z.object({ n: z.coerce.number().int().nonnegative() }).passthrough()]),
  z.unknown(),
]);

/**
 * How many reviewed map rows name any of these Stripe subscriptions (chunk 3 r2
 * item 10): a customer's whole list, read from its side, so a row whose Stripe
 * read failed elsewhere still counts.
 */
export async function countMapRows(
  stripeSubscriptionIds: readonly string[],
  ports: Pick<ReadBackPorts, "db"> = defaultPorts(),
): Promise<number> {
  if (stripeSubscriptionIds.length === 0) return 0;
  return readOnly(ports.db, async (db) => {
    const ids = sql.join(
      stripeSubscriptionIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const result = await db.execute(
      sql`SELECT COUNT(*) AS n FROM GrantSubscriptionMap WHERE stripeSubscriptionId IN (${ids})`,
    );
    return countRow.parse(result)[0][0].n;
  });
}

const userRow = z.tuple([
  z.tuple([z.object({ user: z.string().min(1) }).passthrough()]),
  z.unknown(),
]);

/**
 * The account the read-backs connect as (`CURRENT_USER()`), read in the same
 * read-only transaction they use: the runner pins it to the reader (item 16).
 */
export function readConnectionUser(
  ports: Pick<ReadBackPorts, "db"> = defaultPorts(),
): Promise<string> {
  return readOnly(
    ports.db,
    async (db) => userRow.parse(await db.execute(sql`SELECT CURRENT_USER() AS user`))[0][0].user,
  );
}

const railsUserIdSchema = z
  .object({
    legacyRailsUserId: z.union([
      z.string().regex(/^[1-9]\d{0,18}$/),
      z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .transform((value) => String(value)),
    ]),
  })
  .passthrough();

/**
 * The imported roster's Rails user ids for a Rails source (PR 189 M1): each live
 * member grant's own membership row's `legacyRailsUserId`, null where it has no
 * row or no id. Null when the read hits its limit. The runner's facts compare
 * these with Rails' holders (`rosterDrift`), as adoption does in its transaction.
 */
export function readRosterRailsIds(
  railsSourceId: string,
  ports: Pick<ReadBackPorts, "db"> = defaultPorts(),
): Promise<readonly (string | null)[] | null> {
  return readOnly(ports.db, async (db) => {
    const grants = await db
      .select({ membershipId: entitlements.organizationMembershipId })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.sourceType, IMPORTED_SUBSCRIPTION_SOURCE),
          eq(entitlements.sourceId, railsSourceId),
          isNull(entitlements.deletedAt),
          sql`${entitlements.userId} is not null`,
        ),
      )
      .orderBy(entitlements.id)
      .limit(READ_LIMIT);
    if (grants.length >= READ_LIMIT) return null;
    const ids = [
      ...new Set(grants.flatMap((grant) => (grant.membershipId ? [grant.membershipId] : []))),
    ];
    const rows =
      ids.length === 0
        ? []
        : await db
            .select({ id: organizationMemberships.id, fields: organizationMemberships.fields })
            .from(organizationMemberships)
            .where(inArray(organizationMemberships.id, ids));
    const railsIdOf = new Map(
      rows.map((row) => {
        const parsed = railsUserIdSchema.safeParse(row.fields ?? {});
        return [row.id, parsed.success ? parsed.data.legacyRailsUserId : null] as const;
      }),
    );
    return grants.map((grant) =>
      grant.membershipId ? (railsIdOf.get(grant.membershipId) ?? null) : null,
    );
  });
}

/** What a release must restore, read before it (chunk 3 r2 item 13). */
export type RestorationSet = {
  readonly grantIds: readonly string[];
  readonly membershipIds: readonly string[];
};

/**
 * The adopted record's restoration lists, read before the release so the
 * read-back checks the release against them, not against what the release
 * left. Null unless the row is adopted.
 */
export function readRestorationSet(
  stripeSubscriptionId: string,
  ports: Pick<ReadBackPorts, "db"> = defaultPorts(),
): Promise<RestorationSet | null> {
  return readOnly(ports.db, async (db) => {
    const row = await handoverRow(db, stripeSubscriptionId);
    if (!row) return null;
    const fields = z.record(z.string(), z.unknown()).safeParse(row.fields ?? {});
    const record = handoverRecordSchema.safeParse(fields.success ? fields.data["handover"] : null);
    if (!record.success || record.data.state !== "adopted") return null;
    return {
      grantIds: record.data.closedGrants.map((grant) => grant.id),
      membershipIds: record.data.clearedMemberships.map((membership) => membership.id),
    };
  });
}

/** What a release read-back shows. A planned handback proves nothing unless all are true. */
export type ReleaseReadBack = {
  readonly rowReleased: boolean;
  readonly importedGrantsReopened: boolean;
  readonly memberFlagsRestored: boolean;
};

/**
 * Read a planned handback's release back, separately from the release, against
 * the restoration set read before it (chunk 3 r2 item 13). Booleans only. A row
 * that is missing, a record that doesn't decode, or no set from before the
 * release, proves nothing; so does a record whose lists differ from the set.
 */
export async function readBackRelease(
  stripeSubscriptionId: string,
  expected: RestorationSet | null,
  ports: Pick<ReadBackPorts, "db"> = defaultPorts(),
): Promise<ReleaseReadBack> {
  return readOnly(ports.db, (db) => readRelease(db, stripeSubscriptionId, expected));
}

async function readRelease(
  db: Reader,
  stripeSubscriptionId: string,
  expected: RestorationSet | null,
): Promise<ReleaseReadBack> {
  const nothing = { rowReleased: false, importedGrantsReopened: false, memberFlagsRestored: false };
  const row = await handoverRow(db, stripeSubscriptionId);
  if (!row) return nothing;
  const fields = z.record(z.string(), z.unknown()).safeParse(row.fields ?? {});
  const record = handoverRecordSchema.safeParse(fields.success ? fields.data["handover"] : null);
  if (!record.success) return nothing;
  const rowReleased = record.data.state === "released";
  if (expected === null) return { ...nothing, rowReleased };
  const { grantIds, membershipIds } = expected;
  const [grants, flags] = await Promise.all([
    grantIds.length
      ? db
          .select({ id: entitlements.id, deletedAt: entitlements.deletedAt })
          .from(entitlements)
          .where(inArray(entitlements.id, [...grantIds]))
      : Promise.resolve([]),
    membershipIds.length
      ? db
          .select({ id: organizationMemberships.id, fields: organizationMemberships.fields })
          .from(organizationMemberships)
          .where(inArray(organizationMemberships.id, [...membershipIds]))
      : Promise.resolve([]),
  ]);
  return {
    rowReleased,
    importedGrantsReopened:
      sameSet(
        record.data.closedGrants.map((grant) => grant.id),
        grantIds,
      ) &&
      grants.length === grantIds.length &&
      grants.every((grant) => grant.deletedAt === null),
    memberFlagsRestored:
      sameSet(
        record.data.clearedMemberships.map((membership) => membership.id),
        membershipIds,
      ) &&
      flags.length === membershipIds.length &&
      flags.every((membership) => {
        const parsed = flagsSchema.safeParse(membership.fields ?? {});
        return parsed.success && parsed.data.hasAccountMemberRole === true;
      }),
  };
}
