import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";

/** A new, suite-owned database inside the CI job's disposable MySQL service.
 * Refuse an existing database instead of touching anyone else's fixtures.
 */
export async function prepareErasureWiringDatabase(rawUrl: string, hmac: string) {
  const url = new URL(rawUrl);
  if (
    url.protocol !== "mysql:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    !/^\/erasure_wiring(_[a-z0-9]+)?_test$/.test(url.pathname)
  )
    throw new Error("Wiring proof requires a new loopback erasure_wiring_test database");
  const serverUrl = new URL(url);
  serverUrl.pathname = "/";
  const connection = await mysql.createConnection(serverUrl.toString());
  try {
    await connection.query(`CREATE DATABASE ${url.pathname.slice(1)}`);
  } finally {
    await connection.end();
  }
  execFileSync("pnpm", ["exec", "drizzle-kit", "push"], {
    cwd: new URL("../../", import.meta.url),
    stdio: "pipe",
    timeout: 120_000,
  });
  const db = await mysql.createConnection(rawUrl);
  try {
    await db.query(
      readFileSync(
        new URL("../../../../scripts/sql/erasure-suppression.sql", import.meta.url),
        "utf8",
      ),
    );
    // The progress import and the lift tests read the lift columns and the audit table.
    const lift = readFileSync(
      new URL("../../../../scripts/sql/returned-payer-lift.sql", import.meta.url),
      "utf8",
    );
    const auditTable = lift.indexOf("CREATE TABLE");
    await db.query(lift.slice(0, auditTable));
    await db.query(lift.slice(auditTable));
    await db.query(
      "INSERT INTO egghead_ErasureSuppression (hmac, source, selfSignInRequestedAt) VALUES (?, 'wiring_fixture', CURRENT_TIMESTAMP(3))",
      [hmac],
    );
    await Promise.all(
      [
        ["synthetic-user", "ordinary-wiring@example.test", {}],
        ["synthetic-erased", "erased-wiring@example.test", { legacyRailsUserId: "1" }],
        ["synthetic-owner", "owner-wiring@example.test", {}],
      ].map(([id, email, fields]) =>
        db.query(
          "INSERT INTO egghead_User (id, email, emailVerified, fields) VALUES (?, ?, CURRENT_TIMESTAMP(3), ?)",
          [id, email, JSON.stringify(fields)],
        ),
      ),
    );
    await db.query(
      "INSERT INTO egghead_Session (sessionToken, userId, expires) VALUES ('synthetic-owner-session', 'synthetic-owner', ?)",
      [new Date(Date.now() + 30 * 86_400_000)],
    );
    await db.query(
      "INSERT INTO egghead_Organization (id, name) VALUES ('synthetic-team', 'Synthetic team')",
    );
    await db.query(
      "INSERT INTO egghead_MerchantCustomer (id, userId, merchantAccountId, identifier) VALUES ('synthetic-customer', 'synthetic-owner', 'synthetic-account', 'cus_synthetic_wiring')",
    );
    await db.query(
      "INSERT INTO egghead_MerchantSubscription (id, merchantAccountId, identifier, merchantCustomerId, merchantProductId) VALUES ('synthetic-merchant-sub', 'synthetic-account', 'sub_synthetic_wiring', 'synthetic-customer', 'synthetic-merchant-product')",
    );
    const state = {
      ownerId: "synthetic-owner",
      kind: "team",
      seats: 3,
      status: "active",
      currentPeriodEnd: Math.floor(Date.now() / 1000) + 30 * 86_400,
      assignments: [],
      revision: null,
      reduction: null,
    };
    await db.query(
      "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES ('synthetic-subscription', 'synthetic-team', 'synthetic-product', 'synthetic-merchant-sub', 'active', ?)",
      [
        JSON.stringify({
          ownerId: state.ownerId,
          seats: state.seats,
          membershipKind: state.kind,
          membershipState: state,
        }),
      ],
    );
  } finally {
    await db.end();
  }
}
