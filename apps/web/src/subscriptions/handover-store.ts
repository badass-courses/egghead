// Team handover (team-seats S5): `adoptHandedOver` and its inverse
// `releaseHandedOver`. Each is ONE transaction, so access is never half-switched:
// either every write below lands, or none does and Rails' imported grants still
// stand. The only input from Stripe is a fresh snapshot the caller read; nothing
// here writes to Stripe (the customer marker is the runner's only Stripe write).
//
// Adopt, for a customer CourseBuilder now owns:
//   1. the reviewed grant map gives the Rails account-subscription id (the join);
//   2. lock that source's live imported grants and its organization's memberships;
//   3. plan (or hold, naming every reason, writing nothing);
//   4. write the merchant customer, merchant subscription and subscription row;
//   5. project CourseBuilder's own grants for the roster (`persist`);
//   6. close exactly the imported grants it read;
//   7. clear the imported `hasAccountMemberRole` flag on that organization's
//      memberships. Production access (`access/evaluate.ts`) grants any member
//      with that flag through ANY live grant on the organization, so without
//      this a member CourseBuilder removes would keep access through a
//      teammate's grant. CourseBuilder's own teams never set the flag.
// A replay of an adopted team is a no-op. Release undoes 5 to 7 for people still
// on CourseBuilder's roster and reports the roster drift for Support.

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
import { STRIPE_SUBSCRIPTION_SOURCE } from "./access";
import { SubscriptionDataError } from "./alerts";
import {
  IMPORTED_SUBSCRIPTION_SOURCE,
  planHandoverAdoption,
  planHandoverRelease,
  type HandoverHold,
  type HandoverRecord,
} from "./handover-adoption";
import { subscriptionSnapshotSchema, type SubscriptionSnapshot } from "./lifecycle";
import {
  decodeLocked,
  lockRow,
  persist,
  retryLockConflicts,
  type Database,
  type ReconcileOwnership,
  type Transaction,
} from "./store";
import { MAX_TEAM_SEATS } from "./team-contracts";
import { assertMembershipWritesAllowed, assertTeamWritesAllowed } from "./write-policy";

const id = z.string().min(1).max(191);
const adoptSchema = z.object({
  stripeSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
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
});
const recordSchema = z.object({
  state: z.enum(["adopted", "released"]),
  source: z.literal(IMPORTED_SUBSCRIPTION_SOURCE),
  sourceId: z.string().regex(/^[1-9]\d*$/),
  adoptedAt: z.number().int().nonnegative(),
  releasedAt: z.number().int().nonnegative().nullable(),
  closedGrantIds: z.array(id).max(MAX_TEAM_SEATS * 4),
  clearedMembershipIds: z.array(id).max(MAX_TEAM_SEATS * 4),
});
const mapRows = z.tuple([z.array(z.object({ sourceId: z.string() })), z.unknown()]);
const flags = z
  .object({
    hasAccountOwnerRole: z.boolean().optional(),
    hasAccountMemberRole: z.boolean().optional(),
  })
  .passthrough();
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

/** The reviewed one-to-one map from Stripe subscription to Rails source. */
async function mappedSource(database: Database, stripeSubscriptionId: string) {
  const [rows] = mapRows.parse(
    await database.execute(
      sql`SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ${stripeSubscriptionId}`,
    ),
  );
  const sourceId = rows[0]?.sourceId;
  return rows.length === 1 && sourceId && /^[1-9]\d*$/.test(sourceId) ? sourceId : null;
}

async function existingRow(transaction: Transaction, stripeSubscriptionId: string) {
  const merchants = await transaction
    .select({ id: merchantSubscription.id })
    .from(merchantSubscription)
    .where(eq(merchantSubscription.identifier, stripeSubscriptionId))
    .limit(2)
    .for("update");
  if (merchants.length > 1) collision("Several merchant subscriptions share a Stripe id");
  const merchant = merchants[0];
  if (!merchant) return null;
  const rows = await transaction
    .select({ id: subscription.id, fields: subscription.fields })
    .from(subscription)
    .where(eq(subscription.merchantSubscriptionId, merchant.id))
    .limit(2)
    .for("update");
  const row = rows[0];
  if (rows.length !== 1 || !row) collision("The merchant subscription has no single row");
  const fields = z.record(z.string(), z.unknown()).safeParse(row.fields ?? {});
  const record = fields.success ? recordSchema.safeParse(fields.data["handover"]) : null;
  // A CourseBuilder-born row for this Stripe subscription is never adopted over.
  if (!record?.success) collision("The Stripe subscription already has a non-handover row");
  return { merchantSubscriptionId: merchant.id, subscriptionId: row.id, record: record.data };
}

export function createHandoverStore(database: Database, clock: () => number = Date.now) {
  return {
    async adoptHandedOver(
      input: z.input<typeof adoptSchema> & {
        snapshot: SubscriptionSnapshot;
        ownership: ReconcileOwnership;
      },
    ): Promise<AdoptResult> {
      assertMembershipWritesAllowed();
      assertTeamWritesAllowed();
      const parsed = adoptSchema.parse(input);
      const snapshot = subscriptionSnapshotSchema.parse(input.snapshot);
      if (input.ownership.owner !== "cb") return { status: "not-owner" };
      if (snapshot.stripeSubscriptionId !== parsed.stripeSubscriptionId)
        throw new SubscriptionDataError(
          "stripe-id-mismatch",
          "The snapshot is another subscription",
        );
      const customerId = input.ownership.stripeCustomerId;
      if (
        !customerId ||
        (snapshot.stripeCustomerId != null && snapshot.stripeCustomerId !== customerId)
      )
        throw new SubscriptionDataError("customer-mismatch", "The snapshot is another customer");
      const sourceId = await mappedSource(database, parsed.stripeSubscriptionId);
      if (!sourceId) return { status: "not-mapped" };
      const ids = handoverRowIds(parsed.stripeSubscriptionId, customerId);

      return retryLockConflicts(() =>
        database.transaction(async (transaction): Promise<AdoptResult> => {
          const now = clock();
          const existing = await existingRow(transaction, parsed.stripeSubscriptionId);
          if (existing && existing.record.sourceId !== sourceId)
            collision("The row was adopted from another Rails source");
          if (existing?.record.state === "adopted")
            return { status: "already-adopted", subscriptionId: existing.subscriptionId };

          const grants = await transaction
            .select({
              id: entitlements.id,
              entitlementType: entitlements.entitlementType,
              userId: entitlements.userId,
              organizationId: entitlements.organizationId,
              organizationMembershipId: entitlements.organizationMembershipId,
              createdAt: entitlements.createdAt,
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
          const memberships = membershipRows.flatMap((row) => {
            const parsedFlags = flags.safeParse(row.fields ?? {});
            return row.userId && parsedFlags.success
              ? [
                  {
                    id: row.id,
                    userId: row.userId,
                    hasAccountOwnerRole: parsedFlags.data.hasAccountOwnerRole === true,
                    hasAccountMemberRole: parsedFlags.data.hasAccountMemberRole === true,
                  },
                ]
              : [];
          });
          const planned = planHandoverAdoption({
            grants,
            memberships,
            snapshot,
            railsHolders: parsed.railsHolders,
            billingInFlight: parsed.billingInFlight,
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

          const record: HandoverRecord = {
            state: "adopted",
            source: IMPORTED_SUBSCRIPTION_SOURCE,
            sourceId,
            adoptedAt: now,
            releasedAt: null,
            closedGrantIds: plan.closedGrantIds,
            clearedMembershipIds: plan.clearedMembershipIds,
          };
          const fields = {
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
          const customerRowId = customer?.id ?? ids.merchantCustomer;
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
              merchantCustomerId: customerRowId,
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
          const locked = await lockRow(transaction, subscriptionId);
          if (!locked) collision("The adopted row is missing after insert");
          const stored = await decodeLocked(transaction, locked);
          await persist(transaction, stored, plan.state, now);
          const date = new Date(now);
          await transaction
            .update(entitlements)
            .set({ deletedAt: date, updatedAt: date })
            .where(
              and(
                inArray(entitlements.id, [...plan.closedGrantIds]),
                isNull(entitlements.deletedAt),
              ),
            );
          if (plan.clearedMembershipIds.length)
            await transaction
              .update(organizationMemberships)
              .set({
                fields: sql`JSON_SET(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('false' AS JSON))`,
              })
              .where(inArray(organizationMemberships.id, [...plan.clearedMembershipIds]));
          return { status: "adopted", subscriptionId };
        }),
      );
    },

    /** The inverse, for a handback to Rails. Rails must own the customer again. */
    async releaseHandedOver(input: {
      stripeSubscriptionId: string;
      ownership: ReconcileOwnership;
    }): Promise<ReleaseResult> {
      assertMembershipWritesAllowed();
      assertTeamWritesAllowed();
      const stripeSubscriptionId = adoptSchema.shape.stripeSubscriptionId.parse(
        input.stripeSubscriptionId,
      );
      if (input.ownership.owner !== "rails") return { status: "not-owner" };
      return retryLockConflicts(() =>
        database.transaction(async (transaction): Promise<ReleaseResult> => {
          const now = clock();
          const existing = await existingRow(transaction, stripeSubscriptionId);
          if (!existing) return { status: "not-adopted" };
          if (existing.record.state === "released") return { status: "already-released" };
          const locked = await lockRow(transaction, existing.subscriptionId);
          if (!locked) collision("The adopted row is missing");
          const stored = await decodeLocked(transaction, locked);
          const closedGrants = existing.record.closedGrantIds.length
            ? await transaction
                .select({ id: entitlements.id, userId: entitlements.userId })
                .from(entitlements)
                .where(inArray(entitlements.id, [...existing.record.closedGrantIds]))
                .orderBy(entitlements.id)
                .limit(READ_LIMIT)
                .for("update")
            : [];
          const clearedRows = existing.record.clearedMembershipIds.length
            ? await transaction
                .select({ id: organizationMemberships.id, userId: organizationMemberships.userId })
                .from(organizationMemberships)
                .where(
                  inArray(organizationMemberships.id, [...existing.record.clearedMembershipIds]),
                )
                .orderBy(organizationMemberships.id)
                .limit(READ_LIMIT)
                .for("update")
            : [];
          const release = planHandoverRelease({
            record: existing.record,
            state: stored.state,
            closedGrants,
            clearedMemberships: clearedRows.flatMap((row) =>
              row.userId ? [{ id: row.id, userId: row.userId }] : [],
            ),
          });
          const date = new Date(now);
          await transaction
            .update(entitlements)
            .set({ deletedAt: date, updatedAt: date })
            .where(
              and(
                eq(entitlements.sourceId, existing.subscriptionId),
                eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
                isNull(entitlements.deletedAt),
              ),
            );
          if (release.reopenGrantIds.length)
            await transaction
              .update(entitlements)
              .set({
                deletedAt: null,
                updatedAt: date,
                ...(stored.state.currentPeriodEnd === null
                  ? {}
                  : { expiresAt: new Date(stored.state.currentPeriodEnd * 1000) }),
              })
              .where(inArray(entitlements.id, release.reopenGrantIds));
          if (release.restoreMembershipIds.length)
            await transaction
              .update(organizationMemberships)
              .set({
                fields: sql`JSON_SET(COALESCE(${organizationMemberships.fields}, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('true' AS JSON))`,
              })
              .where(inArray(organizationMemberships.id, release.restoreMembershipIds));
          await transaction
            .update(subscription)
            .set({
              fields: {
                ...stored.fields,
                handover: { ...existing.record, state: "released", releasedAt: now },
              },
            })
            .where(eq(subscription.id, existing.subscriptionId));
          return {
            status: "released",
            subscriptionId: existing.subscriptionId,
            addedInCourseBuilder: release.addedInCourseBuilder,
            removedInCourseBuilder: release.removedInCourseBuilder,
          };
        }),
      );
    },
  };
}
