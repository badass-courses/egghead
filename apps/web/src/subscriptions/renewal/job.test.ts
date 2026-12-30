// The scheduled job hands each day's question on to the sender: every plan, or only ours.
import { afterEach, expect, it, vi } from "vitest";
import { yearlySubscriptionRenewal } from "../../inngest/subscription-renewal";

const attempt = vi.hoisted(() => vi.fn(async (..._input: unknown[]) => "sent"));
const candidate = {
  subscriptionId: "sub_synthetic",
  customerId: "cus_synthetic",
  created: 100,
  periodEnd: 200,
};
vi.mock("./runtime", () => ({
  renewalSendingEnabled: () => true,
  renewalDependencies: async () => ({
    deps: { journal: { unresolved: async () => [] } },
    close: async () => {},
  }),
}));
vi.mock("./handler", () => ({
  renewalCandidates: async () => [candidate],
  attemptRenewal: attempt,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("asks for our own plans only from the until day on", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("EGGHEAD_RENEWAL_FIRST_DAY", "2026-03-01");
  vi.stubEnv("EGGHEAD_RENEWAL_UNTIL_DAY", "2026-03-08");
  const job: unknown = Reflect.get(yearlySubscriptionRenewal, "fn");
  if (typeof job !== "function") throw new Error("Missing job");
  const step = { run: async (_name: string, work: () => unknown) => work() };
  await job({ event: { ts: Date.parse("2026-03-08T06:10:00Z") }, step });
  expect(attempt.mock.calls.map(([, found, day, own]) => [found, day, own])).toEqual([
    [candidate, "2026-03-08", true],
    [candidate, "2026-03-07", false],
    [candidate, "2026-03-06", false],
  ]);
});
