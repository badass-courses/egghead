import { expect, it } from "vitest";
import type { RenewalRecipient } from "../renewal/recipient";
import { dryRunReceipts } from "./dry-run";

const NOW = 1_796_493_600;
const catalogue = { prices: ["price_pro", "price_monthly"], products: [] };
const price = (id = "price_pro", interval = "year", currency = "usd") => ({
  price: { id, currency, recurring: { interval } },
});
const plan = (id: string, change: Record<string, unknown> = {}) => ({
  id,
  created: 1_790_000_000,
  metadata: {},
  customer: { id: `cus_${id}`, email: "never-print@example.invalid", metadata: {} },
  items: { data: [price()] },
  ...change,
});
const person = (email: string): RenewalRecipient => ({
  userId: "owner",
  legacyUserId: "7",
  email,
  firstName: null,
});
const owner = person("owner@example.invalid");
const erased = person("erased@example.invalid");

function run(plans: unknown[], owners: Record<string, RenewalRecipient | null> = {}) {
  return dryRunReceipts(
    {
      running: async () => plans,
      recipient: async (id, customerId) => {
        expect(customerId).toBe(`cus_${id}`);
        if (id === "sub_down") throw new Error("never-print@example.invalid");
        return id in owners ? (owners[id] ?? null) : owner;
      },
      suppressed: async (recipient) => recipient === erased,
      catalogue,
    },
    NOW,
  );
}

it("counts who would get a receipt, by the side that bills the plan", async () => {
  const native = { id: "cus_sub_native", metadata: { egghead_owner_timeline: "cb@0" } };
  const other = { items: { data: [price("price_elsewhere")] } };
  expect(
    await run(
      [
        plan("sub_one"),
        plan("sub_two"),
        plan("sub_erased"),
        plan("sub_native", { customer: native }),
        plan("sub_other", other),
      ],
      { sub_erased: erased, sub_other: null },
    ),
  ).toEqual({
    counts: { rails: { "would-send": 2, erased: 1, "other-site": 1 }, cb: { "would-send": 1 } },
    problems: [],
  });
});

it.each([
  ["owner-missing", plan("sub_x"), null],
  ["not-recognised", plan("sub_x", { items: { data: [price("price_elsewhere")] } }), owner],
  [
    "other-currency",
    plan("sub_x", { items: { data: [price("price_pro", "year", "eur")] } }),
    owner,
  ],
  [
    "mixed-interval",
    plan("sub_x", { items: { data: [price(), price("price_monthly", "month")] } }),
    owner,
  ],
  ["owner-unavailable", plan("sub_down"), owner],
])("names a plan whose receipt wouldn't go out: %s", async (status, raw, found) => {
  const result = await run([raw], { sub_x: found });
  expect(result).toEqual({
    counts: { rails: { [status]: 1 } },
    problems: [{ subscriptionId: raw.id, billedBy: "rails", status }],
  });
  expect(JSON.stringify(result)).not.toContain("@");
});

it("never drops a plan it can't read", async () => {
  expect(await run([{ id: "sub_odd" }, null])).toEqual({
    counts: { unknown: { unreadable: 2 } },
    problems: [
      { subscriptionId: "sub_odd", billedBy: "unknown", status: "unreadable" },
      { subscriptionId: null, billedBy: "unknown", status: "unreadable" },
    ],
  });
});
