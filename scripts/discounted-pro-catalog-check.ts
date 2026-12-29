// Offline: pnpm exec tsx scripts/discounted-pro-catalog-check.ts < catalog.json
//   with {product, discounts, coupons} of synthetic offers and Stripe coupons.
// Test mode: ... --stripe-test   checks the coupon tables at DATABASE_URL.
//   Requires EGGHEAD_PRO_PRODUCT and STRIPE_TEST_KEY.
import { readFileSync } from "node:fs";
import { checkCatalog, testCouponReader } from "../packages/discounts/catalog-check";

async function checkDatabase() {
  const reader = testCouponReader(process.env["STRIPE_TEST_KEY"], fetch);
  process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] = "1";
  const { loadDiscounts } = await import("../apps/web/src/subscriptions/discount-catalog");
  const { closeEggheadDatabase } = await import("../apps/web/src/db/adapter");
  try {
    let ignored = 0;
    const discounts = await loadDiscounts(({ expires }) => {
      if (!expires || expires.getTime() > Date.now()) ignored += 1;
    });
    const product = process.env["EGGHEAD_PRO_PRODUCT"];
    return await checkCatalog({ product, discounts, ignored }, reader);
  } finally {
    await closeEggheadDatabase();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--stripe-test") return checkDatabase();
  if (args.length) throw new Error();
  return checkCatalog(JSON.parse(readFileSync(0, "utf8")));
}

const report = await main().catch(() => ({ ok: false, reason: "check-failed" }));
console.log(JSON.stringify(report));
if (!report.ok) process.exitCode = 1;
