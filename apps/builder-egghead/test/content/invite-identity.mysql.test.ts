import { readFileSync } from "node:fs";
import mysql, { type Connection } from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inviteDerivedId } from "@/lib/invites/invite-rails-identity";

// Opt in with INVITE_MYSQL_TEST_URL or the development DATABASE_URL for a local *_test schema.
function localTestDatabase(value?: string) {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "mysql:" &&
    ["localhost", "127.0.0.1"].includes(url.hostname) &&
    /^\/\w+_test$/.test(url.pathname) &&
    !url.search &&
    !url.hash
    ? url.href
    : undefined;
}

const explicitUrl = process.env["INVITE_MYSQL_TEST_URL"];
const mysqlUrl = localTestDatabase(explicitUrl ?? process.env["DATABASE_URL"]);
if (explicitUrl && !mysqlUrl)
  throw new Error("INVITE_MYSQL_TEST_URL must point to a local *_test database");

const submission = {
  inviteId: "target",
  email: "bound@example.test",
  firstName: "New",
  lastName: "Instructor",
  profileImageUrl: "https://res.cloudinary.com/new.png",
};
const suppressed = vi.fn(async (_email: string) => false);
let connection: Connection;
let identity: typeof import("@/lib/invites/invite-identity");

vi.mock("server-only", () => ({}));
vi.mock("@/coursebuilder/erasure-suppression", () => ({ isSuppressedRecipient: suppressed }));
// Keep PlanetScale Drizzle's generated queries, mapping and rowsAffected contract.
// Only the transport changes. Every statement runs on the same MySQL connection.
vi.mock("@planetscale/database", () => ({
  Client: class {
    async transaction<T>(work: (client: this) => Promise<T>) {
      await connection.beginTransaction();
      try {
        const result = await work(this);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    }

    async execute(sql: string, params: unknown[], options: { as: string }) {
      const [result] = await connection.query({
        sql,
        values: params,
        rowsAsArray: options.as === "array",
      });
      return Array.isArray(result)
        ? { rows: result }
        : { rowsAffected: result.affectedRows, insertId: String(result.insertId) };
    }
  },
}));
vi.mock("@/db", async () => {
  const { Client } = await import("@planetscale/database");
  const { drizzle } = await import("drizzle-orm/planetscale-serverless");
  return { db: drizzle(new Client({})) };
});

describe.skipIf(!mysqlUrl)("CourseBuilder instructor invites on MySQL", () => {
  beforeEach(async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
    identity = await import("@/lib/invites/invite-identity");
    connection = await mysql.createConnection({ uri: mysqlUrl, dateStrings: true });
    await connection.query("SET time_zone = '+00:00'");
    const ddl = readFileSync(new URL("../fixtures/live-schema.sql", import.meta.url), "utf8").split(
      ";",
    );
    for (const table of [
      "User",
      "Invite",
      "Role",
      "UserRole",
      "Profile",
      "OrganizationMembership",
    ]) {
      const statement = ddl.find((part) =>
        part.trimStart().startsWith("CREATE TABLE `egghead_" + table + "` ("),
      );
      if (!statement) throw new Error("Missing schema for " + table);
      await connection.query(statement.replace("CREATE TABLE", "CREATE TEMPORARY TABLE"));
    }
    // Include near misses on both sides of each compound predicate.
    const org = identity.EGGHEAD_ORGANIZATION_ID;
    await connection.query(
      `INSERT INTO egghead_User (id, email, emailVerified, name, image) VALUES
      ('another', 'other@example.test', NOW(), 'Other', 'untouched'),
      ('bound', ?, NOW(), 'Original', 'old')`,
      [submission.email],
    );
    await connection.query(
      `INSERT INTO egghead_Invite
      (id, inviteState, inviteEmail, acceptedEmail, userId, invitedById, confirmedAt) VALUES
      ('another', 'VERIFIED', ?, ?, 'bound', 'admin', NOW()),
      ('target', 'VERIFIED', ?, ?, 'bound', 'admin', NOW())`,
      [submission.email, submission.email, submission.email, submission.email],
    );
    await connection.query(
      `INSERT INTO egghead_Role (id, name, organizationId) VALUES
      ('scoped', 'contributor', ?), ('different', 'reader', NULL), ('global', 'contributor', NULL)`,
      [org],
    );
    await connection.query(
      `INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById) VALUES
      ('different-org', 'elsewhere', 'bound', 'admin'), ('different-member', ?, 'another', 'admin')`,
      [org],
    );
    await connection.query(`INSERT INTO egghead_Profile (id, userId, type) VALUES
      ('another', 'another', 'instructor'), ('reader', 'bound', 'reader')`);
    await connection.query(`INSERT INTO egghead_UserRole (userId, roleId) VALUES
      ('bound', 'different'), ('another', 'global')`);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await connection?.end();
  });

  it("updates only the bound user and invite and recovers that user on replay", async () => {
    await expect(identity.completeInvite(submission)).resolves.toBe("bound");
    await expect(identity.completeInvite({ ...submission, firstName: "Replay" })).resolves.toBe(
      "bound",
    );
    const [users] = await connection.query("SELECT id, name, image FROM egghead_User ORDER BY id");
    expect(users).toEqual([
      { id: "another", name: "Other", image: "untouched" },
      { id: "bound", name: "New Instructor", image: submission.profileImageUrl },
    ]);
    const [invites] = await connection.query(
      "SELECT id, inviteState, completedAt IS NOT NULL AS completed FROM egghead_Invite ORDER BY id",
    );
    expect(invites).toEqual([
      { id: "another", inviteState: "VERIFIED", completed: 0 },
      { id: "target", inviteState: "COMPLETED", completed: 1 },
    ]);
    const [grants] = await connection.query(
      `SELECT m.organizationId, m.role, p.type, r.roleId, r.active
      FROM egghead_OrganizationMembership m JOIN egghead_Profile p USING (userId)
      JOIN egghead_UserRole r USING (userId)
      WHERE m.userId = 'bound' AND m.organizationId = ? AND p.type = 'instructor' AND r.roleId = 'global'`,
      [identity.EGGHEAD_ORGANIZATION_ID],
    );
    expect(grants).toEqual([
      {
        organizationId: identity.EGGHEAD_ORGANIZATION_ID,
        role: "instructor",
        type: "instructor",
        roleId: "global",
        active: 1,
      },
    ]);
  });

  it.each([
    [
      "existing member",
      "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById) VALUES ('occupied', ?, 'bound', 'admin')",
      () => [identity.EGGHEAD_ORGANIZATION_ID],
    ],
    [
      "existing instructor",
      "INSERT INTO egghead_Profile (id, userId, type) VALUES ('occupied', 'bound', 'instructor')",
      () => [],
    ],
    [
      "revoked grant",
      "INSERT INTO egghead_UserRole (userId, roleId, active) VALUES ('bound', 'global', 0)",
      () => [],
    ],
    [
      "membership ID collision",
      "UPDATE egghead_OrganizationMembership SET id = ? WHERE userId = 'another'",
      () => [inviteDerivedId(submission.inviteId, "organization-membership")],
    ],
    [
      "profile ID collision",
      "UPDATE egghead_Profile SET id = ? WHERE userId = 'another'",
      () => [inviteDerivedId(submission.inviteId, "instructor-profile")],
    ],
  ] as const)(
    "holds a matching conflict (%s) without completing the invite",
    async (_label, sql, params) => {
      await connection.query(sql, params());
      await expect(identity.completeInvite(submission)).rejects.toThrow("requires review");
      const [completed] = await connection.query(
        "SELECT id FROM egghead_Invite WHERE completedAt IS NOT NULL",
      );
      expect(completed).toEqual([]);
    },
  );

  it("rolls back all writes when the link expires during the transaction", async () => {
    // Advance only the application clock after the locked read, before the conditional update.
    suppressed.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 8 * 86_400_000);
      return false;
    });
    await expect(identity.completeInvite(submission)).rejects.toThrow("requires review");
    const [users] = await connection.query("SELECT name FROM egghead_User WHERE id = 'bound'");
    expect(users).toEqual([{ name: "Original" }]);
    for (const table of ["OrganizationMembership", "Profile", "UserRole"]) {
      const [counts] = await connection.query("SELECT COUNT(*) AS n FROM egghead_" + table);
      expect(counts).toEqual([{ n: 2 }]);
    }
  });
});
