import { membershipDestination } from "@egghead/core/membership-offer";
import { sameMysqlTarget } from "../db/mysql-target";
import { loginOnlyRequested } from "../membership-host";
import type { PoolOptions } from "mysql2/promise";
import { PRO_PRODUCT } from "./public-offer";
import { FixedMessageError } from "./alerts";

// Project identity survives alias changes. Preview builds and the beta project
// cannot acquire production write access by setting EGGHEAD_RUNTIME alone.
export const WEB_PROJECT = "prj_T1t8OV2WYbs0KFfbaAPEYKl6OIDC";
type Environment = Record<string, string | undefined>;

export function productionWriterRequested(env: Environment = process.env) {
  return (
    env["EGGHEAD_RUNTIME"] === "production" && env["EGGHEAD_SUBSCRIPTION_WRITER_ENABLED"] === "1"
  );
}

function unavailable(): never {
  throw new FixedMessageError("Membership writer configuration is unavailable");
}

function target(raw: string | undefined) {
  const url = new URL(raw ?? "");
  if (
    url.protocol !== "mysql:" ||
    !url.username ||
    !url.password ||
    !url.hostname.endsWith(".connect.psdb.cloud") ||
    (url.port && url.port !== "3306") ||
    !/^\/[a-zA-Z0-9_-]+$/.test(url.pathname) ||
    url.hash
  )
    unavailable();
  return url;
}

/** The content reader never receives the membership password. Do not pass a
 * URL through to mysql2 where query parameters could override connection options.
 */
export function subscriptionWriterOptions(env: Environment = process.env) {
  try {
    if (
      !productionWriterRequested(env) ||
      env["VERCEL_ENV"] !== "production" ||
      env["VERCEL_PROJECT_ID"] !== WEB_PROJECT ||
      (env["VERCEL_PROJECT_NAME"] && env["VERCEL_PROJECT_NAME"] !== "egghead-web") ||
      env["VERCEL_PROJECT_PRODUCTION_URL"] === "beta.egghead.io" ||
      env["EGGHEAD_DB_READ_ONLY"] ||
      env["EGGHEAD_LOCAL_MEMBERSHIP"] === "true" ||
      !env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]?.trim() ||
      !membershipDestination(env["NEXT_PUBLIC_APP_URL"]) ||
      !/^rk_live_\S+$/.test(env["SUBSCRIPTION_STRIPE_READ_KEY"] ?? "") ||
      !/^whsec_\S+$/.test(env["SUBSCRIPTION_STRIPE_WEBHOOK_SECRET"] ?? "") ||
      !env["INNGEST_EVENT_KEY"]?.trim() ||
      !env["INNGEST_SIGNING_KEY"]?.trim() ||
      env["INNGEST_DEV"] ||
      env["INNGEST_BASE_URL"] ||
      env["INNGEST_EVENT_API_BASE_URL"]
    )
      unavailable();
    const product = env["EGGHEAD_PRO_PRODUCT"] ?? "";
    const prices = ["MONTHLY", "QUARTERLY", "ANNUAL"].map(
      (term) => env["EGGHEAD_PRO_" + term + "_PRICE"] ?? "",
    );
    if (
      !/^prod_[A-Za-z0-9]+$/.test(product) ||
      new Set(prices).size !== 3 ||
      prices.some((price) => !/^price_[A-Za-z0-9]+$/.test(price))
    )
      unavailable();
    const reader = target(env["DATABASE_URL"]);
    const writer = target(env["SUBSCRIPTION_WRITER_DATABASE_URL"]);
    const user = decodeURIComponent(writer.username);
    if (
      !sameMysqlTarget(writer, reader) ||
      user !== env["SUBSCRIPTION_WRITER_USERNAME"] ||
      [...writer.searchParams].some(([key, value]) => key !== "sslaccept" || value !== "strict")
    )
      unavailable();
    for (const name of [
      "DATABASE_URL",
      "AUTH_DATABASE_URL",
      "GRANT_WRITER_DATABASE_URL",
      "MARKETING_LIST_DATABASE_URL",
      "RENEWAL_DATABASE_URL",
    ]) {
      const other = env[name];
      // One that can't be read is nobody's login. A typo in it must not stop sales.
      if (URL.canParse(other ?? "") && decodeURIComponent(new URL(other ?? "").username) === user)
        unavailable();
    }
    return {
      host: writer.hostname,
      port: 3306,
      user,
      password: decodeURIComponent(writer.password),
      database: "@primary",
      timezone: "Z",
      connectionLimit: 4,
      connectTimeout: 5_000,
      multipleStatements: false,
      ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
    } satisfies PoolOptions;
  } catch {
    // Even URL parser errors can contain the supplied credential.
    return unavailable();
  }
}

/** The ability to finish an existing purchase is independent of sign-in and sales. */
export function productionSalesConfigured(env: Environment) {
  try {
    subscriptionWriterOptions(env);
    const auth = target(env["AUTH_DATABASE_URL"]);
    const reader = target(env["DATABASE_URL"]);
    // Use the same existing-user policy as Auth.js, including on the apex.
    return Boolean(
      /^[a-f0-9]{64}$/.test(env["SUBSCRIPTION_BUILDER_HMAC_KEY"] ?? "") &&
      loginOnlyRequested(env) &&
      env["EGGHEAD_FREE_MODE"] !== "1" &&
      sameMysqlTarget(auth, reader) &&
      decodeURIComponent(auth.username) !== decodeURIComponent(reader.username) &&
      env["AUTH_SECRET"]?.trim() &&
      env["SEND_EMAILS"] === "true" &&
      env["POSTMARK_API_KEY"]?.trim() &&
      env["POSTMARK_FROM_EMAIL"]?.trim() &&
      /^bpc_\w+$/.test(env["SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION"] ?? "") &&
      env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"] === PRO_PRODUCT,
    );
  } catch {
    return false;
  }
}
