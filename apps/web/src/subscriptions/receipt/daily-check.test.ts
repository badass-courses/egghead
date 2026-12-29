import { createHash } from "node:crypto";
import { InngestTestEngine } from "@inngest/test";
import { InngestExecution, ServerTiming, types } from "inngest/internals";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inngest } from "../../inngest/client";
import {
  RECEIPT_CHECK_FUNCTION_ID,
  subscriptionReceiptCheck,
} from "../../inngest/subscription-receipt-check";
import { checkReceipts, reportReceiptCheck, type ReceiptCheckDeps } from "./daily-check";
import type { ReceiptJournalState } from "./journal";
import { receiptCheckDependencies } from "./runtime";
import { DeletedCustomerPendingError } from "../ownership-seam";

const mocks = vi.hoisted(() => ({
  execute: vi.fn<(sql: string, values?: readonly unknown[]) => Promise<unknown>>(),
  end: vi.fn(async () => undefined),
  connect: vi.fn<(options: unknown) => Promise<unknown>>(),
  customer: vi.fn<(id: string) => Promise<unknown>>(),
  deletedCustomer: vi.fn<(id: string) => Promise<unknown>>(),
}));
vi.mock("mysql2/promise", () => ({ default: { createConnection: mocks.connect } }));
vi.mock("../../coursebuilder/stripe-provider", () => ({
  getMembershipStripeProvider: () => ({
    options: { paymentsAdapter: { stripe: { customers: { retrieve: mocks.customer } } } },
  }),
}));
vi.mock("../deleted-customers", () => ({ readDeletedCustomerRecord: mocks.deletedCustomer }));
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
    owners?: Record<string, "cb" | "rails" | "unknown">;
    invoices?: Record<string, Record<string, unknown>>;
    /** Plans our database has an owner for. */
    known?: readonly string[];
    from?: string;
  } = {},
) {
  const invoice = vi.fn(async (id: string): Promise<unknown> => {
    if (name(id) === "down" || (name(id) === "shaky" && invoice.mock.calls.length === 1))
      throw new Error("never-print@example.invalid");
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
    state: async (id) => {
      if (name(id) === "norow") throw new Error("never-print@example.invalid");
      return input.states?.[name(id)] ?? null;
    },
    recipient: async (subscriptionId, customerId) =>
      input.known?.some((key) => subscriptionId === `sub_${key}` && customerId === `cus_${key}`)
        ? { email: "never-print@example.invalid" }
        : null,
    env: { EGGHEAD_RECEIPT_OLD_PLANS_FROM: input.from },
    catalogue: { prices: ["price_pro"], products: [] },
  };
  return { deps, owner, invoice, window };
}
async function check(deps: ReceiptCheckDeps) {
  const names: string[] = [];
  const close = vi.fn(async () => undefined);
  const steps = {
    run: async (label: string, work: () => Promise<unknown>): Promise<unknown> => {
      names.push(label);
      // What Inngest keeps of a step is its result as JSON.
      const kept: unknown = JSON.parse(JSON.stringify(await work()));
      return kept;
    },
    sleep: async () => names.push("wait"),
    open: async () => ({ ...deps, close }),
  };
  const result = await checkReceipts(steps, RUN);
  expect(close).toHaveBeenCalledTimes(names.filter((label) => label !== "wait").length);
  return { result, names };
}
const missing = async (deps: ReceiptCheckDeps) =>
  (await check(deps)).result.missing.map((row) => `${row.invoiceId}:${row.reason}`);

it("is content with a receipt that went out, or an erased person, without asking Stripe", async () => {
  const { deps, owner, invoice, window } = world([payment("a"), payment("b")], {
    states: { a: "sent", b: "erased" },
  });
  expect(await check(deps)).toEqual({
    result: {
      from: RUN - 52 * HOUR,
      to: RUN - 2 * HOUR,
      payments: 2,
      sent: 2,
      missing: [],
      leftOut: {},
    },
    names: ["list payments", "check receipts 1"],
  });
  expect(window).toHaveBeenCalledExactlyOnceWith(RUN - 52 * HOUR, RUN - 2 * HOUR);
  expect(owner).not.toHaveBeenCalled();
  expect(invoice).not.toHaveBeenCalled();
});

it.each(["claimed", "released", "ambiguous", "rejected", "disabled"] as const)(
  "names an invoice whose receipt ended as %s",
  async (state) => {
    const { deps } = world([payment("a")], { states: { a: state } });
    expect(await missing(deps)).toEqual([`in_a:${state}`]);
    // We took it on. Whose it would be by today's settings doesn't matter.
    const moved = { states: { a: state }, owners: { a: "rails" } } as const;
    expect(await missing(world([payment("a")], moved).deps)).toEqual([`in_a:${state}`]);
  },
);

it("names an invoice of ours without a row, once", async () => {
  const { deps } = world([payment("a"), payment("a")]);
  expect((await check(deps)).result).toMatchObject({
    payments: 1,
    sent: 0,
    missing: [{ invoiceId: "in_a", reason: "no-row" }],
  });
});

it("looks at every event of an invoice, in whatever order they come", async () => {
  const [before, after] = [payment("a", BEFORE), payment("a", AFTER)];
  const input = { owners: { a: "rails" }, from: OURS_FROM } as const;
  expect(await missing(world([before, after], input).deps)).toEqual(["in_a:no-row"]);
  expect(await missing(world([after, before], input).deps)).toEqual(["in_a:no-row"]);
  expect(await missing(world([before, before], input).deps)).toEqual([]);
  // One of them can't be read, so there's a second look before anything is named.
  const odd = payment("a", AFTER, { parent: "odd" });
  const gone = { owners: { a: "unknown" } } as const;
  const { result, names } = await check(world([before, odd], gone).deps);
  expect(result.missing).toEqual([{ invoiceId: "in_a", reason: "unread" }]);
  expect(names).toContain("look again 1");
  // One that makes it ours settles it.
  expect(await missing(world([odd, after]).deps)).toEqual(["in_a:no-row"]);
});

it("looks at a payment on two mornings, also when one run is missed as the clocks go back", async () => {
  // Saturday's run, 8:00 in Los Angeles, and Monday's: Sunday had 25 hours.
  const saturday = Date.UTC(2027, 10, 6, 15) / 1000;
  const monday = Date.UTC(2027, 10, 8, 16) / 1000;
  const windowOf = async (run: number) => {
    const { deps } = world([]);
    const steps = {
      run: (_label: string, work: () => Promise<unknown>) => work(),
      sleep: async () => undefined,
      open: async () => ({ ...deps, close: async () => undefined }),
    };
    return checkReceipts(steps, run);
  };
  const [last, next] = [await windowOf(saturday), await windowOf(monday)];
  expect(next.from).toBeLessThanOrEqual(last.to);
});

it("checks 50 invoices in a step", async () => {
  const many = Array.from({ length: 101 }, (_value, index) => payment(`n${index}`));
  const { result, names } = await check(world([...many, payment("shaky")]).deps);
  expect(names).toEqual([
    "list payments",
    "check receipts 1",
    "check receipts 2",
    "check receipts 3",
  ]);
  // Each one once.
  expect(result.missing).toHaveLength(102);
  expect(new Set(result.missing.map((row) => row.invoiceId)).size).toBe(102);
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

it("leaves out what never gets a receipt from us, and says how many and why", async () => {
  const events = [
    payment("before", BEFORE),
    payment("before2", BEFORE),
    payment("planless", AFTER, { subscription: null }),
    payment("later"),
    payment("nobody", AFTER, { customer: null }),
    payment("elsewhere"),
    payment("free"),
    payment("byhand"),
  ];
  const invoices = {
    planless: { subscription: null },
    free: { amount_paid: 0 },
    byhand: { paid_out_of_band: true },
    elsewhere: { currency: "eur" },
  };
  const owners = { before: "rails", before2: "rails" } as const;
  const states = { later: "sent" } as const;
  const { deps } = world(events, { invoices, owners, states, from: OURS_FROM });
  expect((await check(deps)).result).toMatchObject({
    payments: 8,
    sent: 1,
    missing: [],
    leftOut: {
      rails: 2,
      "no-plan": 2,
      "receipt-not-egghead": 1,
      "receipt-zero-amount": 1,
      "receipt-paid-by-hand": 1,
    },
  });
});

it("names a plan our database knows and the catalogue doesn't", async () => {
  const input = { known: ["elsewhere"], from: OURS_FROM, owners: { elsewhere: "rails" } } as const;
  expect(await missing(world([payment("elsewhere")], input).deps)).toEqual([
    "in_elsewhere:not-recognised",
  ]);
  // Before our moment Rails sends for it, catalogue or not.
  expect(await missing(world([payment("elsewhere", BEFORE)], input).deps)).toEqual([]);
  // Paid by hand is paid by hand, whoever's plan it is.
  const invoices = { elsewhere: { paid_out_of_band: true } };
  expect(await missing(world([payment("elsewhere")], { ...input, invoices }).deps)).toEqual([]);
});

it("asks for the plan when the event comes without it", async () => {
  const { deps } = world([payment("a", AFTER, { subscription: undefined })]);
  expect(await missing(deps)).toEqual(["in_a:no-row"]);
});

it("counts what it can't read or send as missing, never as fine", async () => {
  const { deps } = world([payment("down"), payment("euro"), payment("a")], {
    invoices: { euro: { currency: "eur" } },
    states: { a: "sent" },
  });
  expect(await missing(deps)).toEqual(["in_euro:no-row", "in_down:unread"]);
  // The row's own state says more.
  const states = { down: "released" } as const;
  expect(await missing(world([payment("down")], { states }).deps)).toEqual(["in_down:released"]);
});

it("goes on after an event nobody can read, and names it", async () => {
  const parent = { subscription_details: "never-print@example.invalid" };
  const events = [
    payment("odd", AFTER, { parent }),
    { id: "evt_noinvoice", type: "invoice.payment_succeeded", created: AFTER },
    { id: "never-print@example.invalid" },
    null,
    payment("fine", AFTER, { parent }),
    payment("a"),
  ];
  const { result, names } = await check(world(events, { states: { fine: "sent" } }).deps);
  expect(result.missing).toEqual([
    { invoiceId: "in_a", reason: "no-row" },
    { invoiceId: "in_odd", reason: "unread" },
    { invoiceId: "evt_noinvoice", reason: "unread" },
    { invoiceId: "no-id", reason: "unread" },
  ]);
  expect(result).toMatchObject({ payments: 5, sent: 1 });
  expect(names).toEqual(["list payments", "check receipts 1", "wait", "look again 1"]);
});

it("reads once more, a little later, what it couldn't read", async () => {
  const { deps, invoice } = world([payment("shaky"), payment("norow"), payment("a")], {
    states: { a: "sent" },
  });
  const { result, names } = await check(deps);
  expect(names).toEqual(["list payments", "check receipts 1", "wait", "look again 1"]);
  expect(result).toMatchObject({
    payments: 3,
    sent: 1,
    missing: [
      { invoiceId: "in_shaky", reason: "no-row" },
      { invoiceId: "in_norow", reason: "unread" },
    ],
  });
  expect(invoice).toHaveBeenCalledTimes(2);
  // Another site's payment behind a short fault is nobody's alarm.
  const invoices = { shaky: { paid_out_of_band: true } };
  expect(await missing(world([payment("shaky")], { invoices }).deps)).toEqual([]);
});

it("names one of our plans when nobody knows any more who billed it", async () => {
  const events = [payment("gone", BEFORE), payment("elsewhere", BEFORE)];
  const owners = { gone: "unknown", elsewhere: "unknown" } as const;
  expect(await missing(world(events, { owners }).deps)).toEqual(["in_gone:owner-unknown"]);
  // From our moment on it doesn't matter who billed it.
  const later = world([payment("gone", AFTER)], { owners, from: OURS_FROM });
  expect(await missing(later.deps)).toEqual(["in_gone:no-row"]);
});

it("reads the plan of an invoice in Stripe's newer shape", async () => {
  const parent = { subscription_details: { subscription: "sub_a" } };
  const { deps, invoice } = world([payment("a", AFTER, { subscription: undefined, parent })]);
  expect(await missing(deps)).toEqual(["in_a:no-row"]);
  expect(invoice).toHaveBeenCalledOnce();
});

it("names every one of them, 40 in a line, with ids only", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const many = Array.from({ length: 41 }, (_value, index) => payment(`n${index}`));
  reportReceiptCheck((await check(world(many).deps)).result);
  expect(info).not.toHaveBeenCalled();
  const lines = errors.mock.calls.map(([line]) => String(line));
  expect(lines).toEqual([
    expect.stringMatching(
      /^\[egghead-subscriptions\] alert=receipt-missing .*"payments":41,"sent":0,"missing":41,"leftOut":"","line":"1\/2",/,
    ),
    expect.stringMatching(
      / alert=receipt-missing .*"missing":41,"leftOut":"","line":"2\/2","invoices":"in_n40:no-row"/,
    ),
  ]);
  expect(lines[0]).toContain("in_n0:no-row in_n1:no-row");
  expect(lines[0]).toContain("in_n39:no-row");
  expect(lines[0]).not.toContain("in_n40");
  expect(lines.join("")).not.toContain("@");
  errors.mockClear();
  reportReceiptCheck((await check(world([]).deps)).result);
  expect(errors).not.toHaveBeenCalled();
  const quiet = { from: RUN, to: RUN, payments: 9, sent: 1, missing: [] };
  reportReceiptCheck({ ...quiet, leftOut: { rails: 7, "no-plan": 1 } });
  expect(String(info.mock.calls.at(-1)?.[0])).toContain('"leftOut":"rails:7 no-plan:1"');
  expect(info).toHaveBeenNthCalledWith(
    1,
    '[egghead-subscriptions] receipt=receipt-check {"from":"2027-01-05T12:00:00.000Z","to":"2027-01-07T14:00:00.000Z","payments":0,"sent":0,"missing":0,"leftOut":""}',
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
    "recipient",
    "state",
    "subscription",
  ]);
  expect(await deps.state("in_a")).toBeNull();
  expect(mocks.execute.mock.calls).toEqual([
    ["SET SESSION TRANSACTION READ ONLY"],
    ["SELECT state FROM SubscriptionReceiptClaim WHERE invoiceId = ?", ["in_a"]],
  ]);
  mocks.execute.mockClear();
  expect(await deps.recipient("sub_a", "cus_a")).toBeNull();
  expect(mocks.execute.mock.calls.every(([sql]) => /^\s*SELECT /.test(sql))).toBe(true);
  expect(mocks.execute.mock.calls.flatMap(([, values]) => values)).toContain("sub_a");
  await deps.close();
  expect(mocks.end).toHaveBeenCalledOnce();
});

it("asks whose the customer was at the time of the event", async () => {
  const flip = { egghead_owner: "cb", egghead_owner_timeline: `rails@0;cb@${AFTER}` };
  mocks.customer.mockResolvedValue({ id: "cus_a", metadata: flip });
  const deps = await receiptCheckDependencies(settings);
  const at = (created: number) => deps.owner({ id: "evt_a", created, customerId: "cus_a" });
  expect(await at(BEFORE)).toBe("rails");
  expect(await at(AFTER)).toBe("cb");
  expect(mocks.customer).toHaveBeenCalledWith("cus_a");
  // A customer nobody has marked is Rails', not unknown.
  mocks.customer.mockResolvedValue({ id: "cus_a", metadata: {} });
  expect(await at(AFTER)).toBe("rails");
  mocks.customer.mockResolvedValue({ id: "cus_a", deleted: true });
  mocks.deletedCustomer.mockResolvedValueOnce({ status: "recorded", metadata: flip });
  expect(await at(AFTER)).toBe("cb");
  mocks.deletedCustomer.mockResolvedValueOnce({ status: "no-local-rows" });
  expect(await at(AFTER)).toBe("unknown");
  // Its deletion is still on the way here: not known yet, so it's read again later.
  mocks.deletedCustomer.mockResolvedValueOnce({ status: "pending" });
  const now = Math.floor(Date.now() / 1000);
  await expect(at(now)).rejects.toThrow(DeletedCustomerPendingError);
  await deps.close();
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
    sleep: async (label: string, time: string) => {
      names.push(`${label}: ${time}`);
    },
  };
  return { result: await run({ event: { ts: RUN * 1000 }, step }), names };
};
it("looks at nothing while nobody expects receipts from us, and says that it's off", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  expect(await job()).toEqual({ result: { status: "disabled" }, names: ["report"] });
  expect(info).toHaveBeenCalledExactlyOnceWith(
    "[egghead-subscriptions] receipt=receipt-check-disabled {}",
  );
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
    names: ["list payments", "report"],
  });
  const query = new URL(urls[0] ?? "").searchParams;
  expect(urls).toHaveLength(1);
  expect(Object.fromEntries(query)).toEqual({
    type: "invoice.payment_succeeded",
    "created[gte]": String(RUN - 52 * HOUR),
    "created[lt]": String(RUN - 2 * HOUR),
    limit: "100",
  });
  expect(mocks.end).toHaveBeenCalledOnce();
});
it("runs while sending is on without a moment, and tries again five minutes later", async () => {
  for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
  vi.stubEnv("EGGHEAD_RECEIPT_SEND_ENABLED", "true");
  vi.stubEnv("SEND_EMAILS", "true");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string) =>
    url.includes("/v1/events?")
      ? Response.json({ data: [payment("a")], has_more: false })
      : new Response(null, { status: 429 }),
  );
  mocks.customer.mockResolvedValue({ id: "cus_a", metadata: { egghead_owner_timeline: "cb@0" } });
  expect(await job()).toEqual({
    result: { status: "checked", missing: 1 },
    names: [
      "list payments",
      "check receipts 1",
      "wait before looking again: 5m",
      "look again 1",
      "report",
    ],
  });
  expect(String(errors.mock.calls[0]?.[0])).toContain('"invoices":"in_a:unread"');
  // A connection of its own for each step that reads.
  expect(mocks.connect).toHaveBeenCalledTimes(3);
  expect(mocks.end).toHaveBeenCalledTimes(3);
  // Inngest's own engine calls the job again after each step, and gets to the same end.
  errors.mockClear();
  const engine = new InngestTestEngine({
    function: subscriptionReceiptCheck,
    events: [{ name: "inngest/scheduled.timer", data: {}, ts: RUN * 1000 }],
    // The engine can't pass the time by itself.
    steps: [{ id: "wait before looking again", handler: () => undefined }],
  });
  expect((await engine.execute()).result).toEqual({ status: "checked", missing: 1 });
  expect(errors).toHaveBeenCalledOnce();
});

/** A finished step, under the key Inngest saves it by. */
const saved = (label: string, outcome: object) => {
  const id = createHash("sha1").update(label).digest("hex");
  return [id, { id, ...outcome }] as const;
};
const paid = (invoiceId: string) => ({ invoiceId, payments: [null] });
const listed = saved("list payments", {
  data: { from: 1, to: 2, invoices: ["in_a", "in_b"].map(paid) },
});
const failed = { error: { name: "Error", message: "never-print@example.invalid" } };
/** Inngest calls the job again with the steps it has saved. */
function nextCall(steps: readonly ReturnType<typeof saved>[]) {
  vi.stubEnv("EGGHEAD_RECEIPT_OLD_PLANS_FROM", OURS_FROM);
  const event = { name: "inngest/scheduled.timer", data: {}, ts: RUN * 1000 };
  const execution = subscriptionReceiptCheck["createExecution"]({
    version: InngestExecution.ExecutionVersion.V1,
    partialOptions: {
      runId: "run_synthetic",
      client: inngest,
      data: { runId: "run_synthetic", attempt: 0, event, events: [event] },
      reqArgs: [],
      headers: {},
      stepCompletionOrder: steps.map(([id]) => id),
      stepState: Object.fromEntries(steps),
      stepMode: types.StepMode.Async,
      timer: new ServerTiming.ServerTiming(),
    },
  });
  return execution.start();
}
it("ends with the alarm that nobody looked when the first look fails for good", async () => {
  expect(await nextCall([listed, saved("check receipts 1", failed)])).toMatchObject({
    type: "function-rejected",
    retriable: false,
  });
});
it("still reports what the first look found when the second one fails for good", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = await nextCall([
    listed,
    saved("check receipts 1", {
      data: [
        { invoiceId: "in_a", reason: "no-row" },
        { invoiceId: "in_b", reason: "unread" },
      ],
    }),
    saved("wait before looking again", { data: null }),
    saved("look again 1", failed),
  ]);
  expect(result).toMatchObject({ type: "step-ran", step: { name: "report" } });
  expect(errors).toHaveBeenCalledOnce();
  expect(String(errors.mock.calls[0]?.[0])).toContain('"invoices":"in_a:no-row in_b:unread"');
});
it("closes its connection when a step fails, and lets Inngest try that step again", async () => {
  for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
  vi.stubEnv("EGGHEAD_RECEIPT_OLD_PLANS_FROM", OURS_FROM);
  vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
  await expect(job()).rejects.toThrow("Shadow Stripe read failed");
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
