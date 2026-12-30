import mysql from "mysql2/promise";
import { grantDatabaseOptions } from "../grants/mysql-store";
import { createShadowStripeReader } from "../shadow/stripe-reader";
import { isUsableSuppressionKey } from "../receipt/delivery";
import {
  blockListAnswer,
  renewalSendingEnabled,
  renewalSuppression,
  sendRenewalNotice,
} from "./delivery";
import { renewalStripeSubscriptions } from "./stripe";
import { createRenewalJournal } from "./journal";
import { renewalRecipient, type RenewalRecipient } from "./recipient";
import type { RenewalDeps, RenewalReadDeps } from "./handler";

export { renewalSendingEnabled };

const PAYABLE = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"];

async function renewalConnection(raw: string) {
  const url = new URL(raw);
  return mysql.createConnection(
    grantDatabaseOptions(
      raw,
      decodeURIComponent(url.username),
      decodeURIComponent(url.pathname.slice(1)),
    ),
  );
}
function renewalReadPorts(db: mysql.Connection, key: string): RenewalReadDeps {
  const stripe = createShadowStripeReader(key);
  return {
    subscriptions: renewalStripeSubscriptions(key),
    retrieveSubscription: (id) => stripe.retrieve("subscriptions", id),
    retrieveCustomer: (id) => stripe.retrieve("customers", id),
    recipient: (id, customerId) => renewalRecipient(db, id, customerId),
  };
}
/** Read capability: no writer/provider configuration, raw connection, sender or journal escapes. */
export async function renewalReadDependencies(
  env: Record<string, string | undefined> = process.env,
) {
  const raw = env["RENEWAL_READER_DATABASE_URL"];
  const key = env["STRIPE_SECRET_TOKEN"];
  if (!raw || !key) throw new Error("Renewal read configuration missing");
  const hmacKey = env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  const db = await renewalConnection(raw);
  try {
    await db.execute("SET SESSION TRANSACTION READ ONLY");
    return {
      deps: renewalReadPorts(db, key),
      /** Every plan that hasn't ended, each with its customer. All of them can be paid. */
      running: async () =>
        (
          await Promise.all(
            PAYABLE.map((status) =>
              createShadowStripeReader(key).subscriptions(undefined, {
                status,
                expand: "data.customer",
              }),
            ),
          )
        ).flat(),
      suppressed: (recipient: Pick<RenewalRecipient, "email" | "legacyUserId">, created: number) =>
        renewalSuppression({
          db,
          key: hmacKey,
          ownerRailsUserId: recipient.legacyUserId,
          subscriptionCreated: created,
          now: Date.now,
        })(recipient.email),
      close: () => db.end(),
    };
  } catch (error) {
    await db.end();
    throw error;
  }
}
/** Send capability. Old boolean dry-run invocations refuse instead of selecting a writer. */
export async function renewalDependencies(
  env: Record<string, string | undefined> = process.env,
  ...obsoleteMode: never[]
) {
  if (obsoleteMode.length) throw new Error("Use the read-only renewal constructor for dry run");
  const raw = env["RENEWAL_DATABASE_URL"];
  const key = env["STRIPE_SECRET_TOKEN"];
  if (!raw || !key) throw new Error("Renewal write configuration missing");
  const hmacKey = env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  // A key with a space around it, or one cut short, would match nobody on the block list.
  if (!env["POSTMARK_API_KEY"] || !isUsableSuppressionKey(hmacKey))
    throw new Error("Renewal delivery configuration missing");
  const db = await renewalConnection(raw);
  // Explicit autocommit: a journal INSERT must be durable before the provider call.
  await db.execute("SET autocommit = 1");
  const deps: RenewalDeps = {
    ...renewalReadPorts(db, key),
    enabled: () => renewalSendingEnabled(env),
    journal: createRenewalJournal(db),
    confirmBlockListReadable: async (recipient, candidate) => {
      await blockListAnswer({
        db,
        key: hmacKey,
        ownerRailsUserId: recipient.legacyUserId,
        subscriptionCreated: candidate.created,
        now: Date.now,
        email: recipient.email,
      });
    },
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
