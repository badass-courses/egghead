import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { NATIVE_SIGNUP_MARK } from "@egghead/core/membership-offer";
import { z } from "zod";
import { activeUser } from "./adopted-portal";
import { builderPortal } from "./builder-payments";
import type { PortalFlow } from "./pilot";
import type { RenewalSql } from "./renewal/journal";
import { renewalRecipient } from "./renewal/recipient";

export type GuestPortalInput = {
  userId: string;
  customerId: string;
  subscriptionId: string;
  /** The plan's own Stripe metadata. Its intent stamp only picks among this
   * user's intent rows; it can never bring in someone else's. */
  planMetadata: Record<string, string>;
  flow?: PortalFlow;
};

const intentRows = z.tuple([z.array(z.object({ intentId: z.uuid() })), z.unknown()]);

/** A plan a signed-out checkout made: stamped with the signup intent, never a
 * user. Only chooses the path; the builder checks the Stripe facts. */
export function isGuestPlan(metadata: Record<string, string> | null | undefined) {
  return metadata?.["signup"] === NATIVE_SIGNUP_MARK && !metadata["userId"];
}

/**
 * The portal for someone who bought while signed out. Their Stripe customer and
 * plan carry the signup intent, not a user id, and nothing re-tags them, so the
 * regular portal refuses them. Web proves the owner from its own records: the
 * renewal resolver names this user as the plan's one native owner (subscription
 * row, merchant customer row and customer), the user is active and not erased,
 * and the plan's intent stamp names a signup intent row bound to this same user.
 * The stamp only picks among this user's rows, so a buyer with two intent rows
 * (two emails, or an email change) opens each plan with its own intent. The
 * builder then checks that Stripe's customer and plan carry that same intent.
 */
export async function guestOwnerPortal(
  input: GuestPortalInput,
  db: RenewalSql,
  open: typeof builderPortal = builderPortal,
): Promise<string | null> {
  const owner = await renewalRecipient(db, input.subscriptionId, input.customerId);
  if (
    owner?.userId !== input.userId ||
    isErasureSentinelUser({ id: owner.userId, email: owner.email }) ||
    !(await activeUser(db, input.userId))
  )
    return null;
  const stamp = z.uuid().safeParse(input.planMetadata["signup_intent_id"]);
  if (!stamp.success) return null;
  const intents = intentRows.parse(
    await db.execute(
      "SELECT intentId FROM egghead_NativeSignupIntent WHERE intentId = ? AND userId = ?",
      [stamp.data, input.userId],
    ),
  )[0];
  const intent = intents.length === 1 ? intents[0] : undefined;
  if (!intent) return null;
  return open({
    action: "guest-portal",
    userId: input.userId,
    customerId: input.customerId,
    subscriptionId: input.subscriptionId,
    signupIntentId: intent.intentId,
    ...(input.flow ? { flow: input.flow } : {}),
  });
}
