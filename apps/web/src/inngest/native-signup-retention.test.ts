import { afterEach, describe, expect, it, vi } from "vitest";
import type { SignupSessionReader } from "../signup/native-signup-intent-store";
const io = vi.hoisted(() => ({
  create: vi.fn(),
  retrieve: vi.fn(),
  customers: vi.fn(),
  sessions: vi.fn(),
  services: vi.fn((): object | null => null),
  sweep: vi.fn(),
  markers: vi.fn(),
  release: vi.fn<(database: unknown, now: Date, stripe: SignupSessionReader) => Promise<object>>(),
  count: vi.fn<(database: unknown, now: Date) => Promise<{ guest: number; signedIn: number }>>(),
  list: vi.fn<
    (database: unknown, now: Date) => Promise<{ sessionIds: string[]; capped: boolean }>
  >(),
}));
vi.mock("./client", () => ({ inngest: { createFunction: io.create } }));
vi.mock("../subscriptions/database", () => ({
  getMembershipDatabase: () => "writer",
  getMembershipSqlClient: () => "sql",
}));
vi.mock("../subscriptions/catalog", () => ({ getMembershipServices: io.services }));
vi.mock("../subscriptions/write-policy", () => ({
  membershipWritesAllowed: () => true,
  assertMembershipWritesAllowed: () => undefined,
}));
vi.mock("../signup/native-signup-runtime", () => ({ intentStoreReady: async () => true }));
vi.mock("../signup/send-marker-sweep", () => ({ sweepSendMarkers: io.markers }));
vi.mock("../signup/native-signup-intent-store", async (original) => ({
  ...(await original<object>()),
  sweepNativeSignupIntents: io.sweep,
  releaseExpiredSignupSessions: io.release,
  countStuckTeamCreates: io.count,
  openTeamSessionsPastExpiry: io.list,
}));
import { signupGuestCustomerMetadata } from "@egghead/core/membership-offer";
import {
  alertNativeSignupRetentionFailure,
  NATIVE_SIGNUP_RETENTION_CRON,
  NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
  runNativeSignupRetention,
  runSendMarkerSweep,
  runSignupSessionRelease,
  runStuckTeamCreateCount,
  runTeamSessionCheck,
  runtimeSessionReader,
  runtimeTeamSessionStatus,
  STUCK_TEAM_CREATE_ALERT,
  TEAM_SESSION_CHECK_BUDGET_MS,
  TEAM_SESSION_READ_TIMEOUT_MS,
  type TeamSessionStatus,
} from "./native-signup-retention";
import { FixedMessageError } from "../subscriptions/alerts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it("registers daily retention (Sol r1 data-1) on the existing client with one worker and retries", async () => {
  vi.resetModules();
  await import("./native-signup-retention");
  expect(NATIVE_SIGNUP_RETENTION_CRON).toBe("TZ=UTC 23 9 * * *");
  expect(io.create).toHaveBeenCalledWith(
    expect.objectContaining({
      id: NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
      retries: 3,
      concurrency: { limit: 1 },
      onFailure: expect.any(Function),
    }),
    { cron: NATIVE_SIGNUP_RETENTION_CRON },
    expect.any(Function),
  );
});

const NOW = new Date("2026-12-15T12:00:00.000Z");
const sweepResult = (complete: boolean) => ({ batches: 3, complete });

it("sweeps on the writer at the run's time; a run that stops short alerts value-free and fails (Sol r2 d2)", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const sweep = vi.fn(async () => sweepResult(true));
  await expect(
    runNativeSignupRetention({
      writesAllowed: () => true,
      ready: async () => true,
      sweep,
      now: () => NOW,
    }),
  ).resolves.toEqual({ kind: "swept", ...sweepResult(true) });
  expect(sweep).toHaveBeenCalledWith("writer", NOW);
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining("alert="));

  await expect(
    runNativeSignupRetention({
      writesAllowed: () => true,
      ready: async () => true,
      sweep: async () => sweepResult(false),
      now: () => NOW,
    }),
  ).rejects.toThrow("Native signup retention incomplete");
  expect(log).toHaveBeenCalledWith(
    '[egghead-subscriptions] alert=native-signup.retention.incomplete {"batches":3}',
  );
});

it("sweeps the email-limit markers; rows left over alert, and the run still succeeds", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const sweep = vi.fn(async () => sweepResult(true));
  const run = (writes: boolean) =>
    runSendMarkerSweep({ writesAllowed: () => writes, sweep, now: () => NOW });
  await expect(run(false)).resolves.toEqual({ kind: "skipped", reason: "writes-blocked" });
  expect(sweep).not.toHaveBeenCalled();
  await expect(run(true)).resolves.toEqual({ kind: "swept", ...sweepResult(true) });
  expect(sweep).toHaveBeenCalledExactlyOnceWith("writer", NOW);
  expect(log).not.toHaveBeenCalled();
  sweep.mockResolvedValueOnce(sweepResult(false));
  await expect(run(true)).resolves.toEqual({ kind: "swept", ...sweepResult(false) });
  expect(log.mock.calls).toEqual([
    ['[egghead-subscriptions] alert=send-marker-sweep.incomplete {"batches":3}'],
  ]);
  expect(info).toHaveBeenCalledWith(expect.stringContaining("send-marker-sweep"));
});

it("touches nothing where membership writes are blocked or the intent table is absent", async () => {
  const sweep = vi.fn(async () => sweepResult(true));
  const ready = vi.fn(async () => false);
  await expect(
    runNativeSignupRetention({ writesAllowed: () => false, ready, sweep, now: () => NOW }),
  ).resolves.toEqual({ kind: "skipped", reason: "writes-blocked" });
  expect(ready).not.toHaveBeenCalled();
  await expect(
    runNativeSignupRetention({ writesAllowed: () => true, ready, sweep, now: () => NOW }),
  ).resolves.toEqual({ kind: "skipped", reason: "no-intent-table" });
  expect(sweep).not.toHaveBeenCalled();
});

const reader = {
  status: async () => "expired" as const,
  find: async () => null,
};
const quiet = {
  released: 2,
  moved: 1,
  paid: 0,
  open: 0,
  mismatched: 0,
  missing: 0,
  unread: 0,
  unchecked: 0,
  failed: 0,
  capped: false,
};
it("releases expired sessions on the writer and logs every count; what it could not settle alerts", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const receipt = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const release = vi.fn(async () => quiet);
  const deps = {
    writesAllowed: () => true,
    ready: async () => true,
    reader: () => reader,
    release,
    now: () => NOW,
  };
  await expect(runSignupSessionRelease(deps)).resolves.toEqual({ kind: "released", ...quiet });
  expect(release).toHaveBeenCalledExactlyOnceWith("writer", NOW, reader);
  expect(log).not.toHaveBeenCalled();
  expect(receipt).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(JSON.stringify({ ...quiet, capped: 0 })),
  );
  const troubled = {
    ...quiet,
    paid: 3,
    open: 4,
    mismatched: 5,
    missing: 6,
    unread: 7,
    unchecked: 8,
    failed: 9,
    capped: true,
  };
  release.mockResolvedValueOnce(troubled);
  await runSignupSessionRelease(deps);
  expect(log.mock.calls).toEqual(
    [
      'paid-undelivered {"paid":3}',
      'mismatch {"open":4,"mismatched":5}',
      'missing {"missing":6}',
      'unread {"unread":7}',
      'unchecked {"unchecked":8}',
      'release-failed {"failed":9}',
      'capped {"rows":500}',
    ].map((line) => [`[egghead-subscriptions] alert=native-signup.sessions.${line}`]),
  );
  expect(receipt).toHaveBeenLastCalledWith(
    expect.stringContaining(JSON.stringify({ ...troubled, capped: 1 })),
  );
  release.mockClear();
  log.mockClear();
  const skipped = async (patch: Partial<typeof deps>, reason: string) =>
    expect(runSignupSessionRelease({ ...deps, ...patch })).resolves.toEqual({
      kind: "skipped",
      reason,
    });
  await skipped({ writesAllowed: () => false }, "writes-blocked");
  await skipped({ ready: async () => false }, "no-intent-table");
  expect(log).not.toHaveBeenCalled();
  // Writes are on, so a run that reads nothing must say so.
  await expect(runSignupSessionRelease({ ...deps, reader: () => null })).resolves.toEqual({
    kind: "skipped",
    reason: "no-stripe",
  });
  expect(log.mock.calls).toEqual([
    ["[egghead-subscriptions] alert=native-signup.sessions.no-stripe {}"],
  ]);
  expect(release).not.toHaveBeenCalled();
});

const stripeServices = {
  payments: {
    stripe: {
      checkout: { sessions: { retrieve: io.retrieve, list: io.sessions } },
      customers: { list: io.customers },
    },
  },
  configuration: { live: true },
};

it("reads one session's status, null for another session or mode, missing when Stripe has none", async () => {
  io.services.mockReturnValueOnce(null);
  expect(runtimeSessionReader()).toBeNull();
  io.services.mockReturnValueOnce(stripeServices);
  const read = runtimeSessionReader()?.status;
  if (!read) throw new Error("Missing Stripe");
  const session = { id: "cs_live_1", livemode: true, status: "complete" };
  io.retrieve.mockResolvedValueOnce(session);
  await expect(read("cs_live_1")).resolves.toBe("complete");
  expect(io.retrieve).toHaveBeenCalledExactlyOnceWith("cs_live_1");
  io.retrieve.mockResolvedValueOnce({ ...session, id: "cs_live_2" });
  await expect(read("cs_live_1")).resolves.toBeNull();
  io.retrieve.mockResolvedValueOnce({ ...session, livemode: false });
  await expect(read("cs_live_1")).resolves.toBeNull();
  io.retrieve.mockRejectedValueOnce(
    Object.assign(new Error("No such session"), { code: "resource_missing" }),
  );
  await expect(read("cs_live_1")).resolves.toBe("missing");
  // Anything else is thrown, which the release counts as unread.
  io.retrieve.mockRejectedValueOnce(new Error("Stripe is unavailable"));
  await expect(read("cs_live_1")).rejects.toThrow("Stripe is unavailable");
});

const EMAIL = "buyer@example.invalid";
const INTENT = "11111111-2222-4333-8444-555555555555";
const attempt = { emailNormalized: EMAIL, intentId: INTENT, attempt: 2 };
const order = { priceId: "egghead-pro-monthly", stripePriceId: "price_monthly", country: "US" };
/** A session of this intent's guest customer, as Stripe lists it. */
const listed = (id: string, status: string, stamp?: string) => ({
  id,
  status,
  client_reference_id: INTENT,
  metadata: { signup_intent_id: INTENT, ...(stamp ? { signup_attempt: stamp } : {}) },
});

const guest = {
  id: "cus_guest",
  livemode: true,
  email: EMAIL,
  metadata: signupGuestCustomerMetadata(INTENT),
};
/** The runtime lookup of attempt 2, over what Stripe lists. */
function lookup(customers: object[], sessions: object[], more: "customers" | "sessions" | null) {
  io.services.mockReturnValueOnce(stripeServices);
  const find = runtimeSessionReader()?.find;
  if (!find) throw new Error("Missing Stripe");
  io.customers.mockResolvedValue({ has_more: more === "customers", data: customers });
  io.sessions.mockResolvedValue({ has_more: more === "sessions", data: sessions });
  return find(attempt, order);
}
const other = "99999999-2222-4333-8444-555555555555";

it.each([
  ["another intent's customer", { metadata: signupGuestCustomerMetadata(other) }],
  ["a customer this flow did not make", { metadata: {} }],
  ["the other Stripe mode", { livemode: false }],
  ["another address", { email: "other@example.invalid" }],
])("never lists the sessions of %s", async (_name, patch) => {
  await expect(
    lookup([{ ...guest, ...patch }], [listed("cs_2", "complete", "2")], null),
  ).resolves.toBeNull();
  expect(io.sessions).not.toHaveBeenCalled();
});

it.each([
  ["another client reference", { client_reference_id: other }],
  [
    "another intent in its metadata",
    { metadata: { signup_intent_id: other, signup_attempt: "2" } },
  ],
])("ignores a session with %s, even a paid one", async (_name, patch) => {
  await expect(
    lookup([guest], [{ ...listed("cs_2", "complete", "2"), ...patch }], null),
  ).resolves.toBeNull();
  expect(io.sessions).toHaveBeenCalledExactlyOnceWith({ customer: "cus_guest", limit: 10 });
});

it("reports a paid session of any attempt, so it is counted and held, never released", async () => {
  await expect(lookup([guest], [listed("cs_1", "complete", "1")], null)).resolves.toEqual({
    id: "cs_1",
    paid: true,
  });
  await expect(
    lookup([guest], [listed("cs_2", "expired", "2"), listed("cs_1", "complete", "1")], null),
  ).resolves.toEqual({ id: "cs_1", paid: true });
});

it("names both paid sessions of one intent in an alert, and still reports it paid", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await expect(
    lookup([guest], [listed("cs_2", "complete", "2"), listed("cs_1", "complete", "1")], null),
  ).resolves.toEqual({ id: "cs_2", paid: true, paidTwice: ["cs_2", "cs_1"] });
  // Ids only: the address never reaches the log.
  expect(log.mock.calls).toEqual([
    [
      `[egghead-subscriptions] alert=signup-sessions-paid-twice {"intentId":"${INTENT}","sessionIds":"cs_2 cs_1"}`,
    ],
  ]);
  // One is not worth an alert here.
  await lookup([guest], [listed("cs_1", "complete", "1")], null);
  expect(log).toHaveBeenCalledOnce();
});

it("reports this attempt's own expired session, and nothing for an earlier one", async () => {
  await expect(lookup([guest], [listed("cs_2", "expired", "2")], null)).resolves.toEqual({
    id: "cs_2",
    paid: false,
  });
  // An open one too: this attempt began only once that create could not land,
  // or was closed, so it is a stray that closes itself within 35 minutes.
  await expect(lookup([guest], [listed("cs_1", "expired", "1")], null)).resolves.toBeNull();
  await expect(lookup([guest], [listed("cs_1", "open", "1")], null)).resolves.toBeNull();
});

it.each(["customers", "sessions"] as const)(
  "a partial list of %s is an error, never proof that none exists",
  async (more) => {
    await expect(lookup([guest], [], more)).rejects.toThrow("Incomplete guest history");
  },
);

it("finds an attempt's unrecorded session by its stamp, or an unstamped one a builder made without the expiry", async () => {
  io.services.mockReturnValueOnce(stripeServices);
  const find = runtimeSessionReader()?.find;
  if (!find) throw new Error("Missing Stripe");
  io.customers.mockResolvedValue({
    has_more: false,
    data: [guest],
  });
  const found = async (...data: ReturnType<typeof listed>[]) => {
    io.sessions.mockResolvedValueOnce({ has_more: false, data });
    return find(attempt, order);
  };
  await expect(
    found(listed("cs_1", "expired", "1"), listed("cs_2", "complete", "2")),
  ).resolves.toEqual({ id: "cs_2", paid: true });
  await expect(found(listed("cs_old", "complete"))).resolves.toEqual({ id: "cs_old", paid: true });
  await expect(found(listed("cs_1", "expired", "1"), listed("cs_old", "expired"))).resolves.toBe(
    null,
  );
  await expect(found(listed("cs_2", "open", "2"), listed("cs_old", "open"))).rejects.toThrow(
    "Ambiguous guest history",
  );
  expect(io.customers).toHaveBeenCalledWith({ email: EMAIL, limit: 25 });
});

it("the registered daily job sweeps, then releases on the real writer with the runtime Stripe reader", async () => {
  vi.resetModules();
  io.create.mockClear();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  await import("./native-signup-retention");
  const handler: unknown = io.create.mock.calls[0]?.[2];
  if (typeof handler !== "function") throw new Error("Missing handler");
  io.services.mockReturnValue(stripeServices);
  io.sweep.mockResolvedValueOnce(sweepResult(true));
  io.markers.mockResolvedValueOnce(sweepResult(true));
  io.release.mockResolvedValueOnce(quiet);
  io.count.mockResolvedValueOnce({ guest: 0, signedIn: 0 });
  io.list.mockResolvedValueOnce({ sessionIds: [], capped: false });
  const steps: string[] = [];
  const step = {
    run: async (name: string, work: () => Promise<unknown>) => {
      steps.push(name);
      return work();
    },
  };
  await expect(handler({ step })).resolves.toEqual({
    swept: { kind: "swept", ...sweepResult(true) },
    released: { kind: "released", ...quiet },
    stuck: { kind: "counted", guest: 0, signedIn: 0 },
    teamSessions: {
      kind: "checked",
      checked: 0,
      paid: 0,
      expired: 0,
      open: 0,
      missing: 0,
      mismatched: 0,
      unread: 0,
      notStarted: 0,
      capped: false,
    },
    markers: { kind: "swept", ...sweepResult(true) },
  });
  expect(io.markers).toHaveBeenCalledExactlyOnceWith("writer", expect.any(Date));
  expect(steps).toEqual([
    "sweep-native-signup-intents",
    "release-expired-signup-sessions",
    "count-stuck-team-creates",
    "check-open-team-sessions",
    "sweep-send-markers",
  ]);
  expect(io.list).toHaveBeenCalledExactlyOnceWith("writer", expect.any(Date));
  expect(io.count).toHaveBeenCalledExactlyOnceWith("writer", expect.any(Date));
  expect(io.release).toHaveBeenCalledExactlyOnceWith("writer", expect.any(Date), {
    status: expect.any(Function),
    find: expect.any(Function),
  });
  io.retrieve
    .mockReset()
    .mockResolvedValueOnce({ id: "cs_live_9", livemode: true, status: "open" });
  const passed = io.release.mock.calls[0]?.[2];
  await expect(passed?.status("cs_live_9")).resolves.toBe("open");
  expect(io.retrieve).toHaveBeenCalledExactlyOnceWith("cs_live_9");
  io.customers.mockResolvedValueOnce({ has_more: false, data: [guest] });
  io.sessions.mockResolvedValueOnce({ has_more: false, data: [listed("cs_2", "open", "2")] });
  await expect(passed?.find(attempt, order)).resolves.toEqual({ id: "cs_2", paid: false });
  expect(io.sweep).toHaveBeenCalledExactlyOnceWith("writer", expect.any(Date));
});

it("logs fixed messages on retries exhausted while stripping plain Error text", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  alertNativeSignupRetentionFailure({
    error: new Error("private owner@example.invalid"),
  });
  alertNativeSignupRetentionFailure({
    error: new FixedMessageError("Native signup retention incomplete"),
  });
  alertNativeSignupRetentionFailure({
    error: new Error("Native signup retention incomplete"),
    event: { data: { error: { name: "Error", message: "Native signup retention incomplete" } } },
  });
  expect(log.mock.calls).toEqual([
    [
      `[egghead-subscriptions] alert=native-signup-retention-retries-exhausted ${JSON.stringify({
        function: NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
        error: "Error",
      })}`,
    ],
    [
      `[egghead-subscriptions] alert=native-signup-retention-retries-exhausted ${JSON.stringify({
        function: NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
        error: "FixedMessageError",
        message: "Native signup retention incomplete",
      })}`,
    ],
    [
      `[egghead-subscriptions] alert=native-signup-retention-retries-exhausted ${JSON.stringify({
        function: NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
        error: "Error",
        message: "Native signup retention incomplete",
      })}`,
    ],
  ]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("owner@example.invalid");
});

const intentTable = async () => true;
describe("stuck team creates", () => {
  it("counts on the writer at the run's time and stays quiet at zero", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const count = vi.fn(async () => ({ guest: 0, signedIn: 0 }));
    await expect(
      runStuckTeamCreateCount({
        writesAllowed: () => true,
        ready: intentTable,
        count,
        now: () => NOW,
      }),
    ).resolves.toEqual({ kind: "counted", guest: 0, signedIn: 0 });
    expect(count).toHaveBeenCalledExactlyOnceWith("writer", NOW);
    expect(log).not.toHaveBeenCalled();
  });
  it.each([[{ guest: 2, signedIn: 0 }], [{ guest: 0, signedIn: 1 }], [{ guest: 3, signedIn: 4 }]])(
    "alerts with counts only when any are stuck: %o",
    async (counts) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await expect(
        runStuckTeamCreateCount({
          writesAllowed: () => true,
          ready: intentTable,
          count: async () => counts,
          now: () => NOW,
        }),
      ).resolves.toEqual({ kind: "counted", ...counts });
      expect(log.mock.calls).toEqual([
        [`[egghead-subscriptions] alert=${STUCK_TEAM_CREATE_ALERT} ${JSON.stringify(counts)}`],
      ]);
      expect(STUCK_TEAM_CREATE_ALERT).toBe("native-signup.team-create.stuck");
    },
  );
  it("reads nothing without the writer or the intent table", async () => {
    const count = vi.fn(async () => ({ guest: 1, signedIn: 1 }));
    await expect(
      runStuckTeamCreateCount({
        writesAllowed: () => false,
        ready: intentTable,
        count,
        now: () => NOW,
      }),
    ).resolves.toEqual({ kind: "skipped", reason: "writes-blocked" });
    await expect(
      runStuckTeamCreateCount({
        writesAllowed: () => true,
        ready: async () => false,
        count,
        now: () => NOW,
      }),
    ).resolves.toEqual({ kind: "skipped", reason: "no-intent-table" });
    expect(count).not.toHaveBeenCalled();
  });
});

/** Let settled work reach the test without moving the clock. */
const flushed = (left = 50): Promise<void> =>
  left === 0
    ? Promise.resolve()
    : new Promise<void>((resolve) => setImmediate(resolve)).then(() => flushed(left - 1));
const teamListed =
  (sessionIds: string[], capped = false) =>
  async () => ({ sessionIds, capped });
const statuses =
  (map: Record<string, TeamSessionStatus | Error>) => () => async (sessionId: string) => {
    const value = map[sessionId];
    if (value instanceof Error) throw value;
    return value === undefined ? "expired" : value;
  };
const alerts = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.map(([line]) => String(line));
describe("team sessions still pay_open past expiry", () => {
  const check = (patch: Partial<Parameters<typeof runTeamSessionCheck>[0]>) =>
    runTeamSessionCheck({
      writesAllowed: () => true,
      ready: intentTable,
      list: teamListed([]),
      status: statuses({}),
      now: () => NOW,
      ...patch,
    });

  it("reads on the writer at the run's time; expired sessions are quiet, with a receipt", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const list = vi.fn(teamListed(["cs_live_a", "cs_live_b"]));
    await expect(check({ list })).resolves.toEqual({
      kind: "checked",
      checked: 2,
      paid: 0,
      expired: 2,
      open: 0,
      missing: 0,
      mismatched: 0,
      unread: 0,
      notStarted: 0,
      capped: false,
    });
    expect(list).toHaveBeenCalledExactlyOnceWith("writer", NOW);
    expect(log).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([
      [
        '[egghead-subscriptions] receipt=native-signup-team-session-check {"checked":2,"paid":0,"expired":2,"open":0,"missing":0,"mismatched":0,"unread":0,"notStarted":0,"capped":0}',
      ],
    ]);
  });

  it("counts each outcome apart, alerts with counts only, and a failed read never stops the rest", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const ids = ["cs_1", "cs_2", "cs_3", "cs_4", "cs_5", "cs_6", "cs_7", "cs_8"];
    const result = await check({
      list: teamListed(ids, true),
      status: statuses({
        cs_1: "complete",
        cs_2: new Error("Stripe is unavailable"),
        cs_3: "complete",
        cs_4: "open",
        cs_5: "missing",
        cs_6: null,
        cs_7: new Error("Stripe is unavailable"),
      }),
    });
    expect(result).toEqual({
      kind: "checked",
      checked: 8,
      paid: 2,
      expired: 1,
      open: 1,
      missing: 1,
      mismatched: 1,
      unread: 2,
      notStarted: 0,
      capped: true,
    });
    expect(alerts(log)).toEqual([
      '[egghead-subscriptions] alert=native-signup.team-sessions.paid-undelivered {"paid":2}',
      '[egghead-subscriptions] alert=native-signup.team-sessions.mismatch {"open":1,"missing":1,"mismatched":1}',
      '[egghead-subscriptions] alert=native-signup.team-sessions.unread {"unread":2,"notStarted":0}',
      '[egghead-subscriptions] alert=native-signup.team-sessions.capped {"rows":100}',
    ]);
  });

  it("gives up on a read that never answers, counts it unread, and finishes the rest", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      let outcome: unknown = "waiting";
      void check({
        list: teamListed(["cs_hang", "cs_paid"]),
        status: () => async (sessionId) =>
          sessionId === "cs_hang" ? new Promise<never>(() => undefined) : "complete",
      }).then((value) => (outcome = value));
      await vi.advanceTimersByTimeAsync(TEAM_SESSION_READ_TIMEOUT_MS - 1);
      expect(outcome).toBe("waiting");
      await vi.advanceTimersByTimeAsync(1);
      await flushed();
      expect(outcome).toMatchObject({ checked: 2, paid: 1, unread: 1 });
      expect(alerts(log)).toEqual([
        '[egghead-subscriptions] alert=native-signup.team-sessions.paid-undelivered {"paid":1}',
        '[egghead-subscriptions] alert=native-signup.team-sessions.unread {"unread":1,"notStarted":0}',
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts no page once its time budget is gone, and counts those rows unread", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    // The run's start, then one reading before each page.
    const clock = [0, 0, TEAM_SESSION_CHECK_BUDGET_MS - 1, TEAM_SESSION_CHECK_BUDGET_MS];
    let reads = 0;
    const read = vi.fn(async () => "expired" as const);
    const result = await check({
      list: teamListed(Array.from({ length: 35 }, (_, n) => `cs_${n}`)),
      status: () => read,
      now: () => new Date(NOW.getTime() + (clock[reads++] ?? TEAM_SESSION_CHECK_BUDGET_MS)),
    });
    expect(result).toMatchObject({ checked: 35, expired: 20, unread: 15, notStarted: 15 });
    expect(read).toHaveBeenCalledTimes(20);
    expect(alerts(log)).toEqual([
      '[egghead-subscriptions] alert=native-signup.team-sessions.unread {"unread":15,"notStarted":15}',
    ]);
  });

  it("reads at most ten sessions at once", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    let active = 0;
    let most = 0;
    const ids = Array.from({ length: 25 }, (_, n) => `cs_${n}`);
    const result = await check({
      list: teamListed(ids),
      status: () => async () => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return "expired" as const;
      },
    });
    expect(result).toMatchObject({ checked: 25, expired: 25 });
    expect(most).toBe(10);
  });

  it("reads nothing without the writer, the intent table or Stripe", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const list = vi.fn(teamListed(["cs_live_a"]));
    await expect(check({ writesAllowed: () => false, list })).resolves.toEqual({
      kind: "skipped",
      reason: "writes-blocked",
    });
    await expect(check({ ready: async () => false, list })).resolves.toEqual({
      kind: "skipped",
      reason: "no-intent-table",
    });
    expect(log).not.toHaveBeenCalled();
    await expect(check({ status: () => null, list })).resolves.toEqual({
      kind: "skipped",
      reason: "no-stripe",
    });
    expect(alerts(log)).toEqual([
      "[egghead-subscriptions] alert=native-signup.team-sessions.no-stripe {}",
    ]);
    expect(list).not.toHaveBeenCalled();
  });

  it("reads one session with our time limit and no retry, null for another session or mode", async () => {
    io.services.mockReturnValueOnce(null);
    expect(runtimeTeamSessionStatus()).toBeNull();
    io.services.mockReturnValueOnce(stripeServices);
    const read = runtimeTeamSessionStatus();
    if (!read) throw new Error("Missing Stripe");
    const session = { id: "cs_live_1", livemode: true, status: "complete" };
    io.retrieve.mockResolvedValueOnce(session);
    await expect(read("cs_live_1")).resolves.toBe("complete");
    expect(io.retrieve).toHaveBeenCalledExactlyOnceWith(
      "cs_live_1",
      {},
      { timeout: TEAM_SESSION_READ_TIMEOUT_MS, maxNetworkRetries: 0 },
    );
    io.retrieve.mockResolvedValueOnce({ ...session, id: "cs_live_2" });
    await expect(read("cs_live_1")).resolves.toBeNull();
    io.retrieve.mockResolvedValueOnce({ ...session, livemode: false });
    await expect(read("cs_live_1")).resolves.toBeNull();
    io.retrieve.mockRejectedValueOnce(
      Object.assign(new Error("No such session"), { code: "resource_missing" }),
    );
    await expect(read("cs_live_1")).resolves.toBe("missing");
    io.retrieve.mockRejectedValueOnce(new Error("Stripe is unavailable"));
    await expect(read("cs_live_1")).rejects.toThrow("Stripe is unavailable");
  });
});
