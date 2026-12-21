import { afterEach, expect, it, vi } from "vitest";
const io = vi.hoisted(() => ({ create: vi.fn() }));
const sweep = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./client", () => ({ inngest: { createFunction: io.create } }));
vi.mock("../subscriptions/over-capacity-sweep", () => ({ sweepOverCapacity: sweep.run }));
import {
  alertOverCapacitySweepFailure,
  OVER_CAPACITY_SWEEP_CRON,
  OVER_CAPACITY_SWEEP_FUNCTION_ID,
} from "./over-capacity-sweep";
import { FixedMessageError } from "../subscriptions/alerts";

afterEach(() => {
  vi.restoreAllMocks();
});

const handlerSchema = (value: unknown) => {
  if (typeof value !== "function") throw new Error("no handler");
  return value;
};

it("registers the daily over-capacity sweep with one worker and retries (S5 runner §5)", async () => {
  vi.resetModules();
  io.create.mockClear();
  await import("./over-capacity-sweep");
  expect(OVER_CAPACITY_SWEEP_CRON).toBe("TZ=UTC 41 15 * * *");
  expect(io.create).toHaveBeenCalledWith(
    expect.objectContaining({
      id: OVER_CAPACITY_SWEEP_FUNCTION_ID,
      retries: 3,
      concurrency: { limit: 1 },
      onFailure: expect.any(Function),
    }),
    { cron: OVER_CAPACITY_SWEEP_CRON },
    expect.any(Function),
  );
});

it("runs the sweep in one step and returns counts, never ids", async () => {
  vi.resetModules();
  io.create.mockClear();
  await import("./over-capacity-sweep");
  const handler = handlerSchema(io.create.mock.calls[0]?.[2]);
  sweep.run.mockResolvedValue({
    scanned: 4,
    overCapacity: ["sub_a", "sub_b"],
    undecodable: 1,
    truncated: false,
  });
  const steps: string[] = [];
  const step = {
    run: async (name: string, work: () => Promise<unknown>) => {
      steps.push(name);
      return work();
    },
  };
  await expect(handler({ step })).resolves.toEqual({
    scanned: 4,
    overCapacity: 2,
    undecodable: 1,
    truncated: false,
  });
  expect(steps).toEqual(["sweep-over-capacity-teams"]);
});

it("alerts value-free once Inngest gives up", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  // An error whose name and message are both chosen by the thrower.
  const error = new Error("secret detail");
  error.name = "cus_secret_name";
  alertOverCapacitySweepFailure({ error });
  alertOverCapacitySweepFailure({ error: "not an error" });
  const line =
    '[egghead-subscriptions] alert=team-over-capacity-sweep-retries-exhausted {"function":"team-over-capacity-sweep"}';
  expect(log.mock.calls).toEqual([[line], [line]]);

  log.mockClear();
  alertOverCapacitySweepFailure({
    error: new FixedMessageError("Membership writer configuration is unavailable"),
  });
  alertOverCapacitySweepFailure({
    error: new Error("Membership writer configuration is unavailable"),
  });
  const fixedLine =
    '[egghead-subscriptions] alert=team-over-capacity-sweep-retries-exhausted {"function":"team-over-capacity-sweep","message":"Membership writer configuration is unavailable"}';
  expect(log.mock.calls).toEqual([[fixedLine], [fixedLine]]);
});
