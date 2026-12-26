import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfirmationReader } from "../grants/confirmation";
import { dispatchGrantEvent, handleGrantRequest, type GrantDependencies } from "../grants/handler";
import { MemoryGrantStore } from "../grants/store";
import type { ShadowEvent } from "../shadow/projection";
import { createShadowStripeReader } from "../shadow/stripe-reader";

vi.mock(import("../grants/pause-waivers"), async (original) => ({
  ...(await original()),
  requireApprovedPauseWaivers: () => ({
    manifestSha256: "synthetic",
    allows: () => false,
    hasSubscription: () => false,
  }),
}));

const DAY = 86400;
/** The first charge, an hour after the period began. */
const CHARGED = 1_800_000_000;
const START = CHARGED - 3600;
const YEAR = START + 365 * DAY;
/** The draft gave three days before the charge. */
const DRAFT_END = START + 3 * DAY;

type Request = { id: string; created: number; invoice: string };
const event = (type: ShadowEvent["type"], id: string, created: number) => ({
  id,
  type,
  created,
  data: {
    object: { id: type.startsWith("customer.") ? "sub_1" : "in_1", subscription: "sub_1" },
  },
});
/** One fake Stripe for every read the writer makes. */
function setup() {
  const state = {
    now: CHARGED + 2,
    status: "past_due",
    periodEnd: YEAR,
    invoiceStatus: "open",
    nextAttempt: null as number | null,
    intent: "requires_action",
    paymentIntent: "pi_1" as string | null | undefined,
    requests: [{ id: "evt_ask", created: CHARGED, invoice: "in_1" }] as Request[],
    refused: {} as Partial<Record<string, number>>,
    reads: [] as string[],
  };
  const invoice = () => ({
    id: "in_1",
    subscription: "sub_1",
    status: state.invoiceStatus,
    paid: state.invoiceStatus === "paid",
    auto_advance: true,
    created: START,
    next_payment_attempt: state.nextAttempt,
    payment_intent: state.paymentIntent,
    lines: {
      data: [
        {
          type: "subscription",
          subscription: "sub_1",
          period: { start: START, end: state.periodEnd },
        },
      ],
    },
  });
  const subscription = () => ({
    id: "sub_1",
    customer: "cus_1",
    status: state.status,
    metadata: {},
    current_period_start: START,
    current_period_end: state.periodEnd,
    ended_at: state.status === "canceled" ? state.now : null,
    latest_invoice: "in_1",
    pause_collection: null,
    items: { data: [{ quantity: 1, price: { id: "price_1", product: "prod_1" } }] },
  });
  const request = vi.fn<typeof fetch>(async (input) => {
    if (typeof input !== "string") throw new Error("Expected a string URL");
    const url = new URL(input);
    const resource = url.pathname.split("/")[2] ?? "";
    state.reads.push(resource);
    const refused = state.refused[resource];
    if (refused) return new Response('{"error":{"message":"in_1 private"}}', { status: refused });
    switch (resource) {
      case "subscriptions":
        return Response.json(subscription());
      case "invoices":
        return Response.json(invoice());
      case "customers":
        return Response.json({ id: "cus_1", metadata: {} });
      case "products":
        return Response.json({ id: "prod_1", metadata: { site: "egghead.io" } });
      case "payment_intents":
        return Response.json({ id: "pi_1", status: state.intent });
      case "events": {
        expect(url.searchParams.get("type")).toBe("invoice.payment_action_required");
        const since = Number(url.searchParams.get("created[gte]"));
        const data = state.requests
          .filter((row) => row.created >= since)
          .toSorted((a, b) => b.created - a.created)
          .map((row) => ({
            id: row.id,
            created: row.created,
            data: { object: { id: row.invoice } },
          }));
        return Response.json({ data, has_more: false });
      }
      default:
        throw new Error("Unexpected read");
    }
  });
  const grant = (id: string, organizationGrant: boolean) => ({
    id,
    sourceId: "7",
    beneficiary: id,
    organizationGrant,
    teamBilling: false,
    expiresAt: DRAFT_END,
    deleted: false,
  });
  const store = new MemoryGrantStore(new Map([["sub_1", ["7"]]]), [
    grant("person", false),
    grant("team", true),
  ]);
  const deps: GrantDependencies = {
    store,
    stripe: createShadowStripeReader("synthetic", request),
    readConfirmation: createConfirmationReader("synthetic", request),
    catalogue: { products: ["prod_1"], prices: ["price_1"] },
    erasureSupportKey: "synthetic_key",
    log: vi.fn(),
  };
  /** One event at `at`; a redelivery keeps the event's own time. */
  const deliver = async (type: ShadowEvent["type"], id: string, at = state.now, created = at) => {
    state.now = at;
    return dispatchGrantEvent(event(type, id, created), deps, at * 1000);
  };
  const post = async (type: ShadowEvent["type"], id: string, created: number) => {
    const body = JSON.stringify(event(type, id, created));
    const digest = createHmac("sha256", "synthetic").update(`${state.now}.${body}`).digest("hex");
    return handleGrantRequest(
      new Request("https://synthetic.invalid", {
        method: "POST",
        body,
        headers: { "stripe-signature": `t=${state.now},v1=${digest}` },
      }),
      "synthetic",
      () => deps,
      state.now * 1000,
      true,
    );
  };
  const ends = () => ["person", "team"].map((id) => store.grants.get(id)?.expiresAt);
  return { state, store, deps, request, deliver, post, ends };
}
const both = (end: number) => [end, end];
const firstOutcome = (result: Awaited<ReturnType<typeof dispatchGrantEvent>>) =>
  result.status === "complete" ? result.receipt.outcomes[0] : undefined;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const alerts = () =>
  vi
    .mocked(console.error)
    .mock.calls.flat()
    .filter((line) => String(line).includes("alert="));

describe("a renewal that waits for the bank's confirmation", () => {
  it("keeps access for 16 days from the request, and a later event doesn't move it", async () => {
    const f = setup();
    const result = await f.deliver("invoice.payment_failed", "evt_failed");
    expect(f.ends()).toEqual(both(CHARGED + 16 * DAY));
    expect(firstOutcome(result)).toMatchObject({
      reason: "renewal_in_progress_extension",
      evidenceKind: "renewal_in_progress",
      invoiceStatus: "open",
      nextPaymentAttempt: null,
      confirmationRequestedAt: CHARGED,
      extensionLimit: CHARGED + 16 * DAY,
    });
    await f.deliver("customer.subscription.updated", "evt_updated", CHARGED + 5 * DAY);
    await f.deliver("invoice.payment_failed", "evt_late", CHARGED + 14 * DAY, CHARGED);
    expect(f.ends()).toEqual(both(CHARGED + 16 * DAY));
  });

  it("never gives more than the period", async () => {
    const f = setup();
    f.state.periodEnd = START + 7 * DAY;
    const result = await f.deliver("invoice.payment_failed", "evt_failed");
    expect(f.ends()).toEqual(both(START + 7 * DAY));
    expect(firstOutcome(result)).toMatchObject({ extensionLimit: START + 7 * DAY });
  });

  it("counts from the request on a later retry, not from the first charge", async () => {
    const f = setup();
    f.state.requests = [];
    f.state.nextAttempt = CHARGED + 8 * DAY;
    await f.deliver("invoice.payment_failed", "evt_declined");
    expect(f.ends()).toEqual(both(CHARGED + 9 * DAY));
    const asked = CHARGED + 8 * DAY;
    f.state.nextAttempt = null;
    f.state.requests = [
      { id: "evt_old", created: CHARGED + DAY, invoice: "in_1" },
      { id: "evt_ask", created: asked, invoice: "in_1" },
      { id: "evt_other", created: asked + DAY, invoice: "in_other" },
    ];
    await f.deliver("invoice.payment_failed", "evt_retry", asked + 2);
    expect(f.ends()).toEqual(both(asked + 16 * DAY));
  });

  it("gives the whole period once it is paid", async () => {
    const f = setup();
    await f.deliver("invoice.payment_failed", "evt_failed");
    f.state.status = "active";
    f.state.invoiceStatus = "paid";
    await f.deliver("invoice.paid", "evt_paid", CHARGED + 3 * DAY);
    expect(f.ends()).toEqual(both(YEAR));
  });

  it("closes when Stripe cancels after 15 days", async () => {
    const f = setup();
    await f.deliver("invoice.payment_failed", "evt_failed");
    f.state.status = "canceled";
    f.state.invoiceStatus = "uncollectible";
    await f.deliver("customer.subscription.deleted", "evt_deleted", CHARGED + 15 * DAY);
    expect(f.ends()).toEqual(both(CHARGED + 15 * DAY));
  });

  /** As Stripe's test mode did it: a refusal sets a next attempt, and that one asks again. */
  it("a refused confirmation loses nothing, and the next request starts its own 16 days", async () => {
    const f = setup();
    await f.deliver("invoice.payment_failed", "evt_asked");
    const retry = CHARGED + 2 * DAY;
    f.state.intent = "requires_payment_method";
    f.state.nextAttempt = retry;
    await f.deliver("invoice.payment_failed", "evt_refused", CHARGED + 600);
    expect(f.ends()).toEqual(both(CHARGED + 16 * DAY));
    f.state.intent = "requires_action";
    f.state.nextAttempt = null;
    f.state.requests.push({ id: "evt_ask_again", created: retry, invoice: "in_1" });
    await f.deliver("invoice.payment_failed", "evt_asked_again", retry + 2);
    expect(f.ends()).toEqual(both(retry + 16 * DAY));
    f.state.status = "canceled";
    await f.deliver("customer.subscription.deleted", "evt_deleted", retry + 15 * DAY);
    expect(f.ends()).toEqual(both(retry + 15 * DAY));
  });

  it("waits for the retry's own request instead of using the first one", async () => {
    const f = setup();
    await f.deliver("invoice.payment_failed", "evt_asked");
    const retry = CHARGED + 2 * DAY;
    f.state.now = retry + 2;
    expect((await f.post("invoice.payment_failed", "evt_asked_again", retry)).status).toBe(503);
    // Another event may use the first request. That moves nothing.
    expect((await f.post("customer.subscription.updated", "evt_updated", retry)).status).toBe(200);
    expect(f.ends()).toEqual(both(CHARGED + 16 * DAY));
    f.state.requests.push({ id: "evt_ask_again", created: retry - 3, invoice: "in_1" });
    expect((await f.post("invoice.payment_failed", "evt_asked_again", retry)).status).toBe(200);
    expect(f.ends()).toEqual(both(retry - 3 + 16 * DAY));
  });

  it("a refused confirmation without a next attempt waits for Stripe's cancellation", async () => {
    const f = setup();
    f.state.intent = "requires_payment_method";
    await f.deliver("invoice.payment_failed", "evt_failed", CHARGED + 600);
    expect(f.ends()).toEqual(both(CHARGED + 16 * DAY));
    f.state.status = "canceled";
    await f.deliver("customer.subscription.deleted", "evt_deleted", CHARGED + 660);
    expect(f.ends()).toEqual(both(CHARGED + 660));
  });

  it("doesn't shorten a grant that already has the whole period", async () => {
    const f = setup();
    f.store.grants.forEach((row) => f.store.grants.set(row.id, { ...row, expiresAt: YEAR }));
    await f.deliver("invoice.payment_failed", "evt_failed");
    expect(f.ends()).toEqual(both(YEAR));
  });
});

describe("no request in the list", () => {
  it.each([
    { name: "no request at all", requests: [] },
    {
      name: "a request older than 16 days",
      requests: [{ id: "evt_old", created: CHARGED - 17 * DAY, invoice: "in_1" }],
    },
    {
      name: "a request for another invoice",
      requests: [{ id: "evt_other", created: CHARGED, invoice: "in_other" }],
    },
  ])("used up attempts still close at once: $name", async ({ requests }) => {
    const f = setup();
    f.state.requests = requests;
    f.state.intent = "requires_payment_method";
    await f.deliver("invoice.payment_failed", "evt_failed");
    expect(f.ends()).toEqual(both(CHARGED + 2));
  });

  it("answers 503 while the request isn't listed yet, and the next delivery extends", async () => {
    const f = setup();
    const listed = f.state.requests;
    f.state.requests = [];
    const first = await f.post("invoice.payment_failed", "evt_failed", CHARGED);
    expect(first.status).toBe(503);
    expect(f.ends()).toEqual(both(DRAFT_END));
    expect(f.store.receipts.size).toBe(0);
    expect(alerts()).toEqual([]);
    f.state.requests = listed;
    f.state.now = CHARGED + 3600;
    expect((await f.post("invoice.payment_failed", "evt_failed", CHARGED)).status).toBe(200);
    expect(f.ends()).toEqual(both(CHARGED + 16 * DAY));
  });

  it("leaves the grant alone when it is still unclear a day later", async () => {
    const f = setup();
    f.state.requests = [];
    f.state.intent = "processing";
    await expect(
      f.deliver("invoice.payment_failed", "evt_failed", CHARGED + DAY, CHARGED),
    ).rejects.toThrow("retry");
    const result = await f.deliver(
      "invoice.payment_failed",
      "evt_failed",
      CHARGED + DAY + 1,
      CHARGED,
    );
    expect(f.ends()).toEqual(both(DRAFT_END));
    expect(firstOutcome(result)).toMatchObject({
      reason: "paid_evidence_missing",
      evidenceReason: "payment_state_unclear",
    });
    expect(f.deps.log).toHaveBeenCalledExactlyOnceWith({
      name: "subscription.grants.complete",
      counts: expect.objectContaining({ payment_state_unclear: 2 }),
    });
  });

  it("an invoice without a payment intent closes nothing", async () => {
    const f = setup();
    f.state.requests = [];
    f.state.paymentIntent = null;
    expect((await f.post("invoice.payment_failed", "evt_failed", CHARGED)).status).toBe(503);
    expect(f.ends()).toEqual(both(DRAFT_END));
    f.state.now = CHARGED + DAY + 1;
    expect((await f.post("invoice.payment_failed", "evt_failed", CHARGED)).status).toBe(200);
    expect(f.ends()).toEqual(both(DRAFT_END));
  });

  it("an invoice without a payment intent still uses this charge's request, not an older one", async () => {
    const f = setup();
    f.state.paymentIntent = null;
    expect((await f.post("invoice.payment_failed", "evt_failed", CHARGED)).status).toBe(200);
    expect(f.ends()).toEqual(both(CHARGED + 16 * DAY));
    f.state.now = CHARGED + 2 * DAY;
    expect((await f.post("invoice.payment_failed", "evt_again", f.state.now)).status).toBe(503);
  });

  it("answers 503 when Stripe leaves the payment intent out", async () => {
    const f = setup();
    f.state.paymentIntent = undefined;
    await expect(f.deliver("invoice.payment_failed", "evt_failed")).rejects.toThrow(
      "payment reference missing",
    );
    expect(f.ends()).toEqual(both(DRAFT_END));
  });

  it("closes nothing without a reader", async () => {
    const f = setup();
    delete f.deps.readConfirmation;
    await expect(f.deliver("invoice.payment_failed", "evt_failed")).rejects.toThrow("missing");
    expect(f.ends()).toEqual(both(DRAFT_END));
  });
});

describe("reading Stripe", () => {
  it.each([
    ["events", 401],
    ["events", 403],
    ["payment_intents", 401],
    ["payment_intents", 403],
  ])("a refused read of %s (%i) answers 503 and raises an alarm", async (read, status) => {
    const f = setup();
    f.state.requests = [];
    f.state.refused = { [read]: status };
    expect((await f.post("invoice.payment_failed", "evt_failed", CHARGED)).status).toBe(503);
    expect(f.ends()).toEqual(both(DRAFT_END));
    expect(alerts()).toEqual([
      `[egghead-subscriptions] alert=grant-confirmation-read-refused ${JSON.stringify({ read, status })}`,
    ]);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toMatch(/in_1|pi_1|private/);
  });

  it("a read that fails for the moment only answers 503", async () => {
    const f = setup();
    f.state.refused = { events: 500 };
    expect((await f.post("invoice.payment_failed", "evt_failed", CHARGED)).status).toBe(503);
    expect(alerts()).toEqual([]);
  });

  it("reads the payment only when the list alone can't tell", async () => {
    const f = setup();
    await f.deliver("invoice.payment_failed", "evt_failed");
    await f.deliver("customer.subscription.updated", "evt_updated", CHARGED + 5 * DAY);
    expect(f.state.reads).toContain("events");
    expect(f.state.reads).not.toContain("payment_intents");
  });

  it("asks nothing for a declined card with a next attempt, or a paid invoice", async () => {
    const f = setup();
    f.state.nextAttempt = CHARGED + 2 * DAY;
    await f.deliver("invoice.payment_failed", "evt_declined");
    f.state.status = "active";
    f.state.invoiceStatus = "paid";
    await f.deliver("invoice.paid", "evt_paid");
    expect(f.state.reads).not.toContain("events");
    expect(f.state.reads).not.toContain("payment_intents");
  });

  /** `pages` lists of one other invoice each; the wanted one is on page `match`. */
  const paged = (pages: number, match: number) =>
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(typeof input === "string" ? input : "");
      if (url.pathname.endsWith("/payment_intents/pi_1"))
        return Response.json({ id: "pi_1", status: "requires_payment_method" });
      const query = url.searchParams;
      const page = Number((query.get("starting_after") ?? "evt_0").slice(4)) + 1;
      return Response.json({
        data: [
          {
            id: `evt_${page}`,
            created: CHARGED - page,
            data: { object: { id: page === match ? "in_1" : "in_other" } },
          },
        ],
        has_more: page < pages,
      });
    });
  const invoice = { id: "in_1", paymentIntentId: "pi_1" };

  it("reads page by page, stops at the request, and never takes a cut list for a no", async () => {
    const found = paged(9, 3);
    expect(await createConfirmationReader("synthetic", found)(invoice, CHARGED)).toEqual({
      kind: "requested",
      requestedAt: CHARGED - 3,
    });
    expect(found).toHaveBeenCalledTimes(3);
    const whole = paged(5, 0);
    expect(await createConfirmationReader("synthetic", whole)(invoice, CHARGED)).toEqual({
      kind: "used_up",
    });
    const tooLong = paged(6, 0);
    await expect(createConfirmationReader("synthetic", tooLong)(invoice, CHARGED)).rejects.toThrow(
      "to the end",
    );
    expect(tooLong).toHaveBeenCalledTimes(5);
    expect(alerts()).toEqual([
      '[egghead-subscriptions] alert=grant-confirmation-unclear {"reason":"page_limit"}',
    ]);
  });

  it("the live writer has the reader and raises the alarm for an unclear payment", async () => {
    const env = {
      EGGHEAD_GRANT_WRITER_ENABLED: "1",
      VERCEL_ENV: "production",
      EGGHEAD_RUNTIME: "production",
      GRANT_WRITER_DB_APPROVED: "1",
      GRANT_WRITER_DATABASE_URL: "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
      GRANT_WRITER_USERNAME: "writer",
      GRANT_WRITER_DATABASE_NAME: "egghead",
      STRIPE_SHADOW_READ_KEY: "synthetic",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic",
    };
    Object.entries(env).forEach(([key, value]) => vi.stubEnv(key, value));
    vi.stubGlobal("fetch", paged(1, 1));
    const { grantDependencies } = await import("../grants/configuration");
    const live = grantDependencies();
    expect(await live.readConfirmation?.(invoice, CHARGED)).toEqual({
      kind: "requested",
      requestedAt: CHARGED - 1,
    });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    live.log({ name: "subscription.grants.complete", counts: { payment_state_unclear: 0 } });
    expect(alerts()).toEqual([]);
    live.log({ name: "subscription.grants.complete", counts: { payment_state_unclear: 2 } });
    expect(alerts()).toEqual([
      '[egghead-subscriptions] alert=grant-confirmation-unclear {"reason":"payment_state"}',
    ]);
  });
});
