import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  RECEIPT_CHECK_FUNCTION_ID,
  subscriptionReceiptCheck,
} from "../../inngest/subscription-receipt-check";
import { checkReceipts, reportReceiptCheck, type ReceiptCheckDeps } from "./daily-check";
import type { ReceiptJournalState } from "./journal";
import { receiptCheckDependencies } from "./runtime";

const mocks = vi.hoisted(() => ({
  execute: vi.fn<(sql: string, values?: readonly unknown[]) => Promise<unknown>>(),
  end: vi.fn(async () => undefined),
  connect: vi.fn<(options: unknown) => Promise<unknown>>(),
}));
vi.mock("mysql2/promise", () => ({ default: { createConnection: mocks.connect } }));
beforeEach(() => {
  mocks.execute.mockReset().mockResolvedValue([[], []]);
  mocks.end.mockClear();
  mocks.connect.mockReset().mockResolvedValue({ execute: mocks.execute, end: mocks.end });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The morning run, 8:00 in Los Angeles. */
const RUN = Date.UTC(2027, 0, 7, 16) / 1000;
const HOUR = 3600;
/** The moment our receipts for old plans begin. */
const OURS_FROM = "2027-01-06T16:00:00Z";
const BEFORE = Date.UTC(2027, 0, 6, 15, 59, 59) / 1000;
const AFTER = Date.UTC(2027, 0, 6, 16) / 1000;

const ids = (key: string) => ({
  id: `in_${key}`,
  customer: `cus_${key}`,
  subscription: `sub_${key}`,
});
const payment = (key: string, created = AFTER, change: Record<string, unknown> = {}) => ({
  id: `evt_${key}`,
  type: "invoice.payment_succeeded",
  created,
  data: { object: { ...ids(key), customer_email: "never-print@example.invalid", ...change } },
});

const name = (id: string) => id.replace(/^[a-z]+_/, "");
function world(
  events: unknown[],
  input: {
    states?: Record<string, ReceiptJournalState>;
    owners?: Record<string, "cb" | "rails">;
    invoices?: Record<string, Record<string, unknown>>;
    from?: string;
  } = {},
) {
  const invoice = vi.fn(async (id: string): Promise<unknown> => {
    if (name(id) === "down") throw new Error("never-print@example.invalid");
    return {
      ...ids(name(id)),
      status: "paid",
      amount_paid: 25_000,
      currency: "usd",
      status_transitions: { paid_at: AFTER },
      ...input.invoices?.[name(id)],
    };
  });
  const owner = vi.fn<ReceiptCheckDeps["owner"]>(
    async ({ customerId }) => input.owners?.[name(customerId)] ?? "cb",
  );
  const window = vi.fn<(from: number, to: number) => void>();
  const deps: ReceiptCheckDeps = {
    async *payments(from, to) {
      window(from, to);
      yield* events;
    },
    owner,
    invoice,
    subscription: async (id) => ({
      id,
      customer: `cus_${name(id)}`,
      created: 1_790_000_000,
      metadata: {},
      items: {
        data: [
          {
            price: {
              id: name(id) === "elsewhere" ? "price_elsewhere" : "price_pro",
              recurring: { interval: "year" },
            },
          },
        ],
      },
    }),
    state: async (id) => input.states?.[name(id)] ?? null,
    env: { EGGHEAD_RECEIPT_OLD_PLANS_FROM: input.from },
    catalogue: { prices: ["price_pro"], products: [] },
  };
  return { deps, owner, invoice, window };
}
const missing = async (deps: ReceiptCheckDeps) =>
  (await checkReceipts(deps, RUN)).missing.map((row) => `${row.invoiceId}:${row.reason}`);

it("is content with a receipt that went out, or an erased person, without asking Stripe", async () => {
  const { deps, owner, invoice, window } = world([payment("a"), payment("b")], {
    states: { a: "sent", b: "erased" },
  });
  expect(await checkReceipts(deps, RUN)).toEqual({
    from: RUN - 50 * HOUR,
    to: RUN - 2 * HOUR,
    payments: 2,
    sent: 2,
    missing: [],
  });
  expect(window).toHaveBeenCalledExactlyOnceWith(RUN - 50 * HOUR, RUN - 2 * HOUR);
  expect(owner).not.toHaveBeenCalled();
  expect(invoice).not.toHaveBeenCalled();
});

it.each(["claimed", "released", "ambiguous", "rejected", "disabled"] as const)(
  "names an invoice whose receipt ended as %s",
  async (state) => {
    const { deps } = world([payment("a")], { states: { a: state } });
    expect(await missing(deps)).toEqual([`in_a:${state}`]);
  },
);

it("names an invoice of ours without a row, once", async () => {
  const { deps } = world([payment("a"), payment("a")]);
  expect(await checkReceipts(deps, RUN)).toMatchObject({
    payments: 1,
    sent: 0,
    missing: [{ invoiceId: "in_a", reason: "no-row" }],
  });
});

it("asks whose the plan was when the payment came, and by our moment for old plans", async () => {
  const events = [payment("late", BEFORE), payment("old", AFTER), payment("new", BEFORE)];
  const owners = { late: "rails", old: "rails", new: "cb" } as const;
  const { deps, owner } = world(events, { owners, from: OURS_FROM });
  expect(await missing(deps)).toEqual(["in_old:no-row", "in_new:no-row"]);
  expect(owner).toHaveBeenCalledWith({ id: "evt_old", created: AFTER, customerId: "cus_old" });
  expect(await missing(world(events, { owners }).deps)).toEqual(["in_new:no-row"]);
  // Nobody can read the moment: Rails sends, and the webhook has raised the alarm.
  expect(await missing(world(events, { owners, from: "soon" }).deps)).toEqual(["in_new:no-row"]);
});

it("leaves out what never gets a receipt from us", async () => {
  const events = [
    payment("planless", AFTER, { subscription: null }),
    payment("nobody", AFTER, { customer: null }),
    payment("elsewhere"),
    payment("free"),
    payment("byhand"),
  ];
  const invoices = { free: { amount_paid: 0 }, byhand: { paid_out_of_band: true } };
  const { deps } = world(events, { invoices, from: OURS_FROM });
  expect(await checkReceipts(deps, RUN)).toMatchObject({ payments: 5, sent: 0, missing: [] });
});

it("counts what it can't read or send as missing, never as fine", async () => {
  const { deps } = world([payment("down"), payment("euro"), payment("a")], {
    invoices: { euro: { currency: "eur" } },
    states: { a: "sent" },
  });
  expect(await missing(deps)).toEqual(["in_down:unread", "in_euro:no-row"]);
  // The row's own state says more.
  const states = { down: "released" } as const;
  expect(await missing(world([payment("down")], { states }).deps)).toEqual(["in_down:released"]);
});

it("reads the plan of an invoice in Stripe's newer shape", async () => {
  const parent = { subscription_details: { subscription: "sub_a" } };
  const { deps } = world([payment("a", AFTER, { subscription: undefined, parent })]);
  expect(await missing(deps)).toEqual(["in_a:no-row"]);
});

it("raises one alarm for all of them, with ids only", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const many = Array.from({ length: 41 }, (_value, index) => payment(`n${index}`));
  reportReceiptCheck(await checkReceipts(world(many).deps, RUN));
  expect(info).not.toHaveBeenCalled();
  expect(errors).toHaveBeenCalledOnce();
  const line = String(errors.mock.calls[0]?.[0]);
  expect(line).toMatch(
    /^\[egghead-subscriptions\] alert=receipt-missing .*"payments":41,"sent":0,"missing":41,/,
  );
  expect(line).toContain("in_n0:no-row in_n1:no-row");
  expect(line).toContain("in_n39:no-row");
  expect(line).not.toContain("in_n40");
  expect(line).not.toContain("@");
  errors.mockClear();
  reportReceiptCheck(await checkReceipts(world([]).deps, RUN));
  expect(errors).not.toHaveBeenCalled();
  expect(info).toHaveBeenCalledExactlyOnceWith(
    '[egghead-subscriptions] receipt=receipt-check {"from":"2027-01-05T14:00:00.000Z","to":"2027-01-07T14:00:00.000Z","payments":0,"sent":0,"missing":0}',
  );
});

const settings = {
  RENEWAL_DATABASE_URL: "mysql://job:synthetic@127.0.0.1:3307/receipt_test",
  STRIPE_SECRET_TOKEN: "sk_test_synthetic",
};
it("reads only, and has no way to send or claim", async () => {
  const deps = await receiptCheckDependencies(settings);
  expect(Object.keys(deps).toSorted()).toEqual([
    "close",
    "env",
    "invoice",
    "owner",
    "payments",
    "state",
    "subscription",
  ]);
  expect(await deps.state("in_a")).toBeNull();
  expect(mocks.execute.mock.calls).toEqual([
    ["SET SESSION TRANSACTION READ ONLY"],
    ["SELECT state FROM SubscriptionReceiptClaim WHERE invoiceId = ?", ["in_a"]],
  ]);
  await deps.close();
  expect(mocks.end).toHaveBeenCalledOnce();
});

const job = async () => {
  const run: unknown = Reflect.get(subscriptionReceiptCheck, "fn");
  if (typeof run !== "function") throw new Error("Missing job");
  const names: string[] = [];
  const step = {
    run: async (label: string, work: () => unknown) => {
      names.push(label);
      return work();
    },
  };
  return { result: await run({ event: { ts: RUN * 1000 }, step }), names };
};
it("doesn't run while nobody expects receipts from us", async () => {
  expect(await job()).toEqual({ result: { status: "disabled" }, names: [] });
  expect(mocks.connect).not.toHaveBeenCalled();
});
it("runs as soon as Rails is silent, also while our sending is off, and closes its connection", async () => {
  for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
  vi.stubEnv("EGGHEAD_RECEIPT_OLD_PLANS_FROM", OURS_FROM);
  vi.spyOn(console, "info").mockImplementation(() => {});
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ data: [], has_more: false });
  });
  expect(await job()).toEqual({
    result: { status: "checked", missing: 0 },
    names: ["check receipts", "report"],
  });
  const query = new URL(urls[0] ?? "").searchParams;
  expect(urls).toHaveLength(1);
  expect(Object.fromEntries(query)).toEqual({
    type: "invoice.payment_succeeded",
    "created[gte]": String(RUN - 50 * HOUR),
    "created[lt]": String(RUN - 2 * HOUR),
    limit: "100",
  });
  expect(mocks.end).toHaveBeenCalledOnce();
});
it("says so when it couldn't look, by its own name", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const hook: unknown = subscriptionReceiptCheck.opts.onFailure;
  if (typeof hook !== "function") throw new Error("Missing hook");
  hook({
    error: new Error("never-print@example.invalid"),
    event: { data: { event: { name: "inngest/scheduled.timer" } } },
  });
  expect(errors.mock.calls).toEqual([
    [
      `[egghead-subscriptions] alert=retries-exhausted ${JSON.stringify({
        function: RECEIPT_CHECK_FUNCTION_ID,
        stripeEventId: null,
        error: "Error",
      })}`,
    ],
  ]);
});
