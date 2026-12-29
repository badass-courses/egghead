// Closing a refunded order on real MySQL 8, with a fake Stripe. Creates and
// drops its own loopback *_test schema from the live-schema fixture and the
// reviewed sign-up DDL. Orders held by a real delivery are closed in the team
// and sign-up fulfilment suites.
// CLOSE_REFUNDED_ORDER_MYSQL_URL=mysql://root@127.0.0.1:3306/ pnpm signup:close-refunded:mysql-test
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before as beforeAll, test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  membershipCustomerMetadata,
  PRO_PRODUCT,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  suppressionKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import { signupCheckoutIdentifier } from "../apps/web/src/signup/native-signup-identifiers";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { paymentMirror, pinPaymentOrder } from "../apps/web/src/subscriptions/team-attempt";
import { personalOrgId } from "../apps/web/src/subscriptions/team-attempt-store";
import {
  connectFromEnvironment,
  printCloseRefundedOrder,
  runCloseRefundedOrder,
  type CloseDeps,
} from "./close-refunded-order";
import { CloseRefused, type CloseRefusal } from "./close-refunded-order-model";
import { fixtureStatements } from "./fixtures/erasure-cb/schema";
import { privateScratchRoot } from "./private-scratch";
import { refundedStripe, secondsAgo, type FakeCustomer } from "./refunded-order-fixture";
import { testQuote } from "./team-checkout-fixture";

const raw = process.env["CLOSE_REFUNDED_ORDER_MYSQL_URL"];
if (!raw) throw new Error("CLOSE_REFUNDED_ORDER_MYSQL_URL must name a disposable loopback MySQL");
const server = new URL(raw);
if (server.protocol !== "mysql:" || !["127.0.0.1", "localhost"].includes(server.hostname))
  throw new Error("The close refunded order suite refuses nonlocal MySQL");
const schema = `close_refunded_${process.pid}_${Date.now()}_test`;
const schemaUrl = new URL(server.href);
schemaUrl.pathname = `/${schema}`;

const KEY = "synthetic-suppression-key-not-a-real-secret";
process.env["EGGHEAD_RUNTIME"] = "local";
process.env["DATABASE_URL"] = schemaUrl.href;
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
process.env["EGGHEAD_LEGACY_IDENTITY_HMAC_KEY"] = "a1".repeat(32);

const admin = await mysql.createConnection({ uri: server.href });
await admin.query(`CREATE DATABASE \`${schema}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
const db = await mysql.createConnection({ uri: schemaUrl.href });
const root = await mkdtemp(join(await privateScratchRoot(), "close-refunded-"));
after(async () => {
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
  await admin.end();
  await rm(root, { recursive: true });
});

/** Everything the script prints, and every refusal it throws, is checked. */
const PERSONAL = /@|cus_|cs_|sub_|buyer-|[a-f0-9]{64}(?<!"planSha256":"[a-f0-9]{64})/;
const printed: string[] = [];
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = (...values: unknown[]) => {
    printed.push(values.map(String).join(" "));
  };
const namesNobody = (text: string) => assert.doesNotMatch(text, PERSONAL);

const RUN_ID = "lii-20261224T000000Z-00000000";
const runs = z.array(z.object({ seq: z.number() }));
let runSeq = 0;
const file = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
beforeAll(async () => {
  const migrations = await Promise.all(
    [
      "0001-legacy-identity-index",
      "0002-native-signup-intent",
      "0003-payment-resolution",
      "0004-member-email-change",
    ].map((name) => file(`../apps/web/src/signup/migrations/${name}.sql`)),
  );
  const ddl = migrations.flatMap((text) => fixtureStatements(text.replaceAll(/^\s*--.*$/gm, "")));
  await mapInOrder(
    [
      ...fixtureStatements(await file("../apps/builder-egghead/test/fixtures/live-schema.sql")),
      ...ddl,
      // The live-schema fixture is older than these columns.
      ...fixtureStatements(
        (await file("./sql/returned-payer-lift.sql")).replaceAll(/^\s*--.*$/gm, ""),
      ),
    ],
    (statement) => db.query(statement),
  );
  await db.query(
    "INSERT INTO egghead_MerchantProduct (id, merchantAccountId, productId, status, identifier) VALUES ('product', 'account', ?, 1, 'prod_synthetic')",
    [PRO_PRODUCT],
  );
  await db.query(
    "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
    [await suppressionKeyFingerprint(KEY)],
  );
  await db.query(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId, inputSha256, rowCount, startedAt, startedDbAt, completedAt, keyFingerprint) VALUES (?, ?, 1, ?, UTC_TIMESTAMP(3), ?, ?)",
    [
      RUN_ID,
      "0".repeat(64),
      Date.now() - 1000,
      Date.now() - 500,
      await legacyIdentityKeyFingerprint(await legacyIdentityKey(process.env)),
    ],
  );
  runSeq =
    runs.parse((await db.query("SELECT seq FROM egghead_LegacyIdentityIndexRun"))[0])[0]?.seq ?? 0;
});

// --- Held orders -----------------------------------------------------------

const hash = (email: string) => suppressionHmac(email, KEY);
const readRows = async (sql: string, values: unknown[] = []) =>
  z.array(z.record(z.string(), z.unknown())).parse((await db.query(sql, values))[0]);
const fromSeconds = "TIMESTAMPADD(SECOND, ?, '1970-01-01')";

type Options = {
  state: string;
  /** A signed-in team buyer, with the reservation their order holds. */
  signedIn?: boolean;
  /** The rest of what checkout stamps on a signed-in order. */
  tags?: (userId: string) => Record<string, string>;
  /** Our record never learned which session Stripe made. */
  sessionless?: boolean;
  sessionExpiresAt?: number | null;
  /** Nothing at Stripe but the customer. */
  unpaid?: boolean;
};
let sequence = 0;
async function heldOrder(options: Options) {
  const n = String(++sequence);
  const email = `buyer-${n}@example.invalid`;
  const identityHmac = await hash(email);
  const team = options.state.startsWith("pay") || options.state === "paid_pending";
  const quote = testQuote("annual", 5);
  const pin = pinPaymentOrder({ kind: "team", quote }, randomUUID());
  const intentId = randomUUID();
  const userId = options.signedIn ? `buyer-${n}` : null;
  const metadata: Record<string, string> = userId
    ? { ...(options.tags ? options.tags(userId) : {}), userId, egghead_checkout_id: pin.id }
    : { signup: "native", signup_intent_id: intentId, egghead_checkout_id: intentId };
  const fake = refundedStripe();
  const at = secondsAgo(4 * 3600);
  const order = fake.refunded(n, { email, metadata, amount: quote.totalCents, at });
  const { sessionExpiresAt = order.session.expires_at } = options;
  await db.query(
    `INSERT INTO egghead_NativeSignupIntent
       (identityHmac, intentId, email, state, attempt, attemptStartedAt, attemptOrder, sessionId, sessionExpiresAt, userId, expiresAt, createdAt)
     VALUES (?, ?, ?, ?, 2, ${fromSeconds}, ?, ?, ${fromSeconds}, ?, UTC_TIMESTAMP(3) + INTERVAL 1 DAY, ${fromSeconds})`,
    [
      identityHmac,
      intentId,
      email,
      options.state,
      at,
      team ? pin.raw : JSON.stringify({ priceId: "x" }),
      options.sessionless ? null : order.session.id,
      sessionExpiresAt,
      userId,
      at,
    ],
  );
  await db.query(
    "INSERT INTO egghead_VerificationToken (identifier, token, expires) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 1 DAY)",
    [signupCheckoutIdentifier(identityHmac), `token-${n}`],
  );
  if (userId) {
    await db.query("INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, JSON_OBJECT())", [
      userId,
      email,
    ]);
    await db.query("INSERT INTO egghead_Organization (id, name, fields) VALUES (?, ?, ?)", [
      personalOrgId(userId),
      `egghead-personal:${userId}`,
      JSON.stringify({ kept: "yes", stripeSubscriptionCheckout: paymentMirror(pin.id) }),
    ]);
    await db.query(
      "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'account', ?, 1)",
      [`row-${n}`, userId, order.customer],
    );
  }
  return { ...fake, ...order, n, email, identityHmac, intentId, pin, userId, metadata };
}
type Held = Awaited<ReturnType<typeof heldOrder>>;

const intentOf = async (held: Held) =>
  (
    await readRows(
      "SELECT state, email, sessionId, attempt, expiresAt <= UTC_TIMESTAMP(3) AS ended FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
      [held.identityHmac],
    )
  )[0];
const tokensOf = async (held: Held) =>
  (
    await readRows("SELECT 1 FROM egghead_VerificationToken WHERE identifier = ?", [
      signupCheckoutIdentifier(held.identityHmac),
    ])
  ).length;
const auditOf = (held: Held) =>
  readRows(
    "SELECT outcome, reviewer, reason FROM egghead_PaymentResolution WHERE attemptId IN (?, ?)",
    [held.pin.id, held.intentId],
  );
const fieldsOf = async (held: Held) =>
  (
    await readRows("SELECT fields FROM egghead_Organization WHERE id = ?", [
      personalOrgId(held.userId ?? ""),
    ])
  )[0]?.["fields"];

/** Nothing about the order moved. */
async function stillHeld(held: Held, state: string) {
  assert.equal((await intentOf(held))?.["state"], state);
  assert.equal(await tokensOf(held), 1);
  assert.deepEqual(await auditOf(held), []);
  if (held.userId)
    assert.deepEqual(await fieldsOf(held), {
      kept: "yes",
      stripeSubscriptionCheckout: paymentMirror(held.pin.id),
    });
}

// --- Running the script ----------------------------------------------------

type Hook = (connection: Connection) => void;
const script =
  (held: Held, hook: Hook = () => {}, target = "f".repeat(64)) =>
  async (): Promise<CloseDeps> => {
    const connection = await mysql.createConnection({ uri: schemaUrl.href });
    hook(connection);
    return { db: connection, stripe: held.stripe, target, live: held.state.live, hash };
  };
/** Runs `act` around the first statement that starts this way. */
const around =
  (start: string, act: (send: () => Promise<unknown>) => Promise<unknown>): Hook =>
  (connection) => {
    const query = connection.query.bind(connection);
    let done = false;
    Object.assign(connection, {
      query: (sql: string, values?: unknown[]) => {
        if (done || !sql.trimStart().startsWith(start)) return query(sql, values);
        done = true;
        return act(() => query(sql, values));
      },
    });
  };

const outcome = z.looseObject({
  mode: z.string(),
  refusals: z.array(z.string()).optional(),
  planSha256: z.string().nullish(),
  state: z.string(),
  refunds: z
    .array(z.object({ id: z.string(), amount: z.number(), currency: z.string() }))
    .optional(),
  refundsAsApproved: z.array(z.object({ id: z.string() })).optional(),
  owed: z
    .array(
      z.strictObject({
        id: z.string(),
        amount: z.number(),
        currency: z.string(),
        paidAt: z.string().nullable(),
        returned: z.number(),
      }),
    )
    .optional(),
  setAside: z
    .array(
      z.strictObject({
        id: z.string(),
        amount: z.number(),
        currency: z.string(),
        paidAt: z.string().nullable(),
        reason: z.string(),
      }),
    )
    .optional(),
  alreadyClosed: z.boolean().optional(),
  stripeReadAt: z.string().optional(),
  closedAt: z.string().nullish(),
  buyAgain: z.unknown(),
});

async function requestFile(held: Held, overrides: object = {}) {
  const path = join(await mkdtemp(join(root, "run-")), "request.json");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      email: held.email,
      supportReference: "case-1",
      preparedBy: "first-person",
      ...overrides,
    }),
    { mode: 0o600 },
  );
  return path;
}

/** The same files through both steps, as an operator would. */
async function close(held: Held, overrides: object = {}) {
  const request = await requestFile(held, overrides);
  const plan = join(await mkdtemp(join(root, "run-")), "plan.json");
  const base = ["--request", request, "--plan", plan, "--database", schema, "--branch", "local"];
  const run = async (argv: string[], connect = script(held)) => {
    try {
      const result = outcome.parse(await runCloseRefundedOrder(argv, connect));
      namesNobody(JSON.stringify(result));
      return result;
    } finally {
      printed.forEach(namesNobody);
    }
  };
  const dry = await run(base);
  const argv = [
    ...base,
    "--apply",
    "--expect-plan",
    dry.planSha256 ?? "0".repeat(64),
    "--approved-by",
    "second-person",
    "--deliveries-settled",
  ];
  return { dry, argv, plan, run, apply: (connect = script(held)) => run(argv, connect) };
}
const without = (argv: string[], ...flags: string[]) =>
  argv.filter((value, n) => !flags.includes(value) && !flags.includes(argv[n - 1] ?? ""));
const swapped = (argv: string[], flag: string, value: string) =>
  argv.map((entry, n) => (argv[n - 1] === flag ? value : entry));
const refuses = (work: Promise<unknown>, ...codes: CloseRefusal[]) =>
  assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof CloseRefused, String(error));
    assert.deepEqual(error.codes, codes);
    namesNobody(`${error.message} ${JSON.stringify(error)}`);
    assert.equal(error.cause, undefined);
    return true;
  });

/** Dry run and apply both refuse, and nothing moved. */
async function staysHeld(held: Held, state: string, change: () => void, ...codes: CloseRefusal[]) {
  // The approved plan comes from before the change, so the apply has to see it.
  const approved = await close(held);
  assert.deepEqual(approved.dry.refusals, []);
  change();
  const later = await close(held);
  assert.deepEqual(later.dry.refusals, codes);
  assert.equal(later.dry.planSha256, null);
  await refuses(approved.apply(), ...codes);
  await stillHeld(held, state);
}

// --- Closing ---------------------------------------------------------------

for (const state of ["parked", "session_open", "opening"])
  void test(`a refunded individual order in ${state} is deleted with its link`, async () => {
    const held = await heldOrder({ state, sessionless: state === "opening" });
    const { dry, apply } = await close(held);
    assert.deepEqual(dry.refusals, []);
    assert.equal(dry.state, state);
    await stillHeld(held, state);
    const done = await apply();
    assert.equal(done.state, "closed");
    assert.equal(done.alreadyClosed, false);
    assert.deepEqual(done.refunds, [
      { id: held.refund.id, amount: held.refund.amount, currency: "usd" },
    ]);
    assert.ok(Math.abs(Date.parse(done.closedAt ?? "") - Date.now()) < 60_000);
    assert.ok((done.stripeReadAt ?? "") <= (done.closedAt ?? ""));
    // They can buy an individual plan. A team still refuses any ended plan.
    assert.deepEqual(done.buyAgain, { address: "ours", individual: true, team: false });
    assert.equal(await intentOf(held), undefined);
    assert.equal(await tokensOf(held), 0);
    // The record is gone, so this is what shows who approved it.
    assert.deepEqual(await auditOf(held), [
      { outcome: "refunded_and_cancelled", reviewer: "second-person", reason: "case-1" },
    ]);
  });

for (const state of ["paid_pending", "pay_parked", "pay_open"])
  for (const signedIn of [false, true])
    void test(`a refunded ${signedIn ? "signed-in" : "guest"} team order in ${state} is expired and audited`, async () => {
      const held = await heldOrder({ state, signedIn });
      const { dry, apply } = await close(held);
      assert.deepEqual(dry.refusals, []);
      await stillHeld(held, state);
      const done = await apply();
      assert.equal(done.state, "closed");
      assert.deepEqual(
        done.refunds?.map((row) => row.id),
        [held.refund.id],
      );
      assert.deepEqual(await intentOf(held), {
        state: "pay_expired",
        email: null,
        sessionId: held.session.id,
        attempt: 2,
        ended: 1,
      });
      assert.deepEqual(await auditOf(held), [
        { outcome: "refunded_and_cancelled", reviewer: "second-person", reason: "case-1" },
      ]);
      if (signedIn) assert.deepEqual(await fieldsOf(held), { kept: "yes" });
      const [row] = await readRows(
        "SELECT ABS(TIMESTAMPDIFF(SECOND, resolvedAt, UTC_TIMESTAMP(3))) AS age FROM egghead_PaymentResolution WHERE attemptId = ?",
        [held.pin.id],
      );
      assert.ok(Number(row?.["age"]) < 60);
    });

for (const state of ["parked", "paid_pending"])
  void test(`running an applied plan again leaves the buyer's next order alone (${state})`, async () => {
    const held = await heldOrder({ state });
    const { apply, argv, run } = await close(held);
    await apply();
    const again = await apply();
    assert.equal(again.alreadyClosed, true);
    // Stripe isn't asked about them again, so it doesn't say they still stand.
    assert.equal(again.refunds, undefined);
    assert.deepEqual(
      again.refundsAsApproved?.map((row) => row.id),
      [held.refund.id],
    );
    // The buyer starts another order, a day goes by, and someone runs it again.
    const next = randomUUID();
    const session = { ...held.session, id: `cs_${held.n}_next`, status: "open", metadata: {} };
    held.state.sessions.push(session);
    await db.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [
      held.identityHmac,
    ]);
    await db.query(
      "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, email, state, attempt, sessionId, expiresAt) VALUES (?, ?, ?, 'session_open', 3, ?, UTC_TIMESTAMP(3))",
      [held.identityHmac, next, held.email, session.id],
    );
    const late = await run(argv);
    assert.equal(late.alreadyClosed, true);
    assert.deepEqual(late.buyAgain, { address: "ours", individual: true, team: false });
    // Once they've paid for it, they must not be sent to pay again.
    session.status = "complete";
    const paid = { address: "payment_held", individual: false, team: false };
    assert.deepEqual((await run(argv)).buyAgain, paid);
    session.payment_status = "unpaid";
    assert.deepEqual((await run(argv)).buyAgain, { address: "unread" });
    assert.ok(Math.abs(Date.parse(late.closedAt ?? "") - Date.now()) < 60_000);
    assert.equal((await intentOf(held))?.["state"], "session_open");
  });

void test("two payments on one order both have to go back", async () => {
  const held = await heldOrder({ state: "parked" });
  const second = held.refunded(`${held.n}b`, {
    email: held.email,
    metadata: held.metadata,
    amount: 25_000,
    at: secondsAgo(3 * 3600),
  });
  second.refund.status = "pending";
  assert.deepEqual((await close(held)).dry.refusals, ["REFUND_PENDING"]);
  second.refund.status = "succeeded";
  const { dry, apply } = await close(held);
  assert.deepEqual(
    dry.refunds?.map((row) => row.id),
    [held.refund.id, second.refund.id],
  );
  assert.equal((await apply()).state, "closed");
});

void test("a refund paid back in parts closes once the parts add up", async () => {
  const held = await heldOrder({ state: "parked" });
  held.refund.amount -= 100;
  assert.deepEqual((await close(held)).dry.refusals, ["REFUND_INCOMPLETE"]);
  const rest = { ...held.refund, id: `${held.refund.id}b`, amount: 100 };
  held.state.refunds.push({ ...rest, id: `${rest.id}x`, status: "failed" }, rest);
  const done = await (await close(held)).apply();
  assert.deepEqual(
    done.refunds?.map((row) => row.amount),
    [held.refund.amount, 100],
  );
});

// --- What keeps it held ----------------------------------------------------

/** Another paid session of this order, with nothing refunded. */
function secondPayment(held: Held, customer: string, paidFrom: string) {
  const at = secondsAgo(3 * 3600);
  const { email, metadata } = held;
  const second = held.refunded(`${held.n}b`, { email, metadata, amount: 25_000, at });
  held.state.customers.pop();
  for (const row of [second.session, second.plan, second.invoice, second.charge])
    row.customer = `cus_${customer}`;
  second.session.customer_details.email = paidFrom;
  second.refund.status = "failed";
}
/** A payment on a plan from long before the order. The plan has since ended. */
function olderPlanPaid(held: Held, at: number | null) {
  const created = secondsAgo(400 * 86_400);
  held.state.plans.push({ ...held.plan, id: "sub_old", created, metadata: {} });
  held.state.invoices.push({
    ...held.invoice,
    id: "in_renewed",
    subscription: "sub_old",
    status_transitions: { paid_at: at },
    charge: "ch_renewed",
  });
  held.state.charges.push({ ...held.charge, id: "ch_renewed" });
}
/** A one-off payment, which Stripe can take without an invoice. */
function otherPaidSession(held: Held, expiresAt: number) {
  held.state.sessions.push({
    ...held.session,
    id: "cs_oneOff",
    expires_at: expiresAt,
    subscription: null,
    invoice: null,
    metadata: {},
  });
}
const KEEPS: readonly [string, (held: Held) => void, ...CloseRefusal[]][] = [
  ["no refund", (held) => void held.state.refunds.pop(), "REFUND_INCOMPLETE"],
  ["a partial refund", (held) => void (held.refund.amount -= 1), "REFUND_INCOMPLETE"],
  ["a pending refund", (held) => void (held.refund.status = "pending"), "REFUND_PENDING"],
  [
    "a refund that needs action",
    (held) => void (held.refund.status = "requires_action"),
    "REFUND_PENDING",
  ],
  ["a failed refund", (held) => void (held.refund.status = "failed"), "REFUND_INCOMPLETE"],
  ["a disputed charge", (held) => void (held.charge.disputed = true), "PAYMENT_DISPUTED"],
  [
    "a dispute the charge doesn't show",
    (held) => void held.state.disputes.push({ id: "dp_1", charge: held.charge.id }),
    "PAYMENT_DISPUTED",
  ],
  ...["active", "past_due", "unpaid", "incomplete", "trialing", "paused"].map(
    (status): [string, (held: Held) => void, CloseRefusal] => [
      `a plan that is ${status}`,
      (held) => void (held.plan.status = status),
      "SUBSCRIPTION_NOT_ENDED",
    ],
  ),
  ...["open", "draft", "uncollectible"].map(
    (status): [string, (held: Held) => void, CloseRefusal] => [
      `another invoice that is ${status}`,
      (held) => void held.state.invoices.push({ ...held.invoice, id: "in_more", status }),
      "INVOICE_NOT_SETTLED",
    ],
  ),
  [
    "an open session",
    (held) =>
      void held.state.sessions.push({
        ...held.session,
        id: "cs_more",
        status: "open",
        payment_status: "unpaid",
      }),
    "SESSION_OPEN",
  ],
  [
    "a finished session nobody has paid for yet",
    (held) => void (held.session.payment_status = "unpaid"),
    "SESSION_UNCLEAR",
  ],
  [
    "a finished session whose payment isn't listed",
    (held) =>
      void held.state.sessions.push({
        ...held.session,
        id: "cs_more",
        subscription: "sub_unseen",
        invoice: "in_unseen",
      }),
    "PAYMENT_UNCLEAR",
  ],
  ["a payment with no charge", (held) => void (held.invoice.charge = null), "PAYMENT_UNCLEAR"],
  [
    "a charge for another amount",
    (held) => void (held.charge.amount_captured += 1),
    "PAYMENT_UNCLEAR",
  ],
  [
    "a session that belongs to another order",
    (held) =>
      void (held.session.metadata = {
        signup_intent_id: randomUUID(),
        egghead_checkout_id: randomUUID(),
      }),
    "SESSION_NOT_THIS_ORDERS",
    "NOTHING_REFUNDED",
  ],
  [
    "a newer payment stamped for another checkout",
    (held) => {
      held.state.plans.push({
        ...held.plan,
        id: "sub_other",
        metadata: { userId: "someone", egghead_checkout_id: randomUUID() },
      });
      held.state.invoices.push({
        ...held.invoice,
        id: "in_other",
        subscription: "sub_other",
        charge: "ch_other",
      });
      held.state.charges.push({ ...held.charge, id: "ch_other" });
    },
    "REFUND_INCOMPLETE",
  ],
  [
    "a renewal of an older plan, paid since the order",
    (held) => olderPlanPaid(held, secondsAgo(2 * 3600)),
    "REFUND_INCOMPLETE",
  ],
  [
    "a payment of an older plan with no date",
    (held) => olderPlanPaid(held, null),
    "REFUND_INCOMPLETE",
  ],
  [
    "an open session from another checkout",
    (held) =>
      void held.state.sessions.push({
        ...held.session,
        id: "cs_other",
        status: "open",
        payment_status: "unpaid",
        metadata: { egghead_checkout_id: randomUUID() },
      }),
    "SESSION_OPEN",
  ],
  [
    "another checkout's payment with no invoice",
    (held) => otherPaidSession(held, held.session.expires_at),
    "PAYMENT_UNCLEAR",
  ],
  [
    "a free order",
    (held) => {
      held.session.payment_status = "no_payment_required";
      held.invoice.amount_paid = 0;
    },
    "SESSION_UNCLEAR",
    "PAYMENT_UNCLEAR",
    "NOTHING_REFUNDED",
  ],
  [
    "a second payment in another currency that is a cent short",
    (held) => {
      const { email, metadata } = held;
      const second = held.refunded(`${held.n}b`, { email, metadata, amount: 25_000 });
      second.invoice.currency = second.refund.currency = "eur";
      second.refund.amount -= 1;
    },
    "REFUND_INCOMPLETE",
  ],
  [
    // The customer's address was changed after it paid, and search lags behind.
    "a second payment only its session's address finds",
    (held) => {
      secondPayment(held, "elsewhere", held.email);
      Object.assign(held.state.plans.at(-1) ?? {}, { metadata: {} });
    },
    "REFUND_INCOMPLETE",
  ],
  [
    "a second payment only this order's stamp finds",
    (held) => secondPayment(held, "elsewhere", "elsewhere@example.invalid"),
    "REFUND_INCOMPLETE",
  ],
  [
    "a paid renewal that wasn't refunded",
    (held) => {
      held.state.invoices.push({ ...held.invoice, id: "in_renewal", charge: "ch_renewal" });
      held.state.charges.push({ ...held.charge, id: "ch_renewal" });
    },
    "REFUND_INCOMPLETE",
  ],
  [
    "a paid invoice with no plan, newer than the order",
    (held) => {
      held.state.invoices.push({
        ...held.invoice,
        id: "in_loose",
        subscription: null,
        charge: "ch_loose",
      });
      held.state.charges.push({ ...held.charge, id: "ch_loose" });
    },
    "REFUND_INCOMPLETE",
  ],
  [
    "a paid plan with no stamp, newer than the order",
    (held) => {
      held.state.plans.push({ ...held.plan, id: "sub_loose", metadata: {} });
      held.state.invoices.push({
        ...held.invoice,
        id: "in_loose",
        subscription: "sub_loose",
        charge: "ch_loose",
      });
      held.state.charges.push({ ...held.charge, id: "ch_loose" });
    },
    "REFUND_INCOMPLETE",
  ],
  [
    "a paid invoice whose plan isn't listed, however old",
    (held) => {
      held.state.invoices.push({
        ...held.invoice,
        id: "in_loose",
        status_transitions: { paid_at: secondsAgo(90 * 86_400) },
        subscription: "sub_unseen",
        charge: "ch_loose",
      });
      held.state.charges.push({ ...held.charge, id: "ch_loose" });
    },
    "REFUND_INCOMPLETE",
  ],
  [
    "a second customer at the address with a running plan",
    (held) => {
      held.state.customers.push({ id: "cus_second", email: held.email, metadata: {} });
      held.state.plans.push({
        ...held.plan,
        id: "sub_second",
        customer: "cus_second",
        status: "active",
        metadata: {},
      });
    },
    "SUBSCRIPTION_NOT_ENDED",
  ],
  [
    "more customers than one read returns",
    (held) => void (held.state.pageSize = 0),
    "STRIPE_READ_INCOMPLETE",
  ],
  [
    "a list of the address's sessions that never ends",
    (held) => void held.state.unfinished.add("sessions.list by address"),
    "STRIPE_READ_INCOMPLETE",
  ],
  [
    "a search by stamp that isn't complete",
    (held) => void held.state.unfinished.add("subscriptions.search"),
    "STRIPE_READ_INCOMPLETE",
  ],
];
for (const [name, change, ...codes] of KEEPS)
  for (const state of ["parked", "paid_pending"])
    void test(`${name} keeps an order in ${state} held`, async () => {
      const held = await heldOrder({ state });
      if (codes[0] === "STRIPE_READ_INCOMPLETE") {
        const { apply } = await close(held);
        change(held);
        await refuses(close(held), ...codes);
        await refuses(apply(), ...codes);
        await stillHeld(held, state);
      } else await staysHeld(held, state, () => change(held), ...codes);
    });

void test("an order with nothing refunded is never closed, however quiet Stripe is", async () => {
  const held = await heldOrder({ state: "session_open" });
  Object.assign(held.session, {
    status: "expired",
    payment_status: "unpaid",
    subscription: null,
    invoice: null,
  });
  Object.assign(held.state, { plans: [], invoices: [], charges: [], refunds: [] });
  assert.deepEqual((await close(held)).dry.refusals, ["NOTHING_REFUNDED"]);
});

for (const state of ["session_open", "pay_open"]) {
  const expired = async () => {
    const held = await heldOrder({ state });
    Object.assign(held.session, { status: "expired", payment_status: "unpaid" });
    return held;
  };
  void test(`an expired session's own payment closes once it is refunded in full (${state})`, async () => {
    const held = await expired();
    held.refund.amount -= 1;
    assert.deepEqual((await close(held)).dry.refusals, ["REFUND_INCOMPLETE"]);
    held.refund.amount += 1;
    // Either of Stripe's two links is enough. It never needs both.
    held.session.invoice = null;
    assert.deepEqual((await close(held)).dry.refusals, []);
    Object.assign(held.session, { invoice: held.invoice.id, subscription: null });
    assert.equal((await (await close(held)).apply()).state, "closed");
  });

  void test(`an expired session keeps its order held while its plan runs, refunded or not (${state})`, async () => {
    const held = await expired();
    held.plan.status = "active";
    assert.deepEqual((await close(held)).dry.refusals, ["SUBSCRIPTION_NOT_ENDED"]);
    await stillHeld(held, state);
  });

  void test(`another purchase's refund never closes an order nobody was seen to pay for (${state})`, async () => {
    const held = await expired();
    const { session, plan, invoice, refund } = held;
    Object.assign(session, { subscription: null, invoice: null });
    // Same buyer, amount and day, refunded in full, and not this order's.
    plan.metadata = {};
    const { dry } = await close(held);
    assert.deepEqual(dry.refusals, ["NOTHING_REFUNDED"]);
    assert.deepEqual(
      dry.owed?.map(({ id, returned }) => ({ id, returned })),
      [{ id: invoice.id, returned: refund.amount }],
    );
    // Nor does an old one-off purchase, which has no plan either.
    const old = { paid_at: secondsAgo(400 * 86_400) };
    Object.assign(invoice, { subscription: null, status_transitions: old });
    const older = await close(held);
    assert.deepEqual(older.dry.refusals, ["NOTHING_REFUNDED"]);
    assert.deepEqual(older.dry.owed, []);
    assert.equal(older.dry.setAside?.[0]?.reason, "older_invoice");
    // Nor when we never learned which session it was, and Stripe shows none.
    await db.query(
      "UPDATE egghead_NativeSignupIntent SET sessionId = NULL WHERE identityHmac = ?",
      [held.identityHmac],
    );
    Object.assign(invoice, { status_transitions: { paid_at: secondsAgo(3600) } });
    held.state.sessions.length = 0;
    assert.deepEqual((await close(held)).dry.refusals, ["NOTHING_REFUNDED"]);
    await db.query("UPDATE egghead_NativeSignupIntent SET sessionId = ? WHERE identityHmac = ?", [
      session.id,
      held.identityHmac,
    ]);
    await stillHeld(held, state);
  });
}

void test("a guest team session stamped only with its attempt is this order's", async () => {
  const held = await heldOrder({ state: "paid_pending" });
  held.state.sessions.push({
    ...held.session,
    id: "cs_attempt",
    // Only this order's own sessions are refused for this.
    payment_status: "unpaid",
    subscription: null,
    invoice: null,
    metadata: { egghead_checkout_id: held.pin.id },
  });
  assert.deepEqual((await close(held)).dry.refusals, ["SESSION_UNCLEAR", "PAYMENT_UNCLEAR"]);
});

void test("a guest's own account counts, whatever address Stripe has on its customer", async () => {
  const held = await heldOrder({ state: "parked" });
  await db.query("INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, JSON_OBJECT())", [
    `account-${held.n}`,
    held.email,
  ]);
  await db.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'account', 'cus_account', 1)",
    [`account-${held.n}`, `account-${held.n}`],
  );
  held.state.plans.push({
    ...held.plan,
    id: "sub_account",
    customer: "cus_account",
    status: "active",
    metadata: {},
  });
  assert.deepEqual((await close(held)).dry.refusals, ["SUBSCRIPTION_NOT_ENDED"]);
});

void test("a signed-in buyer's earlier attempt counts, whatever address Stripe has on it", async () => {
  const held = await heldOrder({ state: "paid_pending", signedIn: true });
  secondPayment(held, "earlier", "elsewhere@example.invalid");
  const earlier = held.state.plans.at(-1);
  assert.ok(earlier && held.userId);
  earlier.metadata = { userId: held.userId, egghead_checkout_id: randomUUID() };
  held.state.sessions.pop();
  assert.deepEqual((await close(held)).dry.refusals, ["REFUND_INCOMPLETE"]);
});

void test("an order whose session could still be opening waits", async () => {
  const recent = await heldOrder({ state: "opening", sessionExpiresAt: secondsAgo(200) });
  assert.deepEqual((await close(recent)).dry.refusals, ["SESSION_TOO_RECENT"]);
  // No reserved time: the session we recorded says when it closed, if there is one.
  const old = await heldOrder({ state: "parked", sessionExpiresAt: null });
  assert.deepEqual((await close(old)).dry.refusals, []);
  const unknown = await heldOrder({
    state: "opening",
    sessionExpiresAt: null,
    sessionless: true,
  });
  assert.deepEqual((await close(unknown)).dry.refusals, ["SESSION_TOO_RECENT"]);
});

const when = (seconds: number) => new Date(seconds * 1000).toISOString();
const paid = (at: number) => ({ status_transitions: { paid_at: at }, charge: null });
void test("older purchases don't need a refund, and the approver sees each one", async () => {
  const held = await heldOrder({ state: "parked" });
  const { state, plan, invoice } = held;
  const old = secondsAgo(400 * 86_400);
  const renewed = secondsAgo(35 * 86_400);
  state.plans.push({
    ...plan,
    id: "sub_old",
    created: old,
    metadata: { egghead_checkout_id: randomUUID() },
  });
  state.invoices.push(
    { ...invoice, id: "in_old", subscription: "sub_old", ...paid(old) },
    { ...invoice, id: "in_oldRenewal", subscription: "sub_old", ...paid(renewed) },
    { ...invoice, id: "in_oldLoose", subscription: null, ...paid(old) },
  );
  // An expired session links to nothing. That mustn't tie it to every one-off.
  state.sessions.push({
    ...held.session,
    id: "cs_unused",
    status: "expired",
    payment_status: "unpaid",
    subscription: null,
    invoice: null,
  });
  const { dry, plan: path, apply } = await close(held);
  assert.deepEqual(dry.refusals, []);
  const { amount_paid: amount, currency } = invoice;
  const setAside = [
    { id: "in_old", amount, currency, paidAt: when(old), reason: "older_plan" },
    { id: "in_oldLoose", amount, currency, paidAt: when(old), reason: "older_invoice" },
    { id: "in_oldRenewal", amount, currency, paidAt: when(renewed), reason: "older_plan" },
  ];
  assert.deepEqual(dry.setAside, setAside);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).setAside, setAside);
  const { paid_at: at } = invoice.status_transitions;
  assert.ok(at);
  assert.deepEqual(dry.owed, [
    { id: invoice.id, amount, currency, paidAt: when(at), returned: amount },
  ]);
  assert.equal((await apply()).state, "closed");
});

void test("a one-off payment from before the order doesn't hold it", async () => {
  const held = await heldOrder({ state: "parked" });
  otherPaidSession(held, secondsAgo(30 * 86_400));
  assert.equal((await (await close(held)).apply()).state, "closed");
});

void test("a void invoice and an unused expired session leave nothing to pay", async () => {
  const held = await heldOrder({ state: "parked" });
  held.state.invoices.push({ ...held.invoice, id: "in_void", status: "void", amount_paid: 0 });
  held.state.sessions.push({
    ...held.session,
    id: "cs_unused",
    status: "expired",
    payment_status: "unpaid",
    subscription: null,
    invoice: null,
  });
  assert.equal((await (await close(held)).apply()).state, "closed");
});

void test("payments in two currencies each close on their own refund", async () => {
  const held = await heldOrder({ state: "parked" });
  const { email, metadata } = held;
  const second = held.refunded(`${held.n}b`, { email, metadata, amount: 25_000 });
  second.invoice.currency = second.refund.currency = "eur";
  const done = await (await close(held)).apply();
  assert.deepEqual(
    done.refunds?.map((row) => row.currency),
    ["usd", "eur"],
  );
});

void test("every page is read", async () => {
  const held = await heldOrder({ state: "parked" });
  const { state, session, plan, invoice } = held;
  // The one that matters is last on every list.
  state.sessions.push({ ...session, id: "cs_2" }, { ...session, id: "cs_3" });
  state.plans.push({ ...plan, id: "sub_2" }, { ...plan, id: "sub_3", status: "active" });
  state.invoices.push(
    { ...invoice, id: "in_2", status: "void" },
    { ...invoice, id: "in_3", status: "open" },
  );
  Object.assign(state.sessions[2] ?? {}, { status: "open" });
  const half = { ...held.refund, amount: held.refund.amount / 2 };
  state.refunds.splice(0, 1, half, { ...half, id: "re_2" });
  state.pageSize = 1;
  assert.deepEqual((await close(held)).dry.refusals, [
    "SESSION_OPEN",
    "SUBSCRIPTION_NOT_ENDED",
    "INVOICE_NOT_SETTLED",
  ]);
  // A list that never ends proves nothing.
  state.invoices.push(
    ...Array.from({ length: 20 }, (_, n) => ({ ...invoice, id: `in_long${n}`, status: "void" })),
  );
  await refuses(close(held), "STRIPE_READ_INCOMPLETE");
});

void test("a signed-in buyer's saved customer counts, whatever address Stripe has on it", async () => {
  const held = await heldOrder({ state: "paid_pending", signedIn: true });
  held.state.customers.length = 0;
  // Nor whether the account still has the order's address.
  await db.query("UPDATE egghead_User SET email = ? WHERE id = ?", [
    `moved-${held.n}@example.invalid`,
    held.userId,
  ]);
  await db.query(
    "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'second', 'cus_saved', 1)",
    [`second-${held.n}`, held.userId],
  );
  held.state.invoices.push({
    ...held.invoice,
    id: "in_saved",
    customer: "cus_saved",
    status: "open",
  });
  assert.deepEqual((await close(held)).dry.refusals, ["INVOICE_NOT_SETTLED"]);
});

for (const state of ["started", "fulfilled", "pay_opening", "pay_fulfilled", "pay_expired"])
  void test(`an order in ${state} isn't held`, async () => {
    const held = await heldOrder({ state });
    assert.deepEqual((await close(held)).dry.refusals, ["NOT_A_HELD_ORDER"]);
  });

void test("an address with no order says so", async () => {
  const held = await heldOrder({ state: "parked" });
  await refuses(close(held, { email: "nobody@example.invalid" }), "RECORD_NOT_FOUND");
  await refuses(close(held, { email: "jos\u00e9@example.invalid" }), "INPUT_INVALID");
  await refuses(close(held, { email: "not-an-address" }), "INPUT_INVALID");
  // The address is matched the way sign-up stored it.
  const spelled = await close(held, { email: ` ${held.email.toUpperCase()} ` });
  assert.deepEqual(spelled.dry.refusals, []);
});

// --- Races and failures ----------------------------------------------------

for (const change of [
  "state = 'fulfilled'",
  "attempt = attempt + 1",
  "sessionId = 'cs_new'",
  "sessionExpiresAt = UTC_TIMESTAMP(3)",
  "intentId = UUID()",
])
  for (const state of ["parked", "paid_pending"])
    void test(`an order in ${state} that moves while Stripe is read isn't closed (${change})`, async () => {
      const held = await heldOrder({ state });
      const { apply } = await close(held);
      let moved = false;
      held.state.before = async (read) => {
        if (moved || read !== "refunds.list") return;
        moved = true;
        await db.query(`UPDATE egghead_NativeSignupIntent SET ${change} WHERE identityHmac = ?`, [
          held.identityHmac,
        ]);
      };
      await refuses(apply(), "PLAN_MISMATCH");
      assert.ok(moved);
      assert.ok(await intentOf(held));
      assert.equal(await tokensOf(held), 1);
      assert.deepEqual(await auditOf(held), []);
    });

void test("an apply reads Stripe again, after our record", async () => {
  const held = await heldOrder({ state: "parked" });
  const { apply } = await close(held);
  held.state.reads.length = 0;
  await db.query("UPDATE egghead_NativeSignupIntent SET attempt = 9 WHERE identityHmac = ?", [
    held.identityHmac,
  ]);
  await refuses(apply(), "PLAN_MISMATCH");
  for (const read of [
    "customers.list",
    "sessions.list",
    "subscriptions.list",
    "invoices.list",
    "sessions.list by address",
    "subscriptions.search",
    "charges.retrieve",
    "disputes.list",
    "refunds.list",
  ])
    assert.ok(held.state.reads.includes(read), read);
});

void test("facts that changed need a new approval, even when they would still close", async () => {
  const held = await heldOrder({ state: "parked" });
  const { apply } = await close(held);
  const half = { ...held.refund, amount: held.refund.amount / 2 };
  held.state.refunds.splice(0, 1, half, { ...half, id: "re_changed" });
  await refuses(apply(), "PLAN_MISMATCH");
  await stillHeld(held, "parked");
  assert.equal((await (await close(held)).apply()).state, "closed");
});

for (const [name, value] of [
  ["another order's", paymentMirror(randomUUID())],
  ["an individual checkout's", { version: 2, token: "x" }],
  ["no", undefined],
] as const)
  void test(`a buyer whose organization holds ${name} reservation is left for a person`, async () => {
    const held = await heldOrder({ state: "paid_pending", signedIn: true });
    const { apply } = await close(held);
    const fields = JSON.stringify({ kept: "yes", stripeSubscriptionCheckout: value });
    await db.query("UPDATE egghead_Organization SET fields = ? WHERE id = ?", [
      fields,
      personalOrgId(held.userId ?? ""),
    ]);
    await refuses(apply(), "RESERVATION_CHANGED");
    assert.deepEqual(await fieldsOf(held), JSON.parse(fields));
    assert.equal((await intentOf(held))?.["state"], "paid_pending");
    assert.deepEqual(await auditOf(held), []);
  });

const outage = (more: object = {}) =>
  Object.assign(new Error("synthetic outage quoting buyer-1@example.invalid"), more);
for (const [state, start] of [
  ["parked", "INSERT INTO egghead_PaymentResolution"],
  ["parked", "DELETE FROM egghead_VerificationToken"],
  ["paid_pending", "INSERT INTO egghead_PaymentResolution"],
  ["paid_pending", "UPDATE egghead_NativeSignupIntent"],
] as const)
  void test(`a failure at "${start}" closes nothing`, async () => {
    const held = await heldOrder({ state, signedIn: state === "paid_pending" });
    const { apply } = await close(held);
    await assert.rejects(
      apply(
        script(
          held,
          around(start, () => Promise.reject(outage())),
        ),
      ),
      /synthetic outage/,
    );
    await stillHeld(held, state);
    // A deadlock is only a matter of running it again.
    const deadlock = () => Promise.reject(outage({ errno: 1213 }));
    await refuses(apply(script(held, around(start, deadlock))), "TRY_AGAIN");
    await stillHeld(held, state);
    assert.equal((await apply()).alreadyClosed, false);
  });

for (const state of ["parked", "paid_pending"])
  void test(`a lost reply to the last step is finished by running it again (${state})`, async () => {
    const held = await heldOrder({ state });
    const { apply } = await close(held);
    const lost: Hook = (connection) => {
      const commit = connection.commit.bind(connection);
      Object.assign(connection, {
        commit: async () => {
          await commit();
          throw outage();
        },
      });
    };
    await assert.rejects(apply(script(held, lost)), /synthetic outage/);
    const again = await apply();
    assert.equal(again.alreadyClosed, true);
    assert.equal(again.state, "closed");
    assert.equal((await auditOf(held)).length, 1);
  });

for (const state of ["parked", "paid_pending"])
  void test(`a record something else removed is never reported as closed (${state})`, async () => {
    const held = await heldOrder({ state });
    const { apply } = await close(held);
    // The daily job, or an erasure.
    await db.query("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [
      held.identityHmac,
    ]);
    await refuses(apply(), "RECORD_NOT_FOUND");
    assert.deepEqual(await auditOf(held), []);
  });

for (const state of ["parked", "paid_pending"])
  void test(`an audit row never stands in for a record that still holds the order (${state})`, async () => {
    const held = await heldOrder({ state });
    const { apply } = await close(held);
    // Someone wrote the row by hand and stopped there.
    await db.query(
      "INSERT INTO egghead_PaymentResolution (id, attemptId, outcome, reviewer, reason, resolvedAt) VALUES (UUID(), ?, 'refunded_and_cancelled', 'someone', 'case-0', UTC_TIMESTAMP(3))",
      [state === "parked" ? held.intentId : held.pin.id],
    );
    await refuses(apply(), "STILL_HELD");
    assert.equal((await intentOf(held))?.["state"], state);
    assert.equal(await tokensOf(held), 1);
  });

void test("a connection that fails afterwards doesn't change the answer", async () => {
  const held = await heldOrder({ state: "parked" });
  const { apply } = await close(held);
  const ends: Hook = (connection) => {
    const end = connection.end.bind(connection);
    Object.assign(connection, { end: () => end().then(() => Promise.reject(outage())) });
  };
  // The deadlock is what matters, not that undoing it failed too.
  const deadlocked: Hook = (connection) => {
    around("DELETE FROM egghead_NativeSignupIntent", () => Promise.reject(outage({ errno: 1213 })))(
      connection,
    );
    const rollback = connection.rollback.bind(connection);
    Object.assign(connection, {
      rollback: () => rollback().then(() => Promise.reject(outage())),
    });
    ends(connection);
  };
  await refuses(apply(script(held, deadlocked)), "TRY_AGAIN");
  await stillHeld(held, "parked");
  assert.equal((await apply(script(held, ends))).state, "closed");
});

for (const state of ["parked", "paid_pending"])
  void test(`a close that takes over a minute starts again (${state})`, async (t) => {
    const held = await heldOrder({ state, signedIn: state === "paid_pending" });
    const { apply } = await close(held);
    const waits =
      (seconds: number): Hook =>
      (connection) => {
        const query = connection.query.bind(connection);
        Object.assign(connection, {
          query: (sql: string, values?: unknown[]) => {
            if (/^\s*SELECT intentId[\s\S]*FOR UPDATE$/.test(sql))
              t.mock.timers.enable({ apis: ["Date"], now: Date.now() + seconds * 1000 });
            return query(sql, values);
          },
        });
      };
    await refuses(apply(script(held, waits(61))), "TRY_AGAIN");
    t.mock.timers.reset();
    // The minute starts at the first read, so a slow Stripe counts too.
    held.state.before = async (read) => {
      if (read !== "refunds.list") return;
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
    };
    await refuses(apply(), "TRY_AGAIN");
    t.mock.timers.reset();
    held.state.before = async () => {};
    await stillHeld(held, state);
    assert.equal((await apply(script(held, waits(45)))).state, "closed");
    t.mock.timers.reset();
  });

void test("two applies at once close it once", async () => {
  const held = await heldOrder({ state: "paid_pending", signedIn: true });
  const { apply } = await close(held);
  const results = await Promise.allSettled([apply(), apply()]);
  assert.ok(results.some((row) => row.status === "fulfilled" && !row.value.alreadyClosed));
  for (const row of results)
    if (row.status === "rejected") {
      assert.ok(row.reason instanceof CloseRefused);
      assert.ok(["PLAN_MISMATCH", "TRY_AGAIN"].includes(row.reason.codes[0] ?? ""));
    }
  assert.equal((await auditOf(held)).length, 1);
});

// --- Approval --------------------------------------------------------------

void test("a second person approves this exact plan", async () => {
  const held = await heldOrder({ state: "parked" });
  const { argv, run, plan } = await close(held);
  await refuses(run(swapped(argv, "--approved-by", "First-Person")), "SECOND_PERSON_REQUIRED");
  await refuses(run(without(argv, "--approved-by")), "INPUT_INVALID");
  await refuses(run(swapped(argv, "--approved-by", "someone@example.invalid")), "INPUT_INVALID");
  await refuses(
    run(argv.filter((flag) => flag !== "--deliveries-settled")),
    "DELIVERIES_UNCONFIRMED",
  );
  await refuses(run(without(argv, "--expect-plan")), "PLAN_MISMATCH");
  await refuses(run(swapped(argv, "--expect-plan", "0".repeat(64))), "PLAN_MISMATCH");
  // Another database, or another buyer's request, under the same approval.
  await refuses(run(argv, script(held, undefined, "e".repeat(64))), "PLAN_MISMATCH");
  const other = await heldOrder({ state: "parked" });
  await mapInOrder(
    [{ email: other.email }, { preparedBy: "someone-else" }, { supportReference: "case-2" }],
    async (overrides) =>
      refuses(run(swapped(argv, "--request", await requestFile(held, overrides))), "PLAN_MISMATCH"),
  );
  await writeFile(plan, (await readFile(plan, "utf8")).replace("first-person", "other-person"));
  await refuses(run(argv), "PLAN_MISMATCH");
  await stillHeld(held, "parked");
  await stillHeld(other, "parked");
});

void test("an approval lasts a day", async (t) => {
  const held = await heldOrder({ state: "parked" });
  const { apply } = await close(held);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 3600 * 1000 });
  await refuses(apply(), "PLAN_EXPIRED");
  t.mock.timers.reset();
  await stillHeld(held, "parked");
});

void test("closing isn't the same as being able to buy here", async () => {
  const held = await heldOrder({ state: "parked" });
  await db.query(
    "INSERT INTO egghead_LegacyIdentityIndex (emailHmac, railsUserId, hasLiveRailsSubscription, refreshedAt, sourceRunId, sourceRunSeq) VALUES (?, '77', 1, 1, ?, ?)",
    [await legacyIdentityHmac(held.email, await legacyIdentityKey(process.env)), RUN_ID, runSeq],
  );
  const blocked = { address: "live_rails_subscription", individual: false, team: false };
  const { dry, apply } = await close(held);
  assert.deepEqual(dry.buyAgain, blocked);
  const done = await apply();
  assert.equal(done.state, "closed");
  assert.deepEqual(done.buyAgain, blocked);
});

/** What checkout stamps on a signed-in team order. */
const teamTags = (userId: string) => ({
  site: "egghead.io",
  egghead_checkout: "membership-v1",
  egghead_owner: "cb",
  egghead_team: "team-volume-v1",
  organizationId: personalOrgId(userId),
  bulk: "true",
  productId: PRO_PRODUCT,
  priceId: `${PRO_PRODUCT}-annual`,
});
/** A signed-in team buyer in live mode, with their one customer as Stripe has it. */
async function liveBuyer() {
  const held = await heldOrder({ state: "paid_pending", signedIn: true, tags: teamTags });
  held.state.live = true;
  const [customer] = held.state.customers;
  assert.ok(customer);
  return { held, customer };
}
void test("a signed-in buyer whose own plan is over can buy a new one, but not a team", async () => {
  const { held } = await liveBuyer();
  const done = await (await close(held)).apply();
  assert.deepEqual(done.buyAgain, { address: "ours", individual: true, team: false });
});
// Checkout would refuse each of these, so the tool can't say yes.
for (const [why, change] of [
  ["they still owe money", { balance: 100 }],
  ["it names another user", { metadata: membershipCustomerMetadata("someone-else") }],
  ["it names nobody", { metadata: { site: "egghead.io" } }],
  ["it has another address", { email: "another@example.invalid" }],
  ["it was made in test mode", { livemode: false }],
  ["it was deleted", { deleted: true }],
] satisfies [string, Partial<FakeCustomer>][])
  void test(`their own ended plan sells them nothing when, on their customer, ${why}`, async () => {
    const { held, customer } = await liveBuyer();
    Object.assign(customer, change);
    const done = await (await close(held)).apply();
    assert.equal(done.state, "closed");
    assert.deepEqual(done.buyAgain, { address: "ours", individual: false, team: false });
  });
/** Their address is on the block list, and maybe lifted from it. */
const blockListed = async (email: string, source: string, lifted: boolean) =>
  db.query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt) VALUES (?, ?, IF(?, UTC_TIMESTAMP(3), NULL))",
    [await hash(email), source, lifted],
  );
for (const [why, source, lifted, change, buyAgain] of [
  ["was lifted", "fixture", true, {}, { address: "ours", individual: true, team: false }],
  [
    "was lifted, and they still owe money",
    "fixture",
    true,
    { balance: 100 },
    { address: "ours", individual: false, team: false },
  ],
  ["is on it", "fixture", false, {}, { address: "suppressed", individual: false, team: false }],
  [
    "must never be contacted, lift or not",
    "support_do_not_contact",
    true,
    {},
    { address: "suppressed", individual: false, team: false },
  ],
] as const)
  void test(`after their plan ended, a buyer whose address ${why}: ${buyAgain.individual ? "can" : "can't"} buy again`, async () => {
    const { held, customer } = await liveBuyer();
    Object.assign(customer, change);
    const { apply } = await close(held);
    await blockListed(held.email, source, lifted);
    const closed = await apply();
    assert.equal(closed.state, "closed");
    assert.deepEqual(closed.buyAgain, buyAgain);
  });
void test("a customer switched off here sells them nothing", async () => {
  const { held } = await liveBuyer();
  await db.query("UPDATE egghead_MerchantCustomer SET status = 0 WHERE userId = ?", [held.userId]);
  const done = await (await close(held)).apply();
  assert.deepEqual(done.buyAgain, { address: "ours", individual: false, team: false });
});
void test("someone else's ended plan on their customer stops a new one", async () => {
  const { held } = await liveBuyer();
  held.state.plans.push({
    ...held.plan,
    id: `sub_else${held.n}`,
    // Over in every way but whose it is.
    status: "canceled",
    ended_at: secondsAgo(3600),
    metadata: { ...held.plan.metadata, userId: "someone-else" },
  });
  const done = await (await close(held)).apply();
  assert.equal(done.state, "closed");
  assert.deepEqual(done.buyAgain, { address: "ours", individual: false, team: false });
});
void test("a plan that starts right after the close stops another one", async () => {
  const { held } = await liveBuyer();
  const { apply } = await close(held);
  const plan = { ...held.plan, id: `sub_runs${held.n}`, status: "active", ended_at: null };
  held.state.before = async () => {
    // Before the close, a running plan refuses the close itself.
    if (!held.state.plans.includes(plan) && (await auditOf(held)).length > 0)
      held.state.plans.push(plan);
  };
  const done = await apply();
  assert.equal(done.state, "closed");
  assert.deepEqual(done.buyAgain, { address: "ours", individual: false, team: false });
});
// A user can have a customer on more than one merchant account. Checkout uses the
// one on the account it sells on. The other one here was switched off.
for (const [listed, id] of [
  ["before", "a"],
  ["after", "z"],
])
  void test(`a customer on another merchant account, listed ${listed} theirs, changes nothing`, async () => {
    const { held } = await liveBuyer();
    await db.query(
      "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier, status) VALUES (?, ?, 'retired', ?, 0)",
      [`${id}-${held.n}`, held.userId, `cus_retired${held.n}`],
    );
    const done = await (await close(held)).apply();
    assert.deepEqual(done.buyAgain, { address: "ours", individual: true, team: false });
  });
void test("a customer on another merchant account alone isn't one checkout would use", async () => {
  const { held } = await liveBuyer();
  await db.query(
    "UPDATE egghead_MerchantCustomer SET merchantAccountId = 'retired', status = 0 WHERE userId = ?",
    [held.userId],
  );
  // Checkout would make them a new one, so the old one isn't checked as theirs.
  const { apply } = await close(held);
  held.state.reads.length = 0;
  const done = await apply();
  assert.equal(done.state, "closed");
  assert.deepEqual(done.buyAgain, { address: "ours", individual: true, team: false });
  assert.ok(!held.state.reads.includes("charges.list"));
});
void test("it gives no answer when the membership isn't on sale here", async () => {
  const { held } = await liveBuyer();
  const { apply } = await close(held);
  const onSale = (status: number) =>
    db.query("UPDATE egghead_MerchantProduct SET status = ? WHERE id = 'product'", [status]);
  await onSale(0);
  try {
    const done = await apply();
    assert.equal(done.state, "closed");
    assert.deepEqual(done.buyAgain, { address: "unread" });
  } finally {
    await onSale(1);
  }
});

/** They first bought signed out. That customer names the purchase and no user; only
 * our own rows say whose the purchase was. */
async function boughtSignedOut(owned: boolean) {
  const { held, customer } = await liveBuyer();
  const intent = randomUUID();
  customer.metadata = signupGuestCustomerMetadata(intent);
  const first = `sub_first${held.n}`;
  held.state.plans.push({
    ...held.plan,
    id: first,
    metadata: {
      ...customer.metadata,
      egghead_checkout_id: intent,
      bulk: "false",
      productId: PRO_PRODUCT,
      priceId: `${PRO_PRODUCT}-annual`,
    },
  });
  await db.query(
    "CREATE TABLE IF NOT EXISTS GrantSubscriptionMap (stripeSubscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, sourceId VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL)",
  );
  if (owned) {
    await db.query(
      "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES (?, 'account', ?, ?, 'product')",
      [`first-${held.n}`, first, `row-${held.n}`],
    );
    await db.query(
      "INSERT INTO egghead_Subscription (id, productId, merchantSubscriptionId, status, fields) VALUES (?, ?, ?, 'canceled', ?)",
      [`first-${held.n}`, PRO_PRODUCT, `first-${held.n}`, JSON.stringify({ ownerId: held.userId })],
    );
  }
  return held;
}
for (const owned of [true, false])
  void test(`someone who first bought signed out ${owned ? "can" : "can't"} buy again when our rows ${owned ? "" : "don't "}say that purchase was theirs`, async () => {
    const held = await boughtSignedOut(owned);
    const done = await (await close(held)).apply();
    assert.deepEqual(done.buyAgain, { address: "ours", individual: owned, team: false });
  });
for (const lifted of [false, true])
  void test(`a dispute on any payment of theirs stops a new plan${lifted ? ", on a lifted address too" : ""}`, async () => {
    const { held } = await liveBuyer();
    if (lifted) await blockListed(held.email, "fixture", true);
    // An older payment that isn't part of this order. This order's own is clean.
    held.state.charges.push({ ...held.charge, id: "ch_older", disputed: true });
    const done = await (await close(held)).apply();
    assert.equal(done.state, "closed");
    assert.deepEqual(done.buyAgain, { address: "ours", individual: false, team: false });
  });
for (const [failing, warning] of [
  ["charges.list", "charges-unreadable"],
  ["invoices.list", "invoices-unreadable"],
  ["customers.retrieve", "plan-owner-unreadable"],
  ["subscriptions.list", "plans-unreadable"],
] as const)
  void test(`when ${failing} fails, it says so instead of guessing`, async () => {
    const { held } = await liveBuyer();
    const { apply } = await close(held);
    held.state.before = async (read) => {
      // The close reads invoices too. This is after it.
      if (read === failing && (await auditOf(held)).length > 0) throw outage();
    };
    printed.length = 0;
    const done = await apply();
    assert.equal(done.state, "closed");
    assert.deepEqual(done.buyAgain, { address: "unread" });
    assert.ok(printed.some((line) => line.includes(`warning=${warning} `)));
  });
void test("a customer Stripe no longer finds never hides the close", async () => {
  const { held } = await liveBuyer();
  const { apply } = await close(held);
  held.state.before = async (read) => {
    if (read === "customers.retrieve" && (await auditOf(held)).length > 0)
      throw outage({ code: "resource_missing" });
  };
  printed.length = 0;
  const done = await apply();
  assert.equal(done.state, "closed");
  assert.deepEqual(done.buyAgain, { address: "unread" });
  assert.ok(printed.some((line) => line.includes('alert=plan-customer-missing {"read":"owner"}')));
});
// Three checks look at the customer: whose plans these are, what they owe, and checkout's
// own. The first two say so when they fail. Failing each look in turn proves the third.
void test("when only checkout's own look at their customer fails, that is no answer either", async () => {
  const run = async (failing: number) => {
    const { held } = await liveBuyer();
    const { apply } = await close(held);
    let looks = 0;
    held.state.before = async (read) => {
      if (read !== "customers.retrieve" || (await auditOf(held)).length === 0) return;
      looks += 1;
      if (looks === failing) throw outage();
    };
    printed.length = 0;
    const { state, buyAgain } = await apply();
    assert.equal(state, "closed");
    const said = printed.flatMap((line) => /warning=(\S+)-unreadable /.exec(line)?.[1] ?? []);
    return { looks, buyAgain, said: said.join() };
  };
  assert.deepEqual(await run(0), {
    looks: 3,
    buyAgain: { address: "ours", individual: true, team: false },
    said: "",
  });
  const failed = await mapInOrder([1, 2, 3], run);
  for (const { buyAgain } of failed) assert.deepEqual(buyAgain, { address: "unread" });
  assert.deepEqual(
    new Set(failed.map(({ said }) => said)),
    new Set(["plan-owner", "invoices", ""]),
  );
});
void test("an ended plan on their customer that isn't clearly theirs stops a new one", async () => {
  const held = await heldOrder({ state: "paid_pending", signedIn: true });
  const done = await (await close(held)).apply();
  assert.deepEqual(done.buyAgain, { address: "ours", individual: false, team: false });
});

void test("a failed read of what they can buy never hides the close", async () => {
  const held = await heldOrder({ state: "parked" });
  const { apply } = await close(held);
  held.state.before = async (read) => {
    if (read === "customers.list" && !(await intentOf(held))) throw outage();
  };
  const done = await apply();
  assert.equal(done.state, "closed");
  assert.deepEqual(done.buyAgain, { address: "unread" });
});

void test("a Stripe outage changes nothing and is never quoted", async () => {
  const held = await heldOrder({ state: "parked" });
  const { argv } = await close(held);
  held.state.before = () => Promise.reject(outage());
  printed.length = 0;
  assert.equal(await printCloseRefundedOrder(argv, script(held)), 1);
  assert.deepEqual(printed, [
    '{"event":"close_refunded_order_refused","codes":["UNEXPECTED_FAILURE"]}',
  ]);
  await stillHeld(held, "parked");
  held.state.before = async () => {};
  printed.length = 0;
  assert.equal(await printCloseRefundedOrder(argv, script(held)), 0);
  assert.equal(printed.length, 1);
  printed.forEach(namesNobody);
});

void test("a mistyped flag or a failed login says that nothing was started", async () => {
  const held = await heldOrder({ state: "parked" });
  const { argv, run } = await close(held);
  await refuses(run([...argv, "--aply"]), "INPUT_INVALID");
  await refuses(run([...argv, held.email]), "INPUT_INVALID");
  const refusedLogin = () => Promise.reject(outage({ errno: 1045 }));
  await refuses(run(argv, refusedLogin), "NOT_CONNECTED");
  await stillHeld(held, "parked");
});

void test("neither step prints an address, a name or a customer id", async () => {
  // These are what every run in this file is checked for.
  for (const personal of [
    "a@example.invalid",
    "cus_1",
    "cs_1",
    "sub_1",
    "buyer-1",
    "ab".repeat(32),
  ])
    assert.throws(() => namesNobody(personal));
  const held = await heldOrder({ state: "paid_pending", signedIn: true });
  const old = { paid_at: secondsAgo(400 * 86_400) };
  held.state.invoices.push({
    ...held.invoice,
    id: "in_old",
    subscription: null,
    status_transitions: old,
  });
  const { argv } = await close(held);
  printed.length = 0;
  const plan = join(await mkdtemp(join(root, "run-")), "plan.json");
  const dry = without(swapped(argv, "--plan", plan), "--expect-plan", "--approved-by").filter(
    (flag) => flag !== "--apply" && flag !== "--deliveries-settled",
  );
  assert.equal(await printCloseRefundedOrder(dry, script(held)), 0);
  assert.equal(await printCloseRefundedOrder(argv, script(held)), 0);
  assert.equal(printed.length, 2);
  assert.match(printed[0] ?? "", /"setAside":\[\{"id":"in_old"/);
  assert.match(printed[1] ?? "", /"state":"closed"/);
  printed.forEach(namesNobody);
});

const setEnv = (values: Record<string, string>) => Object.assign(process.env, values);
void test("the environment has to be the approved one", async () => {
  const at = { database: schema, branch: "local", apply: true };
  const env = { ...process.env };
  try {
    setEnv({ STRIPE_SECRET_TOKEN: "sk_test_synthetic" });
    await refuses(connectFromEnvironment(at), "APPROVAL_REQUIRED");
    setEnv({ EGGHEAD_CLOSE_REFUNDED_ORDER_APPROVED: "true", EGGHEAD_DB_READ_ONLY: "guard" });
    await refuses(connectFromEnvironment(at), "APPROVAL_REQUIRED");
    setEnv({ EGGHEAD_DB_READ_ONLY: "" });
    await refuses(connectFromEnvironment({ ...at, database: "other" }), "WRONG_DATABASE");
    setEnv({ STRIPE_SECRET_TOKEN: "sk_live_synthetic" });
    await refuses(connectFromEnvironment(at), "WRONG_DATABASE");
    setEnv({
      STRIPE_SECRET_TOKEN: "sk_test_synthetic",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "another-synthetic-key",
    });
    await refuses(connectFromEnvironment(at), "KEY_MISMATCH");
    setEnv({ EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: KEY });
    const deps = await connectFromEnvironment(at);
    assert.equal(deps.live, false);
    assert.equal(await deps.hash("a@example.invalid"), await hash("a@example.invalid"));
    await deps.db.end();
  } finally {
    for (const name of [
      "STRIPE_SECRET_TOKEN",
      "EGGHEAD_CLOSE_REFUNDED_ORDER_APPROVED",
      "EGGHEAD_DB_READ_ONLY",
    ])
      delete process.env[name];
    Object.assign(process.env, env);
  }
});
