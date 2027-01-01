import { seatHistory } from "../db/team-seat-history";
import { graceTeam, lastLessons } from "./team-history";
import { gracePhase, isGracePhase, retainedByActivity, trackGrace } from "./team-grace";
import { rosterVersion } from "./roster-version";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";

import { getMembershipDatabase } from "./database";
import { assertMembershipWritesAllowed, assertTeamWritesAllowed } from "./write-policy";
import {
  entitlements,
  users,
  merchantCustomer,
  merchantSubscription,
  organizationMemberships,
  subscription,
} from "../db/schema";
import {
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
  stripeSubscriptionGrantsAccess,
  subscriptionGrantId,
} from "./access";
import {
  reportSubscriptionAlert,
  reportSubscriptionReceipt,
  reportSubscriptionSkip,
  safeErrorSummary,
  SubscriptionDataError,
} from "./alerts";
import { adoptLegacySubscriptionState, LEGACY_GRANT_READ_LIMIT } from "./legacy-adoption";
import {
  assignSubscriptionSeat,
  capacityChange,
  prepareSubscriptionReduction,
  reconcileBilling,
  removeSubscriptionSeat,
  subscriptionBeneficiaries,
  subscriptionInviteState,
  subscriptionNeedsCapacityReview,
  subscriptionSnapshotSchema,
  subscriptionStateSchema,
  type SubscriptionSnapshot,
  type SubscriptionState,
} from "./lifecycle";
import type { Owner } from "@egghead/core/owner-timeline";
import { courseBuilderOwnsSubscription, type CommandOwnership } from "./ownership-seam";
import {
  handoverState,
  MAX_TEAM_SEATS,
  subscriptionCheckoutQuantitySchema,
} from "./team-contracts";

export type Database = ReturnType<typeof getMembershipDatabase>;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
const activationReceipt = z.object({
  version: z.literal(1),
  quote: z.object({ quantity: z.int().min(2).max(MAX_TEAM_SEATS) }),
  paidThrough: z.int().positive(),
});
const fieldsSchema = z.record(z.string(), z.unknown());
const idSchema = z.string().min(1).max(191);
const commandSchema = z.object({ subscriptionId: idSchema, ownerId: idSchema, userId: idSchema });
const reductionSchema = z.object({
  subscriptionId: idSchema,
  ownerId: idSchema,
  seats: subscriptionCheckoutQuantitySchema,
  version: z.string().optional(),
  retainedUserIds: z.array(idSchema).max(MAX_TEAM_SEATS),
});

/** Undo everything an invite claim wrote under the lock (team seats slice 4). */
class InviteClaimRollback extends Error {
  constructor(readonly status: "full" | "not-found" | "refused") {
    super("Invite claim rolled back");
    this.name = "InviteClaimRollback";
  }
}

/** The routed ownership of the Stripe event being reconciled (see ownership-seam.ts). */
export type ReconcileOwnership = { owner: Owner; stripeCustomerId: string | null };

/**
 * The membership row the lifecycle creates when a beneficiary has none in the
 * subscription's organization. One per user per organization, shared by every
 * subscription there; an existing row (personal, checkout, legacy) is reused.
 */
export function lifecycleMembershipId(organizationId: string, userId: string) {
  const digest = createHash("sha256").update(`${organizationId}:${userId}`).digest("hex");
  return `subscription-member:${digest}`;
}

/** MySQL errors after which InnoDB has rolled the statement or transaction back. */
const LOCK_CONFLICT_ERRNOS = new Set([1205, 1213]);
export const LOCK_CONFLICT_ATTEMPTS = 3;

function errno(error: unknown): number | null {
  for (let current = error, depth = 0; depth < 4; depth++) {
    if (typeof current !== "object" || current === null) return null;
    const value = Reflect.get(current, "errno");
    if (typeof value === "number") return value;
    current = Reflect.get(current, "cause");
  }
  return null;
}

/** A lock-wait timeout (1205) or deadlock (1213): the whole transaction can run again. */
export function isLockConflict(error: unknown) {
  const code = errno(error);
  return code !== null && LOCK_CONFLICT_ERRNOS.has(code);
}

const jitteredBackoff = (attempt: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, Math.round((20 + Math.random() * 40) * 2 ** (attempt - 1)));
  });

/**
 * Run a whole transaction again when MySQL rolls it back for a lock conflict, up to
 * three attempts with jittered backoff. Each attempt starts from a fresh lock, so a
 * retry re-reads every row; nothing from the failed attempt survives.
 */
export async function retryLockConflicts<T>(
  work: () => Promise<T>,
  wait: (attempt: number) => Promise<void> = jitteredBackoff,
  attempt = 1,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (attempt >= LOCK_CONFLICT_ATTEMPTS || !isLockConflict(error)) throw error;
    await wait(attempt);
    return retryLockConflicts(work, wait, attempt + 1);
  }
}

function dataError(code: SubscriptionDataError["code"], message: string): never {
  throw new SubscriptionDataError(code, message);
}

/**
 * A row CourseBuilder must not act on for a handover (S5 r2 F-a, r3 B1): handed
 * back to Rails, or carrying a `handover` key that does not decode. The second
 * is never expected, so it alerts (value-free) as well as refusing.
 */
function refusedForHandover(fields: unknown, subscriptionId: string) {
  const state = handoverState(fields);
  if (state === "malformed")
    reportSubscriptionAlert("handover-record-malformed", { subscriptionId });
  return state === "released" || state === "malformed";
}

/** The subscription's Stripe identity, read without a transaction or lock. */
async function readIdentity(database: Database, subscriptionId: string) {
  const [identity] = await database
    .select({
      stripeSubscriptionId: merchantSubscription.identifier,
      stripeCustomerId: merchantCustomer.identifier,
      fields: subscription.fields,
    })
    .from(subscription)
    .innerJoin(
      merchantSubscription,
      eq(merchantSubscription.id, subscription.merchantSubscriptionId),
    )
    .leftJoin(
      merchantCustomer,
      eq(merchantCustomer.id, sql`CAST(${merchantSubscription.merchantCustomerId} AS BINARY)`),
    )
    .where(eq(subscription.id, subscriptionId))
    .limit(1);
  return identity?.stripeSubscriptionId
    ? {
        stripeSubscriptionId: identity.stripeSubscriptionId,
        stripeCustomerId: identity.stripeCustomerId ?? null,
        fields: identity.fields,
      }
    : null;
}

/** Lock the subscription row and read its Stripe identity. No decoding yet. */
export async function lockRow(transaction: Transaction, subscriptionId: string) {
  const [row] = await transaction
    .select()
    .from(subscription)
    .where(eq(subscription.id, subscriptionId))
    .for("update");
  if (!row) return null;
  const [merchant] = await transaction
    .select({
      identifier: merchantSubscription.identifier,
      ownerId: merchantCustomer.userId,
      customerIdentifier: merchantCustomer.identifier,
    })
    .from(merchantSubscription)
    .leftJoin(
      merchantCustomer,
      eq(merchantCustomer.id, sql`CAST(${merchantSubscription.merchantCustomerId} AS BINARY)`),
    )
    .where(eq(merchantSubscription.id, row.merchantSubscriptionId))
    .limit(1);
  return { row, merchant: merchant ?? null };
}

type LockedRow = NonNullable<Awaited<ReturnType<typeof lockRow>>>;

/** Decode the locked row. Data no retry can fix throws SubscriptionDataError. */
export async function decodeLocked(
  transaction: Transaction,
  locked: LockedRow,
  initialSnapshot?: SubscriptionSnapshot,
) {
  const { row, merchant } = locked;
  if (!row.organizationId || !merchant?.identifier)
    dataError(
      "incomplete-subscription-row",
      "The subscription row has no organization or Stripe subscription",
    );
  const parsedFields = fieldsSchema.safeParse(row.fields ?? {});
  if (!parsedFields.success)
    dataError("invalid-subscription-state", "Subscription fields are not an object");
  const fields = parsedFields.data;
  const base = {
    row: { ...row, organizationId: row.organizationId },
    fields,
    stripeSubscriptionId: merchant.identifier,
  };
  if (fields["membershipState"] !== undefined) {
    const state = subscriptionStateSchema.safeParse(fields["membershipState"]);
    if (!state.success)
      dataError("invalid-subscription-state", "Stored membership state does not decode");
    return { ...base, state: state.data };
  }
  const grants = await transaction
    .select({
      userId: entitlements.userId,
      createdAt: entitlements.createdAt,
      deletedAt: entitlements.deletedAt,
      expiresAt: entitlements.expiresAt,
      metadata: entitlements.metadata,
    })
    .from(entitlements)
    .where(
      and(
        eq(entitlements.sourceId, row.id),
        eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
      ),
    )
    .limit(LEGACY_GRANT_READ_LIMIT);
  const state = adoptLegacySubscriptionState({
    fields,
    merchantOwnerId: merchant.ownerId ?? null,
    rowStatus: row.status,
    rowCreatedAt: row.createdAt,
    grants,
    initialSnapshot,
  });
  return { ...base, state };
}

export type StoredSubscription = Awaited<ReturnType<typeof decodeLocked>>;
type CapacityChange = ReturnType<typeof capacityChange>;

/**
 * Tell the desk once when a team goes over its paid seats, and once when it is
 * back within them, so a later cut alerts again. Called after commit only: a
 * rolled-back lock retry announces nothing. Value-free: the local id only.
 */
function announceCapacity(subscriptionId: string, change: CapacityChange) {
  if (change === "entered") reportSubscriptionAlert("team-over-capacity", { subscriptionId });
  else if (change === "cleared")
    reportSubscriptionReceipt("team-over-capacity-cleared", { subscriptionId });
}

export async function persist(
  transaction: Transaction,
  stored: StoredSubscription,
  state: SubscriptionState,
  now: number,
  automatic = false,
): Promise<CapacityChange> {
  const tracked = state.kind === "team" && graceTeam(stored.fields);
  if (tracked) state = trackGrace(state, now);
  const date = new Date(now);
  // One boundary field for Rails projection and Stripe lifecycle, including
  // suspended/canceled rows. deletedAt denies access when there are no beneficiaries.
  const expiresAt =
    state.currentPeriodEnd === null ? null : new Date(state.currentPeriodEnd * 1000);
  const subscriptionId = stored.row.id;
  const organizationId = stored.row.organizationId;
  const beneficiaryIds = subscriptionBeneficiaries(state, now);
  const retainedUserIds = new Set(state.assignments.map((assignment) => assignment.userId));
  const departedUserIds = stored.state.assignments
    .map((assignment) => assignment.userId)
    .filter((userId) => !retainedUserIds.has(userId) && userId !== state.ownerId);

  if (tracked && departedUserIds.length) {
    await transaction.insert(seatHistory).values(
      stored.state.assignments
        .filter((m) => departedUserIds.includes(m.userId))
        .map((member): typeof seatHistory.$inferInsert => ({
          subscriptionId,
          userId: member.userId,
          joinedAt: member.assignedAt,
          removedAt: now,
          removedBy: automatic ? null : state.ownerId,
          reason: automatic
            ? "expired"
            : subscriptionNeedsCapacityReview(stored.state)
              ? "reduction"
              : "owner",
        })),
    );
  }

  // One membership per user per organization. Lock the rows for everyone this
  // write touches, so a concurrent writer for another subscription in the same
  // organization waits instead of deleting a row this one is about to reuse.
  const touched = [...beneficiaryIds, ...departedUserIds];
  const memberships = touched.length
    ? await transaction
        .select({ id: organizationMemberships.id, userId: organizationMemberships.userId })
        .from(organizationMemberships)
        .where(
          and(
            eq(organizationMemberships.organizationId, organizationId),
            inArray(organizationMemberships.userId, touched),
          ),
        )
        .orderBy(asc(organizationMemberships.createdAt), asc(organizationMemberships.id))
        .limit(MAX_TEAM_SEATS * 4)
        .for("update")
    : [];
  const membershipFor = new Map<string, string>();
  for (const membership of memberships)
    if (!membershipFor.has(membership.userId)) membershipFor.set(membership.userId, membership.id);
  const beneficiaries = beneficiaryIds.map((userId) => ({
    userId,
    membershipId: membershipFor.get(userId) ?? lifecycleMembershipId(organizationId, userId),
  }));
  const missingMemberships = beneficiaries
    .filter((beneficiary) => !membershipFor.has(beneficiary.userId))
    .map((beneficiary) => ({
      id: beneficiary.membershipId,
      userId: beneficiary.userId,
      invitedById: state.ownerId,
      organizationId,
    }));
  if (missingMemberships.length)
    await transaction
      .insert(organizationMemberships)
      .values(missingMemberships)
      .onDuplicateKeyUpdate({ set: { userId: sql`VALUES(${organizationMemberships.userId})` } });

  // A member who leaves the roster loses the membership row the lifecycle created
  // for them, unless another live grant in this organization still uses it. Rows
  // the lifecycle did not create (personal, checkout, legacy) are never removed;
  // they confer no access without a grant (see getCurrentSubscriptionForUser).
  const departedMembershipIds = departedUserIds
    .map((userId) => lifecycleMembershipId(organizationId, userId))
    .filter((id) => memberships.some((membership) => membership.id === id));
  if (departedMembershipIds.length) {
    // A locking read: a plain read would see the snapshot taken before the lock wait.
    const stillUsed = await transaction
      .select({ membershipId: entitlements.organizationMembershipId })
      .from(entitlements)
      .where(
        and(
          inArray(entitlements.userId, departedUserIds),
          eq(entitlements.organizationId, organizationId),
          inArray(entitlements.organizationMembershipId, departedMembershipIds),
          isNull(entitlements.deletedAt),
          or(
            ne(entitlements.sourceId, subscriptionId),
            ne(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
          ),
        ),
      )
      .limit(MAX_TEAM_SEATS * 4)
      .for("share");
    const used = new Set(stillUsed.map((grant) => grant.membershipId));
    const removable = departedMembershipIds.filter((id) => !used.has(id));
    if (removable.length)
      await transaction
        .delete(organizationMemberships)
        .where(inArray(organizationMemberships.id, removable));
  }

  // Grants are a rebuildable projection. Both former ID schemes are retired atomically.
  await transaction
    .update(entitlements)
    .set({ deletedAt: date, expiresAt, updatedAt: date })
    .where(
      and(
        eq(entitlements.sourceId, subscriptionId),
        eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
        isNull(entitlements.deletedAt),
      ),
    );
  const grantRows = beneficiaries.map(({ userId, membershipId }) => ({
    id: subscriptionGrantId(stored.stripeSubscriptionId, userId),
    entitlementType: EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
    userId,
    organizationId: stored.row.organizationId,
    organizationMembershipId: membershipId,
    sourceType: STRIPE_SUBSCRIPTION_SOURCE,
    sourceId: subscriptionId,
    metadata: {
      productId: stored.row.productId,
      status: state.status,
      stripeSubscriptionId: stored.stripeSubscriptionId,
    },
    expiresAt,
    deletedAt: null,
    updatedAt: date,
  }));
  if (grantRows.length)
    await transaction
      .insert(entitlements)
      .values(grantRows)
      .onDuplicateKeyUpdate({
        set: {
          userId: sql`VALUES(${entitlements.userId})`,
          organizationId: sql`VALUES(${entitlements.organizationId})`,
          entitlementType: EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
          sourceType: STRIPE_SUBSCRIPTION_SOURCE,
          sourceId: subscriptionId,
          organizationMembershipId: sql`VALUES(${entitlements.organizationMembershipId})`,
          metadata: sql`VALUES(${entitlements.metadata})`,
          expiresAt: sql`VALUES(${entitlements.expiresAt})`,
          deletedAt: null,
          updatedAt: date,
        },
      });
  await transaction
    .update(subscription)
    .set({
      status: state.status,
      fields: {
        ...stored.fields,
        ownerId: state.ownerId,
        seats: state.seats,
        membershipKind: state.kind,
        membershipState: state,
      },
    })
    .where(eq(subscription.id, subscriptionId));
  return capacityChange(stored.state, state);
}

export function createSubscriptionStore(
  database: Database,
  clock: () => number = Date.now,
  commandOwnership: CommandOwnership = courseBuilderOwnsSubscription,
) {
  /**
   * Commands without a Stripe event read the subscription's Stripe identity, ask
   * the ownership seam (a live Stripe marker read, outside any lock), then lock the
   * row and confirm the identity did not change in between. A non-owned
   * subscription reads as not-found, which every /team action treats as unavailable.
   */
  async function owned(subscriptionId: string) {
    const identity = await readIdentity(database, subscriptionId);
    // r3 F3: a handed-back row is refused before the Stripe marker read, so
    // `owns` (invites) refuses it too; commands re-check under the row lock.
    if (!identity || refusedForHandover(identity.fields, subscriptionId)) return null;
    try {
      const { stripeSubscriptionId, stripeCustomerId } = identity;
      return (await commandOwnership({ stripeSubscriptionId, stripeCustomerId, now: clock() }))
        ? identity
        : null;
    } catch (error) {
      // A Stripe outage must not turn /team into a 500: the subscription reads as
      // unavailable, and the failure is an alert. Never act without the marker.
      reportSubscriptionAlert("ownership-read-failed", {
        subscriptionId,
        errorName: safeErrorSummary(error).name,
        errorCode: safeErrorSummary(error).code,
      });
      return null;
    }
  }

  async function command<T>(
    subscriptionId: string,
    run: (
      stored: StoredSubscription,
      save: (state: SubscriptionState, now: number, automatic?: boolean) => Promise<void>,
      transaction: Transaction,
    ) => Promise<T>,
  ) {
    const identity = await owned(subscriptionId);
    if (!identity) return { status: "not-found" } as const;
    try {
      let change: CapacityChange = null;
      const result = await retryLockConflicts(() => {
        change = null;
        return database.transaction(async (transaction) => {
          const locked = await lockRow(transaction, subscriptionId);
          if (
            !locked ||
            locked.merchant?.identifier !== identity.stripeSubscriptionId ||
            (locked.merchant.customerIdentifier ?? null) !== identity.stripeCustomerId ||
            // r2 F-a: a team handed back to Rails takes no seat command.
            refusedForHandover(locked.row.fields, subscriptionId)
          )
            return { status: "not-found" } as const;
          const stored = await decodeLocked(transaction, locked);
          return run(
            stored,
            async (state, now, automatic) => {
              change = await persist(transaction, stored, state, now, automatic);
            },
            transaction,
          );
        });
      });
      announceCapacity(subscriptionId, change);
      return result;
    } catch (error) {
      if (!(error instanceof SubscriptionDataError)) throw error;
      reportSubscriptionSkip(error.code, { subscriptionId });
      return { status: "not-found" } as const;
    }
  }

  return {
    /**
     * Apply a Stripe billing observation. `ownership` is the event's routed owner,
     * decided once by the caller: anything but CB is acknowledged before any read.
     */
    async reconcile(
      input: SubscriptionSnapshot,
      ownership: ReconcileOwnership,
      team?: { id: string; ownerId: string },
    ) {
      assertMembershipWritesAllowed();
      const snapshot = subscriptionSnapshotSchema.parse(input);
      if (team) assertTeamWritesAllowed();
      if (ownership.owner !== "cb") return { status: "not-owner", subscriptionId: null } as const;
      // Outside the transaction on purpose: a plain read inside it would fix the
      // REPEATABLE READ snapshot before the row lock, so later plain reads would
      // miss changes committed while this transaction waited for the lock.
      const matches = await database
        .select({ id: subscription.id, fields: subscription.fields })
        .from(merchantSubscription)
        .innerJoin(subscription, eq(subscription.merchantSubscriptionId, merchantSubscription.id))
        .where(eq(merchantSubscription.identifier, snapshot.stripeSubscriptionId))
        .orderBy(asc(subscription.createdAt), asc(subscription.id))
        .limit(2);
      if (matches.length > 1)
        reportSubscriptionAlert("duplicate-stripe-subscription", {
          stripeSubscriptionId: snapshot.stripeSubscriptionId,
          reconciledSubscriptionId: matches[0]?.id,
        });
      if (matches.length > 1 && stripeSubscriptionGrantsAccess(snapshot.status)) {
        if (matches.some((row) => row.fields?.["teamCheckout"] !== undefined))
          dataError("subscription-identity-collision", "Multiple native team subscriptions");
      }
      const local = matches[0];
      let change: CapacityChange = null;
      const reconciled = await retryLockConflicts(() => {
        change = null;
        return database.transaction(async (transaction) => {
          const locked = local ? await lockRow(transaction, local.id) : null;
          // Only a missing local row can still appear on retry (checkout writes it).
          if (!local || !locked) return { status: "not-ready" } as const;
          // r2 F-a: a team handed back to Rails is Rails' again, even if the marker drifted.
          if (refusedForHandover(locked.row.fields, local.id))
            return { status: "not-owner", subscriptionId: null } as const;
          // The decision was made for one Stripe customer; the locked row must still
          // belong to it. A row re-keyed to another customer is data, not a race.
          const lockedCustomer = locked.merchant?.customerIdentifier ?? null;
          if (
            ownership.stripeCustomerId !== null &&
            lockedCustomer !== null &&
            lockedCustomer !== ownership.stripeCustomerId
          )
            dataError(
              "customer-mismatch",
              "The locked row belongs to another Stripe customer than the routed event",
            );
          const stored = await decodeLocked(transaction, locked, snapshot);
          if (stored.stripeSubscriptionId !== snapshot.stripeSubscriptionId)
            dataError(
              "stripe-id-mismatch",
              "The locked row belongs to another Stripe subscription",
            );
          // A team's seat count must come from Stripe; never read a missing quantity as 1.
          if (snapshot.seatsReported === false && stored.state.kind === "team")
            dataError(
              "unsupported-stripe-shape",
              "A team subscription's Stripe item has no quantity",
            );
          if (
            team &&
            (team.id !== local.id ||
              locked.merchant?.ownerId !== team.ownerId ||
              lockedCustomer !== snapshot.stripeCustomerId ||
              stored.state.ownerId !== team.ownerId ||
              stored.state.kind !== "team" ||
              stored.fields["teamActivated"] !== true ||
              !stored.fields["teamCheckout"])
          )
            return { status: "not-owner", subscriptionId: null } as const;
          const nativeTeam = stored.fields["teamCheckout"] !== undefined;
          if (nativeTeam && snapshot.status === "trialing")
            dataError("unsupported-stripe-shape", "A paid team cannot activate on a trial");
          const result = reconcileBilling(stored.state, snapshot, nativeTeam);
          if (result.status === "applied") {
            // A non-paying update can arrive before activation. Only the first
            // paid observation consumes the original invoice constraint.
            if (
              nativeTeam &&
              stored.fields["teamActivated"] !== true &&
              stripeSubscriptionGrantsAccess(result.state.status)
            ) {
              const receipt = activationReceipt.safeParse(stored.fields["teamCheckout"]);
              if (
                !receipt.success ||
                snapshot.seatsReported !== true ||
                result.state.seats !== receipt.data.quote.quantity ||
                result.state.currentPeriodEnd !== receipt.data.paidThrough
              )
                dataError(
                  "checkout-offer-mismatch",
                  "Team activation differs from the paid invoice",
                );
              stored.fields["teamActivated"] = true;
            }
            change = await persist(transaction, stored, result.state, clock());
          }
          return {
            status: result.status,
            subscriptionId: local.id,
            assignedSeats: result.state.assignments.length,
          };
        });
      });
      if (local) announceCapacity(local.id, change);
      return reconciled;
    },
    /** Whether CourseBuilder may act on this subscription now (for actions without writes). */
    async owns(input: { subscriptionId: string }) {
      assertTeamWritesAllowed();
      return (await owned(idSchema.parse(input.subscriptionId))) !== null;
    },
    async assignSeat(input: z.infer<typeof commandSchema>) {
      assertTeamWritesAllowed();
      const parsed = commandSchema.parse(input);
      return command(parsed.subscriptionId, async (stored, save) => {
        const now = clock();
        // Under the lock, the row's own status must grant access too: lifecycle
        // state and the status column can disagree when another writer moved one.
        if (!stripeSubscriptionGrantsAccess(stored.row.status))
          return { status: "not-found" } as const;
        const result = assignSubscriptionSeat(stored.state, parsed.ownerId, parsed.userId, now);
        if (result.status === "assigned") await save(result.state, now);
        return { status: result.status };
      });
    },
    /**
     * Invitee sign-in (slice 4): seat the invited address under the row lock.
     * `resolveUser` runs inside the same transaction, after the lock and the
     * row checks: it locks or creates the invitee and returns their id, or
     * null to refuse. Assignment then follows the owner's own rules (status,
     * period, capacity). Any refusal after `resolveUser` rolls back the user,
     * organization and seat together, so a full team creates no account.
     *
     * The invite's state is re-read here, from the locked row, because the
     * link was mailed up to 24 hours earlier: a team paused or closed since
     * then seats nobody. A full team still reaches the assignment, which
     * answers `full`, or `already-assigned` for an invitee already seated.
     */
    async claimInvitedSeat(input: {
      subscriptionId: string;
      resolveUser: (transaction: Transaction) => Promise<string | null>;
    }) {
      assertTeamWritesAllowed();
      const subscriptionId = idSchema.parse(input.subscriptionId);
      try {
        return await command(subscriptionId, async (stored, save, transaction) => {
          const now = clock();
          if (!stripeSubscriptionGrantsAccess(stored.row.status))
            return { status: "not-found" } as const;
          const inviteState = subscriptionInviteState(stored.state, now);
          if (inviteState === "closed") return { status: "not-found" } as const;
          if (inviteState === "paused") return { status: "paused" } as const;
          const resolved = await input.resolveUser(transaction);
          if (!resolved) throw new InviteClaimRollback("refused");
          const userId = idSchema.parse(resolved);
          const result = assignSubscriptionSeat(stored.state, stored.state.ownerId, userId, now);
          // Already seated: nothing new was written for them, so keep it.
          if (result.status === "already-assigned")
            return { status: "already-assigned", userId } as const;
          if (result.status !== "assigned") throw new InviteClaimRollback(result.status);
          await save(result.state, now);
          return { status: "assigned", userId } as const;
        });
      } catch (error) {
        if (error instanceof InviteClaimRollback) return { status: error.status } as const;
        throw error;
      }
    },
    async restoreSeat(
      input: z.infer<typeof commandSchema> & { historyId: number; revision: string },
    ) {
      assertTeamWritesAllowed();
      const parsed = commandSchema
        .extend({ historyId: z.int().positive(), revision: idSchema })
        .parse(input);
      return command(parsed.subscriptionId, async (stored, save, tx) => {
        const now = clock();
        if (
          !graceTeam(stored.fields) ||
          stored.state.ownerId !== parsed.ownerId ||
          stored.state.revision?.id !== parsed.revision ||
          !stripeSubscriptionGrantsAccess(stored.row.status)
        )
          return { status: "not-found" } as const;
        const [latest] = await tx
          .select({ id: seatHistory.id })
          .from(seatHistory)
          .where(
            and(
              eq(seatHistory.subscriptionId, parsed.subscriptionId),
              eq(seatHistory.userId, parsed.userId),
            ),
          )
          .orderBy(desc(seatHistory.id))
          .limit(1)
          .for("update");
        if (latest?.id !== parsed.historyId) return { status: "not-found" } as const;
        const [user] = await tx
          .select({ id: users.id, email: users.email, emailVerified: users.emailVerified })
          .from(users)
          .where(eq(users.id, parsed.userId))
          .limit(1)
          .for("update");
        if (user?.id !== parsed.userId) return { status: "not-found" } as const;
        const result = assignSubscriptionSeat(stored.state, parsed.ownerId, parsed.userId, now);
        if (result.status === "assigned") await save(result.state, now);
        return { status: result.status };
      });
    },
    async enforceGrace(subscriptionId: string, revision: string) {
      assertTeamWritesAllowed();
      return command(subscriptionId, async (stored, save) => {
        const { state } = stored;
        const now = clock();
        if (
          !graceTeam(stored.fields) ||
          state.revision?.id !== revision ||
          !stripeSubscriptionGrantsAccess(stored.row.status) ||
          !isGracePhase("Enforce")(gracePhase(state, now))
        )
          return { status: "stale" } as const;
        const retained = retainedByActivity(state, await lastLessons(state, now));
        const result = prepareSubscriptionReduction(
          state,
          state.ownerId,
          state.seats,
          retained,
          clock(),
        );
        if (result.status === "prepared") await save(result.state, clock(), true);
        return { status: result.status };
      });
    },
    async markReminder(subscriptionId: string, revision: string, day: 0 | 3 | 6) {
      assertTeamWritesAllowed();
      return command(subscriptionId, async (stored, save) => {
        const { state } = stored;
        const now = clock();
        const phase = gracePhase(state, now);
        if (
          !graceTeam(stored.fields) ||
          state.revision?.id !== revision ||
          !state.grace ||
          !isGracePhase("Remind")(phase) ||
          phase.day !== day
        )
          return { status: "stale" } as const;
        await save({ ...state, grace: { ...state.grace, notified: day } }, now);
        return { status: "recorded" } as const;
      });
    },
    async removeSeat(input: z.infer<typeof commandSchema>) {
      assertTeamWritesAllowed();
      const parsed = commandSchema.parse(input);
      return command(parsed.subscriptionId, async (stored, save) => {
        // A stale individual Remove form cannot bypass the roster confirmation.
        if (subscriptionNeedsCapacityReview(stored.state)) return { status: "not-found" } as const;
        const result = removeSubscriptionSeat(stored.state, parsed.ownerId, parsed.userId);
        if (result.status === "removed") await save(result.state, clock());
        return { status: result.status };
      });
    },
    async prepareReduction(input: z.infer<typeof reductionSchema>) {
      assertTeamWritesAllowed();
      const parsed = reductionSchema.parse(input);
      return command(parsed.subscriptionId, async (stored, save) => {
        const now = clock();
        if (parsed.version !== undefined && parsed.version !== rosterVersion(stored.state))
          return { status: "invalid-selection" } as const;
        const result = prepareSubscriptionReduction(
          stored.state,
          parsed.ownerId,
          parsed.seats,
          parsed.retainedUserIds,
          now,
        );
        if (result.status === "prepared") await save(result.state, now);
        return { status: result.status };
      });
    },
  };
}

export function getSubscriptionStore() {
  return createSubscriptionStore(getMembershipDatabase());
}
