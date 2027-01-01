// Somebody who paid before their deletion, from the dry run to the delete.
// Native fixture only; never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { ErasureError } from "./erasure-cb-evidence";
import { type CliDependencies } from "./erasure-cb-pass";
import { sha } from "./erasure-cb-model";
import { emit, fixture, key, runCli } from "./fixtures/erasure-cb/cli-fixture";
import { usersNamed, type Fixture } from "./fixtures/erasure-cb/writers";
import { sealEvidence } from "./fixtures/erasure-cb/rails-evidence";

const DAY = 86400000;
const now = Date.now();
const ERASED = now - 30 * DAY;
const PAID = Math.floor((now - 60 * DAY) / 1000);
type Rows = Record<string, unknown>[];
type Billing = { charges: Rows; disputes: Rows; invoices: Rows };
const charge = (id: string, created: number, subscription: string | null) => ({
  id,
  created,
  paid: true,
  status: "succeeded",
  captured: true,
  refunded: false,
  amount_refunded: 0,
  customer: "cus_payer",
  invoice: subscription ? { subscription, billing_reason: "subscription_create" } : null,
});
/** Stripe as it is right now. A test changes `billing` while the pass runs. */
const stripe =
  (billing: Billing): typeof fetch =>
  async (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    const mine = url.searchParams.get("customer") === "cus_payer";
    const data =
      url.pathname === "/v1/disputes"
        ? billing.disputes
        : url.pathname === "/v1/customers/search"
          ? [{ id: "cus_payer", email: "erase@example.invalid" }]
          : url.pathname === "/v1/subscriptions" && mine
            ? [{ id: "sub_ended", created: PAID - 1000, status: "canceled" }]
            : url.pathname === "/v1/charges" && mine
              ? billing.charges
              : url.pathname === "/v1/invoices" && url.searchParams.get("status") === "open" && mine
                ? billing.invoices
                : [];
    return Response.json({ data, has_more: false });
  };

/** The fixture's person, deleted a month ago, with an ended plan paid a month before that. */
async function payer(f: Fixture) {
  const [fact] = f.evidence.facts;
  assert.ok(fact);
  fact.evidence.erasureAt = new Date(ERASED).toISOString();
  const bytes = sealEvidence(f.evidence, key);
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
  return {
    charges: [charge("ch_plan", PAID, "sub_ended")],
    disputes: [],
    invoices: [],
  } satisfies Billing;
}
const receiptSchema = z.object({
  targets: z.array(
    z.object({
      group: z.string(),
      clearedDespiteEarlierPayment: z.unknown().optional(),
      olderPurchases: z.unknown().optional(),
    }),
  ),
});
async function dryRun(f: Fixture, billing: Billing) {
  const code = await runCli([...f.args, "--out", f.out], f.env, { http: stripe(billing), emit });
  return {
    code,
    target: receiptSchema.parse(JSON.parse(await readFile(f.out, "utf8"))).targets[0],
  };
}
const apply = async (f: Fixture, billing: Billing, deps: CliDependencies = {}) =>
  runCli((await f.applyArgs()).argv, f.env, { http: stripe(billing), emit, ...deps }).catch(
    (error: unknown) => (error instanceof ErasureError ? error.code : Promise.reject(error)),
  );
const holdCode = async (f: Fixture) =>
  z
    .array(z.looseObject({ event: z.string(), code: z.string().optional() }))
    .parse(
      (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    )
    .find((row) => row.event === "user_held")?.code;

void test("an ended plan paid before the deletion: marked in the dry run, deleted by the apply", async () =>
  fixture(async (f) => {
    const billing = await payer(f);
    const { code, target } = await dryRun(f, billing);
    assert.equal(code, 0);
    assert.deepEqual(target, {
      group: "delete",
      clearedDespiteEarlierPayment: {
        deletedOn: new Date(ERASED).toISOString().slice(0, 10),
        deletionSource: "axiom-completed-deletion-start",
        lastPaymentOn: new Date(PAID * 1000).toISOString().slice(0, 10),
        kinds: ["plan"],
      },
      // The fixture's own purchase. It never held anybody.
      olderPurchases: [{ on: "2020-01-02", kind: "unknown", from: "new-site" }],
    });
    assert.equal(await apply(f, billing), 0);
    assert.equal(await usersNamed(f, "target"), 0);
  }));

/** Somebody asked for a sign-in link at the address right after the deletion, 777's. */
async function besideNewer(f: Fixture, neverUsed: boolean) {
  const billing = await payer(f);
  await f.db.execute("DELETE FROM egghead_Purchase WHERE id='money'");
  await f.db.execute("UPDATE egghead_User SET fields=? WHERE id='target'", [
    JSON.stringify({ legacyRailsUserId: "777" }),
  ]);
  const [fact] = f.evidence.facts;
  assert.ok(fact);
  Object.assign(fact.evidence, {
    authoritySource: "axiom-completed-deletion-start",
    firstDeletionStartedAt: fact.evidence.erasureAt,
    lastDeletionCompletedAt: fact.evidence.erasureAt,
    preAxiomReadComplete: true,
    preAxiomUnresolvedBindings: 0,
    preAxiomLiveSubscriptions: 0,
    resolvedRailsUserId: null,
    railsUserCount: 2,
    ownRailsUserId: "777",
    newerRailsAccounts: [
      { railsUserId: "888", createdAt: new Date(ERASED + 42_000).toISOString(), neverUsed },
    ],
    preAxiomBindings: [
      {
        railsUserId: "777",
        optOutSource: "login",
        scrambled: true,
        namesClear: true,
        canContact: false,
        otherLiveUsers: 1,
      },
    ],
  });
  const bytes = sealEvidence(f.evidence, key);
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
  return billing;
}
void test("beside a newer account nobody used, the payment doesn't hold them, and they are deleted", async () =>
  fixture(async (f) => {
    const billing = await besideNewer(f, true);
    const { code, target } = await dryRun(f, billing);
    assert.equal(code, 0);
    assert.equal(target?.group, "delete");
    assert.ok(target.clearedDespiteEarlierPayment);
    assert.equal(await apply(f, billing), 0);
    assert.equal(await usersNamed(f, "target"), 0);
  }));
const held: [string, boolean, Rows][] = [
  ["a newer account somebody used", false, []],
  ["one nobody used, but with an open invoice", true, [{ id: "in_open", status: "open" }]],
];
for (const [name, neverUsed, invoices] of held)
  void test(`beside ${name}, the payment holds them`, async () =>
    fixture(async (f) => {
      const billing = await besideNewer(f, neverUsed);
      const { target } = await dryRun(f, { ...billing, invoices });
      assert.equal(target?.group, "paid");
      assert.equal(target.clearedDespiteEarlierPayment, undefined);
    }));

void test("an open dispute keeps them in paid", async () =>
  fixture(async (f) => {
    const billing = await payer(f);
    const disputes = [{ id: "dp", status: "under_review", charge: billing.charges[0] }];
    const { target } = await dryRun(f, { ...billing, disputes });
    assert.equal(target?.group, "paid");
    assert.equal(target?.clearedDespiteEarlierPayment, undefined);
  }));

void test("a bank debit that isn't over holds somebody who never paid before, also after a clean dry run", async () =>
  fixture(async (f) => {
    const billing: Billing = { ...(await payer(f)), charges: [] };
    const { code, target } = await dryRun(f, billing);
    assert.equal(code, 0);
    assert.equal(target?.group, "delete");
    assert.equal(target?.clearedDespiteEarlierPayment, undefined);
    const outcome = await apply(f, billing, {
      beforeRead: async (phase) => {
        if (phase === "preflight")
          billing.charges = [
            {
              ...charge("ch_debit", Math.floor(now / 1000) - 60, null),
              paid: false,
              status: "pending",
            },
          ];
      },
    });
    assert.equal(outcome, 2);
    assert.equal(await holdCode(f), "PER_USER_DELETE_DRIFT");
    assert.equal(await usersNamed(f, "target"), 1);
    const refused = await apply(f, billing);
    assert.ok(refused === "DELETE_SET_DRIFT" || refused === "NOTHING_DELETABLE", String(refused));
  }));

type Late = [string, (billing: Billing) => void, outcome?: number];
const changes: Late[] = [
  [
    "a new payment",
    (billing) => billing.charges.push(charge("ch_new", Math.floor(now / 1000) - 60, null)),
    // Nobody knows where it came from, so it raises a support alert as well.
    4,
  ],
  [
    "another earlier one",
    (billing) => billing.charges.push(charge("ch_late", PAID + 60, "sub_ended")),
  ],
  [
    "a refund of the only one",
    (billing) => void Object.assign(billing.charges[0] ?? {}, { refunded: true }),
  ],
  [
    "a refund of a part",
    (billing) => void Object.assign(billing.charges[0] ?? {}, { amount_refunded: 100 }),
  ],
  [
    "a bank debit that isn't over",
    (billing) =>
      billing.charges.push({
        ...charge("ch_debit", Math.floor(now / 1000) - 60, null),
        paid: false,
        status: "pending",
      }),
  ],
  ["an open invoice", (billing) => billing.invoices.push({ id: "in_open", status: "open" })],
  [
    "a dispute",
    (billing) =>
      billing.disputes.push({ id: "dp", status: "needs_response", charge: billing.charges[0] }),
  ],
];
for (const [name, change, expected = 2] of changes) {
  void test(`${name} between the dry run and the apply refuses the run`, async () =>
    fixture(async (f) => {
      const billing: Billing = await payer(f);
      assert.equal((await dryRun(f, billing)).code, 0);
      change(billing);
      const refused = await apply(f, billing);
      assert.ok(refused === "DELETE_SET_DRIFT" || refused === "NOTHING_DELETABLE", String(refused));
      assert.equal(await usersNamed(f, "target"), 1);
    }));
  void test(`${name} just before their turn holds them`, async () =>
    fixture(async (f) => {
      const billing: Billing = await payer(f);
      assert.equal((await dryRun(f, billing)).code, 0);
      const outcome = await apply(f, billing, {
        beforeRead: async (phase) => {
          if (phase === "preflight") change(billing);
        },
      });
      assert.equal(outcome, expected);
      assert.equal(await holdCode(f), "PER_USER_DELETE_DRIFT");
      assert.equal(await usersNamed(f, "target"), 1);
    }));
}
