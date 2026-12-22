// Rehearse discounted Pro checkout against real Stripe test mode:
//   pnpm discounts:dev [--country SK] [--sale] [--setup-only]
//   pnpm discounts:dev --buyer SAVE20   (sign-in link for a new test buyer; also ppp, full)
// Uses its own local database and ports, so a dev server in another checkout can keep running.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getPPPDiscountPercent } from "@coursebuilder/commerce/parity-coupon";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { discountCatalog } from "../packages/discounts/src/catalog";
import mysql from "mysql2/promise";
import { resolveAuthSecret } from "../apps/web/src/coursebuilder/auth-secret";
import {
  assertLocalDockerDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { PRO_BANDS, PRO_PRODUCT, proSeatCents } from "../apps/web/src/subscriptions/public-offer";

const { values: flags } = parseArgs({
  options: {
    buyer: { type: "string" },
    country: { type: "string", default: "SK" },
    sale: { type: "boolean", default: false },
    "setup-only": { type: "boolean", default: false },
  },
});
const country = flags.country.toUpperCase();
if (!/^[A-Z]{2}$/.test(country)) throw new Error("--country takes a two-letter code");

// Cookies ignore ports. A different host keeps test buyers out of a normal
// localhost:3008 session.
const origin = "http://127.0.0.1:3018";
const inngestPort = 8298;
const databaseUrl = "mysql://root:root@127.0.0.1:3307/egghead_discounts_test";
const { database } = assertLocalDockerDatabaseUrl(databaseUrl);

const pricing = "/pricing?checkout=individual";

// Web gets this value too, so its own .env.local cannot make links mismatch.
const authSecret = resolveAuthSecret(process.env["AUTH_SECRET"], "local");

// The app never logs sign-in links. Mint one for a throwaway buyer directly in
// this rehearsal's own database, using the Auth.js email token format.
async function signInLink(offerName: string) {
  const query = { FULL: "", PPP: "&ppp=1" }[offerName.toUpperCase()] ?? `&coupon=${offerName}`;
  const raw = randomBytes(32).toString("hex");
  const email = `buyer-${randomBytes(4).toString("hex")}@example.com`;
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(databaseUrl));
  try {
    await db.query(
      "INSERT INTO egghead_VerificationToken (identifier, token, expires) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 1 DAY)",
      [email, createHash("sha256").update(`${raw}${authSecret}`).digest("hex")],
    );
  } finally {
    await db.end();
  }
  const params = new URLSearchParams({ callbackUrl: origin + pricing + query, token: raw, email });
  return `${origin}/api/auth/callback/postmark?${params}`;
}
if (flags.buyer !== undefined) {
  console.log(await signInLink(flags.buyer));
  process.exit();
}

const token = process.env["STRIPE_SECRET_TOKEN"] ?? "";
if (!/^(?:sk|rk)_test_\S+$/.test(token))
  throw new Error("STRIPE_SECRET_TOKEN must be a Stripe test secret key");

const { stripe } = new StripePaymentAdapter({ stripeToken: token, stripeWebhookSecret: "unused" });
const stripeProductId = "egghead-local-discounts-pro";
const intervals = ["annual", "quarterly", "monthly"] as const;

const isMissing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "resource_missing";

async function findOrCreate<T>(find: () => Promise<T>, create: () => Promise<T>) {
  try {
    return await find();
  } catch (error) {
    if (isMissing(error)) return create();
    throw error;
  }
}

type Duration = { kind: "once" } | { kind: "forever" } | { kind: "repeating"; months: number };
type Coupon = {
  selection: string;
  coupon: string;
  amount: { percentOff: number } | { amountOffCents: number };
  duration: Duration;
  expiresAt: number | null;
};
function offer(
  selection: string,
  coupon: string,
  amount: Coupon["amount"],
  duration: Duration,
  expiresAt: number | null = null,
): Coupon {
  return { selection, coupon: `egghead-local-${coupon}`, amount, duration, expiresAt };
}
const once: Duration = { kind: "once" };
const forever: Duration = { kind: "forever" };
const coupons = [
  offer("coupon:SAVE20", "save20", { percentOff: 20 }, once),
  offer("coupon:TENOFF", "tenoff", { amountOffCents: 999 }, once),
  offer("coupon:REPEAT20", "repeat20", { percentOff: 20 }, { kind: "repeating", months: 4 }),
  offer("coupon:FOREVER20", "forever20", { percentOff: 20 }, forever),
  offer("coupon:EXPIRED", "save20", { percentOff: 20 }, once, 1_700_000_000),
  ...[40, 45, 50, 55, 60, 65, 70, 75].map((percentOff) =>
    offer("ppp", `ppp${percentOff}`, { percentOff }, forever),
  ),
  ...(flags.sale ? [offer("sale", "sale30", { percentOff: 30 }, once)] : []),
];

async function setupStripe() {
  const product = await findOrCreate(
    () => stripe.products.retrieve(stripeProductId),
    () =>
      stripe.products.create({
        id: stripeProductId,
        name: "Egghead Pro · local discount test",
        metadata: { site: "egghead.io" },
      }),
  );
  if (product.livemode || !product.active) throw new Error("Expected an active test product");
  const existing = await stripe.prices.list({ product: product.id, active: true, limit: 100 });
  const prices = await Promise.all(
    intervals.map(async (interval) => {
      const recurring = {
        interval: interval === "annual" ? "year" : "month",
        interval_count: interval === "quarterly" ? 3 : 1,
      } as const;
      const price =
        existing.data.find((candidate) => candidate.nickname === interval) ??
        (await stripe.prices.create({
          product: product.id,
          nickname: interval,
          currency: "usd",
          recurring,
          billing_scheme: "tiered",
          tiers_mode: "volume",
          tiers: PRO_BANDS.map((band) => ({
            up_to: band ?? "inf",
            unit_amount: proSeatCents(interval, band ?? 100),
          })),
        }));
      return { interval, recurring, id: price.id };
    }),
  );
  // Several rows can share one Stripe coupon.
  const unique = new Map(coupons.map((entry) => [entry.coupon, entry]));
  await Promise.all(
    [...unique.values()].map(({ coupon, amount, duration }) =>
      findOrCreate(
        () => stripe.coupons.retrieve(coupon),
        () =>
          stripe.coupons.create({
            id: coupon,
            name: coupon,
            applies_to: { products: [product.id] },
            duration: duration.kind,
            ...(duration.kind === "repeating" ? { duration_in_months: duration.months } : {}),
            ...("percentOff" in amount
              ? { percent_off: amount.percentOff }
              : { amount_off: amount.amountOffCents, currency: "usd" }),
          }),
      ),
    ),
  );
  return prices;
}

async function setupDatabase(prices: Awaited<ReturnType<typeof setupStripe>>) {
  const { database: _, ...server } = mysqlConnectionOptionsFromUrl(databaseUrl);
  const db = await mysql.createConnection(server);
  try {
    await db.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
    await db.query(`USE \`${database}\``);
    execFileSync(
      "pnpm",
      ["exec", "drizzle-kit", "push", "--config=test/subscription-drizzle.config.ts"],
      {
        cwd: new URL("../apps/web/", import.meta.url),
        env: { ...process.env, EGGHEAD_RUNTIME: "local", DATABASE_URL: databaseUrl },
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    await db.query(
      readFileSync(new URL("sql/erasure-suppression.sql", import.meta.url), "utf8").replace(
        "CREATE TABLE ",
        "CREATE TABLE IF NOT EXISTS ",
      ),
    );
    const upsert = (table: string, row: Record<string, string | number>) =>
      db.query(`INSERT INTO ${table} SET ? ON DUPLICATE KEY UPDATE ?`, [row, row]);
    const account = "local-discounts-stripe";
    const merchantProduct = "local-discounts-product";
    await upsert("egghead_MerchantAccount", {
      id: account,
      label: "stripe-local-discounts",
      identifier: "local-discounts-test-account",
      status: 1,
    });
    await upsert("egghead_Product", {
      id: PRO_PRODUCT,
      name: "Egghead Pro",
      type: "membership",
      status: 1,
      fields: JSON.stringify({ slug: PRO_PRODUCT, state: "published", stripeLivemode: false }),
    });
    await upsert("egghead_MerchantProduct", {
      id: merchantProduct,
      merchantAccountId: account,
      productId: PRO_PRODUCT,
      identifier: stripeProductId,
      status: 1,
    });
    await Promise.all(
      prices.map(async ({ interval, recurring, id }, position) => {
        const priceId = `${PRO_PRODUCT}-${interval}`;
        await upsert("egghead_Price", {
          id: priceId,
          productId: PRO_PRODUCT,
          status: 1,
          unitAmount: proSeatCents(interval, 1) / 100,
          fields: JSON.stringify({
            offer: { offered: true, position },
            stripe: {
              identifier: id,
              productIdentifier: stripeProductId,
              active: true,
              supported: false,
              currency: "usd",
              livemode: false,
              type: "recurring",
              lookupKey: null,
              unitAmountMinor: null,
              recurring: {
                interval: recurring.interval,
                intervalCount: recurring.interval_count,
              },
            },
          }),
        });
        await upsert("egghead_MerchantPrice", {
          id: `local-discounts-${interval}`,
          merchantAccountId: account,
          merchantProductId: merchantProduct,
          priceId,
          identifier: id,
          status: 1,
        });
      }),
    );
  } finally {
    await db.end();
  }
}

function start() {
  const stripeEnv = { ...process.env, STRIPE_API_KEY: token };
  const webhookSecret = execFileSync("stripe", ["listen", "--print-secret"], {
    env: stripeEnv,
    encoding: "utf8",
  }).trim();
  // The same events as dev:stripe, sent to the endpoint that delivers Pro.
  const events = /--events (\S+)/.exec(
    readFileSync(new URL("../apps/web/package.json", import.meta.url), "utf8"),
  )?.[1];
  if (!events) throw new Error("apps/web dev:stripe no longer lists its events");
  const catalog = discountCatalog.parse(
    coupons.flatMap((entry) => intervals.map((interval) => Object.assign({ interval }, entry))),
  );
  const web = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    NEXT_PUBLIC_APP_URL: origin,
    COURSEBUILDER_URL: origin,
    AUTH_SECRET: authSecret,
    AUTH_URL: origin,
    EGGHEAD_RUNTIME: "local",
    EGGHEAD_LOCAL_MEMBERSHIP: "true",
    EGGHEAD_LOCAL_COUNTRY: country,
    EGGHEAD_SUBSCRIPTION_PRODUCT_ID: PRO_PRODUCT,
    EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
    EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1",
    EGGHEAD_PRO_DISCOUNTS: JSON.stringify(catalog),
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "local-discounts-only",
    SEND_EMAILS: "false",
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    INNGEST_DEV: `http://localhost:${inngestPort}`,
    INNGEST_EVENT_KEY: "",
    INNGEST_SIGNING_KEY: "",
  };
  const { hostname, port } = new URL(origin);
  const services = [
    spawn(
      "pnpm",
      [
        "--filter",
        "@egghead/web",
        "exec",
        "next",
        "dev",
        "--turbo",
        "--hostname",
        hostname,
        "--port",
        port,
      ],
      {
        env: web,
        stdio: "inherit",
      },
    ),
    spawn(
      "pnpm",
      [
        "dlx",
        "inngest-cli@latest",
        "dev",
        "--no-discovery",
        "-u",
        `${origin}/api/inngest`,
        "--port",
        String(inngestPort),
        "--connect-gateway-port",
        String(inngestPort + 1),
        "--connect-gateway-grpc-port",
        "50062",
        "--connect-executor-grpc-port",
        "50063",
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    ),
    spawn(
      "stripe",
      ["listen", "--events", events, "--forward-to", `${origin}/api/stripe/subscriptions`],
      {
        env: stripeEnv,
        stdio: ["ignore", "inherit", "inherit"],
      },
    ),
  ];
  let stopping = false;
  const stop = () => {
    stopping = true;
    services.forEach((service) => service.kill("SIGTERM"));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  // A missing service would leave paid checkouts without access.
  const fail = (command: string, reason: unknown) => {
    if (stopping) return;
    console.error(`${command} stopped: ${String(reason)}`);
    process.exitCode = 1;
    stop();
  };
  for (const service of services) {
    const command = service.spawnargs.slice(0, 5).join(" ");
    service.once("error", (error) => fail(command, error));
    service.once("exit", (code, signal) => fail(command, code ?? signal));
  }

  const ppp = Math.round(getPPPDiscountPercent(country) * 100);
  console.log(
    [
      "",
      "New buyer:   pnpm discounts:dev --buyer SAVE20   (prints a sign-in link; also ppp, full)",
      `Full price:  ${origin}${pricing}${flags.sale ? "  (30% sale applies)" : ""}`,
      ...["SAVE20", "TENOFF", "REPEAT20", "FOREVER20", "EXPIRED"].map(
        (code) => `${(code + ":").padEnd(13)}${origin}${pricing}&coupon=${code}`,
      ),
      `${"PPP:".padEnd(13)}${origin}${pricing}&ppp=1  (${country}: ${ppp ? `${ppp}% off` : "no discount"})`,
      `Inngest:     http://localhost:${inngestPort}`,
      "Pay with 4242 4242 4242 4242. Each purchase needs a new account.",
      "",
    ].join("\n"),
  );
}

const account = await stripe.accounts.retrieve();
console.log(
  `Stripe test account: ${account.settings?.dashboard.display_name ?? ""} (${account.id})`,
);
await setupDatabase(await setupStripe());
if (!flags["setup-only"]) start();
