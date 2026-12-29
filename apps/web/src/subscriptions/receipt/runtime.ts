import mysql from "mysql2/promise";
import { grantDatabaseOptions } from "../grants/mysql-store";
import { renewalRecipient } from "../renewal/recipient";
import { createShadowStripeReader } from "../shadow/stripe-reader";
import { decideEventOwnership } from "../ownership-seam";
import { membershipDeliveryAllowed } from "../write-policy";
import { prepareStripeReceipt, receiptSendingEnabled } from "./delivery";
import type { ReceiptDeps, ReceiptPorts } from "./handler";
import type { ReceiptCheckDeps } from "./daily-check";
import { createReceiptJournal } from "./journal";
import { RECEIPT_SIGNAL } from "./old-plans";

/** The renewal job's database user, with the receipt claim table granted to it. */
async function receiptConnection(env: Record<string, string | undefined>, setup: string) {
  const raw = env["RENEWAL_DATABASE_URL"];
  if (!raw) throw new Error("Receipt database configuration missing");
  const url = new URL(raw);
  const db = await mysql.createConnection(
    grantDatabaseOptions(
      raw,
      decodeURIComponent(url.username),
      decodeURIComponent(url.pathname.slice(1)),
    ),
  );
  try {
    await db.execute(setup);
  } catch (error) {
    await db.end();
    throw error;
  }
  return db;
}
function stripeReader(env: Record<string, string | undefined>) {
  const key = env["STRIPE_SECRET_TOKEN"];
  if (!key) throw new Error("Receipt Stripe configuration missing");
  return createShadowStripeReader(key);
}
async function receiptPorts(env: Record<string, string | undefined>): Promise<ReceiptPorts> {
  if (!env["POSTMARK_API_KEY"] || !env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"])
    throw new Error("Receipt delivery configuration missing");
  // Explicit autocommit: the claim INSERT is durable before the provider call.
  const db = await receiptConnection(env, "SET autocommit = 1");
  return {
    journal: createReceiptJournal(db),
    recipient: (subscriptionId, customerId) => renewalRecipient(db, subscriptionId, customerId),
    prepare: (recipient, facts, subscriptionCreated) =>
      prepareStripeReceipt({
        recipient,
        facts,
        subscriptionCreated,
        db,
        apiKey: env["POSTMARK_API_KEY"],
        suppressionKey: env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
        enabled: receiptSendingEnabled(env),
      }),
    close: () => db.end(),
  };
}

/** Send capability for the receipt job only (scripts/contracts/renewal-capabilities.json). */
export function receiptDependencies(
  sleep: ReceiptDeps["sleep"],
  env: Record<string, string | undefined> = process.env,
): ReceiptDeps {
  return {
    writesAllowed: membershipDeliveryAllowed,
    enabled: () => receiptSendingEnabled(env),
    invoice: (id) => stripeReader(env).retrieve("invoices", id),
    subscription: (id) => stripeReader(env).retrieve("subscriptions", id),
    open: () => receiptPorts(env),
    sleep,
  };
}

/** Read capability for the daily check: no sender, no claim and no raw connection. */
export async function receiptCheckDependencies(
  env: Record<string, string | undefined> = process.env,
): Promise<ReceiptCheckDeps & { close(): Promise<void> }> {
  const stripe = stripeReader(env);
  const db = await receiptConnection(env, "SET SESSION TRANSACTION READ ONLY");
  const journal = createReceiptJournal(db);
  return {
    payments: (from, to) => stripe.events(from, to, RECEIPT_SIGNAL),
    invoice: (id) => stripe.retrieve("invoices", id),
    subscription: (id) => stripe.retrieve("subscriptions", id),
    owner: async ({ id, created, customerId }) => {
      const { stamp } = await decideEventOwnership({
        eventId: id,
        eventCreated: created,
        stripeCustomerId: customerId,
      });
      // The customer is deleted and nobody wrote down whose they were. The webhook then
      // says Rails, but it asked before they were deleted.
      return stamp.basis === "no_owner_marker" ? "unknown" : stamp.owner;
    },
    state: (invoiceId) => journal.state(invoiceId),
    recipient: (subscriptionId, customerId) => renewalRecipient(db, subscriptionId, customerId),
    env,
    close: () => db.end(),
  };
}
