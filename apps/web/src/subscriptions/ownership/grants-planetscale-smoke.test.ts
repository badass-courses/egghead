import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
  planetScaleSmokeConfiguration,
  runPlanetScaleSmoke,
} from "../grants/mysql.planetscale-smoke";
import type { GrantConnection } from "../grants/mysql-store";

const approved = {
  GRANT_PS_SMOKE_APPROVED: "1",
  GRANT_PS_SMOKE_BRANCH: "grant-mirror-synthetic",
  GRANT_PS_SMOKE_DATABASE_URL: "mysql://dev_smoke:synthetic@aws.connect.psdb.cloud/egghead",
  GRANT_PS_SMOKE_USERNAME: "dev_smoke",
  GRANT_PS_SMOKE_DATABASE_NAME: "egghead",
};
describe("explicit PlanetScale smoke scope", () => {
  it("requires a named non-production dev branch, independent username/database pins and verified TLS", () => {
    const result = planetScaleSmokeConfiguration(approved);
    expect(result.branch).toBe("grant-mirror-synthetic");
    expect(result.options).toMatchObject({
      timezone: "Z",
      multipleStatements: false,
      ssl: { rejectUnauthorized: true },
    });
  });
  it.each(["main", "master", "prod", "production", "MAIN", "", " main", "main "])(
    "refuses production or ambiguous branch %s",
    (branch) => {
      expect(() =>
        planetScaleSmokeConfiguration({ ...approved, GRANT_PS_SMOKE_BRANCH: branch }),
      ).toThrow();
    },
  );
  it.each([
    { GRANT_PS_SMOKE_APPROVED: "true" },
    { GRANT_PS_SMOKE_USERNAME: "some_other_user" },
    { GRANT_PS_SMOKE_DATABASE_NAME: "another_database" },
    { GRANT_PS_SMOKE_DATABASE_URL: "mysql://dev_smoke:synthetic@localhost/egghead" },
    { GRANT_PS_SMOKE_DATABASE_URL: "mysql://dev_smoke:synthetic@mysql.example.invalid/egghead" },
    {
      GRANT_PS_SMOKE_DATABASE_URL:
        "mysql://dev_smoke:synthetic@aws.connect.psdb.cloud:3307/egghead",
    },
    {
      GRANT_PS_SMOKE_DATABASE_URL: "postgres://dev_smoke:synthetic@aws.connect.psdb.cloud/egghead",
    },
  ])("refuses missing attestation, mismatched identity and alternate endpoints (%s)", (change) => {
    expect(() => planetScaleSmokeConfiguration({ ...approved, ...change })).toThrow();
  });
  it("never falls back to app, auth, reader or production writer credentials", () => {
    expect(() =>
      planetScaleSmokeConfiguration({
        DATABASE_URL: approved.GRANT_PS_SMOKE_DATABASE_URL,
        AUTH_DATABASE_URL: approved.GRANT_PS_SMOKE_DATABASE_URL,
        GRANT_WRITER_DATABASE_URL: approved.GRANT_PS_SMOKE_DATABASE_URL,
      }),
    ).toThrow();
  });
  it("refuses any pre-existing data before its first insert and never cleans up unowned rows", async () => {
    const statements: string[] = [];
    const end = vi.fn(async () => {});
    const sql: GrantConnection = {
      execute: async (statement) => {
        statements.push(statement);
        return statement.startsWith("SELECT") ? [[{ n: 1 }], []] : [{ affectedRows: 0 }, []];
      },
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      end,
    };
    await expect(
      runPlanetScaleSmoke(
        approved,
        () => {},
        async () => sql,
      ),
    ).rejects.toThrow("pre-existing data");
    expect(
      statements.some((statement) =>
        /^(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|TRUNCATE)\b/.test(statement),
      ),
    ).toBe(false);
    expect(end).toHaveBeenCalledOnce();
  });
  it("cleans an intended own insert even when its acknowledgement is lost", async () => {
    const statements: string[] = [];
    let ownMapExists = false;
    const sql: GrantConnection = {
      execute: async (statement) => {
        statements.push(statement);
        if (statement.startsWith("INSERT INTO GrantSubscriptionMap")) {
          ownMapExists = true;
          throw new Error("Synthetic acknowledgement lost");
        }
        if (statement.startsWith("DELETE FROM GrantSubscriptionMap")) ownMapExists = false;
        if (statement.startsWith("SELECT 1")) return [[], []];
        if (statement.startsWith("SELECT COUNT")) return [[{ n: ownMapExists ? 1 : 0 }], []];
        return [{ affectedRows: 1 }, []];
      },
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      end: async () => {},
    };
    await expect(
      runPlanetScaleSmoke(
        approved,
        () => {},
        async () => sql,
      ),
    ).rejects.toThrow("Synthetic acknowledgement lost");
    expect(ownMapExists).toBe(false);
    expect(
      statements.some((statement) => statement.startsWith("DELETE FROM GrantSubscriptionMap")),
    ).toBe(true);
    expect(
      statements.some((statement) => statement.startsWith("DELETE FROM egghead_Entitlement")),
    ).toBe(false);
  });
  it("contains no schema DDL and cleanup is exact-key scoped rather than a prefix wildcard", async () => {
    const source = await readFile(
      new URL("../grants/mysql.planetscale-smoke.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\b(?:CREATE|DROP|ALTER|TRUNCATE)\s+(?:TABLE|DATABASE)\b/i);
    expect(source).not.toMatch(/DELETE[^\n]+LIKE/i);
    expect(source).toContain(
      "DELETE FROM egghead_Entitlement WHERE id = ? AND BINARY sourceType = ? AND BINARY sourceId = ?",
    );
    expect(source).toContain(
      "DELETE FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? AND BINARY sourceId = ?",
    );
  });
});
