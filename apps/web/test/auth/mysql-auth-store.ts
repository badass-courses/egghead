import { randomUUID } from "node:crypto";
import type { RowDataPacket } from "mysql2";

import type { AuthStore } from "./auth-store";

/**
 * The shipped adapter, `createAuthJsAdapter(getCourseBuilderAdapter())`, on a
 * disposable local MySQL. The app's own runtime guard refuses anything but a
 * loopback host with a `_test` or `_local` database, and so does this file.
 * `reset()` deletes every auth row, so never point it at a shared database.
 */
/**
 * Drizzle reads and writes these timestamps as UTC; a raw Date would go in as
 * local wall time.
 */
const utc = (date: Date) => date.toISOString().slice(0, 23).replace("T", " ");

export async function createMysqlAuthStore(url: string): Promise<AuthStore> {
  process.env["DATABASE_URL"] = url;
  process.env["EGGHEAD_RUNTIME"] = "local";

  const { assertDatabaseUrlForRuntime, getEggheadMysqlPool } =
    await import("../../src/db/local-docker");
  const safety = assertDatabaseUrlForRuntime(url);
  if (!safety.localDockerOnly || !safety.database.endsWith("_test")) {
    throw new Error(`Refusing a non-disposable auth test database: ${safety.database}`);
  }

  const { getCourseBuilderAdapter } = await import("../../src/db/adapter");
  const { createAuthJsAdapter } = await import("../../src/server/auth-js-adapter");
  const pool = getEggheadMysqlPool();

  async function count(sql: string) {
    const [rows] = await pool.query<RowDataPacket[]>(sql);
    return Number(rows[0]?.["count"] ?? 0);
  }

  // The erasure guard refuses every verification token without its key or
  // its table, so each magic link would fail with Verification. Say so once.
  if (!process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]) {
    throw new Error(
      "The MySQL auth store needs EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY (a synthetic value): without it every magic link is refused",
    );
  }
  const suppressionTable = await count(
    "SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'egghead_ErasureSuppression'",
  );
  if (suppressionTable === 0) {
    throw new Error(
      "The MySQL auth store needs egghead_ErasureSuppression: load apps/builder-egghead/test/fixtures/live-schema.sql (pnpm auth:linking:mysql-test does)",
    );
  }

  return {
    name: "mysql",
    adapter: createAuthJsAdapter(getCourseBuilderAdapter()),
    reset: async () => {
      // No foreign keys join these tables, so the deletes can run together.
      await Promise.all(
        ["egghead_Session", "egghead_Account", "egghead_VerificationToken", "egghead_User"].map(
          (table) => pool.query(`DELETE FROM \`${table}\``),
        ),
      );
    },
    seedUser: async (email) => {
      const id = randomUUID();
      await pool.query(
        "INSERT INTO egghead_User (id, email, emailVerified) VALUES (?, ?, CURRENT_TIMESTAMP(3))",
        [id, email],
      );
      return id;
    },
    seedToken: async (identifier, token, expires, createdAt = new Date()) => {
      await pool.query(
        "INSERT INTO egghead_VerificationToken (identifier, token, expires, createdAt) VALUES (?, ?, ?, ?)",
        [identifier, token, utc(expires), utc(createdAt)],
      );
    },
    tokenIdentifiers: async () => {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT identifier FROM egghead_VerificationToken",
      );
      return rows
        .map((row) => row["identifier"])
        .filter((identifier): identifier is string => typeof identifier === "string")
        .toSorted();
    },
    seedAccount: async (userId, provider, providerAccountId) => {
      await pool.query(
        "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES (?, 'oauth', ?, ?)",
        [userId, provider, providerAccountId],
      );
    },
    accountOwner: async (provider, providerAccountId) => {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT userId FROM egghead_Account WHERE provider = ? AND providerAccountId = ?",
        [provider, providerAccountId],
      );
      const userId = rows[0]?.["userId"];
      return typeof userId === "string" ? userId : null;
    },
    accountToken: async (provider, providerAccountId) => {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT access_token FROM egghead_Account WHERE provider = ? AND providerAccountId = ?",
        [provider, providerAccountId],
      );
      const token = rows[0]?.["access_token"];
      return typeof token === "string" ? token : null;
    },
    accountCount: () => count("SELECT COUNT(*) AS count FROM egghead_Account"),
    userCount: () => count("SELECT COUNT(*) AS count FROM egghead_User"),
    userEmail: async (userId) => {
      const [rows] = await pool.query<RowDataPacket[]>(
        "SELECT email FROM egghead_User WHERE id = ?",
        [userId],
      );
      const email = rows[0]?.["email"];
      return typeof email === "string" ? email : null;
    },
    close: () => pool.end(),
  };
}
