import { afterEach, beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  open: [] as object[],
  ended: [] as object[],
  plans: new Map<string, string>(),
  asked: [] as string[],
  failure: null as Error | null,
  closed: 0,
}));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    execute: async (sql: string, values: string[]) => {
      if (sql.includes("GrantSubscriptionMap")) {
        db.asked.push("map");
        const plan = db.plans.get(values[0] ?? "");
        return [plan ? [{ stripeSubscriptionId: plan }] : []];
      }
      if (!sql.includes("INTERVAL 15 MINUTE")) return [db.open];
      db.asked.push("ended");
      if (db.failure) throw db.failure;
      return [db.ended];
    },
    end: async () => {
      db.closed += 1;
    },
  }),
}));

import {
  evaluateContentAccessForUser,
  readAccessEntitlementsForUser,
} from "../../src/access/evaluate";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";

const ENDED = 2_100_000_000;
const MONTH = 2_592_000;
const granted = async () => (await evaluateContentAccessForUser({ userId: "member" })).granted;

let number = 0;
/** Every test has its own plan, since an answer is kept for a while. */
let plan = "";
const row = (over: object = {}) => ({
  entitlementType: "egghead_all_access_subscription",
  sourceType: "stripe_subscription",
  memberOnly: 0,
  status: "active",
  sellableId: null,
  sellableType: null,
  restrictedToCountry: null,
  sourceId: "local-row",
  stripeId: plan,
  endedAt: ENDED,
  ...over,
});
const renewed = {
  status: "active",
  cancel_at_period_end: false,
  cancel_at: null,
  pause_collection: null,
  current_period_start: ENDED,
  current_period_end: ENDED + MONTH,
};
const stripe = vi.fn<typeof fetch>();
const says = (answer: object, status = 200) =>
  stripe.mockImplementation(async () => Response.json(answer, { status }));
const logged = () =>
  [console.info, console.warn, console.error].flatMap((log) => vi.mocked(log).mock.calls.flat());

beforeEach(() => {
  plan = `sub_Synthetic${++number}`;
  Object.assign(db, {
    open: [],
    ended: [row()],
    plans: new Map(),
    asked: [],
    failure: null,
    closed: 0,
  });
  stripe.mockReset();
  says(renewed);
  vi.stubGlobal("fetch", stripe);
  vi.stubEnv("SUBSCRIPTION_STRIPE_READ_KEY", "rk_live_synthetic");
  for (const log of ["info", "warn", "error"] as const)
    vi.spyOn(console, log).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("opens for a plan that Stripe has just renewed", async () => {
  expect(await granted()).toBe(true);
  expect(stripe).toHaveBeenCalledExactlyOnceWith(
    `https://api.stripe.com/v1/subscriptions/${plan}`,
    expect.objectContaining({ redirect: "error", cache: "no-store" }),
  );
  expect(stripe.mock.calls[0]?.[1]?.method ?? "GET").toBe("GET");
  expect(logged()).toEqual(['[egghead-subscriptions] receipt=renewal-bridge {"answer":"open"}']);
});

it("opens for a plan that Stripe is about to renew", async () => {
  says({ ...renewed, current_period_start: ENDED - MONTH, current_period_end: ENDED });
  expect(await granted()).toBe(true);
});

it("reads the period from the plan's lines when Stripe has it only there", async () => {
  const { current_period_start, current_period_end, ...rest } = renewed;
  says({ ...rest, items: { data: [{ current_period_start, current_period_end, quantity: 1 }] } });
  expect(await granted()).toBe(true);
});

it.each([
  ["cancelled at the end of the period", { cancel_at_period_end: true }, "ends"],
  ["to be cancelled on a later day", { cancel_at: ENDED + 5 }, "ends"],
  ["already cancelled", { status: "canceled" }, "not-active"],
  ["with a refused card", { status: "past_due" }, "not-active"],
  ["given up after refused cards", { status: "unpaid" }, "not-active"],
  ["on trial", { status: "trialing" }, "not-active"],
  ["paused", { pause_collection: { behavior: "void", resumes_at: null } }, "paused"],
  [
    "whose date was set by hand",
    { current_period_start: ENDED - 86_400, current_period_end: ENDED + MONTH },
    "other-date",
  ],
  [
    "whose date is one second off",
    { current_period_start: ENDED - MONTH, current_period_end: ENDED + 1 },
    "other-date",
  ],
])("stays closed for a plan %s", async (_, over, answer) => {
  says({ ...renewed, ...over });
  expect(await granted()).toBe(false);
  expect(logged()).toEqual([
    `[egghead-subscriptions] receipt=renewal-bridge {"answer":"${answer}"}`,
  ]);
});

it("opens for a seat on an old team, through the plan in the map", async () => {
  db.ended = [
    row({
      sourceType: "rails_account_subscription",
      sourceId: "77",
      stripeId: null,
      memberOnly: 1,
    }),
  ];
  db.plans.set("77", plan);
  const access = await evaluateContentAccessForUser({ userId: "member" });
  expect(access).toMatchObject({ granted: true, importedTeamSeat: true });
  expect(stripe.mock.calls[0]?.[0]).toBe(`https://api.stripe.com/v1/subscriptions/${plan}`);
});

it.each([
  ["a gift", "sub_gift_not_in_stripe_9"],
  ["an invoice by hand", "sub_not_in_stripe_9"],
  ["a plan without a line in the map", null],
])("asks nothing for %s", async (_, id) => {
  db.ended = [row({ sourceType: "rails_account_subscription", sourceId: "78", stripeId: null })];
  if (id) db.plans.set("78", id);
  expect(await granted()).toBe(false);
  expect(stripe).not.toHaveBeenCalled();
});

it("asks nothing for somebody whose plan didn't just end", async () => {
  db.ended = [];
  expect(await granted()).toBe(false);
  expect(db.asked).toEqual(["ended"]);
  expect(stripe).not.toHaveBeenCalled();
});

it("doesn't even look for somebody who has access", async () => {
  db.open = [row({ entitlementType: "egghead_lifetime_access" })];
  expect(await granted()).toBe(true);
  expect(db.asked).toEqual([]);
});

it("looks for somebody who only has one course, and keeps the course", async () => {
  db.open = [
    row({ entitlementType: "egghead_playlist_access", sellableType: "Playlist", sellableId: "4" }),
  ];
  says({ ...renewed, status: "canceled" });
  const course = await evaluateContentAccessForUser({ userId: "member", legacyRailsPlaylistId: 4 });
  expect(course.granted).toBe(true);
  expect(stripe).toHaveBeenCalledOnce();
});

it("stops waiting for Stripe after a second", async () => {
  stripe.mockImplementation(
    (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  );
  const from = performance.now();
  expect(await granted()).toBe(false);
  const waited = performance.now() - from;
  expect(waited).toBeGreaterThan(900);
  expect(waited).toBeLessThan(2000);
  expect(db.closed).toBe(1);
  expect(logged()).toEqual([expect.stringContaining("warning=renewal-bridge-unread")]);
});

it("stops waiting when the answer begins and then stalls", async () => {
  stripe.mockImplementation(async (_, init) => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"status":"active",'));
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
      },
    });
    return new Response(body, { status: 200 });
  });
  const from = performance.now();
  expect(await granted()).toBe(false);
  const waited = performance.now() - from;
  expect(waited).toBeGreaterThan(900);
  expect(waited).toBeLessThan(2000);
  expect(logged()).toEqual([expect.stringContaining("warning=renewal-bridge-unread")]);
});

const hasCourse = async () =>
  (await evaluateContentAccessForUser({ userId: "member", legacyRailsPlaylistId: 4 })).granted;
it("a log line that fails breaks no page and changes no answer", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: ENDED * 1000 });
  const at = (seconds: number) => vi.setSystemTime((ENDED + seconds) * 1000);
  for (const log of ["info", "warn", "error"] as const)
    vi.mocked(console[log]).mockImplementation(() => {
      throw new Error("synthetic");
    });
  expect(await granted()).toBe(true);
  // A yes stays without an answer, and a no is a no.
  at(20);
  stripe.mockRejectedValue(new TypeError("fetch failed"));
  expect(await granted()).toBe(true);
  at(40);
  says({ ...renewed, status: "canceled" });
  expect(await granted()).toBe(false);
  at(60);
  says(renewed);
  expect(await granted()).toBe(true);
  at(80);
  says({ error: {} }, 401);
  expect(await granted()).toBe(false);
  expect(console.info).toHaveBeenCalledTimes(3);
  expect(console.warn).toHaveBeenCalledOnce();
  expect(console.error).toHaveBeenCalledOnce();

  // And whoever has one course keeps it, whichever line fails.
  db.open = [
    row({ entitlementType: "egghead_playlist_access", sellableType: "Playlist", sellableId: "4" }),
  ];
  at(100);
  stripe.mockRejectedValue(new TypeError("fetch failed"));
  expect(await hasCourse()).toBe(true);
  db.failure = new Error("synthetic loss");
  expect(await hasCourse()).toBe(true);
  db.failure = null;
  at(120);
  says(renewed);
  expect(await granted()).toBe(true);
  // Without a key there is no question. That's a no, and the yes from before doesn't stay.
  at(140);
  vi.stubEnv("SUBSCRIPTION_STRIPE_READ_KEY", "");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "");
  expect(await granted()).toBe(false);
  expect(await hasCourse()).toBe(true);
});

it("logs nothing of what an error says", async () => {
  const secrets = [plan, "member@example.test", "rk_live_synthetic"];
  const message = `No such plan ${secrets.join(" ")}`;
  const cause = Object.assign(new Error(message), { sql: message, parameters: secrets });
  const error = Object.assign(new Error(message, { cause }), {
    code: "ER_SYNTHETIC",
    raw: { message },
    headers: { authorization: `Bearer ${secrets[2]}` },
  });
  const ways = [
    () => stripe.mockRejectedValue(error),
    // JSON's own error quotes the beginning of what it can't read.
    () => stripe.mockImplementation(async () => new Response(message)),
    () => says({ error: { message } }, 500),
    () => says({ status: message }),
    () => {
      db.failure = error;
    },
  ];
  await mapInOrder([...ways.entries()], async ([index, set]) => {
    db.ended = [row({ endedAt: ENDED + index })];
    set();
    expect(await granted()).toBe(false);
  });
  expect(logged()).toHaveLength(ways.length);
  for (const line of logged())
    for (const secret of secrets) expect(JSON.stringify(line)).not.toContain(secret);
});

it.each([
  ["can't be reached", () => stripe.mockRejectedValue(new TypeError("fetch failed")), "warning"],
  ["has a fault", () => says({ error: {} }, 500), "warning"],
  ["doesn't know the plan", () => says({ error: {} }, 404), "warning"],
  ["sends something else", () => says({ status: "active" }), "warning"],
  ["refuses our key", () => says({ error: {} }, 401), "alert"],
])("stays closed when Stripe %s", async (_, set, level) => {
  set();
  expect(await granted()).toBe(false);
  expect(logged()).toEqual([expect.stringContaining(`${level}=renewal-bridge-unread`)]);
  expect(logged().join()).not.toContain(plan);
});

it("stays closed without a key", async () => {
  vi.stubEnv("SUBSCRIPTION_STRIPE_READ_KEY", "");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "");
  expect(await granted()).toBe(false);
  expect(stripe).not.toHaveBeenCalled();
});

it("answers as before when the look itself fails", async () => {
  db.open = [
    row({ entitlementType: "egghead_playlist_access", sellableType: "Playlist", sellableId: "4" }),
  ];
  db.failure = new Error("synthetic loss");
  const course = await evaluateContentAccessForUser({ userId: "member", legacyRailsPlaylistId: 4 });
  expect(course.granted).toBe(true);
  expect(stripe).not.toHaveBeenCalled();
});

it("can be switched off", async () => {
  vi.stubEnv("EGGHEAD_RENEWAL_BRIDGE", "off");
  expect(await granted()).toBe(false);
  expect(db.asked).toEqual([]);
  expect(stripe).not.toHaveBeenCalled();
});

it("asks once for a page and its video, and again after 20 seconds", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: ENDED * 1000 });
  expect(await Promise.all([granted(), granted(), granted()])).toEqual([true, true, true]);
  expect(stripe).toHaveBeenCalledOnce();
  vi.setSystemTime(ENDED * 1000 + 19_000);
  says({ ...renewed, status: "canceled" });
  expect(await granted()).toBe(true);
  vi.setSystemTime(ENDED * 1000 + 20_000);
  expect(await granted()).toBe(false);
  expect(stripe).toHaveBeenCalledTimes(2);
});

it("keeps a yes when the next question gets no answer, until Stripe says no", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: ENDED * 1000 });
  const at = (seconds: number) => vi.setSystemTime((ENDED + seconds) * 1000);
  expect(await granted()).toBe(true);
  at(20);
  stripe.mockRejectedValue(new TypeError("fetch failed"));
  expect(await granted()).toBe(true);
  at(40);
  says({ error: {} }, 503);
  expect(await granted()).toBe(true);
  at(60);
  says({ error: {} }, 429);
  expect(await Promise.all([granted(), granted()])).toEqual([true, true]);
  expect(stripe).toHaveBeenCalledTimes(4);
  at(80);
  says({ ...renewed, status: "canceled" });
  expect(await granted()).toBe(false);
  // And then it is the no that counts.
  at(100);
  says({ error: {} }, 503);
  expect(await granted()).toBe(false);
});

it.each([401, 403, 404])("a yes ends when Stripe answers with %s", async (status) => {
  vi.useFakeTimers({ toFake: ["Date"], now: ENDED * 1000 });
  expect(await granted()).toBe(true);
  vi.setSystemTime((ENDED + 20) * 1000);
  says({ error: {} }, status);
  expect(await granted()).toBe(false);
});

it("keeps a no for 20 seconds, also when it was no answer", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: ENDED * 1000 });
  stripe.mockRejectedValue(new TypeError("fetch failed"));
  expect(await granted()).toBe(false);
  says(renewed);
  vi.setSystemTime((ENDED + 19) * 1000);
  expect(await granted()).toBe(false);
  expect(stripe).toHaveBeenCalledOnce();
  vi.setSystemTime((ENDED + 20) * 1000);
  expect(await granted()).toBe(true);
});

it("keeps an answer only for the date it was about", async () => {
  expect(await granted()).toBe(true);
  db.ended = [row({ endedAt: ENDED + 60 })];
  expect(await granted()).toBe(false);
  expect(stripe).toHaveBeenCalledTimes(2);
});

it("opens for the one of two plans that goes on, and only for that one", async () => {
  const other = `${plan}Other`;
  db.ended = [row({ status: "first" }), row({ stripeId: other, status: "second" })];
  stripe.mockImplementation(async (url) =>
    Response.json({
      ...renewed,
      status: typeof url === "string" && url.endsWith(other) ? "active" : "canceled",
    }),
  );
  const rows = await readAccessEntitlementsForUser("member");
  expect(rows.map((one) => one.status)).toEqual(["second"]);
});
