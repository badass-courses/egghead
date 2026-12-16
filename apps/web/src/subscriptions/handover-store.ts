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

import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  entitlements,
  merchantCustomer,
  merchantProduct,
  merchantSubscription,
  organizationMemberships,
  subscription,
} from "../db/schema";
import {
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
  subscriptionGrantId,
} from "./access";
import { SubscriptionDataError } from "./alerts";
import { mapInOrder } from "./grants/in-order";
import {
  IMPORTED_SUBSCRIPTION_SOURCE,
  planHandoverAdoption,
  planHandoverRelease,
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
import { MAX_TEAM_SEATS } from "./team-contracts";
import { getHandoverDatabase } from "./database";
import { assertMembershipWritesAllowed, assertTeamWritesAllowed } from "./write-policy";

const id = z.string().min(1).max(191);
const stripeSubscriptionIdSchema = z.string().regex(/^sub_[A-Za-z0-9_]+$/);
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
const recordSchema = z.object({
  state: z.enum(["adopted", "released"]),
  source: z.literal(IMPORTED_SUBSCRIPTION_SOURCE),
  sourceId: z.string().regex(/^[1-9]\d*$/),
  organizationId: id,
  adoptedAt: z.number().int().nonnegative(),
  releasedAt: z.number().int().nonnegative().nullable(),
  closedGrantIds: z.array(id).max(MAX_TEAM_SEATS * 4),
  clearedMembershipIds: z.array(id).max(MAX_TEAM_SEATS * 4),
});
const fieldsSchema = z.record(z.string(), z.unknown());
const mapRows = z.tuple([z.array(z.object({ sourceId: z.string() })), z.unknown()]);
const roles = z
  .object({
    hasAccountOwnerRole: z.boolean().optional(),
    hasAccountMemberRole: z.boolean().optional(),
  })
  .passthrough();
/** A team holds at most 100 seats; four times that is far past any real roster. */
const READ_LIMIT = MAX_TEAM_SEATS * 4;

export type AdoptResult =
  | { readonly status: "adopted" | "already-adopted"; readonly subscriptionId: string }
  | { readonly status: "held"; readonly holds: readonly HandoverHold[] }
  | { readonly status: "not-owner" | "not-mapped" };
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

/** The reviewed one-to-one map from Stripe subscription to Rails source, locked. */
async function mappedSource(transaction: Transaction, stripeSubscriptionId: string) {
  const [rows] = mapRows.parse(
    await transaction.execute(
      sql`SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ${stripeSubscriptionId} FOR UPDATE`,
    ),
  );
  const sourceId = rows[0]?.sourceId;
  return rows.length === 1 && sourceId && /^[1-9]\d*$/.test(sourceId) ? sourceId : null;
}

/** The handover rows for a Stripe subscription, locked, with their bound identity. */
async function existingRow(transaction: Transaction, stripeSubscriptionId: string) {
  const merchants = await transaction
    .select({
      id: merchantSubscription.id,
      merchantCustomerId: merchantSubscription.merchantCustomerId,
      merchantProductId: merchantSubscription.merchantProductId,
    })
    .from(merchantSubscription)
    .where(eq(merchantSubscription.identifier, stripeSubscriptionId))
    .limit(2)
    .for("update");
  if (merchants.length > 1) collision("Several merchant subscriptions share a Stripe id");
  const merchant = merchants[0];
  if (!merchant) return null;
  const rows = await transaction
    .select({
      id: subscription.id,
      productId: subscription.productId,
      organizationId: subscription.organizationId,
      fields: subscription.fields,
    })
    .from(subscription)
    .where(eq(subscription.merchantSubscriptionId, merchant.id))
    .limit(2)
    .for("update");
  const row = rows[0];
  if (rows.length !== 1 || !row) collision("The merchant subscription has no single row");
  const fields = fieldsSchema.safeParse(row.fields ?? {});
  const record = fields.success ? recordSchema.safeParse(fields.data["handover"]) : null;
  // A CourseBuilder-born row for this Stripe subscription is never adopted over.
  if (!fields.success || !record?.success)
    collision("The Stripe subscription already has a non-handover row");
  const [customer] = merchant.merchantCustomerId
    ? await transaction
        .select({ identifier: merchantCustomer.identifier, userId: merchantCustomer.userId })
        .from(merchantCustomer)
        .where(eq(merchantCustomer.id, merchant.merchantCustomerId))
        .limit(1)
        .for("update")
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
  readonly transaction: Transaction;
  readonly plan: HandoverPlan;
  readonly subscriptionId: string;
  readonly productId: string;
  readonly stripeSubscriptionId: string;
  readonly now: number;
};

/**
 * CourseBuilder's grants for the roster, written by id: the rows `persist`
 * writes for the same state (ids, membership binding, metadata, expiry), locked
 * first so a re-adoption reopens its own closed rows and touches nothing else.
 */
async function projectGrants(input: Projection) {
  const { transaction, plan, now } = input;
  const date = new Date(now);
  const expiresAt =
    plan.state.currentPeriodEnd === null ? null : new Date(plan.state.currentPeriodEnd * 1000);
  const rows = subscriptionBeneficiaries(plan.state, now).map((userId) => ({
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
  if (rows.some((row) => !row.organizationMembershipId))
    collision("A roster member has no locked membership");
  const existing = rows.length
    ? await transaction
        .select({
          id: entitlements.id,
          userId: entitlements.userId,
          sourceType: entitlements.sourceType,
          sourceId: entitlements.sourceId,
        })
        .from(entitlements)
        .where(
          inArray(
            entitlements.id,
            rows.map((row) => row.id),
          ),
        )
        .orderBy(entitlements.id)
        .for("update")
    : [];
  // A row with a projection id belongs to this subscription and user, or it is
  // someone else's data under a colliding id.
  if (
    existing.some(
      (row) =>
        row.sourceType !== STRIPE_SUBSCRIPTION_SOURCE ||
        row.sourceId !== input.subscriptionId ||
        !rows.some((projected) => projected.id === row.id && projected.userId === row.userId),
    )
  )
    collision("A projection id names another grant");
  const present = new Set(existing.map((row) => row.id));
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
          const now = clock();
          const sourceId = await mappedSource(transaction, parsed.stripeSubscriptionId);
          if (!sourceId) return { status: "not-mapped" };
          const existing = await existingRow(transaction, parsed.stripeSubscriptionId);
          if (existing && existing.record.sourceId !== sourceId)
            collision("The row was adopted from another Rails source");
          if (existing?.record.state === "adopted")
            return { status: "already-adopted", subscriptionId: existing.subscriptionId };

          const products = await transaction
            .select({
              id: merchantProduct.id,
              merchantAccountId: merchantProduct.merchantAccountId,
            })
            .from(merchantProduct)
            .where(
              and(eq(merchantProduct.productId, parsed.productId), eq(merchantProduct.status, 1)),
            )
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
            return { status: "held", holds: ["readoption_identity_changed"] };

          const grants = await transaction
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
            .limit(READ_LIMIT)
            .for("update");
          const organizationId = grants[0]?.organizationId ?? null;
          const membershipRows = organizationId
            ? await transaction
                .select({
                  id: organizationMemberships.id,
                  userId: organizationMemberships.userId,
                  fields: organizationMemberships.fields,
                })
                .from(organizationMemberships)
                .where(eq(organizationMemberships.organizationId, organizationId))
                .orderBy(organizationMemberships.id)
                .limit(READ_LIMIT)
                .for("update")
            : [];
          const organizationGrants = organizationId
            ? await transaction
                .select({ id: entitlements.id })
                .from(entitlements)
                .where(
                  and(
                    eq(entitlements.organizationId, organizationId),
                    isNull(entitlements.deletedAt),
                  ),
                )
                .orderBy(entitlements.id)
                .limit(READ_LIMIT)
                .for("update")
            : [];
          const planned = planHandoverAdoption({
            grants,
            memberships: membershipRows.map((row) => {
              const parsedRoles = roles.safeParse(row.fields ?? {});
              return {
                id: row.id,
                userId: row.userId || null,
                roles: parsedRoles.success
                  ? {
                      owner: parsedRoles.data.hasAccountOwnerRole === true,
                      member: parsedRoles.data.hasAccountMemberRole === true,
                    }
                  : null,
              };
            }),
            organizationGrantIds: organizationGrants.map((row) => row.id),
            truncated:
              grants.length >= READ_LIMIT ||
              membershipRows.length >= READ_LIMIT ||
              organizationGrants.length >= READ_LIMIT,
            snapshot,
            railsHolders: parsed.railsHolders,
            billingInFlight: parsed.billingInFlight,
            scheduleActive: parsed.scheduleActive,
            now,
          });
          if (planned.status === "held") return planned;
          const { plan } = planned;

          const [customer] = await transaction
            .select({ id: merchantCustomer.id, userId: merchantCustomer.userId })
            .from(merchantCustomer)
            .where(eq(merchantCustomer.identifier, customerId))
            .limit(1)
            .for("update");
          if (customer && customer.userId !== plan.ownerId)
            return { status: "held", holds: ["customer_owner_conflict"] };

          const record: HandoverRecord = {
            state: "adopted",
            source: IMPORTED_SUBSCRIPTION_SOURCE,
            sourceId,
            organizationId: plan.organizationId,
            adoptedAt: now,
            releasedAt: null,
            closedGrantIds: plan.closedGrantIds,
            clearedMembershipIds: plan.clearedMembershipIds,
          };
          const fields = {
            ...existing?.fields,
            ownerId: plan.ownerId,
            seats: plan.state.seats,
            membershipKind: plan.state.kind,
            membershipState: plan.state,
            handover: record,
          };
          if (!customer)
            await transaction.insert(merchantCustomer).values({
              id: ids.merchantCustomer,
              userId: plan.ownerId,
              merchantAccountId: product.merchantAccountId,
              identifier: customerId,
              status: 1,
              createdAt: new Date(now),
            });
          if (existing)
            // A second adoption after a handback: the same rows, a fresh roster.
            await transaction
              .update(subscription)
              .set({ organizationId: plan.organizationId, status: plan.state.status, fields })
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
          const subscriptionId = existing?.subscriptionId ?? ids.subscription;
          await projectGrants({
            transaction,
            plan,
            subscriptionId,
            productId: parsed.productId,
            stripeSubscriptionId: parsed.stripeSubscriptionId,
            now,
          });
          const date = new Date(now);
          await transaction
            .update(entitlements)
            .set({ deletedAt: date, updatedAt: date })
            .where(inArray(entitlements.id, [...plan.closedGrantIds]));
          await transaction
            .update(organizationMemberships)
            .set({
              fields: sql`JSON_SET(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('false' AS JSON))`,
            })
            .where(inArray(organizationMemberships.id, [...plan.clearedMembershipIds]));
          return { status: "adopted", subscriptionId };
        });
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
          const now = clock();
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
          const grants = await transaction
            .select({
              id: entitlements.id,
              userId: entitlements.userId,
              sourceType: entitlements.sourceType,
              sourceId: entitlements.sourceId,
              organizationId: entitlements.organizationId,
              deletedAt: entitlements.deletedAt,
            })
            .from(entitlements)
            .where(inArray(entitlements.id, [...record.closedGrantIds]))
            .orderBy(entitlements.id)
            .for("update");
          const memberships = await transaction
            .select({
              id: organizationMemberships.id,
              organizationId: organizationMemberships.organizationId,
            })
            .from(organizationMemberships)
            .where(inArray(organizationMemberships.id, [...record.clearedMembershipIds]))
            .orderBy(organizationMemberships.id)
            .for("update");
          const release = planHandoverRelease({
            record,
            state: state.data,
            grants,
            memberships,
            currentPeriodEnd: parsed.currentPeriodEnd,
          });
          if (release.status === "held") return release;

          // CourseBuilder's own grants for this subscription: locked, then closed by id.
          const live = await transaction
            .select({ id: entitlements.id })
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
          if (live.length >= READ_LIMIT) collision("Too many live grants to release");
          const date = new Date(now);
          if (live.length)
            await transaction
              .update(entitlements)
              .set({ deletedAt: date, updatedAt: date })
              .where(
                inArray(
                  entitlements.id,
                  live.map((row) => row.id),
                ),
              );
          await transaction
            .update(entitlements)
            .set({ deletedAt: null, expiresAt: release.expiresAt, updatedAt: date })
            .where(inArray(entitlements.id, [...release.reopenGrantIds]));
          await transaction
            .update(organizationMemberships)
            .set({
              fields: sql`JSON_SET(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('true' AS JSON))`,
            })
            .where(inArray(organizationMemberships.id, [...release.restoreMembershipIds]));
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
  };
}

/** The handover store on its own writer: the only way to reach that writer. */
export function getHandoverStore() {
  return createHandoverStore(getHandoverDatabase());
}
