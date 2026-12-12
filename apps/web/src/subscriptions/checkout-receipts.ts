import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { isLocalMembershipEnabled } from "../local-membership/catalog";
import { getMembershipDatabase } from "./database";
import { merchantAccount, merchantEvents } from "../db/schema";
import {
  SubscriptionDataError,
  checkoutFailureSession,
  checkoutSupportReference,
  reportPaidCheckoutWithoutAccess,
} from "./alerts";

export type CheckoutReceiptKind =
  | "access-alarm"
  | "announcement"
  | "activation"
  | "identity-collision";
export const checkoutReceiptId = (kind: CheckoutReceiptKind, key: string) =>
  `cb_checkout_${createHash("sha256").update(`${kind}:${key}`).digest("hex")}`;

/** Redacted, app-owned audit receipts, not copies of foreign Stripe events.
 * The merchant-account lock serializes claims across pooled connections/hosts.
 */
export async function claimCheckoutReceipt(
  kind: CheckoutReceiptKind,
  key: string,
  reason: string,
  db = getMembershipDatabase(),
) {
  return db.transaction(async (tx) => {
    const [account] = await tx
      .select({ id: merchantAccount.id })
      .from(merchantAccount)
      .where(
        inArray(
          merchantAccount.label,
          isLocalMembershipEnabled() ? ["stripe", "stripe-local-membership"] : ["stripe"],
        ),
      )
      .orderBy(merchantAccount.id)
      .limit(1)
      .for("update");
    if (!account)
      throw new SubscriptionDataError(
        "incomplete-subscription-row",
        "Stripe receipt account is missing",
      );
    const id = checkoutReceiptId(kind, key);
    const [existing] = await tx
      .select({ payload: merchantEvents.payload })
      .from(merchantEvents)
      .where(eq(merchantEvents.id, id));
    const payload = {
      type: "egghead/subscription-receipt",
      kind,
      suffix: checkoutSupportReference(key),
      reason,
      ...(kind === "activation" ? { claimedAt: Date.now() } : {}),
    };
    if (kind === "activation") {
      // A verified seat is a pending send. The same Inngest run can resume
      // after a lost commit response. An abandoned claim can be taken over
      // on replay. The event id remains the same across attempts.
      const [sent] = await tx
        .select({ id: merchantEvents.id })
        .from(merchantEvents)
        .where(eq(merchantEvents.id, checkoutReceiptId("announcement", key)));
      if (sent) return false;
      if (existing) {
        const claim = z
          .object({ reason: z.string(), claimedAt: z.number() })
          .parse(existing.payload);
        if (claim.reason === reason) return true;
        const retryAt = claim.claimedAt + 15 * 60 * 1000;
        if (Date.now() < retryAt) return { retryAt };
        await tx.update(merchantEvents).set({ payload }).where(eq(merchantEvents.id, id));
        return true;
      }
    }
    if (existing) return false;
    await tx.insert(merchantEvents).values({
      id,
      identifier: id,
      merchantAccountId: account.id,
      payload,
    });
    return true;
  });
}
export async function hasCheckoutReceipt(
  kind: CheckoutReceiptKind,
  key: string,
  db = getMembershipDatabase(),
) {
  const [row] = await db
    .select({ id: merchantEvents.id })
    .from(merchantEvents)
    .where(eq(merchantEvents.id, checkoutReceiptId(kind, key)))
    .limit(1);
  return Boolean(row);
}
/** The durable receipt is the authoritative alarm; console is its projection. */
export async function reportCheckoutFailure(
  event: unknown,
  reason: string,
  claim = claimCheckoutReceipt,
) {
  const sessionId = checkoutFailureSession(event);
  if (sessionId && (await claim("access-alarm", sessionId, reason)))
    reportPaidCheckoutWithoutAccess(event, reason);
}
