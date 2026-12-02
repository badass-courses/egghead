import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { readStripe, createGuestLedger, type BillingIdentity } from "./erasure-cb-stripe";
import { openPlan, sealPlan } from "./erasure-cb-pass";
import { sha, publicReceipt, type Candidate } from "./erasure-cb-model";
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
    id: "target",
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
for (const status of [400, 404])
  for (const kind of ["subscription", "customer"])
    void test(`specific ${kind} ${status} holds only its owner`, async () => {
      const bad = await identity();
      bad.customerIds = kind === "customer" ? ["cus_bad"] : [];
      bad.subscriptionIds = kind === "subscription" ? ["sub_bad"] : [];
      const clean = {
        ...(await identity()),
        id: "clean",
        emails: ["clean@example.invalid"],
        customerIds: ["cus_clean"],
        hmac: await suppressionHmac("clean@example.invalid", key),
      };
      const http: typeof fetch = (raw) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        return Promise.resolve(
          url.pathname === "/v1/subscriptions/sub_bad" ||
            url.searchParams.get("customer") === "cus_bad"
            ? new Response("", { status })
            : Response.json({ data: [], has_more: false }),
        );
      };
      const evidence = await readStripe({
        key: "synthetic",
        hmacKey: key,
        identities: [bad, clean],
        asOf: Date.now(),
        http,
        onFault: () => {},
      });
      assert.deepEqual(evidence.get(bad.id)?.coverageGaps, ["STRIPE_ID_UNRESOLVED"]);
      assert.equal(evidence.get(bad.id)?.complete, false);
      assert.deepEqual(evidence.get(clean.id)?.coverageGaps, []);
      assert.equal(evidence.get(clean.id)?.complete, true);
    });
for (const status of [401, 403, 429, 500, 503])
  void test(`specific provider ${status} remains a run-level failure`, async () => {
    const target = await identity();
    target.subscriptionIds = ["sub_bad"];
    const http: typeof fetch = (raw) => {
      const url = new URL(raw instanceof Request ? raw.url : raw);
      return Promise.resolve(
        url.pathname === "/v1/subscriptions/sub_bad"
          ? new Response("", { status })
          : Response.json({ data: [], has_more: false }),
      );
    };
    await assert.rejects(
      readStripe({
        key: "synthetic",
        hmacKey: key,
        identities: [target],
        asOf: Date.now(),
        http,
        wait: async () => {},
        onFault: () => {},
      }),
      new RegExp(
        status === 429
          ? "STRIPE_RATE_LIMIT_RETRIES_EXHAUSTED"
          : `STRIPE_READ_FAILED_HTTP_${status}`,
      ),
    );
  });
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
    if (url.pathname === "/v1/customers/search") {
      assert.equal(
        url.searchParams.get("query"),
        "email:" + JSON.stringify("erase@example.invalid"),
      );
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
      data: [
        {
          id: "ch_recent",
          customer: "cus_changed",
          created: 400,
          paid: true,
          refunded: false,
          invoice: { subscription: "sub_old", billing_reason: "subscription_cycle" },
        },
      ],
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
  assert.deepEqual(evidence.get(target.id), {
    live: 1,
    latest: 200000,
    paidChargesAfterErasure: 1,
    paidChargeIdsAfterErasure: ["ch_recent"],
    recentPaid: true,
    complete: true,
    coverageGaps: [],
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(faults, [
    { prefix: target.hmac.slice(0, 16), kind: "live_subscription" },
    { prefix: target.hmac.slice(0, 16), kind: "charge_after_erasure" },
  ]);
  target.checkoutChargeIds = ["ch_recent"];
  const conflict = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    onFault: () => {},
    http,
  });
  assert.deepEqual(conflict.get(target.id)?.coverageGaps, ["CHECKOUT_ORIGIN_CONFLICT"]);
  assert.equal(conflict.get(target.id)?.paidChargesAfterErasure, 0);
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
  assert.equal(evidence.get(target.id)?.complete, false);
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
  assert.equal(evidence.get(target.id)?.live, 0);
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
      cursor = url.searchParams.get("starting_after") ?? url.searchParams.get("page");
    if (url.pathname === "/v1/customers/search")
      return Response.json({
        data: cursor ? [] : [{ id: "cus_pages", email: "erase@example.invalid" }],
        has_more: !cursor,
        next_page: cursor ? null : "customer-next",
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
  assert.equal(calls, 8);
  assert.equal(state.get(target.id)?.live, 1);
  assert.equal(state.get(target.id)?.latest, 100000);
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
  assert.equal(attempts, 5); // exhausted global guest rate limit stops the run before Search/list fallback
});
void test("shared paid-charge observations stay per user but the public aggregate counts unique charges", async () => {
  const target = await identity(),
    other = { ...target, id: "other" };
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/charges" && url.searchParams.has("customer"))
      assert.ok(target.customerIds.includes(url.searchParams.get("customer") ?? ""));
    return Promise.resolve(
      Response.json(
        url.pathname === "/v1/charges"
          ? {
              data: [
                {
                  id: "ch_shared",
                  customer: "cus_changed",
                  created: 400,
                  paid: true,
                  refunded: false,
                  invoice: { subscription: "sub_shared", billing_reason: "subscription_cycle" },
                },
              ],
              has_more: false,
            }
          : url.pathname === "/v1/subscriptions"
            ? { data: [{ id: "sub_shared", created: 100, status: "canceled" }], has_more: false }
            : { data: [], has_more: false },
      ),
    );
  };
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target, other],
    asOf: 500000,
    http,
    onFault: () => {},
  });
  assert.equal(evidence.size, 2);
  const candidates: Candidate[] = [target, other].map((subject) => ({
    id: subject.id,
    hmac: subject.hmac,
    group: "held: unresolved coverage",
    activity: { any: false, noneSinceImport: null },
    liveSubscriptions: 0,
    paidChargesAfterErasure: evidence.get(subject.id)?.paidChargesAfterErasure ?? 0,
    paidChargeIdsAfterErasure: evidence.get(subject.id)?.paidChargeIdsAfterErasure ?? [],
    authorityCommitment: "fixture",
    blockers: ["SHARED_TOMBSTONE_HMAC"],
    changes: [],
  }));
  assert.ok(candidates.every((candidate) => candidate.paidChargesAfterErasure === 1));
  const receipt = publicReceipt({
    plan: { candidates, blockers: [] },
    key,
    source: "fixture",
    schema: "fixture",
    asOf: 500000,
  });
  assert.equal(receipt.paidChargesAfterErasure, 1);
  assert.equal(JSON.stringify(receipt).includes("ch_shared"), false);
});
void test("customer-less paid charges are matched by normalized billing email; unreadable guest coverage is explicit", async () => {
  const target = await identity();
  target.customerIds = [];
  const faults: unknown[] = [];
  let guestCalls = 0;
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/charges") {
      assert.equal(url.searchParams.has("customer"), false);
      guestCalls++;
      return Promise.resolve(
        Response.json({
          data: [
            {
              id: "ch_guest",
              customer: null,
              billing_details: { email: " ERASE@EXAMPLE.INVALID " },
              created: 400,
              paid: true,
              refunded: false,
              invoice: null,
            },
            { id: "ch_unpaid", customer: null, created: 400, paid: false, refunded: false },
          ],
          has_more: false,
        }),
      );
    }
    return Promise.resolve(Response.json({ data: [], has_more: false }));
  };
  const result = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    http,
    onFault: (fault) => faults.push(fault),
  });
  assert.equal(guestCalls, 1);
  assert.deepEqual(result.get(target.id)?.coverageGaps, ["CHARGE_ORIGIN_UNRESOLVED"]);
  assert.equal(result.get(target.id)?.recentPaid, true);
  assert.equal(result.get(target.id)?.paidChargesAfterErasure, 0);
  assert.equal(faults.length, 1);
  assert.equal(JSON.stringify(faults).includes("charge_origin_unresolved"), true);
  const forbidden: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    return url.pathname === "/v1/charges"
      ? Promise.resolve(new Response("", { status: 400 }))
      : http(raw);
  };
  const unchecked = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: 500000,
    http: forbidden,
    onFault: () => {},
  });
  assert.deepEqual(unchecked.get(target.id)?.coverageGaps, ["GUEST_CHARGES_UNCHECKED"]);
});
void test("one guest history scan is reused; per-user refreshes use inclusive cursor deltas and global unattributed counts", async () => {
  const target = await identity();
  target.customerIds = [];
  const other = {
    ...target,
    id: "other",
    emails: ["other@example.invalid"],
    hmac: await suppressionHmac("other@example.invalid", key),
  };
  const ledger = createGuestLedger(),
    windows: number[] = [];
  const now = Math.floor(Date.now() / 1000);
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/charges" && !url.searchParams.has("customer")) {
      windows.push(Number(url.searchParams.get("created[gte]")));
      return Promise.resolve(
        Response.json({
          data:
            windows.length === 1
              ? [
                  {
                    id: "ch_unattributed",
                    customer: null,
                    created: now - 100,
                    paid: true,
                    refunded: false,
                  },
                ]
              : [
                  {
                    id: "ch_late",
                    customer: null,
                    billing_details: { email: "OTHER@EXAMPLE.INVALID" },
                    created: now,
                    paid: true,
                    refunded: false,
                  },
                ],
          has_more: false,
        }),
      );
    }
    return Promise.resolve(Response.json({ data: [], has_more: false }));
  };
  const input = {
    key: "synthetic",
    hmacKey: key,
    identities: [target, other],
    asOf: Date.now(),
    http,
    onFault: () => {},
    guestLedger: ledger,
  };
  const initial = await readStripe(input);
  assert.deepEqual(initial.get(target.id)?.coverageGaps, []);
  assert.equal(ledger.unattributedPaidCharges, 1);
  assert.equal(ledger.state.kind, "ready");
  const cursor = ledger.state.kind === "ready" ? ledger.state.cursorSeconds : 0;
  await readStripe({ ...input, identities: [target] });
  const fresh = await readStripe({ ...input, identities: [other] });
  assert.equal(ledger.fullScans, 1);
  assert.equal(ledger.deltaScans, 2);
  assert.equal(windows[1], cursor);
  assert.ok((windows[2] ?? 0) >= cursor);
  assert.equal(ledger.unattributedPaidCharges, 1);
  assert.deepEqual(fresh.get(other.id)?.coverageGaps, ["CHARGE_ORIGIN_UNRESOLVED"]);
  assert.equal(ledger.matches.get(other.id)?.length, 1);
});
void test("case-insensitive customer search finds mixed-case live billing, rejects false positives and gaps failed search", async () => {
  const target = await identity();
  target.customerIds = [];
  const seen: string[] = [];
  const http: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    seen.push(url.pathname);
    if (url.pathname === "/v1/customers/search") {
      assert.equal(url.searchParams.get("query"), "email:" + JSON.stringify(target.emails[0]));
      return Promise.resolve(
        Response.json({
          data: [
            { id: "cus_case", email: "ERASE@Example.INVALID" },
            { id: "cus_other", email: "noterase@example.invalid" },
          ],
          has_more: false,
        }),
      );
    }
    if (url.pathname === "/v1/subscriptions") {
      assert.equal(url.searchParams.get("customer"), "cus_case");
      return Promise.resolve(
        Response.json({
          data: [{ id: "sub_case", created: 100, status: "active" }],
          has_more: false,
        }),
      );
    }
    return Promise.resolve(Response.json({ data: [], has_more: false }));
  };
  const state = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    http,
    onFault: () => {},
  });
  assert.equal(state.get(target.id)?.live, 1);
  assert.deepEqual(state.get(target.id)?.coverageGaps, []);
  assert.equal(seen.includes("/v1/customers"), false);
  const unsupported: typeof fetch = (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/customers/search")
      assert.equal(url.searchParams.get("query"), "email:" + JSON.stringify(target.emails[0]));
    return Promise.resolve(
      url.pathname === "/v1/customers/search"
        ? new Response("", { status: 400 })
        : Response.json({ data: [], has_more: false }),
    );
  };
  const fallback = await readStripe({
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    http: unsupported,
    onFault: () => {},
  });
  assert.deepEqual(fallback.get(target.id)?.coverageGaps, ["STRIPE_EMAIL_SEARCH_UNCHECKED"]);
});
void test("receipt SHA is standard and encrypted targets authenticate", () => {
  assert.equal(sha("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const payload = { targets: [{ id: "synthetic-id", hmac: "synthetic-hmac" }] };
  const bytes = sealPlan(payload, key);
  assert.deepEqual(openPlan(bytes, key), payload);
  assert.equal(bytes.includes("synthetic-id"), false);
  assert.throws(() => openPlan(bytes, "wrong-key"));
  assert.throws(() => openPlan(bytes, key, "rails-evidence"));
  const rails = sealPlan(payload, key, "rails-evidence");
  assert.throws(() => openPlan(rails, key));
  assert.deepEqual(openPlan(rails, key, "rails-evidence"), payload);
  assert.equal(sha({ b: 2, a: 1 }), sha({ a: 1, b: 2 }));
});
void test("guest JSON shape mismatch is a run-level error, never an unchecked coverage gap", async () => {
  await assert.rejects(
    readStripe({
      key: "synthetic",
      hmacKey: key,
      identities: [await identity()],
      asOf: Date.now(),
      onFault: () => {},
      http: async () =>
        Response.json({ data: [{ id: "bad", invoice: { unexpected: true } }], has_more: false }),
    }),
    /STRIPE_GUEST_SHAPE_INVALID/,
  );
});
void test("a ready ledger still repeats email customer Search and finds newly created billing", async () => {
  const target = await identity();
  target.customerIds = [];
  const ledger = createGuestLedger();
  let searches = 0;
  const http: typeof fetch = async (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname === "/v1/customers/search") {
      searches++;
      return Response.json({
        data: searches > 1 ? [{ id: "cus_new", email: target.emails[0] }] : [],
        has_more: false,
      });
    }
    return Response.json(
      url.pathname === "/v1/subscriptions" && url.searchParams.get("customer") === "cus_new"
        ? { data: [{ id: "sub_new", created: 100, status: "active" }], has_more: false }
        : { data: [], has_more: false },
    );
  };
  const input = {
    key: "synthetic",
    hmacKey: key,
    identities: [target],
    asOf: Date.now(),
    onFault: () => {},
    http,
    guestLedger: ledger,
  };
  assert.equal((await readStripe(input)).get(target.id)?.live, 0);
  assert.equal((await readStripe(input)).get(target.id)?.live, 1);
  assert.equal(searches, 2);
});
