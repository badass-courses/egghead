// The S5 runner's outside reads and its one Stripe write, over fakes:
// the scoped Stripe client, the Rails reader and the per-customer gather
// (s5-runner-scoping.svx §1, §2 step 4).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerMarkerMetadata } from "@egghead/core/owner-timeline";
import type { RosterFacts } from "../apps/web/src/subscriptions/handover-adoption";
import { gatherCustomer, type FactsPorts } from "./team-handover-facts";
import type { WriteEffect } from "./team-handover-loop";
import {
  parseRailsFacts,
  psqlEnv,
  RailsReadError,
  railsFactsSql,
  readRailsFacts,
  type RailsSubscriptionFacts,
} from "./team-handover-rails";
import {
  createRunnerStripe,
  MAX_LIST_PAGES,
  RunnerStripeReadError,
  RunnerStripeScopeError,
} from "./team-handover-stripe";

const NOW = 1_800_000_000;
const DATE = new Date(NOW * 1000).toUTCString();
const CUSTOMER = "cus_facts";
const SUB = "sub_team";
const DAY = 24 * 60 * 60;

type Sent = { readonly url: URL; readonly init: RequestInit | undefined };
/** A fake Stripe: `route` answers each request; every request is recorded. */
function fakeFetch(route: (url: URL, init: RequestInit | undefined) => Response) {
  const sent: Sent[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    sent.push({ url, init });
    return route(url, init);
  };
  return { request, sent };
}
const json = (body: unknown, status = 200, date: string | null = DATE) =>
  new Response(JSON.stringify(body), {
    status,
    headers: date === null ? {} : { date, "content-type": "application/json" },
  });

const markerWrite = (metadata: Record<string, string>): WriteEffect => ({
  type: "write_marker",
  customerId: CUSTOMER,
  generation: 1,
  timeline: [
    { owner: "rails", since: 0 },
    { owner: "cb", since: NOW + 900 },
  ],
  metadata,
  idempotencyKey: "egghead-owner-cus_facts-1-0",
  notAfter: NOW + 720,
});
const MARKER = ownerMarkerMetadata(
  [
    { owner: "rails", since: 0 },
    { owner: "cb", since: NOW + 900 },
  ],
  1,
);

// ---------------------------------------------------------------------------
// The Stripe client

await test("stripe: the marker write sends only the three marker keys, with the idempotency key, and reads Stripe's time", async () => {
  const { request, sent } = fakeFetch(() => json({ id: CUSTOMER, metadata: MARKER }));
  const stripe = createRunnerStripe("sk_test_x", request);
  const result = await stripe.writeMarker(markerWrite(MARKER));
  assert.equal(result.status, "ok");
  assert.ok(result.status === "ok");
  assert.equal(result.landedAt, NOW, "Stripe's Date header, not our clock");
  assert.equal(result.marker.generation, 1);
  assert.equal(sent.length, 1);
  const [only] = sent;
  assert.ok(only);
  assert.equal(only.init?.method, "POST");
  assert.equal(only.url.pathname, `/v1/customers/${CUSTOMER}`);
  const headers = new Headers(only.init?.headers);
  assert.equal(headers.get("idempotency-key"), "egghead-owner-cus_facts-1-0");
  const sentBody = only.init?.body;
  assert.ok(sentBody instanceof URLSearchParams);
  const body = sentBody;
  assert.deepEqual(
    [...body.keys()].toSorted(),
    Object.keys(MARKER)
      .map((key) => `metadata[${key}]`)
      .toSorted(),
  );
});

await test("stripe: anything but the marker never leaves: other metadata keys, other paths", async () => {
  const { request, sent } = fakeFetch(() => json({}));
  const stripe = createRunnerStripe("sk_test_x", request);
  await assert.rejects(
    stripe.writeMarker(markerWrite({ ...MARKER, email: "ada@example.com" })),
    RunnerStripeScopeError,
  );
  await assert.rejects(stripe.writeMarker(markerWrite({})), RunnerStripeScopeError);
  await assert.rejects(
    stripe.writeMarker({ ...markerWrite(MARKER), customerId: "cus_x/../../charges" }),
    RunnerStripeScopeError,
  );
  await assert.rejects(stripe.readLive("cus_x/../../charges"), RunnerStripeScopeError);
  await assert.rejects(stripe.invoiceStatus("ch_notaninvoice"), RunnerStripeScopeError);
  assert.equal(sent.length, 0);
});

await test("stripe: write failures are classified, and an unknown outcome is a timeout to read back", async () => {
  const cases: [Response | Error, string][] = [
    [json({}, 409), "key_in_use"],
    [json({}, 429), "rate_limited"],
    [json({}, 503), "server_error"],
    [json({}, 400), "client_error"],
    [new Error("socket hang up"), "timeout"],
    [new Response("not json", { status: 200, headers: { date: DATE } }), "timeout"],
  ];
  const results = await Promise.all(
    cases.map(async ([answer]) => {
      const request: typeof fetch = async () => {
        if (answer instanceof Error) throw answer;
        return answer;
      };
      return createRunnerStripe("sk_test_x", request).writeMarker(markerWrite(MARKER));
    }),
  );
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, "failed");
    assert.ok(result.status === "failed");
    assert.equal(result.failure, cases[index]?.[1]);
  }
  // Ruling H: an answer without a Date header carries no Stripe time; the loop reads it back.
  const undated = await createRunnerStripe("sk_test_x", async () =>
    json({ id: CUSTOMER, metadata: MARKER }, 200, null),
  ).writeMarker(markerWrite(MARKER));
  assert.ok(undated.status === "ok");
  assert.equal(undated.landedAt, null);
});

await test("stripe: a failed read names a status or code, never Stripe's body; no Date header is no Stripe time", async () => {
  const leaky = fakeFetch(() => json({ error: { message: "ada@example.com card 4242" } }, 402));
  const error = await createRunnerStripe("sk_test_x", leaky.request)
    .readLive(CUSTOMER)
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof RunnerStripeReadError);
  assert.equal(error.message, "Stripe read failed: 402");
  const undated = fakeFetch(() => json({ id: CUSTOMER, metadata: {} }, 200, null));
  // Ruling H: no Date header is no Stripe time, never CourseBuilder's clock.
  const read = await createRunnerStripe("sk_test_x", undated.request).readLive(CUSTOMER);
  assert.equal(read.landedAt, null);
  const deleted = fakeFetch(() => json({ id: CUSTOMER, deleted: true }));
  await assert.rejects(createRunnerStripe("sk_test_x", deleted.request).readLive(CUSTOMER), {
    message: "Stripe read failed: customer-unavailable",
  });
});

await test("stripe: lists page through, and one longer than the page cap is an unreadable fact", async () => {
  let pages = 0;
  const endless = fakeFetch(() => {
    pages += 1;
    return json({ data: [{ id: `sub_${pages}` }], has_more: true });
  });
  await assert.rejects(createRunnerStripe("sk_test_x", endless.request).subscriptions(CUSTOMER), {
    message: "Stripe read failed: list-too-long",
  });
  assert.equal(pages, MAX_LIST_PAGES);
  const two = fakeFetch((url) =>
    url.searchParams.get("starting_after") === "sub_1"
      ? json({ data: [{ id: "sub_2" }], has_more: false })
      : json({ data: [{ id: "sub_1" }], has_more: true }),
  );
  const all = await createRunnerStripe("sk_test_x", two.request).subscriptions(CUSTOMER);
  assert.deepEqual(all, [{ id: "sub_1" }, { id: "sub_2" }]);
  assert.equal(two.sent[0]?.url.searchParams.get("status"), "all", "ended subscriptions included");
});

await test("stripe: the newest event is this customer's only, by object id or customer field", async () => {
  const { request, sent } = fakeFetch(() =>
    json({
      data: [
        { id: "evt_1", created: NOW - 50, data: { object: { id: "in_1", customer: "cus_other" } } },
        { id: "evt_2", created: NOW - 300, data: { object: { id: "in_2", customer: CUSTOMER } } },
        { id: "evt_3", created: NOW - 100, data: { object: { id: CUSTOMER } } },
        {
          id: "evt_4",
          created: NOW - 90,
          data: { object: { id: "sub_9", customer: { id: CUSTOMER } } },
        },
      ],
      has_more: false,
    }),
  );
  const stripe = createRunnerStripe("sk_test_x", request);
  assert.equal(await stripe.lastEventAt(CUSTOMER, NOW - 3600), NOW - 90);
  assert.equal(sent[0]?.url.searchParams.get("created[gte]"), String(NOW - 3600));
  const quiet = fakeFetch(() => json({ data: [], has_more: false }));
  assert.equal(await createRunnerStripe("sk_test_x", quiet.request).lastEventAt(CUSTOMER, 0), null);
});

await test("stripe: the default portal configuration's prices", async () => {
  const { request } = fakeFetch(() =>
    json({
      data: [
        {
          features: {
            subscription_update: {
              enabled: true,
              products: [{ prices: ["price_m", "price_y"] }, { prices: ["price_t"] }],
            },
          },
        },
      ],
    }),
  );
  assert.deepEqual(
    [...(await createRunnerStripe("sk_test_x", request).defaultPortalPrices())].toSorted(),
    ["price_m", "price_t", "price_y"],
  );
});

// ---------------------------------------------------------------------------
// The Rails reader

/** psql output with two Rails rows for one Stripe subscription. */
const twice = async () =>
  `${JSON.stringify({ sourceId: "1", stripeSubscriptionId: SUB, status: "active", holders: 1, holderIds: ["1"], ownerHolders: 1 })}\n${JSON.stringify({ sourceId: "2", stripeSubscriptionId: SUB, status: "active", holders: 1, holderIds: ["1"], ownerHolders: 1 })}`;
/** psql output naming a subscription nobody asked for. */
const stray = async () =>
  JSON.stringify({
    sourceId: "1",
    stripeSubscriptionId: "sub_else",
    status: "active",
    holders: 1,
    holderIds: ["1"],
    ownerHolders: 1,
  });

await test("rails: the query is read-only and interpolates only validated subscription ids", () => {
  const sql = railsFactsSql([SUB, "sub_other"]);
  assert.match(sql, /^BEGIN READ ONLY;/);
  assert.match(sql, /COMMIT;$/);
  assert.match(sql, /IN \('sub_team','sub_other'\)/);
  assert.match(sql, /r\.name = 'account_member'/);
  for (const bad of [
    [],
    ["sub_x'); DROP TABLE users; --"],
    ["cus_x"],
    Array.from({ length: 21 }, () => SUB),
  ])
    assert.throws(() => railsFactsSql(bad));
});

await test("rails: rows parse into enabled flags and holders; collisions and strays throw; TLS and read-only are set", async () => {
  let env: Record<string, string> = {};
  const exec = async (_sql: string, given: Record<string, string>) => {
    env = given;
    return [
      JSON.stringify({
        sourceId: "9001",
        stripeSubscriptionId: SUB,
        status: "active",
        holders: 2,
        holderIds: ["1", "2"],
        ownerHolders: 1,
      }),
      JSON.stringify({
        sourceId: "9002",
        stripeSubscriptionId: "sub_old",
        status: "canceled",
        holders: 0,
        holderIds: [],
        ownerHolders: 0,
      }),
      "",
    ].join("\n");
  };
  const facts = await readRailsFacts({
    url: "postgres://reader:secret@rails.example:6543/egghead",
    certificate: "/ca.pem",
    stripeSubscriptionIds: [SUB, "sub_old"],
    exec,
  });
  assert.deepEqual(facts.get(SUB), {
    sourceId: "9001",
    stripeSubscriptionId: SUB,
    railsEnabled: true,
    holders: 2,
    holderIds: ["1", "2"],
    ownerHolders: 1,
  });
  assert.equal(facts.get("sub_old")?.railsEnabled, false);
  assert.equal(env["PGSSLMODE"], "verify-full");
  assert.equal(env["PGOPTIONS"], "-c default_transaction_read_only=on");
  assert.equal(env["PGPASSWORD"], "secret");
  await assert.rejects(
    readRailsFacts({
      url: "postgres://r@h/db",
      certificate: "c",
      stripeSubscriptionIds: [SUB],
      exec: twice,
    }),
    /Several Rails rows/,
  );
  await assert.rejects(
    readRailsFacts({
      url: "postgres://r@h/db",
      certificate: "c",
      stripeSubscriptionIds: [SUB],
      exec: stray,
    }),
    /another subscription/,
  );
  await assert.rejects(
    readRailsFacts({ url: "mysql://r@h/db", certificate: "c", stripeSubscriptionIds: [SUB], exec }),
    /Postgres/,
  );
});

// ---------------------------------------------------------------------------
// The gather

const teamSubscription = (overrides: Record<string, unknown> = {}) => ({
  id: SUB,
  object: "subscription",
  status: "active",
  customer: CUSTOMER,
  created: NOW - 400 * DAY,
  current_period_end: NOW + 14 * DAY,
  latest_invoice: "in_last",
  items: { data: [{ quantity: 3, price: { id: "price_m", recurring: { interval: "month" } } }] },
  metadata: { bulk: "true" },
  ...overrides,
});
const emptyList = { list: async () => ({ data: [], has_more: false }) };

function gatherPorts(
  setup: {
    subscriptions?: readonly unknown[];
    rails?: ReadonlyMap<string, RailsSubscriptionFacts>;
    /** The imported roster's Rails user ids (default: the Rails holder, "1"). */
    roster?: readonly (string | null)[] | null;
    /** What an operator changed on the team here (default: nothing). */
    here?: Pick<RosterFacts, "changedIds" | "changed" | "people" | "ownerIsMember">;
    /** Rails users who have an account here (default: all). */
    accounts?: readonly string[];
    customer?: unknown;
    fail?: "live" | "rails";
    /** Stripe sent no Date header with the live read. */
    undated?: boolean;
  } = {},
): FactsPorts {
  return {
    now: () => NOW,
    stripe: {
      readLive: async () => {
        if (setup.fail === "live") throw new RunnerStripeReadError("503");
        return {
          marker: {
            timeline: [{ owner: "rails", since: 0 }],
            generation: 0,
            source: "absent",
            mirrorMismatch: false,
          },
          landedAt: setup.undated === true ? null : NOW,
        };
      },
      customer: async () =>
        setup.customer ?? { id: CUSTOMER, discount: null, email: "ada@example.com" },
      subscriptions: async () => [...(setup.subscriptions ?? [teamSubscription()])],
      lastEventAt: async () => NOW - 2 * DAY,
      invoiceStatus: async () => "paid",
      defaultPortalPrices: async () => new Set(["price_m"]),
      billing: {
        invoices: emptyList,
        invoiceItems: emptyList,
        subscriptionSchedules: emptyList,
        charges: emptyList,
        disputes: emptyList,
        refunds: emptyList,
      },
    },
    roster: async () => {
      const rosterIds = setup.roster === undefined ? ["1"] : setup.roster;
      const here = setup.here ?? { changedIds: [], changed: 0, people: 99, ownerIsMember: false };
      return rosterIds && { rosterIds, ...here };
    },
    withoutAccount: async (railsUserIds) =>
      railsUserIds.filter((railsId) => setup.accounts?.includes(railsId) === false).length,
    rails: async () => {
      if (setup.fail === "rails") throw new Error("connection refused for reader@rails");
      return (
        setup.rails ??
        new Map([
          [
            SUB,
            {
              sourceId: "9001",
              stripeSubscriptionId: SUB,
              railsEnabled: true,
              holders: 1,
              holderIds: ["1"],
              ownerHolders: 1,
            },
          ],
        ])
      );
    },
  };
}
const CANDIDATE = {
  customerId: CUSTOMER,
  stripeSubscriptionId: SUB,
  railsSourceId: "9001",
  productId: "pro",
};

await test("gather: one fresh snapshot feeds the machine, adoption and the canary rules", async () => {
  const facts = await gatherCustomer(gatherPorts(), CANDIDATE);
  assert.ok(facts.ok);
  assert.deepEqual(facts.transition.subscriptions, [
    {
      subscriptionId: SUB,
      status: "active",
      paidThroughAt: NOW + 14 * DAY,
      seats: { quantity: 3, holders: 1 },
      railsEnabled: true,
      team: { seatsProjectedToCb: true, pendingSeatChange: false },
    },
  ]);
  assert.equal(facts.transition.lastStripeEventAt, NOW - 2 * DAY);
  assert.equal(facts.transition.acceptAccessChange, false);
  assert.equal(facts.transition.billingInFlight.complete, true);
  assert.equal(facts.adoption.railsHolders, 1);
  assert.equal(facts.adoption.snapshot.stripeSubscriptionId, SUB);
  assert.equal(facts.adoption.snapshot.seats, 3);
  assert.equal(facts.adoption.billingInFlight, false);
  assert.deepEqual(facts.canary, {
    customerId: CUSTOMER,
    subscriptionId: SUB,
    people: 1,
    withoutAccount: 0,
    seats: 3,
    ownerOnly: true,
    ownerIsMember: true,
    membersMapped: true,
    hasDiscount: false,
    scheduleAttached: false,
    billingInFlight: false,
    interval: "month",
    priceInPortal: true,
    lastInvoicePaid: true,
    renewsAt: NOW + 14 * DAY,
    railsTeams: 1,
  });
});

await test("gather: an ended second subscription is a fact too; its missing Rails row grants nothing", async () => {
  const ended = teamSubscription({
    id: "sub_old",
    status: "canceled",
    current_period_end: NOW - 90 * DAY,
  });
  const facts = await gatherCustomer(
    gatherPorts({ subscriptions: [teamSubscription(), ended] }),
    CANDIDATE,
  );
  assert.ok(facts.ok);
  assert.deepEqual(facts.transition.subscriptions[1], {
    subscriptionId: "sub_old",
    status: "canceled",
    paidThroughAt: NOW - 90 * DAY,
    seats: { quantity: 3, holders: 0 },
    railsEnabled: false,
    team: null,
  });
  assert.equal(facts.canary?.railsTeams, 1, "an ended one Rails grants nothing from is no team");
});

await test("gather: a customer with two Rails-enabled team subscriptions counts both (chunk 3 r1 item 4)", async () => {
  const second = teamSubscription({ id: "sub_second" });
  const rails = new Map(
    [SUB, "sub_second"].map((id, index) => [
      id,
      {
        sourceId: String(9001 + index),
        stripeSubscriptionId: id,
        railsEnabled: true,
        holders: 1,
        holderIds: ["1"],
        ownerHolders: 1,
      },
    ]),
  );
  const facts = await gatherCustomer(
    gatherPorts({ subscriptions: [teamSubscription(), second], rails }),
    CANDIDATE,
  );
  assert.ok(facts.ok);
  assert.equal(facts.canary?.railsTeams, 2);
});

await test("gather: an owner who isn't one of the members is canary 1's owner-not-member (chunk 3 r1 item 10)", async () => {
  const rails = new Map([
    [
      SUB,
      {
        sourceId: "9001",
        stripeSubscriptionId: SUB,
        railsEnabled: true,
        holders: 2,
        holderIds: ["1", "2"],
        ownerHolders: 0,
      },
    ],
  ]);
  const facts = await gatherCustomer(gatherPorts({ rails }), CANDIDATE);
  assert.ok(facts.ok);
  assert.equal(facts.canary?.ownerIsMember, false);
  assert.equal(facts.canary?.people, 2);
});

await test("gather: a discount, a schedule, an owner with members and an unpaid invoice show in the canary facts", async () => {
  const ports = gatherPorts({
    subscriptions: [
      teamSubscription({
        schedule: "sub_sched_1",
        discounts: ["di_1"],
        items: {
          data: [{ quantity: 3, price: { id: "price_y", recurring: { interval: "year" } } }],
        },
      }),
    ],
    rails: new Map([
      [
        SUB,
        {
          sourceId: "9001",
          stripeSubscriptionId: SUB,
          railsEnabled: true,
          holders: 3,
          holderIds: ["1", "2", "3"],
          ownerHolders: 1,
        },
      ],
    ]),
  });
  const facts = await gatherCustomer(
    { ...ports, stripe: { ...ports.stripe, invoiceStatus: async () => "open" } },
    CANDIDATE,
  );
  assert.ok(facts.ok);
  assert.equal(facts.canary?.ownerOnly, false);
  assert.equal(facts.canary?.ownerIsMember, true, "3 holders, the owner one of them");
  assert.equal(facts.canary?.hasDiscount, true);
  assert.equal(facts.canary?.scheduleAttached, true);
  assert.equal(facts.canary?.interval, "year");
  assert.equal(facts.canary?.priceInPortal, false);
  assert.equal(facts.canary?.lastInvoicePaid, false);
  // A discount on the customer counts as much as one on the subscription.
  const customerDiscounted = await gatherCustomer(
    gatherPorts({ customer: { id: CUSTOMER, discount: { id: "di_customer" } } }),
    CANDIDATE,
  );
  assert.ok(customerDiscounted.ok);
  assert.equal(customerDiscounted.canary?.hasDiscount, true);
});

await test("gather: a fact it can't read is a hold with a value-free code, never a default", async () => {
  const cases: [FactsPorts, string][] = [
    [gatherPorts({ fail: "live" }), "stripe-503"],
    [gatherPorts({ fail: "rails" }), "facts-unreadable"],
    [gatherPorts({ subscriptions: [] }), "team-subscription-missing"],
    [
      gatherPorts({ subscriptions: [teamSubscription({ customer: "cus_other" })] }),
      "subscription-customer-mismatch",
    ],
    [gatherPorts({ rails: new Map() }), "rails-row-missing"],
    [
      gatherPorts({
        rails: new Map([
          [
            SUB,
            {
              sourceId: "9999",
              stripeSubscriptionId: SUB,
              railsEnabled: true,
              holders: 1,
              holderIds: ["1"],
              ownerHolders: 1,
            },
          ],
        ]),
      }),
      "rails-source-mismatch",
    ],
    [
      gatherPorts({ subscriptions: [teamSubscription({ status: "frozen" })] }),
      "stripe-status-unknown",
    ],
    [gatherPorts({ subscriptions: [{ id: "not a sub" }] }), "facts-shape"],
    // Ruling H: the lookback and snapshot are Stripe time; no Date header, no facts.
    [gatherPorts({ undated: true }), "stripe-time-missing"],
  ];
  const results = await Promise.all(cases.map(([ports]) => gatherCustomer(ports, CANDIDATE)));
  for (const [index, result] of results.entries())
    assert.deepEqual(result, { ok: false, missing: cases[index]?.[1] });
});

// ---------------------------------------------------------------------------
// Chunk 3 r1 items 12 and 19

const railsLine = (status: string) =>
  JSON.stringify({
    sourceId: "9001",
    stripeSubscriptionId: SUB,
    status,
    holders: 2,
    holderIds: ["1", "2"],
    ownerHolders: 1,
  });

await test("rails: a known disabled status is disabled; one Rails isn't known to use is unreadable (item 12)", () => {
  for (const status of ["trialing", "active", "past_due"])
    assert.equal(parseRailsFacts(railsLine(status), [SUB]).get(SUB)?.railsEnabled, true, status);
  for (const status of ["unpaid", "canceled", "paused", "incomplete", "incomplete_expired"])
    assert.equal(parseRailsFacts(railsLine(status), [SUB]).get(SUB)?.railsEnabled, false, status);
  for (const status of ["cancelled", "Active", "suspended"])
    assert.throws(
      () => parseRailsFacts(railsLine(status), [SUB]),
      (error: unknown) => error instanceof RailsReadError && error.code === "status-unknown",
      status,
    );
  // A tag psql might print is never read as a row.
  assert.throws(() => parseRailsFacts(`BEGIN\n${railsLine("active")}\nCOMMIT`, [SUB]));
});

await test("gather: an unknown Rails status holds the customer as rails-status-unknown (item 12)", async () => {
  const facts = await gatherCustomer(
    { ...gatherPorts(), rails: async (ids) => parseRailsFacts(railsLine("suspended"), ids) },
    CANDIDATE,
  );
  assert.deepEqual(facts, { ok: false, missing: "rails-status-unknown" });
});

await test("rails: the psql child gets PATH, NODE_ENV and the connection, nothing else (item 19)", () => {
  const env = psqlEnv(
    {
      NODE_ENV: "production",
      PATH: "/usr/bin",
      HANDOVER_STRIPE_KEY: "rk_live_x",
      DATABASE_URL: "mysql://u:p@h/db",
      PGSERVICE: "elsewhere",
      PGSSLMODE: "disable",
    },
    { PGHOST: "rails.example", PGSSLMODE: "verify-full" },
  );
  assert.deepEqual(env, {
    NODE_ENV: "production",
    PATH: "/usr/bin",
    PGHOST: "rails.example",
    PGSSLMODE: "verify-full",
    PGPASSFILE: "/dev/null",
    PGSERVICEFILE: "/dev/null",
  });
});

// ---------------------------------------------------------------------------
// Chunk 3 r1 item 11

await test("stripe: a dispute or refund event counts through its charge or payment intent's customer (item 11)", async () => {
  const { request, sent } = fakeFetch((url) => {
    if (url.pathname === "/v1/events")
      return json({
        data: [
          { id: "evt_1", created: NOW - 40, data: { object: { id: "du_1", charge: "ch_theirs" } } },
          { id: "evt_2", created: NOW - 60, data: { object: { id: "re_1", charge: "ch_ours" } } },
          { id: "evt_3", created: NOW - 70, data: { object: { id: "du_2", charge: "ch_ours" } } },
          {
            id: "evt_4",
            created: NOW - 80,
            data: { object: { id: "du_3", charge: null, payment_intent: "pi_ours" } },
          },
          { id: "evt_5", created: NOW - 20, data: { object: { id: "prod_1" } } },
        ],
        has_more: false,
      });
    if (url.pathname === "/v1/charges/ch_ours") return json({ id: "ch_ours", customer: CUSTOMER });
    if (url.pathname === "/v1/charges/ch_theirs")
      return json({ id: "ch_theirs", customer: "cus_other" });
    if (url.pathname === "/v1/payment_intents/pi_ours")
      return json({ id: "pi_ours", customer: CUSTOMER });
    return json({ error: "not found" }, 404);
  });
  const stripe = createRunnerStripe("sk_test_x", request);
  // The refund on our charge, not the newer dispute on someone else's.
  assert.equal(await stripe.lastEventAt(CUSTOMER, NOW - 3600), NOW - 60);
  // Each link read once, and again never in the same run.
  const linkReads = () =>
    sent.filter(({ url }) => url.pathname !== "/v1/events").map(({ url }) => url.pathname);
  assert.deepEqual(linkReads().toSorted(), [
    "/v1/charges/ch_ours",
    "/v1/charges/ch_theirs",
    "/v1/payment_intents/pi_ours",
  ]);
  assert.equal(await stripe.lastEventAt(CUSTOMER, NOW - 3600), NOW - 60);
  assert.equal(linkReads().length, 3);
  // The payment intent alone counts too.
  const intentOnly = fakeFetch((url) =>
    url.pathname === "/v1/events"
      ? json({
          data: [
            {
              id: "evt_6",
              created: NOW - 5,
              data: { object: { id: "du_4", payment_intent: "pi_ours" } },
            },
          ],
          has_more: false,
        })
      : json({ id: "pi_ours", customer: CUSTOMER }),
  );
  assert.equal(
    await createRunnerStripe("sk_test_x", intentOnly.request).lastEventAt(CUSTOMER, NOW - 3600),
    NOW - 5,
  );
});

await test("stripe: a charge link that won't resolve is unreadable, never quiet (item 11)", async () => {
  const events = (charge: string) =>
    json({
      data: [{ id: "evt_1", created: NOW - 40, data: { object: { id: "du_1", charge } } }],
      has_more: false,
    });
  const missing = fakeFetch((url) =>
    url.pathname === "/v1/events" ? events("ch_gone") : json({ error: "gone" }, 404),
  );
  await assert.rejects(
    createRunnerStripe("sk_test_x", missing.request).lastEventAt(CUSTOMER, NOW - 3600),
    { message: "Stripe read failed: 404" },
  );
  const strange = fakeFetch(() => events("src_1"));
  await assert.rejects(
    createRunnerStripe("sk_test_x", strange.request).lastEventAt(CUSTOMER, NOW - 3600),
    { message: "Stripe read failed: event-link-unreadable" },
  );
  // A charge that doesn't say whose it is fails closed (chunk 3 r2 item 11).
  const unsaid = fakeFetch((url) =>
    url.pathname === "/v1/events" ? events("ch_1") : json({ id: "ch_1", amount: 100 }),
  );
  await assert.rejects(
    createRunnerStripe("sk_test_x", unsaid.request).lastEventAt(CUSTOMER, NOW - 3600),
    { message: "Stripe read failed: event-link-shape" },
  );
  // An explicit null is a guest charge: no customer's, so not ours.
  const guest = fakeFetch((url) =>
    url.pathname === "/v1/events" ? events("ch_1") : json({ id: "ch_1", customer: null }),
  );
  assert.equal(
    await createRunnerStripe("sk_test_x", guest.request).lastEventAt(CUSTOMER, NOW - 3600),
    null,
  );
});

await test("stripe: a paid invoice's lines past its first page are read to the end, within the bound (4c r1 B1)", async () => {
  const line = (n: number) => ({ id: `il_${n}`, type: "subscription", subscription: SUB });
  const invoice = { id: "in_long", status: "paid", lines: { has_more: true, data: [line(0)] } };
  const short = { id: "in_short", status: "paid", lines: { has_more: false, data: [line(9)] } };
  const { request, sent } = fakeFetch((url) => {
    if (url.pathname === "/v1/invoices") return json({ data: [invoice, short], has_more: false });
    if (url.pathname === "/v1/invoices/in_long/lines") {
      const after = url.searchParams.get("starting_after");
      return after === null
        ? json({ data: [line(0), line(1)], has_more: true })
        : json({ data: [line(2)], has_more: false });
    }
    return json({}, 404);
  });
  const stripe = createRunnerStripe("sk_test_x", request);
  const [long, other] = await stripe.paidInvoicesSince(SUB, NOW);
  assert.deepEqual(Reflect.get(Object(long), "lines"), {
    has_more: false,
    data: [line(0), line(1), line(2)],
  });
  assert.deepEqual(other, short, "a complete invoice is untouched");
  assert.deepEqual(
    sent.map(({ url }) => url.pathname),
    ["/v1/invoices", "/v1/invoices/in_long/lines", "/v1/invoices/in_long/lines"],
  );
  // Lines that never end are a failed read, never a partial list.
  const endless = fakeFetch((url) =>
    url.pathname === "/v1/invoices"
      ? json({ data: [invoice], has_more: false })
      : json({ data: [line(1)], has_more: true }),
  );
  await assert.rejects(
    createRunnerStripe("sk_test_x", endless.request).paidInvoicesSince(SUB, NOW),
    (error) => error instanceof RunnerStripeReadError && error.code === "list-too-long",
  );
  assert.equal(endless.sent.length, 1 + MAX_LIST_PAGES);
});

// ---------------------------------------------------------------------------
// Chunk 3 r1 item 15: one shared, incremental, bounded events read

await test("stripe: every events read re-reads its whole window, so a late event in an earlier second is caught (final r1 D1)", async () => {
  let feed = [
    { id: "evt_a", created: NOW - 100, data: { object: { id: "in_1", customer: "cus_a" } } },
    { id: "evt_b", created: NOW - 50, data: { object: { id: "in_2", customer: "cus_b" } } },
  ];
  const { request, sent } = fakeFetch((url) => {
    const gte = Number(url.searchParams.get("created[gte]"));
    return json({ data: feed.filter((event) => event.created >= gte), has_more: false });
  });
  const stripe = createRunnerStripe("sk_test_x", request);
  const windows = () =>
    sent
      .filter(({ url }) => url.pathname === "/v1/events")
      .map(({ url }) => Number(url.searchParams.get("created[gte]")));
  assert.equal(await stripe.lastEventAt("cus_a", NOW - 3600), NOW - 100);
  assert.equal(await stripe.lastEventAt("cus_c", NOW - 3600), null);
  // An event created before the newest seen turns up only now.
  feed = [
    ...feed,
    { id: "evt_late", created: NOW - 80, data: { object: { id: "in_3", customer: "cus_c" } } },
  ];
  assert.equal(await stripe.lastEventAt("cus_c", NOW - 3600), NOW - 80, "the late event counts");
  // Every read asks for its own whole window, never a narrower one.
  assert.equal(await stripe.lastEventAt("cus_a", NOW - 75), null);
  assert.deepEqual(windows(), [NOW - 3600, NOW - 3600, NOW - 3600, NOW - 75]);
});

await test("stripe: the events read takes 10 pages, and past them fails closed list-too-long (item 15)", async () => {
  const paged = (pages: number) =>
    fakeFetch((url) => {
      const after = url.searchParams.get("starting_after");
      const page = after === null ? 1 : Number(after.replace("evt_p", "")) + 1;
      return json({
        data: [{ id: `evt_p${page}`, created: NOW - page, data: { object: { id: "prod_1" } } }],
        has_more: page < pages,
      });
    });
  const ten = paged(10);
  assert.equal(
    await createRunnerStripe("sk_test_x", ten.request).lastEventAt(CUSTOMER, NOW - 3600),
    null,
  );
  assert.equal(ten.sent.length, 10);
  const eleven = paged(11);
  await assert.rejects(
    createRunnerStripe("sk_test_x", eleven.request).lastEventAt(CUSTOMER, NOW - 3600),
    { message: "Stripe read failed: list-too-long" },
  );
  assert.equal(eleven.sent.length, 10, "never an eleventh page");
});

// ---------------------------------------------------------------------------
// PR 189 M1: seats are projected only when the roster is Rails' members, by identity

await test("facts: seatsProjectedToCb is the roster-by-identity comparison, not a constant (PR 189 M1)", async () => {
  const projected = async (roster: readonly (string | null)[] | null) => {
    const facts = await gatherCustomer(gatherPorts({ roster }), CANDIDATE);
    if (!facts.ok) return facts.missing;
    const team = facts.transition.subscriptions.find((row) => row.subscriptionId === SUB);
    return team?.team?.seatsProjectedToCb;
  };
  assert.equal(await projected(["1"]), true, "Rails' holder is the roster");
  assert.equal(await projected(["2"]), false, "same count, another person");
  assert.equal(await projected([null]), false, "a roster member with no Rails id");
  assert.equal(await projected([]), false, "nobody imported");
  assert.equal(await projected(null), "roster-truncated");
});

await test("facts: a member Rails lists who has no account here is counted, and only then", async () => {
  const count = async (setup: Parameters<typeof gatherPorts>[0]) =>
    (await gatherCustomer(gatherPorts(setup), CANDIDATE)).canary?.withoutAccount;
  const rails = new Map([
    [
      SUB,
      {
        sourceId: "9001",
        stripeSubscriptionId: SUB,
        railsEnabled: true,
        holders: 3,
        holderIds: ["1", "2", "3"],
        ownerHolders: 1,
      },
    ],
  ]);
  assert.equal(await count({ rails, roster: ["1", "2"], accounts: ["1", "2"] }), 1);
  assert.equal(await count({ rails, roster: ["1", "2"], accounts: ["1", "2", "3"] }), 0);
  assert.equal(await count({ rails, roster: ["1", "2", "3"], accounts: [] }), 0, "nobody asks");
  // Whoever an operator took off has an account, and isn't what the lists differ on.
  const here = { changedIds: ["3"], changed: 1, people: 1, ownerIsMember: true };
  assert.equal(await count({ rails, roster: ["1"], here, accounts: ["1"] }), 1);
});

await test("facts: seats Stripe doesn't say are no seats", async () => {
  const silent = teamSubscription({
    items: { data: [{ price: { id: "price_m", recurring: { interval: "month" } } }] },
  });
  const facts = await gatherCustomer(gatherPorts({ subscriptions: [silent] }), CANDIDATE);
  assert.ok(facts.ok);
  assert.equal(facts.canary?.seats, null);
});

await test("facts: whoever an operator changed here is left out on both sides, and counted here", async () => {
  const two = new Map([
    [
      SUB,
      {
        sourceId: "9001",
        stripeSubscriptionId: SUB,
        railsEnabled: true,
        holders: 2,
        holderIds: ["1", "2"],
        ownerHolders: 1,
      },
    ],
  ]);
  const gathered = async (here: Parameters<typeof gatherPorts>[0]) => {
    const facts = await gatherCustomer(gatherPorts({ rails: two, ...here }), CANDIDATE);
    assert.ok(facts.ok);
    const [team] = facts.transition.subscriptions;
    return {
      projected: team?.team?.seatsProjectedToCb,
      holders: team?.seats.holders,
      ownerOnly: facts.canary?.ownerOnly,
      ownerIsMember: facts.canary?.ownerIsMember,
      people: facts.canary?.people,
    };
  };
  // 2 was taken off here, and two others Rails never heard of were added.
  const here = { changedIds: ["2"], changed: 3, people: 3, ownerIsMember: true };
  assert.deepEqual(await gathered({ roster: ["1"], here }), {
    projected: true,
    holders: 3,
    ownerOnly: false,
    ownerIsMember: true,
    people: 3,
  });
  // The one who is left is the owner, or isn't.
  const alone = { changedIds: ["2"], changed: 1, people: 1, ownerIsMember: true };
  assert.equal((await gathered({ roster: ["1"], here: alone })).ownerOnly, true);
  const mate = { ...alone, ownerIsMember: false };
  assert.equal((await gathered({ roster: ["1"], here: mate })).ownerOnly, false);
  // Somebody without a change still has to match Rails.
  assert.equal((await gathered({ roster: ["3"], here })).projected, false);
  // Without any change the numbers are Rails'.
  assert.equal((await gathered({ roster: ["1", "2"] })).people, 2);
});

// ---------------------------------------------------------------------------
// PR 189 M6, M7: event attribution

await test("stripe: a link that resolved to no customer is read again on the next call, a resolved one isn't (PR 189 M6)", async () => {
  let guest = true;
  const { request, sent } = fakeFetch((url) => {
    if (url.pathname === "/v1/events")
      return json({
        data: [
          { id: "evt_1", created: NOW - 40, data: { object: { id: "du_1", charge: "ch_late" } } },
          { id: "evt_2", created: NOW - 50, data: { object: { id: "du_2", charge: "ch_ours" } } },
        ],
        has_more: false,
      });
    if (url.pathname === "/v1/charges/ch_late")
      return json({ id: "ch_late", customer: guest ? null : CUSTOMER });
    if (url.pathname === "/v1/charges/ch_ours")
      return json({ id: "ch_ours", customer: "cus_other" });
    return json({ error: "not found" }, 404);
  });
  const stripe = createRunnerStripe("sk_test_x", request);
  const reads = (link: string) =>
    sent.filter(({ url }) => url.pathname === `/v1/charges/${link}`).length;
  assert.equal(await stripe.lastEventAt(CUSTOMER, NOW - 3600), null);
  // The charge gains its customer: the next call sees it, as it was never cached.
  guest = false;
  assert.equal(await stripe.lastEventAt(CUSTOMER, NOW - 3600), NOW - 40);
  assert.equal(reads("ch_late"), 2, "the unresolved link read again");
  assert.equal(reads("ch_ours"), 1, "the resolved one read once");
});

await test("stripe: a detach's previous customer counts; an unattributable customer-owned object fails closed (PR 189 M7)", async () => {
  const events = (data: unknown[]) =>
    createRunnerStripe(
      "sk_test_x",
      fakeFetch(() => json({ data, has_more: false })).request,
    ).lastEventAt(CUSTOMER, NOW - 3600);
  // payment_method.detached: customer null now, the old one in previous_attributes.
  assert.equal(
    await events([
      {
        id: "evt_d",
        created: NOW - 30,
        data: {
          object: { id: "pm_1", object: "payment_method", customer: null },
          previous_attributes: { customer: CUSTOMER },
        },
      },
    ]),
    NOW - 30,
  );
  // Someone else's detach doesn't count.
  assert.equal(
    await events([
      {
        id: "evt_d",
        created: NOW - 30,
        data: {
          object: { id: "pm_1", object: "payment_method", customer: null },
          previous_attributes: { customer: "cus_other" },
        },
      },
    ]),
    null,
  );
  // A customer-owned object that names nobody: unreadable, never quiet.
  await assert.rejects(
    events([
      {
        id: "evt_u",
        created: NOW - 30,
        data: { object: { id: "pm_2", object: "payment_method", customer: null } },
      },
    ]),
    { message: "Stripe read failed: event-unattributable" },
  );
  // An object that may have no customer (a product, a guest payment intent) passes by.
  assert.equal(
    await events([
      { id: "evt_p", created: NOW - 30, data: { object: { id: "prod_1", object: "product" } } },
      {
        id: "evt_g",
        created: NOW - 20,
        data: { object: { id: "pi_g", object: "payment_intent", customer: null } },
      },
    ]),
    null,
  );
});

await test("stripe: a customer-owned object whose link names nobody fails closed; a customer-less card passes by (PR 189 r1 Sol B3)", async () => {
  const events = (data: unknown[]) =>
    createRunnerStripe(
      "sk_test_x",
      fakeFetch((url) => {
        if (url.pathname === "/v1/events") return json({ data, has_more: false });
        if (url.pathname === "/v1/charges/ch_guest")
          return json({ id: "ch_guest", customer: null });
        if (url.pathname === "/v1/charges/ch_ours")
          return json({ id: "ch_ours", customer: CUSTOMER });
        return json({ error: "not found" }, 404);
      }).request,
    ).lastEventAt(CUSTOMER, NOW - 3600);
  const invoice = (charge: string) => ({
    id: "evt_i",
    created: NOW - 30,
    data: { object: { id: "in_1", object: "invoice", customer: null, charge } },
  });
  // Its charge resolves to no customer: unattributable, never quiet.
  await assert.rejects(events([invoice("ch_guest")]), {
    message: "Stripe read failed: event-unattributable",
  });
  // Its charge names us: counted.
  assert.equal(await events([invoice("ch_ours")]), NOW - 30);
  // Sources, cards and bank accounts with no customer are passed by (r1 Opus residual 6).
  assert.equal(
    await events(
      ["source", "card", "bank_account"].map((object, index) => ({
        id: `evt_${object}`,
        created: NOW - 10 - index,
        data: { object: { id: `x_${object}`, object, customer: null } },
      })),
    ),
    null,
  );
});
