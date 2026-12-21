import { InngestTestEngine } from "@inngest/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  grantConfigurationRecovery,
  GRANT_RECOVERY_FUNCTION_ID,
} from "../../inngest/grant-configuration-recovery";
import { inngest } from "../../inngest/client";
import * as recovery from "../grants/scheduled-recovery";
import * as configuration from "../grants/configuration";
import { FixedMessageError } from "../alerts";
import { MemoryGrantStore } from "../grants/store";
beforeEach(() => {
  vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_key");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
it("real SDK function executes discovery and memoises successful recovery steps across replay", async () => {
  const store = new MemoryGrantStore(new Map(), []);
  const discover = vi.spyOn(store, "configurationPending").mockResolvedValue(["evt_a", "evt_b"]);
  vi.spyOn(configuration, "grantDependencies").mockReturnValue({
    store,
    stripe: {
      retrieve: async () => ({}),
      subscriptions: async () => [],
      events: async function* () {},
    },
    log: () => {},
  });
  const recover = vi
    .spyOn(recovery, "recoverConfigurationGrantEvent")
    .mockResolvedValue({ complete: 1, parked: 0 });
  const engine = new InngestTestEngine({ function: grantConfigurationRecovery });
  const result = await engine.execute();
  expect(result.result).toEqual({ status: "complete", examined: 2 });
  expect(discover).toHaveBeenCalledTimes(1);
  expect(recover).toHaveBeenCalledTimes(2);
  // SDK v3 keys state by its hashed step IDs. Its actual execution replays the
  // handler after each checkpoint; port call counts above prove memoisation.
  expect(await Promise.all(Object.values(result.state))).toEqual(
    expect.arrayContaining([["evt_a", "evt_b"], { complete: 1, parked: 0 }]),
  );
});
it("retry reuses completed discovery and event steps without opening their ports", async () => {
  const recover = vi
    .spyOn(recovery, "recoverConfigurationGrantEvent")
    .mockResolvedValue({ complete: 1, parked: 0 });
  const configure = vi.spyOn(configuration, "grantDependencies");
  const result = await new InngestTestEngine({
    function: grantConfigurationRecovery,
    steps: [
      { id: "configuration-parks-in-retention", handler: () => ["evt_a", "evt_b"] },
      { id: "recover-evt_a", handler: () => ({ complete: 1, parked: 0 }) },
    ],
  }).execute();
  expect(result.result).toEqual({ status: "complete", examined: 2 });
  expect(configure).not.toHaveBeenCalled();
  expect(recover).toHaveBeenCalledTimes(1);
  expect(recover.mock.calls[0]?.[0].eventId).toBe("evt_b");
});
it("failed function has a real failure envelope and emits a closed alert through its onFailure", async () => {
  const store = new MemoryGrantStore(new Map(), []);
  vi.spyOn(store, "configurationPending").mockRejectedValue(new Error("private customer details"));
  vi.spyOn(configuration, "grantDependencies").mockReturnValue({
    store,
    stripe: {
      retrieve: async () => ({}),
      subscriptions: async () => [],
      events: async function* () {},
    },
    log: () => {},
  });
  const failed = await new InngestTestEngine({ function: grantConfigurationRecovery }).execute();
  expect(failed.error).toBeDefined();
  // @inngest/test v0.1.9 does not dispatch onFailure automatically. Execute the
  // registered hook as an SDK function with the platform's failure envelope.
  const hook = grantConfigurationRecovery.opts.onFailure;
  if (!hook) throw new Error("Missing failure hook");
  const failureFunction = inngest.createFunction(
    { id: "synthetic-recovery-failure-test" },
    { event: "inngest/function.failed" },
    async (ctx) =>
      hook({
        ...ctx,
        error: new Error("private customer details"),
        event: {
          name: "inngest/function.failed",
          data: {
            function_id: GRANT_RECOVERY_FUNCTION_ID,
            run_id: "synthetic_run",
            error: { name: "Error", message: "private customer details" },
            event: { name: "inngest/scheduled.timer", data: { cron: "0 * * * *" } },
          },
        },
      }),
  );
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const result = await new InngestTestEngine({ function: failureFunction }).execute();
  expect(result.error).toBeUndefined();
  expect(log).toHaveBeenCalledWith(
    "[egghead-subscriptions] alert=grant-recovery-retries-exhausted " +
      JSON.stringify({
        function: GRANT_RECOVERY_FUNCTION_ID,
        failureFunction: GRANT_RECOVERY_FUNCTION_ID,
        error: "Error",
        envelope: "valid",
      }),
  );
  expect(JSON.stringify(log.mock.calls)).not.toContain("private customer details");

  // Deserialized and direct FixedMessageError preserve their fixed message in the closed alert.
  log.mockClear();
  const fixedFailureFunction = inngest.createFunction(
    { id: "synthetic-recovery-fixed-failure-test" },
    { event: "inngest/function.failed" },
    async (ctx) => {
      hook({
        ...ctx,
        error: new FixedMessageError("Membership writer configuration is unavailable"),
        event: {
          name: "inngest/function.failed",
          data: {
            function_id: GRANT_RECOVERY_FUNCTION_ID,
            run_id: "synthetic_run_fixed",
            error: {
              name: "FixedMessageError",
              message: "Membership writer configuration is unavailable",
            },
            event: { name: "inngest/scheduled.timer", data: { cron: "0 * * * *" } },
          },
        },
      });
      hook({
        ...ctx,
        error: new Error("Membership writer configuration is unavailable"),
        event: {
          name: "inngest/function.failed",
          data: {
            function_id: GRANT_RECOVERY_FUNCTION_ID,
            run_id: "synthetic_run_serialized",
            error: { name: "Error", message: "Membership writer configuration is unavailable" },
            event: { name: "inngest/scheduled.timer", data: { cron: "0 * * * *" } },
          },
        },
      });
    },
  );
  const fixedResult = await new InngestTestEngine({ function: fixedFailureFunction }).execute();
  expect(fixedResult.error).toBeUndefined();
  expect(log.mock.calls).toEqual([
    [
      "[egghead-subscriptions] alert=grant-recovery-retries-exhausted " +
        JSON.stringify({
          function: GRANT_RECOVERY_FUNCTION_ID,
          failureFunction: GRANT_RECOVERY_FUNCTION_ID,
          error: "FixedMessageError",
          message: "Membership writer configuration is unavailable",
          envelope: "valid",
        }),
    ],
    [
      "[egghead-subscriptions] alert=grant-recovery-retries-exhausted " +
        JSON.stringify({
          function: GRANT_RECOVERY_FUNCTION_ID,
          failureFunction: GRANT_RECOVERY_FUNCTION_ID,
          error: "Error",
          message: "Membership writer configuration is unavailable",
          envelope: "valid",
        }),
    ],
  ]);
});
