// Team handover (team-seats S5): `adoptHandedOver` and its inverse
// `releaseHandedOver`. Each is ONE transaction on the handover writer
// (`getHandoverDatabase`, its own exact-match allowlist), so access is never
// half-switched: either every write below lands, or none does and Rails'
// imported grants still stand. Nothing here writes to Stripe (the customer
// marker is the runner's only Stripe write). The runner supplies fresh Stripe
// facts; ownership is re-read at the start of every attempt.
//
// Adopt, for a customer CourseBuilder now owns, inside one transaction:
//   1. lock the reviewed grant map row: the Rails account-subscription id;
//   2. lock any existing handover rows and check their identity (R9);
//   3. lock that source's live imported grants, its organization's memberships
//      and every live grant on that organization;
//   4. plan (or hold, naming every reason, writing nothing);
//   5. write the merchant customer, merchant subscription and subscription row;
//   6. project CourseBuilder's grants for the roster by id (the same rows
//      `persist` writes; a test compares them row for row);
//   7. close exactly the imported grants it locked, by id;
//   8. clear the Rails member flag on exactly the roster's locked memberships, by
//      id. Production access (`access/evaluate.ts`) grants any member with that
//      flag through ANY live grant on the organization, so without this a member
//      CourseBuilder removes would keep access through a teammate's grant.
// A replay of an adopted team is a no-op. Release restores exactly what adoption
// recorded and reports the roster drift for Support.
//
// Locks (R10): every FOR UPDATE read here is an equality or IN lookup on an
// index, so under InnoDB's REPEATABLE READ it takes next-key locks and a
// concurrent insert for the same source or organization waits for the commit:
// - imported grants by (sourceType, sourceId): `egghead_Entitlement.source_idx`;
// - live grants on the organization: `egghead_Entitlement.orgId_idx`;
// - memberships by organization: `egghead_OrganizationMembership.organizationId_idx`;
// - everything else by primary key or `GrantSubscriptionMap`'s primary key.
// Production carries these keys (apps/builder-egghead/test/fixtures/live-schema.sql,
// the 2026-12-10 schema readback).

import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  entitlements,
  merchantCustomer,
  merchantProduct,
  merchantSubscription,
  organizationMemberships,
  subscription,
  users,
} from "../db/schema";
import {
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
  subscriptionGrantId,
} from "./access";
import { SubscriptionDataError } from "./alerts";
import { mapInOrder } from "./grants/in-order";
import { membershipFacts } from "./handover-membership";
import {
  HANDOVER_ID_LIST_LIMIT,
  IMPORTED_SUBSCRIPTION_SOURCE,
  planHandoverAdoption,
  planHandoverRelease,
  handoverRoster,
  railsUserIdOf,
  type HandoverHold,
  type HandoverPlan,
  type HandoverRecord,
  type ReleaseHold,
} from "./handover-adoption";
import {
  subscriptionBeneficiaries,
  subscriptionSnapshotSchema,
  subscriptionStateSchema,
  type SubscriptionSnapshot,
} from "./lifecycle";
import {
  retryLockConflicts,
  type Database,
  type ReconcileOwnership,
  type Transaction,
} from "./store";
import { handoverRecordSchema, MAX_TEAM_SEATS, TEAM_INVITE_KEY_FIELD } from "./team-contracts";
import { getHandoverDatabase } from "./database";
import { assertMembershipWritesAllowed, assertTeamWritesAllowed } from "./write-policy";

const id = z.string().min(1).max(191);
const stripeSubscriptionIdSchema = z.string().regex(/^sub_[A-Za-z0-9_]+$/);
const stripeCustomerIdSchema = z.string().regex(/^cus_[A-Za-z0-9_]+$/);
const adoptSchema = z.object({
  stripeSubscriptionId: stripeSubscriptionIdSchema,
  /** The CourseBuilder product the team row points at (the Pro membership). */
  productId: id,
  /** Rails' count of `account_member` users on the account, from the runner's facts. */
  railsHolders: z
    .number()
    .int()
    .min(0)
    .max(MAX_TEAM_SEATS * 2),
  /** Those holders' Rails user ids (PR 189 M1): adoption compares identities, not counts. */
  railsHolderIds: z
    .array(z.string().regex(/^[1-9]\d{0,18}$/))
    .max(MAX_TEAM_SEATS * 2)
    .readonly(),
  /**
   * Required, never defaulted: the runner states whether the customer has an
   * open, draft or pending invoice item or an open dispute (`billing_in_flight`).
   */
  billingInFlight: z.boolean(),
  /** Required, never defaulted: a Stripe subscription schedule is attached. */
  scheduleActive: z.boolean(),
});
const releaseSchema = z.object({
  stripeSubscriptionId: stripeSubscriptionIdSchema,
  /** Stripe's current period end, read fresh by the runner; never the stored one. */
  currentPeriodEnd: z.number().int().positive().nullable(),
});
const recordSchema = handoverRecordSchema;
const fieldsSchema = z.record(z.string(), z.unknown());
const mapRows = z.tuple([z.array(z.object({ sourceId: z.string() })), z.unknown()]);
/** A team holds at most 100 seats; four times that is far past any real roster. */
const READ_LIMIT = MAX_TEAM_SEATS * 4;

/**
 * Adoption locks what it reads (FOR UPDATE); the runner's preview reads the same
 * rows with no lock. Both build the same query, so the only difference in the
 * statement text is the trailing `for update`.
 */
type Lockable<T> = PromiseLike<T> & { for(strength: "update"): PromiseLike<T> };
function lockIf<T>(lock: boolean, query: Lockable<T>): PromiseLike<T> {
  return lock ? query.for("update") : query;
}

/** What one adoption wrote, counted inside its transaction. */
export type AdoptionCounts = {
  readonly grantsWritten: number;
  readonly grantsClosed: number;
  readonly membershipsCleared: number;
};
export type AdoptResult =
  | {
      readonly status: "adopted";
      readonly subscriptionId: string;
      /** What this adoption wrote (chunk 3 r1 item 18), not the preview's prediction. */
      readonly counts: AdoptionCounts;
      /** The record's own stamp, written in the adopting transaction (ms; S5 runner r4 B1). */
      readonly adoptedAt: number;
    }
  | {
      readonly status: "already-adopted";
      readonly subscriptionId: string;
      /** The stamp the adopting transaction wrote, never this retry's time (ms). */
      readonly adoptedAt: number;
    }
  | { readonly status: "held"; readonly holds: readonly HandoverHold[] }
  | { readonly status: "not-owner" | "not-mapped" };
/** What adoption would do now; ids and counts only. */
export type AdoptPreview =
  | {
      readonly status: "would-adopt";
      /** The reviewed map's Rails account-subscription id, for the runner's Rails read. */
      readonly railsSourceId: string;
      readonly organizationId: string;
      readonly seats: number;
      /** On the team here and not on Rails' list, and the other way round. */
      readonly addedHere: number;
      readonly takenOffHere: number;
      readonly grantsWritten: number;
      readonly grantsClosed: number;
      readonly membershipsCleared: number;
    }
  | { readonly status: "already-adopted"; readonly subscriptionId: string }
  | { readonly status: "held"; readonly holds: readonly HandoverHold[] }
  | { readonly status: "not-mapped" };
export type ReleaseResult =
  | {
      readonly status: "released";
      readonly subscriptionId: string;
      readonly addedInCourseBuilder: number;
      readonly removedInCourseBuilder: number;
    }
  | { readonly status: "held"; readonly holds: readonly ReleaseHold[] }
  | { readonly status: "already-released" | "not-adopted" | "not-owner" };

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const handoverRowIds = (stripeSubscriptionId: string, stripeCustomerId: string) => ({
  subscription: `handover_sub_${digest(stripeSubscriptionId)}`,
  merchantSubscription: `handover_ms_${digest(stripeSubscriptionId)}`,
  merchantCustomer: `handover_mc_${digest(stripeCustomerId)}`,
});

function collision(message: string): never {
  throw new SubscriptionDataError("handover-identity-collision", message);
}

function assertSnapshot(snapshot: SubscriptionSnapshot, stripeSubscriptionId: string) {
  if (snapshot.stripeSubscriptionId !== stripeSubscriptionId)
    throw new SubscriptionDataError("stripe-id-mismatch", "The snapshot is another subscription");
}

/**
 * The reviewed one-to-one map from Stripe subscription to Rails source, locked.
 *
 * Lock-order contract (R5 r1): this is the first lock adoption takes, by primary
 * key FOR UPDATE, before any marker write; adoption holds without a map row, and
 * the marker's sourceId is this row's. The access-delta apply guard
 * (`assertSourceNotAdopted` in access/rails-access-delta-store.ts) share-locks
 * the same row by primary key and then follows it to the handover row, so the
 * two serialize here. Do not move a marker write ahead of this lock. Handback
 * is not part of the contract: it starts at `existingRow`, and a released
 * marker only hands a team back to the import.
 */
async function mappedSource(transaction: Transaction, stripeSubscriptionId: string, lock = true) {
  const [rows] = mapRows.parse(
    await transaction.execute(
      lock
        ? sql`SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ${stripeSubscriptionId} FOR UPDATE`
        : sql`SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ${stripeSubscriptionId}`,
    ),
  );
  const sourceId = rows[0]?.sourceId;
  return rows.length === 1 && sourceId && /^[1-9]\d*$/.test(sourceId) ? sourceId : null;
}

/** The handover rows for a Stripe subscription, locked, with their bound identity. */
async function existingRow(transaction: Transaction, stripeSubscriptionId: string, lock = true) {
  const merchants = await lockIf(
    lock,
    transaction
      .select({
        id: merchantSubscription.id,
        merchantCustomerId: merchantSubscription.merchantCustomerId,
        merchantProductId: merchantSubscription.merchantProductId,
      })
      .from(merchantSubscription)
      .where(eq(merchantSubscription.identifier, stripeSubscriptionId))
      .limit(2),
  );
  if (merchants.length > 1) collision("Several merchant subscriptions share a Stripe id");
  const merchant = merchants[0];
  if (!merchant) return null;
  const rows = await lockIf(
    lock,
    transaction
      .select({
        id: subscription.id,
        productId: subscription.productId,
        organizationId: subscription.organizationId,
        fields: subscription.fields,
      })
      .from(subscription)
      .where(eq(subscription.merchantSubscriptionId, merchant.id))
      .limit(2),
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) collision("The merchant subscription has no single row");
  const fields = fieldsSchema.safeParse(row.fields ?? {});
  // A CourseBuilder-born row for this Stripe subscription is never adopted over.
  if (!fields.success || fields.data["handover"] === undefined)
    collision("The Stripe subscription already has a non-handover row");
  const record = recordSchema.safeParse(fields.data["handover"]);
  if (!record.success) collision("The handover record does not decode");
  const [customer] = merchant.merchantCustomerId
    ? await lockIf(
        lock,
        transaction
          .select({ identifier: merchantCustomer.identifier, userId: merchantCustomer.userId })
          .from(merchantCustomer)
          .where(eq(merchantCustomer.id, merchant.merchantCustomerId))
          .limit(1),
      )
    : [];
  return {
    merchant,
    subscriptionId: row.id,
    productId: row.productId,
    fields: fields.data,
    record: record.data,
    customerIdentifier: customer?.identifier ?? null,
  };
}

type Projection = {
  readonly plan: HandoverPlan;
  readonly subscriptionId: string;
  readonly productId: string;
  readonly stripeSubscriptionId: string;
  readonly now: number;
};

/** CourseBuilder's grants for the roster: the rows `persist` writes for the same state. */
function projectionRows(input: Projection) {
  const { plan, now } = input;
  const date = new Date(now);
  const expiresAt =
    plan.state.currentPeriodEnd === null ? null : new Date(plan.state.currentPeriodEnd * 1000);
  return subscriptionBeneficiaries(plan.state, now).map((userId) => ({
    id: subscriptionGrantId(input.stripeSubscriptionId, userId),
    entitlementType: EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
    userId,
    organizationId: plan.organizationId,
    organizationMembershipId: plan.membershipFor.get(userId) ?? null,
    sourceType: STRIPE_SUBSCRIPTION_SOURCE,
    sourceId: input.subscriptionId,
    metadata: {
      productId: input.productId,
      status: plan.state.status,
      stripeSubscriptionId: input.stripeSubscriptionId,
    },
    expiresAt,
    deletedAt: null,
    updatedAt: date,
  }));
}

/**
 * Lock every row the projection could write, before the clock is read (r2 N6).
 * Projection ids depend only on the user, so locking the ids of the whole roster
 * (`handoverRoster`) covers every row. Past the
 * writer's id limit the plan holds (`roster_too_large`); nothing is locked.
 */
function lockProjection(
  transaction: Transaction,
  stripeSubscriptionId: string,
  userIds: readonly string[],
  lock = true,
) {
  if (userIds.length === 0 || userIds.length > HANDOVER_ID_LIST_LIMIT) return Promise.resolve([]);
  return lockIf(
    lock,
    transaction
      .select({
        id: entitlements.id,
        userId: entitlements.userId,
        organizationId: entitlements.organizationId,
        entitlementType: entitlements.entitlementType,
        sourceType: entitlements.sourceType,
        sourceId: entitlements.sourceId,
      })
      .from(entitlements)
      .where(
        inArray(
          entitlements.id,
          userIds.map((userId) => subscriptionGrantId(stripeSubscriptionId, userId)),
        ),
      )
      .orderBy(entitlements.id),
  );
}

/** Write the projection by id: insert new rows, reopen this subscription's own closed rows. */
async function writeProjection(
  transaction: Transaction,
  rows: ReturnType<typeof projectionRows>,
  present: ReadonlySet<string>,
  date: Date,
) {
  // One row per statement, so the handover allowlist pins one exact shape.
  await mapInOrder(
    rows.filter((row) => !present.has(row.id)),
    (row) => transaction.insert(entitlements).values(row),
  );
  await mapInOrder(
    rows.filter((row) => present.has(row.id)),
    (row) =>
      transaction
        .update(entitlements)
        .set({
          organizationMembershipId: row.organizationMembershipId,
          metadata: row.metadata,
          expiresAt: row.expiresAt,
          deletedAt: null,
          updatedAt: date,
        })
        .where(eq(entitlements.id, row.id)),
  );
}

/** One id-keyed update, skipped when there is nothing to write (r2 N2: no empty IN list). */
async function whenAny(ids: readonly string[], write: (ids: string[]) => Promise<unknown>) {
  if (ids.length > 0) await write([...ids]);
}

type AdoptInput = z.infer<typeof adoptSchema>;

/**
 * Adoption's reads and plan, shared by `adoptHandedOver` (locked, inside its
 * write transaction) and `previewHandover` (unlocked, writing nothing). With
 * `lock` the statements are adoption's exactly; without it each drops only its
 * trailing `for update`. Returns why it stops, or everything adoption writes from.
 */
async function assessAdoption(
  transaction: Transaction,
  input: {
    parsed: AdoptInput;
    snapshot: SubscriptionSnapshot;
    customerId: string;
    clock: () => number;
    lock: boolean;
  },
) {
  const { parsed, snapshot, customerId, lock } = input;
  const ids = handoverRowIds(parsed.stripeSubscriptionId, customerId);
  const sourceId = await mappedSource(transaction, parsed.stripeSubscriptionId, lock);
  if (!sourceId) return { status: "not-mapped" } as const;
  const existing = await existingRow(transaction, parsed.stripeSubscriptionId, lock);
  if (existing && existing.record.sourceId !== sourceId)
    collision("The row was adopted from another Rails source");
  if (existing?.record.state === "adopted") {
    // r2 F-c: adopted for another customer is a collision, not a replay.
    if (existing.customerIdentifier !== customerId)
      collision("The adopted row belongs to another customer");
    return {
      status: "already-adopted",
      subscriptionId: existing.subscriptionId,
      adoptedAt: existing.record.adoptedAt,
    } as const;
  }

  const products = await transaction
    .select({
      id: merchantProduct.id,
      merchantAccountId: merchantProduct.merchantAccountId,
    })
    .from(merchantProduct)
    .where(and(eq(merchantProduct.productId, parsed.productId), eq(merchantProduct.status, 1)))
    .limit(2);
  const product = products[0];
  if (products.length !== 1 || !product)
    collision("The handover product has no single active merchant product");
  // R9: a re-adoption keeps its rows only for the same customer and product.
  if (
    existing &&
    (existing.customerIdentifier !== customerId ||
      existing.merchant.merchantProductId !== product.id ||
      existing.productId !== parsed.productId)
  )
    return { status: "held", holds: ["readoption_identity_changed"] } as const;

  const grants = await lockIf(
    lock,
    transaction
      .select({
        id: entitlements.id,
        entitlementType: entitlements.entitlementType,
        userId: entitlements.userId,
        organizationId: entitlements.organizationId,
        organizationMembershipId: entitlements.organizationMembershipId,
        createdAt: entitlements.createdAt,
        expiresAt: entitlements.expiresAt,
      })
      .from(entitlements)
      .where(
        and(
          eq(entitlements.sourceType, IMPORTED_SUBSCRIPTION_SOURCE),
          eq(entitlements.sourceId, sourceId),
          isNull(entitlements.deletedAt),
        ),
      )
      .orderBy(entitlements.id)
      .limit(READ_LIMIT),
  );
  const organizationId = grants[0]?.organizationId ?? null;
  const membershipRows = organizationId
    ? await lockIf(
        lock,
        transaction
          .select({
            id: organizationMemberships.id,
            userId: organizationMemberships.userId,
            fields: organizationMemberships.fields,
          })
          .from(organizationMemberships)
          .where(eq(organizationMemberships.organizationId, organizationId))
          .orderBy(organizationMemberships.id)
          .limit(READ_LIMIT),
      )
    : [];
  const memberships = membershipRows.map(membershipFacts);
  // The roster's Rails ids, and those of whoever an operator changed here, from each
  // person's own user row, locked with the memberships (PR 189 M1 r1). Past the id
  // limit the plan holds roster_too_large.
  const { people, changed } = handoverRoster(grants, memberships);
  const asked = [...new Set([...people, ...changed])];
  const rosterUsers =
    asked.length === 0 || asked.length > HANDOVER_ID_LIST_LIMIT
      ? []
      : await lockIf(
          lock,
          transaction
            .select({ id: users.id, legacyRailsUserId: users.legacyRailsUserId })
            .from(users)
            .where(inArray(users.id, asked))
            .orderBy(users.id),
        );
  const organizationGrants = organizationId
    ? await lockIf(
        lock,
        transaction
          .select({ id: entitlements.id })
          .from(entitlements)
          .where(
            and(eq(entitlements.organizationId, organizationId), isNull(entitlements.deletedAt)),
          )
          .orderBy(entitlements.id)
          .limit(READ_LIMIT),
      )
    : [];
  const [customer] = await lockIf(
    lock,
    transaction
      .select({ id: merchantCustomer.id, userId: merchantCustomer.userId })
      .from(merchantCustomer)
      .where(eq(merchantCustomer.identifier, customerId))
      .limit(1),
  );
  const projectionLocked = await lockProjection(
    transaction,
    parsed.stripeSubscriptionId,
    people,
    lock,
  );
  // r2 N6: every lock is held before the clock is read, so a lock wait
  // can't carry the paid-through and stale checks past their moment.
  const now = input.clock();
  const planned = planHandoverAdoption({
    grants,
    memberships,
    organizationGrantIds: organizationGrants.map((row) => row.id),
    truncated:
      grants.length >= READ_LIMIT ||
      membershipRows.length >= READ_LIMIT ||
      organizationGrants.length >= READ_LIMIT,
    snapshot,
    railsHolders: parsed.railsHolders,
    railsHolderIds: parsed.railsHolderIds,
    railsUserIds: new Map(
      rosterUsers.map((row) => [row.id, railsUserIdOf(row.legacyRailsUserId)] as const),
    ),
    billingInFlight: parsed.billingInFlight,
    scheduleActive: parsed.scheduleActive,
    now,
  });
  if (planned.status === "held") return planned;
  const { plan } = planned;
  if (customer && customer.userId !== plan.ownerId)
    return { status: "held", holds: ["customer_owner_conflict"] } as const;

  const subscriptionId = existing?.subscriptionId ?? ids.subscription;
  const rows = projectionRows({
    plan,
    subscriptionId,
    productId: parsed.productId,
    stripeSubscriptionId: parsed.stripeSubscriptionId,
    now,
  });
  if (rows.some((row) => !row.organizationMembershipId))
    collision("A roster member has no locked membership");
  // r3 B4: a re-adoption reopens only its own rows as it would write them:
  // this subscription's source and the same entitlement type. Never reopen
  // a row whose type changed while it was closed.
  const expectedType = new Map(rows.map((row) => [row.id, row.entitlementType]));
  if (
    existing &&
    projectionLocked.some(
      (row) =>
        row.sourceType !== STRIPE_SUBSCRIPTION_SOURCE ||
        row.sourceId !== subscriptionId ||
        (expectedType.has(row.id) && row.entitlementType !== expectedType.get(row.id)),
    )
  )
    return { status: "held", holds: ["readoption_identity_changed"] } as const;
  // A row with a projection id belongs to this subscription and user, or
  // it is someone else's data under a colliding id.
  const projected = new Map(rows.map((row) => [row.id, row.userId]));
  if (
    projectionLocked.some(
      (row) =>
        row.sourceType !== STRIPE_SUBSCRIPTION_SOURCE ||
        row.sourceId !== subscriptionId ||
        projected.get(row.id) !== row.userId,
    )
  )
    collision("A projection id names another grant");
  // r2 N3: a re-adoption reopens its own grants only in this organization.
  if (projectionLocked.some((row) => row.organizationId !== plan.organizationId))
    return { status: "held", holds: ["readoption_organization_changed"] } as const;
  return {
    status: "ready" as const,
    sourceId,
    existing,
    product,
    customer,
    plan,
    rows,
    projectionLocked,
    subscriptionId,
    now,
  };
}

export function createHandoverStore(database: Database, clock: () => number = Date.now) {
  return {
    async adoptHandedOver(
      input: z.input<typeof adoptSchema> & {
        snapshot: SubscriptionSnapshot;
        /** Re-read at the start of every attempt, so a marker flip is seen (R10). */
        readOwnership: () => Promise<ReconcileOwnership>;
      },
    ): Promise<AdoptResult> {
      assertMembershipWritesAllowed();
      assertTeamWritesAllowed();
      const parsed = adoptSchema.parse(input);
      const snapshot = subscriptionSnapshotSchema.parse(input.snapshot);

      return retryLockConflicts(async () => {
        assertSnapshot(snapshot, parsed.stripeSubscriptionId);
        const ownership = await input.readOwnership();
        if (ownership.owner !== "cb") return { status: "not-owner" } as const;
        const customerId = ownership.stripeCustomerId;
        if (
          !customerId ||
          (snapshot.stripeCustomerId != null && snapshot.stripeCustomerId !== customerId)
        )
          throw new SubscriptionDataError("customer-mismatch", "The snapshot is another customer");
        const ids = handoverRowIds(parsed.stripeSubscriptionId, customerId);

        return database.transaction(async (transaction): Promise<AdoptResult> => {
          const assessed = await assessAdoption(transaction, {
            parsed,
            snapshot,
            customerId,
            clock,
            lock: true,
          });
          if (assessed.status !== "ready") return assessed;
          const {
            sourceId,
            existing,
            product,
            customer,
            plan,
            rows,
            projectionLocked,
            subscriptionId,
            now,
          } = assessed;

          const record: HandoverRecord = {
            state: "adopted",
            source: IMPORTED_SUBSCRIPTION_SOURCE,
            sourceId,
            organizationId: plan.organizationId,
            adoptedAt: now,
            releasedAt: null,
            closedGrants: plan.closedGrants,
            clearedMemberships: plan.clearedMemberships,
          };
          const fields = {
            ...existing?.fields,
            ownerId: plan.ownerId,
            seats: plan.state.seats,
            membershipKind: plan.state.kind,
            membershipState: plan.state,
            handover: record,
          };
          const date = new Date(now);
          if (!customer)
            await transaction.insert(merchantCustomer).values({
              id: ids.merchantCustomer,
              userId: plan.ownerId,
              merchantAccountId: product.merchantAccountId,
              identifier: customerId,
              status: 1,
              createdAt: date,
            });
          if (existing)
            // A second adoption after a handback: the same rows, a fresh roster, and a new
            // invite key, because somebody may have left in Rails meanwhile.
            await transaction
              .update(subscription)
              .set({
                organizationId: plan.organizationId,
                status: plan.state.status,
                fields: { ...fields, [TEAM_INVITE_KEY_FIELD]: randomUUID() },
              })
              .where(eq(subscription.id, existing.subscriptionId));
          else {
            await transaction.insert(merchantSubscription).values({
              id: ids.merchantSubscription,
              identifier: parsed.stripeSubscriptionId,
              merchantAccountId: product.merchantAccountId,
              merchantCustomerId: customer?.id ?? ids.merchantCustomer,
              merchantProductId: product.id,
            });
            await transaction.insert(subscription).values({
              id: ids.subscription,
              merchantSubscriptionId: ids.merchantSubscription,
              organizationId: plan.organizationId,
              productId: parsed.productId,
              status: plan.state.status,
              fields,
            });
          }
          await writeProjection(
            transaction,
            rows,
            new Set(projectionLocked.map((row) => row.id)),
            date,
          );
          await whenAny(
            plan.closedGrants.map((grant) => grant.id),
            (closing) =>
              transaction
                .update(entitlements)
                .set({ deletedAt: date, updatedAt: date })
                .where(inArray(entitlements.id, closing)),
          );
          await whenAny(
            plan.clearedMemberships.map((membership) => membership.id),
            (clearing) =>
              transaction
                .update(organizationMemberships)
                .set({
                  fields: sql`JSON_SET(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('false' AS JSON))`,
                })
                .where(inArray(organizationMemberships.id, clearing)),
          );
          return {
            status: "adopted",
            subscriptionId,
            adoptedAt: record.adoptedAt,
            counts: {
              grantsWritten: rows.length,
              grantsClosed: plan.closedGrants.length,
              membershipsCleared: plan.clearedMemberships.length,
            },
          };
        });
      });
    },

    /**
     * The runner's preview (s5 runner scope §2 step 3, ruling 1): adoption's
     * reads and plan with no lock, no ownership check and no write, so a hold
     * stops the runner before any marker write. Rails still owns the customer
     * here; the runner passes the customer it read from Stripe. The handover
     * writer allows these reads as select-only statements.
     */
    async previewHandover(
      input: z.input<typeof adoptSchema> & {
        snapshot: SubscriptionSnapshot;
        stripeCustomerId: string;
      },
    ): Promise<AdoptPreview> {
      const parsed = adoptSchema.parse(input);
      const snapshot = subscriptionSnapshotSchema.parse(input.snapshot);
      assertSnapshot(snapshot, parsed.stripeSubscriptionId);
      const customerId = stripeCustomerIdSchema.parse(input.stripeCustomerId);
      if (snapshot.stripeCustomerId != null && snapshot.stripeCustomerId !== customerId)
        throw new SubscriptionDataError("customer-mismatch", "The snapshot is another customer");
      return database.transaction(async (transaction): Promise<AdoptPreview> => {
        const assessed = await assessAdoption(transaction, {
          parsed,
          snapshot,
          customerId,
          clock,
          lock: false,
        });
        if (assessed.status !== "ready") return assessed;
        return {
          status: "would-adopt",
          railsSourceId: assessed.sourceId,
          organizationId: assessed.plan.organizationId,
          seats: assessed.plan.state.seats,
          grantsWritten: assessed.rows.length,
          grantsClosed: assessed.plan.closedGrants.length,
          membershipsCleared: assessed.plan.clearedMemberships.length,
          addedHere: assessed.plan.addedHere,
          takenOffHere: assessed.plan.takenOffHere,
        };
      });
    },

    /** The inverse, for a handback to Rails. Rails must own the customer again. */
    async releaseHandedOver(
      input: z.input<typeof releaseSchema> & {
        /** Re-read at the start of every attempt (R10); bound to the released row (R8). */
        readOwnership: () => Promise<ReconcileOwnership>;
      },
    ): Promise<ReleaseResult> {
      assertMembershipWritesAllowed();
      assertTeamWritesAllowed();
      const parsed = releaseSchema.parse(input);
      return retryLockConflicts(async () => {
        const ownership = await input.readOwnership();
        if (ownership.owner !== "rails") return { status: "not-owner" } as const;
        return database.transaction(async (transaction): Promise<ReleaseResult> => {
          const existing = await existingRow(transaction, parsed.stripeSubscriptionId);
          if (!existing) return { status: "not-adopted" };
          // R8: the ownership read is about this subscription's customer.
          if (
            !ownership.stripeCustomerId ||
            existing.customerIdentifier !== ownership.stripeCustomerId
          )
            return { status: "not-owner" };
          if (existing.record.state === "released") return { status: "already-released" };
          const state = subscriptionStateSchema.safeParse(existing.fields["membershipState"]);
          if (!state.success) collision("The adopted row has no membership state");
          const { record } = existing;
          const grantIds = record.closedGrants.map((grant) => grant.id);
          const membershipIds = record.clearedMemberships.map((membership) => membership.id);
          const tooLarge =
            grantIds.length > HANDOVER_ID_LIST_LIMIT ||
            membershipIds.length > HANDOVER_ID_LIST_LIMIT;
          if (tooLarge) return { status: "held", holds: ["roster_too_large"] };
          const grants = grantIds.length
            ? await transaction
                .select({
                  id: entitlements.id,
                  userId: entitlements.userId,
                  sourceType: entitlements.sourceType,
                  sourceId: entitlements.sourceId,
                  organizationId: entitlements.organizationId,
                  deletedAt: entitlements.deletedAt,
                })
                .from(entitlements)
                .where(inArray(entitlements.id, grantIds))
                .orderBy(entitlements.id)
                .for("update")
            : [];
          const memberships = membershipIds.length
            ? await transaction
                .select({
                  id: organizationMemberships.id,
                  organizationId: organizationMemberships.organizationId,
                  userId: organizationMemberships.userId,
                  // r3 B5: SQL NULL, or a JSON object JSON_SET can add a key to.
                  fieldsType: sql<string | null>`JSON_TYPE(${organizationMemberships.fields})`,
                })
                .from(organizationMemberships)
                .where(inArray(organizationMemberships.id, membershipIds))
                .orderBy(organizationMemberships.id)
                .for("update")
            : [];
          // CourseBuilder's own grants for this subscription, locked; closed by id.
          const courseBuilderGrants = await transaction
            .select({ id: entitlements.id, organizationId: entitlements.organizationId })
            .from(entitlements)
            .where(
              and(
                eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
                eq(entitlements.sourceId, existing.subscriptionId),
                isNull(entitlements.deletedAt),
              ),
            )
            .orderBy(entitlements.id)
            .limit(READ_LIMIT)
            .for("update");
          // Every lock is held before the clock is read (r2 N6).
          const now = clock();
          const release = planHandoverRelease({
            record,
            state: state.data,
            grants,
            memberships,
            courseBuilderGrants,
            // r3 B3: at the read limit there may be more; a named hold, not a collision.
            truncated: courseBuilderGrants.length >= READ_LIMIT,
            currentPeriodEnd: parsed.currentPeriodEnd,
          });
          if (release.status === "held") return release;

          const date = new Date(now);
          await whenAny(release.closeGrantIds, (closing) =>
            transaction
              .update(entitlements)
              .set({ deletedAt: date, updatedAt: date })
              .where(inArray(entitlements.id, closing)),
          );
          await whenAny(release.reopenGrantIds, (reopening) =>
            transaction
              .update(entitlements)
              .set({ deletedAt: null, expiresAt: release.expiresAt, updatedAt: date })
              .where(inArray(entitlements.id, reopening)),
          );
          await whenAny(release.restoreMembershipIds, (restoring) =>
            transaction
              .update(organizationMemberships)
              .set({
                fields: sql`JSON_SET(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('true' AS JSON))`,
              })
              .where(inArray(organizationMemberships.id, restoring)),
          );
          await transaction
            .update(subscription)
            .set({
              fields: {
                ...existing.fields,
                handover: { ...record, state: "released", releasedAt: now },
              },
            })
            .where(eq(subscription.id, existing.subscriptionId));
          return {
            status: "released",
            subscriptionId: existing.subscriptionId,
            addedInCourseBuilder: release.addedInCourseBuilder,
            removedInCourseBuilder: release.removedInCourseBuilder,
          };
        });
      });
    },

    /** The account this writer connects as (`CURRENT_USER()`), for the runner's reader check. */
    async currentUser(): Promise<string> {
      return currentUserRow.parse(await database.execute(sql`SELECT CURRENT_USER() AS user`))[0][0]
        .user;
    },
  };
}

const currentUserRow = z.tuple([
  z.tuple([z.object({ user: z.string().min(1) }).passthrough()]),
  z.unknown(),
]);

/** The handover store on its own writer: the only way to reach that writer. */
export function getHandoverStore() {
  return createHandoverStore(getHandoverDatabase());
}
