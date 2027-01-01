import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { marketingDeliver, marketingRecover } from "../../src/inngest/marketing-delivery";
import { requestDelivery } from "../../src/marketing/delivery-request";

const api = vi.hoisted(() => ({
  deliver: vi.fn(),
  scan: vi.fn(),
  db: vi.fn(),
  send: vi.fn(),
  alarm: vi.fn(),
  sleep: vi.fn(),
  publish: vi.fn(),
}));
vi.mock("../../src/marketing/list-database", () => ({ getMarketingListDatabase: api.db }));
vi.mock("../../src/marketing/delivery", () => ({ deliverRefusal: api.deliver }));
vi.mock("../../src/marketing/delivery-recovery", () => ({ recoveryPage: api.scan }));
vi.mock("../../src/inngest/client", () => ({
  inngest: {
    send: api.send,
    createFunction: (_opts: unknown, _trigger: unknown, handler: unknown) => handler,
  },
}));

const refusalId = "a04196b4-3d3b-4bed-ad2e-b22d6d91cfe5";
const request = { refusalId, lookup: "opaque" };
const step = {
  run: (_name: string, work: () => unknown) => work(),
  sleep: api.sleep,
  sendEvent: api.publish,
};
async function run(worker: unknown, ts = 0) {
  if (typeof worker !== "function") throw new Error("Missing worker");
  return worker({ step, event: { data: request, ts } });
}
beforeEach(() => {
  vi.stubEnv("EGGHEAD_MARKETING_DELIVERY", "true");
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("EGGHEAD_MARKETING_OPT_OUT", "true");
  vi.spyOn(console, "error").mockImplementation(api.alarm);
  api.db.mockReturnValue({});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it.each(["missing-contact", "missing-profile", "unconfirmed"])(
  "checks at one, five and thirty minutes before one %s alarm",
  async (reason) => {
    api.deliver.mockResolvedValue(reason);
    expect(await run(marketingDeliver)).toBe(reason);
    expect(api.deliver).toHaveBeenCalledTimes(4);
    expect(api.sleep.mock.calls.map((c) => c[1])).toEqual(["1m", "4m", "25m"]);
    expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
      "marketing_delivery count=1 alert=marketing-delivery-" + reason + " row=" + refusalId,
    );
  },
);
it.each(["ended", "delivered"])("ends retries when a fresh check says %s", async (status) => {
  api.deliver.mockResolvedValueOnce("unconfirmed").mockResolvedValue(status);
  expect(await run(marketingDeliver)).toBe(status);
  expect(api.sleep).toHaveBeenCalledOnce();
  expect(api.alarm).not.toHaveBeenCalled();
});
it("discards the old lookup if erasure detached the address", async () => {
  api.deliver.mockResolvedValueOnce("changed").mockResolvedValue("ended");
  expect(await run(marketingDeliver)).toBe("ended");
  expect(api.deliver).toHaveBeenLastCalledWith({}, { refusalId }, false);
});
it("a disabled writer never resumes from a sleeping job", async () => {
  api.deliver.mockResolvedValue("unconfirmed");
  api.sleep.mockImplementation(() => vi.stubEnv("EGGHEAD_MARKETING_DELIVERY", undefined));
  expect(await run(marketingDeliver)).toBe("inactive");
  expect(api.deliver).toHaveBeenCalledOnce();
  expect(await run(marketingRecover)).toBe(0);
  await requestDelivery(refusalId);
  expect(api.send).not.toHaveBeenCalled();
  expect(api.scan).not.toHaveBeenCalled();
});
it("a lost handoff keeps provider details out of the alarm", async () => {
  api.send.mockRejectedValue(new Error("private"));
  await requestDelivery(refusalId);
  expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
    "marketing_delivery count=1 alert=marketing-delivery-dispatch row=" + refusalId,
  );
});
it.each([0, 5, 55])("walks batches by row only at minute %i", async (minute) => {
  const completed = vi.spyOn(console, "info").mockImplementation(() => {});
  const now = Date.UTC(2026, 0, 1, 0, minute);
  const next = { time: now - 1000, id: refusalId };
  api.scan
    .mockResolvedValueOnce({ ids: [refusalId], next })
    .mockResolvedValueOnce({ ids: [], next: null });
  expect(await run(marketingRecover, now)).toBe(1);
  if (!minute)
    expect(completed).toHaveBeenCalledExactlyOnceWith("marketing_recovery completed=1 count=1");
  else expect(completed).not.toHaveBeenCalled();
  expect(api.scan).toHaveBeenLastCalledWith({}, now, minute === 0, next);
  expect(api.publish).toHaveBeenCalledExactlyOnceWith(expect.any(String), [
    { name: "egghead/marketing.deliver", data: { refusalId } },
  ]);
});
