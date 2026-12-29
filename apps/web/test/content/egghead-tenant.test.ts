import { belongsToEgghead } from "@egghead/core/egghead-tenant";
import { expect, it } from "vitest";

// A plan with two products. Web skips a plan that isn't egghead's and retries a failed
// read, so it matters which of the two it hears.
const catalogue = { products: ["prod_a", "prod_b"], prices: [] };
const plan = {
  customer: "cus_synthetic",
  metadata: {},
  items: {
    data: catalogue.products.map((product) => ({ price: { id: `price_${product}`, product } })),
  },
};
const unreadable = new Error("read failed");
const ask = (answers: Record<string, () => Promise<unknown>>) =>
  belongsToEgghead(plan, async (_, id) => answers[id]?.() ?? { metadata: {} }, catalogue);
const fails = () => Promise.reject(unreadable);
const elsewhere = async () => {
  // Later than the failed read, so the order of the answers doesn't decide.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { metadata: { site: "other-site" } };
};

it.each([
  ["first", { prod_a: elsewhere, prod_b: fails }],
  ["second", { prod_a: fails, prod_b: elsewhere }],
])(
  "isn't egghead's when the %s product names another site and the other can't be read",
  async (_, answers) => {
    await expect(ask(answers)).resolves.toBe(false);
  },
);

it("passes on a failed read when no product names another site", async () => {
  await expect(ask({ prod_b: fails })).rejects.toBe(unreadable);
  await expect(ask({})).resolves.toBe(true);
});
