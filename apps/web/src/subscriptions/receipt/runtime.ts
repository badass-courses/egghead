import mysql from "mysql2/promise";
import { grantDatabaseOptions } from "../grants/mysql-store";
import { renewalRecipient } from "../renewal/recipient";
import { createShadowStripeReader } from "../shadow/stripe-reader";
import { membershipDeliveryAllowed } from "../write-policy";
import { prepareStripeReceipt, receiptSendingEnabled } from "./delivery";
import type { ReceiptDeps, ReceiptPorts } from "./handler";
import { createReceiptJournal } from "./journal";

/** The renewal job's database user, with the receipt claim table granted to it. */
async function receiptPorts(env: Record<string, string | undefined>): Promise<ReceiptPorts> {
  const raw = env["RENEWAL_DATABASE_URL"];
  if (!raw) throw new Error("Receipt database configuration missing");
  if (!env["POSTMARK_API_KEY"] || !env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"])
    throw new Error("Receipt delivery configuration missing");
  const url = new URL(raw);
  const db = await mysql.createConnection(
    grantDatabaseOptions(
      raw,
      decodeURIComponent(url.username),
      decodeURIComponent(url.pathname.slice(1)),
    ),
  );
  try {
    // Explicit autocommit: the claim INSERT is durable before the provider call.
    await db.execute("SET autocommit = 1");
  } catch (error) {
    await db.end();
    throw error;
  }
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
  const reader = () => {
    const key = env["STRIPE_SECRET_TOKEN"];
    if (!key) throw new Error("Receipt Stripe configuration missing");
    return createShadowStripeReader(key);
  };
  return {
    writesAllowed: membershipDeliveryAllowed,
    enabled: () => receiptSendingEnabled(env),
    invoice: (id) => reader().retrieve("invoices", id),
    subscription: (id) => reader().retrieve("subscriptions", id),
    open: () => receiptPorts(env),
    sleep,
  };
}
