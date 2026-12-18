// Explicit fresh localhost *_test only. Run separately from Vitest.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { attemptReceipt, type ReceiptPorts } from "./handler";
import { createReceiptJournal } from "./journal";

const raw = process.env["RECEIPT_MYSQL_TEST_URL"];
if (!raw) throw new Error("Explicit disposable MySQL URL required");
const url = new URL(raw);
if (
  url.protocol !== "mysql:" ||
  !["127.0.0.1", "localhost"].includes(url.hostname) ||
  !url.pathname.endsWith("_test")
)
  throw new Error("Fresh local *_test database required");
const first = await mysql.createConnection({ uri: raw, timezone: "Z" });
const second = await mysql.createConnection({ uri: raw, timezone: "Z" });
const journal = createReceiptJournal(first);
const peer = createReceiptJournal(second);
const ddl = await readFile(
  new URL("./migrations/0001-subscription-receipt-claim.sql", import.meta.url),
  "utf8",
);
before(async () => {
  // The operator statement exactly as written; no IF NOT EXISTS stripped or added.
  await first.query(ddl);
});
after(async () => {
  await first.end();
  await second.end();
});

void test("real MySQL: concurrent claims for one invoice commit once and persist across connections", async () => {
  const invoiceId = "in_synthetic_concurrent";
  const results = await Promise.all([journal.claim(invoiceId), peer.claim(invoiceId)]);
  assert.deepEqual(
    results.toSorted((a, b) => Number(a) - Number(b)),
    [false, true],
  );
  assert.equal(await peer.state(invoiceId), "claimed");
  await journal.complete(invoiceId, "sent");
  assert.equal(await peer.state(invoiceId), "sent");
  assert.equal(await peer.claim(invoiceId), false);
  // ascii_bin: invoice ids are case-sensitive, never folded into another invoice.
  assert.equal(await journal.claim(invoiceId.toUpperCase()), true);
  // A recorded outcome is final.
  await assert.rejects(journal.complete(invoiceId, "erased"), /outcome not recorded/);
});

void test("the operator DDL can be re-run without touching claim rows", async () => {
  await journal.claim("in_synthetic_rerun");
  await first.query(ddl);
  assert.equal(await peer.state("in_synthetic_rerun"), "claimed");
});

void test("real MySQL: a send that throws after the claim is ambiguous, and a redelivery never mails", async () => {
  let sends = 0;
  const ports = (send: ReceiptPorts["send"]): ReceiptPorts => ({
    journal: createReceiptJournal(first),
    recipient: async () => ({
      userId: "owner",
      legacyUserId: null,
      email: "owner@example.invalid",
      firstName: null,
    }),
    send,
    close: async () => undefined,
  });
  const planned = {
    kind: "receipt" as const,
    facts: { amountPaid: 2_500, paidAt: 1_796_493_600, first: false, interval: "month" },
    invoiceId: "in_synthetic_ambiguous",
    subscriptionId: "sub_synthetic",
    customerId: "cus_synthetic",
    subscriptionCreated: 1_700_000_000,
  };
  const outcome = await attemptReceipt(
    ports(async () => {
      sends += 1;
      throw new Error("socket closed after the request was written");
    }),
    planned,
  );
  assert.equal(outcome, "ambiguous");
  assert.equal(await peer.state(planned.invoiceId), "ambiguous");
  const again = await attemptReceipt(
    ports(async () => {
      sends += 1;
      return { status: "sent" };
    }),
    planned,
  );
  assert.equal(again, "duplicate");
  assert.equal(sends, 1);
});
