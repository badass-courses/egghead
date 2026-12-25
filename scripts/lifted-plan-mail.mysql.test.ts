// Explicit fresh localhost *_test only; `pnpm receipt:mysql-test` runs it after the
// receipt journal suite, in the same database.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { rearmErasureRows } from "../apps/web/src/access/returned-payer-mysql";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { WEB_PROJECT } from "../apps/web/src/subscriptions/production";
import { prepareStripeReceipt } from "../apps/web/src/subscriptions/receipt/delivery";
import { attemptReceipt } from "../apps/web/src/subscriptions/receipt/handler";
import { createReceiptJournal } from "../apps/web/src/subscriptions/receipt/journal";
import { renewalSuppression } from "../apps/web/src/subscriptions/renewal/delivery";
import type { RenewalRecipient } from "../apps/web/src/subscriptions/renewal/recipient";

const raw = process.env["RECEIPT_MYSQL_TEST_URL"];
if (!raw) throw new Error("Explicit disposable MySQL URL required");
const url = new URL(raw);
if (
  url.protocol !== "mysql:" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw new Error("Fresh local *_test database required");
const db = await mysql.createConnection({ uri: raw, timezone: "Z" });
const journal = createReceiptJournal(db);
after(() => db.end());
const recipient: RenewalRecipient = {
  userId: "owner",
  legacyUserId: null,
  email: "owner@example.invalid",
  firstName: null,
};

/** The real table, a real lift row and the real re-arm. The plan is older than the lift. */
void test("real MySQL: a lift opens receipts and renewal notices for the account it names, until a re-arm", async () => {
  await db.query(
    await readFile(
      new URL(
        "../apps/web/src/subscriptions/receipt/migrations/0001-subscription-receipt-claim.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const key = "synthetic-suppression-key-0123456789";
  Object.assign(process.env, {
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    EGGHEAD_RECEIPT_SEND_ENABLED: "true",
    SEND_EMAILS: "true",
    EGGHEAD_RUNTIME: "production",
    VERCEL_ENV: "production",
    VERCEL_PROJECT_ID: WEB_PROJECT,
  });
  await mapInOrder(["erasure-suppression.sql", "returned-payer-lift.sql"], async (name) => {
    const sql = await readFile(new URL(`./sql/${name}`, import.meta.url), "utf8");
    await mapInOrder(
      sql
        .replace(/^--.*$/gm, "")
        .split(";")
        .filter((statement) => statement.trim()),
      (statement) => db.query(statement),
    );
  });
  const hmac = await suppressionHmac(recipient.email, key);
  const start = Date.now();
  const lift = () =>
    db.query(
      "REPLACE INTO egghead_ErasureSuppression SET hmac = ?, source = 'synthetic', liftedAt = ?, liftedSource = 'returned on rails', railsReturnedAt = ?, railsReturnedUserId = '20'",
      [hmac, new Date(start - 60_000), new Date(start - 120_000)],
    );
  const rearm = () =>
    rearmErasureRows(db, {
      hmacs: [hmac],
      evidenceSha256: "a".repeat(64),
      approvalSha256: "b".repeat(64),
      at: new Date(start - 30_000).toISOString(),
      source: "synthetic",
      authority: "custody_erase_receipt",
    });
  let mailed = 0;
  const fetchEmail: typeof fetch = async () => {
    mailed += 1;
    return Response.json({ ErrorCode: 0, MessageID: "synthetic" });
  };
  const receipt = (
    invoiceId: string,
    to: RenewalRecipient,
    afterPrepare?: () => Promise<unknown>,
  ) =>
    attemptReceipt(
      {
        journal,
        recipient: async () => to,
        prepare: async (person, facts, subscriptionCreated) => {
          const prepared = await prepareStripeReceipt({
            recipient: person,
            facts,
            subscriptionCreated,
            db,
            apiKey: "synthetic",
            suppressionKey: key,
            enabled: true,
            fetchEmail,
          });
          await afterPrepare?.();
          return prepared;
        },
        close: async () => undefined,
      },
      {
        kind: "receipt",
        facts: { amountPaid: 2_500, paidAt: 1_796_493_600, first: false, interval: "month" },
        invoiceId,
        subscriptionId: "sub_synthetic",
        customerId: "cus_synthetic",
        subscriptionCreated: 1_700_000_000,
      },
    );
  /** The check a renewal notice makes right before it goes out. */
  const noticeBlocked = (to: RenewalRecipient) =>
    renewalSuppression({
      db,
      key,
      ownerRailsUserId: to.legacyUserId,
      subscriptionCreated: 1_700_000_000,
      now: Date.now,
    })(to.email);
  const named = { ...recipient, legacyUserId: "20" };
  const other = { ...recipient, legacyUserId: "10" };

  await lift();
  assert.equal(await receipt("in_lift_other", other), "erased");
  assert.equal(await receipt("in_lift_unknown", recipient), "erased");
  assert.equal(await noticeBlocked(other), true);
  assert.equal(await noticeBlocked(recipient), true);
  assert.equal(mailed, 0);
  assert.equal(await receipt("in_lift_named", named), "sent");
  assert.equal(await noticeBlocked(named), false);
  assert.equal(mailed, 1);

  assert.equal(await receipt("in_lift_rearmed_midway", named, rearm), "erased");
  assert.equal(await journal.state("in_lift_rearmed_midway"), "erased");
  assert.equal(await receipt("in_lift_rearmed", named), "erased");
  assert.equal(await noticeBlocked(named), true);
  assert.equal(mailed, 1);
});
