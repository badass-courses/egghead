import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { nativeSignupIntents as intents } from "../db/native-signup-intents";
import { users } from "../db/schema";
import { signupIdentityHmac } from "../signup/native-signup-runtime";
import { checkoutSupportReference, reportSubscriptionAlert, safeErrorSummary } from "./alerts";
import type { getMembershipDatabase } from "./database";
import { holdPaidTeamOrder, type TeamOrderHold } from "./team-attempt-store";

type Database = ReturnType<typeof getMembershipDatabase>;

// The delivery we keep names no buyer, so the session is read from Stripe
// again. `complete` alone is not a payment: only `paid` holds an order.
const paidSession = z.object({
  id: z.string().min(1),
  status: z.literal("complete"),
  payment_status: z.literal("paid"),
  metadata: z.unknown(),
});
// Read apart from the payment: a paid session that names no buyer is still paid.
const namedBuyer = z.union([
  z.object({ signup_intent_id: z.uuid() }).transform((m) => ({ intentId: m.signup_intent_id })),
  z.object({ userId: z.string().min(1) }).transform((m) => ({ userId: m.userId })),
]);

/** The one alert for a held team order the record step didn't mark. */
export function reportTeamHoldUnrecorded(
  sessionId: string,
  reason: string,
  detail: Record<string, string | null> = {},
) {
  reportSubscriptionAlert("team-hold-unrecorded", {
    reference: checkoutSupportReference(sessionId),
    reason,
    ...detail,
  });
}

/** The buyer's lock key. Stripe metadata only finds the record; the record
 * itself must then name this session (holdPaidTeamOrder).
 * Both lookups match approved membership-writer statements word for word
 * (writer-statements.ts). That's why the first selects columns it doesn't use
 * and the second takes a row lock: any other wording is refused in production. */
async function buyerIdentity(db: Database, buyer: { intentId: string } | { userId: string }) {
  if ("intentId" in buyer) {
    const [intent] = await db
      .select({
        identityHmac: intents.identityHmac,
        state: intents.state,
        sessionId: intents.sessionId,
        userId: intents.userId,
      })
      .from(intents)
      .where(eq(intents.intentId, buyer.intentId))
      .limit(1);
    return intent?.identityHmac ?? null;
  }
  const [account] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, buyer.userId))
    .limit(1)
    .for("update");
  return account?.email ? signupIdentityHmac(normalizeSuppressionEmail(account.email)) : null;
}

/**
 * Mark a paid team order that fulfilment held, so its buyer hears that we have
 * their payment and can't start another order. Runs after the hold's own
 * alert, and never throws: a failure here leaves the order as it was, says so,
 * and the next delivery of the same session records it.
 */
export async function recordHeldTeamOrder(
  sessionId: string,
  deps: {
    /** Called inside the guard, so a connection that can't open is `failed`. */
    readonly db: () => Database;
    readonly readSession: (sessionId: string) => Promise<unknown>;
    readonly now: () => Date;
  },
): Promise<TeamOrderHold | "unpaid" | "failed"> {
  try {
    const session = paidSession.safeParse(await deps.readSession(sessionId));
    if (!session.success || session.data.id !== sessionId) {
      reportTeamHoldUnrecorded(sessionId, "unpaid");
      return "unpaid";
    }
    const db = deps.db();
    const buyer = namedBuyer.safeParse(session.data.metadata);
    const identityHmac = buyer.success ? await buyerIdentity(db, buyer.data) : null;
    const outcome = identityHmac
      ? await holdPaidTeamOrder(db, { identityHmac, sessionId, now: deps.now() })
      : "unmatched";
    if (outcome === "unmatched") reportTeamHoldUnrecorded(sessionId, outcome);
    return outcome;
  } catch (error) {
    const { name, type, code } = safeErrorSummary(error);
    reportTeamHoldUnrecorded(sessionId, "failed", { name, type, code });
    return "failed";
  }
}
