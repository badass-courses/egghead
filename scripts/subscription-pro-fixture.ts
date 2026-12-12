import {
  PRO_BANDS,
  PRO_PRODUCT,
  proSeatCents,
  type ProInterval,
} from "../apps/web/src/subscriptions/public-offer";
import type { Pool } from "mysql2/promise";
import { assertLocalDockerDatabaseUrl } from "../apps/web/src/db/local-docker";

export const proFixtureProduct = {
  id: "prod_synthetic_pro",
  metadata: { site: "egghead.io" },
  active: true,
  livemode: false,
};
export function proFixturePrice(cadence: ProInterval) {
  return {
    id: `price_synthetic_pro_${cadence}`,
    product: proFixtureProduct.id,
    livemode: false,
    currency: "usd",
    active: true,
    type: "recurring",
    billing_scheme: "tiered",
    tiers_mode: "volume",
    unit_amount: null,
    transform_quantity: null,
    recurring: {
      interval: cadence === "annual" ? "year" : "month",
      interval_count: cadence === "quarterly" ? 3 : 1,
      usage_type: "licensed",
    },
    tiers: PRO_BANDS.map((up_to) => ({
      up_to,
      unit_amount: proSeatCents(cadence, up_to ?? 100),
      flat_amount: null,
    })),
  };
}

/** The test harness creates the synthetic merchant account. The eight
 * membership rows mirror the production registration with test references.
 */
export async function installProFixture(pool: Pool) {
  const target = assertLocalDockerDatabaseUrl(process.env["SUBSCRIPTION_MYSQL_URL"] ?? "");
  if (!target.database.endsWith("_test") || process.env["EGGHEAD_RUNTIME"] !== "local")
    throw new Error("Expected disposable membership database");
  await pool.query(
    "INSERT IGNORE INTO egghead_Product (id,name,type,status,fields) VALUES (?, 'Egghead Pro','membership',1,?)",
    [PRO_PRODUCT, JSON.stringify({ slug: PRO_PRODUCT, state: "published", stripeLivemode: false })],
  );
  await pool.query(
    "INSERT IGNORE INTO egghead_MerchantProduct (id,merchantAccountId,productId,identifier,status) VALUES ('it-pro-mp','it-preview',?,?,1)",
    [PRO_PRODUCT, proFixtureProduct.id],
  );
  await Promise.all(
    (["annual", "quarterly", "monthly"] as const).map(async (cadence, position) => {
      const price = proFixturePrice(cadence);
      const id = `${PRO_PRODUCT}-${cadence}`;
      const fields = {
        offer: { offered: true, position },
        stripe: {
          identifier: price.id,
          productIdentifier: price.product,
          active: true,
          supported: false,
          currency: "usd",
          livemode: false,
          type: "recurring",
          lookupKey: null,
          unitAmountMinor: null,
          recurring: {
            interval: price.recurring.interval,
            intervalCount: price.recurring.interval_count,
          },
        },
      };
      await pool.query(
        "INSERT IGNORE INTO egghead_Price (id,productId,status,unitAmount,fields) VALUES (?,?,1,?,?)",
        [id, PRO_PRODUCT, proSeatCents(cadence, 1) / 100, JSON.stringify(fields)],
      );
      await pool.query(
        "INSERT IGNORE INTO egghead_MerchantPrice (id,merchantAccountId,merchantProductId,priceId,identifier,status) VALUES (?,'it-preview','it-pro-mp',?,?,1)",
        [`it-mp-${cadence}`, id, price.id],
      );
    }),
  );
}
