import { afterEach, expect, it, vi } from "vitest";
const io = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("./client", () => ({ inngest: { createFunction: io.create } }));
vi.mock("../subscriptions/database", () => ({
  getMembershipDatabase: () => "writer",
  getMembershipSqlClient: () => "sql",
}));
vi.mock("../subscriptions/catalog", () => ({ getMembershipServices: () => null }));
import {
  alertNativeSignupRetentionFailure,
  NATIVE_SIGNUP_RETENTION_CRON,
  NATIVE_SIGNUP_RETENTION_FUNCTION_ID,
  runNativeSignupRetention,
  runSignupSessionRelease,
} from "./native-signup-retention";
import { FixedMessageError } from "../subscriptions/alerts";

afterEach(() => {
  vi.restoreAllMocks();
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

const status = async () => "expired";
it("releases expired sessions on the writer; one Stripe cannot read warns by count alone", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const release = vi.fn(async () => ({ released: 2, unread: 1 }));
  const deps = {
    writesAllowed: () => true,
    ready: async () => true,
    sessionStatus: () => status,
    release,
    now: () => NOW,
  };
  await expect(runSignupSessionRelease(deps)).resolves.toEqual({
    kind: "released",
    released: 2,
    unread: 1,
  });
  expect(release).toHaveBeenCalledExactlyOnceWith("writer", NOW, status);
  expect(log.mock.calls).toEqual([
    ['[egghead-subscriptions] alert=native-signup.sessions.unread {"unread":1}'],
  ]);
  const skipped = async (patch: Partial<typeof deps>, reason: string) =>
    expect(runSignupSessionRelease({ ...deps, ...patch })).resolves.toEqual({
      kind: "skipped",
      reason,
    });
  await skipped({ writesAllowed: () => false }, "writes-blocked");
  await skipped({ ready: async () => false }, "no-intent-table");
  await expect(runSignupSessionRelease({ ...deps, sessionStatus: () => null })).resolves.toEqual({
    kind: "skipped",
    reason: "no-stripe",
  });
  expect(release).toHaveBeenCalledTimes(1);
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
