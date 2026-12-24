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
  | "identity-collision"
  | "held";
export const checkoutReceiptId = (kind: CheckoutReceiptKind, key: string) =>
  `cb_checkout_${createHash("sha256").update(`${kind}:${key}`).digest("hex")}`;

/** Redacted, app-owned audit receipts, not copies of foreign Stripe events.
 * The merchant-account lock serializes claims across pooled connections/hosts.
 * A `held` receipt records when it was first claimed; a later claim leaves it,
 * and its time, alone.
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
      ...(kind === "activation" || kind === "held" ? { claimedAt: Date.now() } : {}),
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
/** When the checkout function held this subscription: its `held` receipt's
 * `claimedAt`. Null when there is no receipt, or its time is missing or
 * unreadable, so a damaged receipt never quiets an alert.
 */
export async function heldCheckoutSince(
  stripeSubscriptionId: string,
  db = getMembershipDatabase(),
) {
  const [row] = await db
    .select({ payload: merchantEvents.payload })
    .from(merchantEvents)
    .where(eq(merchantEvents.id, checkoutReceiptId("held", stripeSubscriptionId)));
  if (!row) return null;
  const parsed = z.object({ claimedAt: z.number().int().nonnegative() }).safeParse(row.payload);
  return parsed.success ? parsed.data.claimedAt : null;
}
/** The durable receipt is the authoritative alarm; console is its projection.
 * `heldSubscriptionId` names a paid checkout held with no row. Its `held`
 * receipt quiets that subscription's own billing events, so it is written only
 * after the alert line: a held receipt means the alert was logged. A new alarm
 * logs at once, before `held` is read, so a read that keeps failing never
 * silences it. A crash before `held` is written leaves billing loud, and the
 * retry logs again. So the line repeats until `held` exists, even when the
 * alarm was claimed before (an earlier `retries-exhausted`, or a crash after
 * the claim). A redelivery of a finished hold logs nothing. A rare duplicate
 * line is the accepted cost.
 */
export async function reportCheckoutFailure(
  event: unknown,
  reason: string,
  claim = claimCheckoutReceipt,
  heldSubscriptionId?: string,
  heldExists = (stripeSubscriptionId: string) => hasCheckoutReceipt("held", stripeSubscriptionId),
) {
  const sessionId = checkoutFailureSession(event);
  if (!sessionId) return;
  const fresh = await claim("access-alarm", sessionId, reason);
  if (fresh) reportPaidCheckoutWithoutAccess(event, reason);
  if (!heldSubscriptionId) return;
  const held = await heldExists(heldSubscriptionId);
  if (held) return;
  if (!fresh) reportPaidCheckoutWithoutAccess(event, reason);
  await claim("held", heldSubscriptionId, reason);
}
