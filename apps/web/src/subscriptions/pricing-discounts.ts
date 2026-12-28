import { loadDiscounts } from "./discount-catalog";

export async function loadPricingDiscounts() {
  try {
    return await loadDiscounts();
  } catch {
    console.error("Pricing could not read the Pro coupon catalog");
    return null;
  }
}
