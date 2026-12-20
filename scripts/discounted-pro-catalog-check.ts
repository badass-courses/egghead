// pnpm exec tsx scripts/discounted-pro-catalog-check.ts [--stripe-test] < catalog.json
// Supply web and builder as {product: EGGHEAD_PRO_PRODUCT, discounts: <parsed
// EGGHEAD_PRO_DISCOUNTS array>}. Offline only, add a top-level coupons array
// of synthetic Stripe coupon objects. Test mode requires STRIPE_TEST_KEY.
import { readFileSync } from "node:fs";
import { checkCatalog, testCouponReader } from "../packages/discounts/catalog-check";

async function main() {
  const args = process.argv.slice(2);
  const online = args.length === 1 && args[0] === "--stripe-test";
  if (args.length && !online) throw new Error();
  const raw: unknown = JSON.parse(readFileSync(0, "utf8"));
  if (!online) return checkCatalog(raw);
  return checkCatalog(raw, testCouponReader(process.env["STRIPE_TEST_KEY"], fetch));
}

const report = await main().catch(() => ({ ok: false, reason: "invalid-arguments-key-or-json" }));
console.log(JSON.stringify(report));
if (!report.ok) process.exitCode = 1;
