import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { nativeSignupIntents as intents } from "../db/native-signup-intents";
import {
  merchantCustomer,
  merchantPrice,
  merchantProduct,
  organization,
  organizationMemberships,
  organizationMembershipRoles,
  roles,
  subscription,
  users,
} from "../db/schema";
import {
  resolvePaidBuyerIn,
  runtimeNativeFulfillmentDeps,
  SignupPark,
  type NativeFulfillmentDeps,
} from "../signup/native-signup-fulfillment";
import { resolvePaidSignupRoute } from "../signup/signup-route";
import { storedEmailIs } from "../signup/stored-email";
import { SubscriptionDataError } from "./alerts";
import { storeMembershipCheckoutRows, type CheckoutReferences } from "./checkout-fulfillment";
import { checkoutSubscriptionId } from "./checkout-row";
import type { SubscriptionSnapshot } from "./lifecycle";
import { ensurePersonalOrganizationIn } from "./personal-organization";
import { hasLibraryAccess } from "./status";
import { retryLockConflicts, type Transaction } from "./store";
import { lockIdentity, lockOrganization, personalOrgId } from "./team-attempt-store";
import { readPaymentPin } from "./team-attempt";
import { holdTeam, verifyTeamPurchase, type VerifiedTeam } from "./team-fulfillment";
import { productionWriterRequested } from "./production";
import { assertTeamWritesAllowed } from "./write-policy";

function collision(): never {
  throw new SubscriptionDataError(
    "subscription-identity-collision",
    "Team checkout identity conflict",
  );
}

async function verifyOwner(
  tx: Transaction,
  userId: string,
  organizationId: string,
  replay: boolean,
) {
  const memberships = await tx
    .select({
      organizationId: organizationMemberships.organizationId,
      fields: organizationMemberships.fields,
    })
    .from(organizationMemberships)
    .where(eq(organizationMemberships.userId, userId))
    .limit(101)
    .for("update");
  if (
    memberships.length > 100 ||
    memberships.filter((row) => row.organizationId === organizationId).length !== 1
  )
    collision();
  if (!replay && memberships.some((row) => row.fields?.["hasAccountOwnerRole"] === true))
    throw new SubscriptionDataError(
      "checkout-billing-overlap",
      "Team owner already manages an account",
    );
  const [org, other] = await tx
    .select({ id: organization.id, name: organization.name })
    .from(organization)
    .where(eq(organization.name, `egghead-personal:${userId}`))
    .limit(2)
    .for("update");
  if (other || org?.id !== organizationId || org.name !== `egghead-personal:${userId}`) collision();
  const [owner, duplicate] = await tx
    .select({
      userId: organizationMemberships.userId,
      invitedById: organizationMemberships.invitedById,
      fields: organizationMemberships.fields,
      role: roles.name,
      active: roles.active,
      deletedAt: roles.deletedAt,
      linkActive: organizationMembershipRoles.active,
      linkDeleted: organizationMembershipRoles.deletedAt,
    })
    .from(organizationMemberships)
    .innerJoin(
      organizationMembershipRoles,
      and(
        eq(organizationMembershipRoles.organizationMembershipId, organizationMemberships.id),
        eq(organizationMembershipRoles.organizationId, organizationId),
      ),
    )
    .innerJoin(
      roles,
      and(
        eq(roles.id, organizationMembershipRoles.roleId),
        eq(roles.organizationId, organizationId),
        eq(roles.name, "owner"),
      ),
    )
    .where(eq(organizationMemberships.organizationId, organizationId))
    .limit(2)
    .for("update");
  if (
    !owner ||
    duplicate ||
    owner.userId !== userId ||
    owner.invitedById !== userId ||
    owner.role !== "owner" ||
    !owner.active ||
    !owner.linkActive ||
    owner.deletedAt ||
    owner.linkDeleted ||
    owner.fields?.["hasAccountOwnerRole"] !== undefined ||
    owner.fields?.["hasAccountMemberRole"] !== undefined ||
    owner.fields?.["legacyRailsAccountId"] !== undefined
  )
    collision();
}

async function insertGuestCustomer(
  tx: Transaction,
  team: VerifiedTeam,
  userId: string,
  customerId: string,
  now: Date,
) {
  const [offer, other] = await tx
    .select({ merchantAccountId: merchantPrice.merchantAccountId })
    .from(merchantPrice)
    .innerJoin(merchantProduct, eq(merchantProduct.id, merchantPrice.merchantProductId))
    .where(
      and(
        eq(merchantPrice.identifier, team.price.id),
        eq(merchantPrice.priceId, team.receipt.quote.localPrice),
        eq(merchantProduct.productId, team.receipt.quote.product),
        eq(merchantProduct.identifier, team.price.product),
      ),
    )
    .limit(2)
    .for("update");
  if (!offer || other) holdTeam();
  const [prior] = await tx
    .select({ userId: merchantCustomer.userId })
    .from(merchantCustomer)
    .where(eq(merchantCustomer.identifier, customerId))
    .for("update");
  if (prior) collision();
  await tx.insert(merchantCustomer).values({
    id: `cb_mc_${createHash("sha256").update(customerId).digest("hex")}`,
    userId,
    merchantAccountId: offer.merchantAccountId,
    identifier: customerId,
    status: 1,
    createdAt: now,
  });
}

function requirePin(
  row: Awaited<ReturnType<typeof lockIdentity>>,
  team: VerifiedTeam,
  sessionId: string,
) {
  if (
    !row?.attemptOrder ||
    row.attempt < 1 ||
    row.sessionId !== sessionId ||
    (row.state !== "pay_open" && row.state !== "paid_pending")
  )
    holdTeam();
  try {
    const pin = readPaymentPin(row.attemptOrder);
    if (
      pin.orderKey === team.orderKey &&
      isDeepStrictEqual(pin.order, team.receipt.quote) &&
      (team.buyer.kind === "guest"
        ? row.userId === null && row.intentId === team.buyer.intentId
        : row.userId === team.buyer.userId && pin.id === team.checkoutId)
    )
      return pin;
  } catch {
    return holdTeam();
  }
  return holdTeam();
}

/** A completed order can outlive its intent. Only the locked, write-once
 * receipt and the same merchant mappings may replace that binding on replay. */
export async function fulfillTeamCheckout(
  signed: CheckoutReferences,
  snapshot: SubscriptionSnapshot,
  expanded: unknown,
  deps: NativeFulfillmentDeps = runtimeNativeFulfillmentDeps(),
) {
  assertTeamWritesAllowed();
  // A sale pause must never interrupt delivery. Keep the team writer gate
  // and require both the verified event and the reader to match its mode.
  if (signed.livemode !== deps.live || deps.live !== productionWriterRequested()) holdTeam();
  const team = verifyTeamPurchase(signed, snapshot, expanded);
  const { buyer, email, receipt } = team;
  const identity = await deps.identityHmac(email);
  const now = deps.now();
  const localId = checkoutSubscriptionId(signed.subscription);
  const [prior] = await deps.db
    .select({ fields: subscription.fields })
    .from(subscription)
    .where(inArray(subscription.id, [localId]));
  const route = prior
    ? null
    : await resolvePaidSignupRoute(
        { emailNormalized: email, now: now.getTime() },
        deps.routeReaders,
      );
  const [known] =
    route?.kind === "existing_cb_account"
      ? await deps.db
          .select({ id: users.id, email: users.email })
          .from(users)
          .where(eq(users.email, email))
          .limit(1)
      : [];
  if (known && !storedEmailIs(known.email, email)) holdTeam();
  const overlap =
    !prior && (await deps.billingOverlap(email, signed.customer, signed.subscription));
  try {
    return await retryLockConflicts(() =>
      deps.db.transaction(async (tx) => {
        const locked = await lockIdentity(tx, identity);
        const [existing] = await tx
          .select()
          .from(subscription)
          .where(eq(subscription.id, localId))
          .for("update");
        const replay = Boolean(existing);
        let userId: string;
        let organizationId: string;
        if (existing) {
          const owner = z.string().min(1).safeParse(existing.fields?.["ownerId"]);
          if (
            !owner.success ||
            !existing.organizationId ||
            existing.id !== localId ||
            !isDeepStrictEqual(existing.fields?.["teamCheckout"], receipt) ||
            (buyer.kind === "signed" &&
              (buyer.userId !== owner.data || buyer.organizationId !== existing.organizationId))
          )
            collision();
          userId = owner.data;
          organizationId = existing.organizationId;
        } else {
          const pin = requirePin(locked, team, signed.id);
          if (
            !route ||
            team.currentQuantity !== receipt.quote.quantity ||
            snapshot.seats !== receipt.quote.quantity ||
            (snapshot.status === "active" && snapshot.currentPeriodEnd !== team.paidThrough)
          )
            holdTeam();
          if (overlap)
            throw new SubscriptionDataError("checkout-billing-overlap", "Team billing overlap");
          if (buyer.kind === "signed") {
            if (
              route.kind !== "existing_cb_account" ||
              known?.id !== buyer.userId ||
              buyer.organizationId !== personalOrgId(buyer.userId)
            )
              holdTeam();
            const [account] = await tx
              .select({
                id: users.id,
                email: users.email,
                verified: users.emailVerified,
                imported: users.legacyRailsUserId,
              })
              .from(users)
              .where(eq(users.id, buyer.userId))
              .limit(1)
              .for("update");
            if (
              !account?.verified ||
              !account.imported ||
              account.id !== buyer.userId ||
              !storedEmailIs(account.email, email)
            )
              holdTeam();
            const clear = await lockOrganization(tx, buyer.userId, pin.id);
            if (!clear) holdTeam();
            if (await deps.existingUserHasMembership(buyer.userId))
              throw new SubscriptionDataError(
                "checkout-billing-overlap",
                "Team owner already covered",
              );
            await clear(null);
            userId = buyer.userId;
            organizationId = buyer.organizationId;
          } else {
            userId = await resolvePaidBuyerIn(tx, deps, email, route, known?.id, null, now);
            const personal = await ensurePersonalOrganizationIn(tx, { id: userId, email });
            organizationId = personal.organization.id;
            await insertGuestCustomer(tx, team, userId, signed.customer, now);
          }
          if (await hasLibraryAccess(userId))
            throw new SubscriptionDataError(
              "checkout-billing-overlap",
              "Team owner already covered",
            );
        }
        await verifyOwner(tx, userId, organizationId, replay);
        const rows = await storeMembershipCheckoutRows(tx, {
          signed,
          snapshot,
          sessionId: signed.id,
          stripeSubscriptionId: signed.subscription,
          price: team.price,
          userId,
          organizationId,
          productId: receipt.quote.product,
          priceId: receipt.quote.localPrice,
          team: { receipt, replay },
        });
        if (rows.subscriptionId !== localId) collision();
        if (!replay)
          await tx
            .update(intents)
            .set({
              state: "pay_fulfilled",
              userId,
              email: null,
              sessionId: signed.id,
              updatedAt: now,
            })
            .where(eq(intents.identityHmac, identity));
        return {
          ...rows,
          team: true as const,
          ...(buyer.kind === "guest" ? { signup: "native" as const } : {}),
        };
      }),
    );
  } catch (error) {
    if (error instanceof SignupPark)
      throw new SubscriptionDataError(error.code, "Team signup needs review");
    throw error;
  }
}
