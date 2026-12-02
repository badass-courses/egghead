import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { readStripe, type BillingIdentity } from "./erasure-cb-stripe";
import { openPlan, sealPlan } from "./erasure-cb-pass";
import { sha } from "./erasure-cb-model";
import { purchaseSchema } from "@coursebuilder/core/schemas";
const key = "synthetic-contract-key";
void test("published CourseBuilder purchase schema accepts retained money with NULL buyer/user", () => {
  const parsed = purchaseSchema.safeParse({
    id: "retained",
    userId: null,
    user: null,
    createdAt: new Date(),
    totalAmount: 42,
    productId: "fixture",
    fields: {},
  });
  assert.equal(parsed.success, true);
});
async function identity(): Promise<BillingIdentity> {
  return {
    hmac: await suppressionHmac("erase@example.invalid", key),
    emails: ["erase@example.invalid"],
    customerIds: ["cus_changed"],
    rails: {
      erasureAt: "1970-01-01T00:05:00.000Z",
      userCreatedAt: "1970-01-01T00:00:00.000Z",
      lastSignInAt: null,
      customerIds: [],
      subscriptions: [],
      purchases: [],
      coverage: "complete",
    },
  };
}
void test("candidate-scoped GETs, subscriptions use creation only, charges and faults carry prefixes", async () => {
  const target = await identity();
  const faults: unknown[] = [],
    calls: string[] = [];
  const http: typeof fetch = async (raw, init) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    assert.equal(url.origin, "https://api.stripe.com");
    assert.equal(init?.method, "GET");
    assert.equal(init.redirect, "error");
    calls.push(url.pathname);
    if (url.pathname === "/v1/customers") {
      assert.equal(url.searchParams.get("email"), "erase@example.invalid");
      return Response.json({ data: [], has_more: false });
    }
    if (url.pathname === "/v1/subscriptions")
      return Response.json({
        data: [
          {
            id: "sub_old",
            status: "active",
            created: 100,
            current_period_start: 900,
            canceled_at: 800,
          },
          { id: "sub_closed", status: "canceled", created: 200, ended_at: 1000 },
        ],
        has_more: false,
      });
    assert.equal(url.pathname, "/v1/charges");
    assert.ok(url.searchParams.has("created[gte]"));
    return Response.json({
      data: [{ id: "ch_recent", created: 400, paid: true, refunded: false }],
      has_more: false,
    });
  };
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    onFault: (fault) => faults.push(fault),
    http,
  });
  assert.deepEqual(evidence.get(target.hmac), {
    live: 1,
    latest: 400000,
    recentPaid: true,
    complete: true,
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(faults, [
    { prefix: target.hmac.slice(0, 16), kind: "live_subscription" },
    { prefix: target.hmac.slice(0, 16), kind: "charge_after_erasure" },
  ]);
});
void test("partial Rails coverage leaves missing Stripe evidence reachable", async () => {
  const target = await identity();
  assert.ok(target.rails);
  target.rails.coverage = "partial";
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    onFault: () => assert.fail(),
    http: () => Promise.resolve(Response.json({ data: [], has_more: false })),
  });
  assert.equal(evidence.get(target.hmac)?.complete, false);
});
void test("429 retry honors backoff, failures never become empty billing", async () => {
  let calls = 0;
  const waits: number[] = [];
  const http: typeof fetch = () =>
    Promise.resolve(
      ++calls === 1
        ? new Response("", { status: 429, headers: { "retry-after": "1" } })
        : Response.json({ data: [], has_more: false }),
    );
  const target = await identity();
  target.customerIds = [];
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    onFault: () => assert.fail(),
    http,
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(evidence.get(target.hmac)?.live, 0);
  assert.deepEqual(waits, [1000]);
  await assert.rejects(
    readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: Date.now(),
      onFault: () => assert.fail(),
      http: () => Promise.resolve(new Response("private detail", { status: 403 })),
    }),
    /STRIPE_READ_FAILED/,
  );
});
void test("customer/subscription/charge pagination and exhausted 429 retries are bounded", async () => {
  const target = await identity();
  target.customerIds = [];
  let calls = 0;
  const http: typeof fetch = async (request) => {
    calls++;
    const url = new URL(request instanceof Request ? request.url : request),
      cursor = url.searchParams.get("starting_after");
    if (url.pathname === "/v1/customers")
      return Response.json({
        data: cursor ? [] : [{ id: "cus_pages", email: "erase@example.invalid" }],
        has_more: !cursor,
      });
    if (url.pathname === "/v1/subscriptions")
      return Response.json({
        data: [
          { id: cursor ? "sub_b" : "sub_a", created: 100, status: cursor ? "canceled" : "active" },
        ],
        has_more: !cursor,
      });
    assert.equal(url.pathname, "/v1/charges");
    return Response.json({
      data: [
        { id: cursor ? "ch_b" : "ch_a", created: 250, paid: Boolean(cursor), refunded: false },
      ],
      has_more: !cursor,
    });
  };
  const state = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    onFault: () => {},
    http,
  });
  assert.equal(calls, 6);
  assert.equal(state.get(target.hmac)?.live, 1);
  assert.equal(state.get(target.hmac)?.latest, 250000);
  let attempts = 0;
  await assert.rejects(
    readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [target],
      asOf: 500000,
      onFault: () => {},
      http: () => {
        attempts++;
        return Promise.resolve(new Response("", { status: 429 }));
      },
      wait: async () => {},
    }),
    /STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED/,
  );
  assert.equal(attempts, 5);
});
void test("receipt SHA is standard and encrypted targets authenticate", () => {
  assert.equal(sha("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const payload = { targets: [{ id: "synthetic-id", hmac: "synthetic-hmac" }] };
  const bytes = sealPlan(payload, key);
  assert.deepEqual(openPlan(bytes, key), payload);
  assert.equal(bytes.includes("synthetic-id"), false);
  assert.throws(() => openPlan(bytes, "wrong-key"));
});
