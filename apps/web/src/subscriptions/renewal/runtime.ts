import mysql from "mysql2/promise";
import { isReadOnlyBeta } from "../../runtime";
import { grantDatabaseOptions } from "../grants/mysql-store";
import { createShadowStripeReader } from "../shadow/stripe-reader";
import { sendRenewalNotice } from "./delivery";
import { renewalStripeSubscriptions } from "./stripe";
import { createRenewalJournal } from "./journal";
import { renewalRecipient } from "./recipient";
import type { RenewalDeps } from "./handler";

export function renewalSendingEnabled(env: Record<string, string | undefined> = process.env) {
  return (
    env["EGGHEAD_RENEWAL_SEND_ENABLED"] === "true" &&
    env["SEND_EMAILS"]?.trim().toLowerCase() === "true" &&
    !isReadOnlyBeta()
  );
}
/** No connection, configuration read or write is needed while the cron is disabled. */
export async function renewalDependencies(
  env: Record<string, string | undefined> = process.env,
  dryRun = false,
) {
  const raw = env[dryRun ? "RENEWAL_READER_DATABASE_URL" : "RENEWAL_DATABASE_URL"];
  const key = env["STRIPE_SECRET_TOKEN"];
  if (!raw || !key) throw new Error("Renewal read configuration missing");
  if (!dryRun && (!env["POSTMARK_API_KEY"] || !env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]))
    throw new Error("Renewal delivery configuration missing");
  const url = new URL(raw);
  const db = await mysql.createConnection(
    grantDatabaseOptions(
      raw,
      decodeURIComponent(url.username),
      decodeURIComponent(url.pathname.slice(1)),
    ),
  );
  // Explicit autocommit: a journal INSERT must be durable before the provider call.
  if (!dryRun) await db.execute("SET autocommit = 1");
  const stripe = createShadowStripeReader(key);
  const deps: RenewalDeps = {
    enabled: () => !dryRun && renewalSendingEnabled(env),
    subscriptions: renewalStripeSubscriptions(key),
    retrieveSubscription: (id) => stripe.retrieve("subscriptions", id),
    retrieveCustomer: (id) => stripe.retrieve("customers", id),
    recipient: (id, customerId) => renewalRecipient(db, id, customerId),
    journal: createRenewalJournal(db),
    send: (recipient, candidate) =>
      sendRenewalNotice({
        recipient,
        subscriptionCreated: candidate.created,
        db,
        apiKey: env["POSTMARK_API_KEY"],
        enabled: renewalSendingEnabled(env),
      }),
    log: (record) => console.info(JSON.stringify(record)),
  };
  return { deps, db, close: () => db.end() };
}
