import type { Price } from "@coursebuilder/core/schemas/price-schema";
import {
  PRO_PRODUCT,
  proInterval,
  proSeatCents,
  type ProInterval,
} from "@egghead/core/membership-offer";

export {
  PRO_BANDS,
  PRO_PRODUCT,
  proInterval,
  proSeatCents,
  type ProInterval,
} from "@egghead/core/membership-offer";

/** Keep tiered prices unsupported in the generic per-unit adapter. The
 * membership checkout alone knows how to check and display all seven tiers.
 * A price id always names the same cadence, even for an old tab.
 */
export function proOffer(price: Price): ProInterval | null {
  const facts = price.fields.stripe;
  if (
    price.productId !== PRO_PRODUCT ||
    price.status !== 1 ||
    !facts?.active ||
    facts.supported ||
    facts.type !== "recurring" ||
    !facts.recurring ||
    facts.currency !== "usd" ||
    facts.unitAmountMinor !== null ||
    price.fields.offer?.offered !== true
  )
    return null;
  const cadence = proInterval(facts.recurring.interval, facts.recurring.intervalCount);
  if (
    !cadence ||
    price.id !== `${PRO_PRODUCT}-${cadence}` ||
    price.unitAmount * 100 !== proSeatCents(cadence, 1)
  )
    return null;
  return cadence;
}
