import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_QUERY_FINGERPRINTS } from "./auth-query-fingerprints";
import { compileAuthQueryShapes } from "../../test/auth/auth-query-shapes";

const driver = vi.hoisted(() => {
  const query = vi.fn(async (_sql: unknown, _params?: unknown[]): Promise<[unknown[][]]> => [[]]);
  const execute = vi.fn(async () => [[]]);
  const connection = { query, execute };
  const pool = { ...connection, getConnection: async () => connection };
  return { query, execute, pool, createPool: vi.fn<(options: unknown) => typeof pool>(() => pool) };
});
vi.mock("mysql2/promise", () => ({ default: { createPool: driver.createPool } }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("EGGHEAD_BETA_DB_APPROVED", "true");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
  vi.stubEnv("DATABASE_URL", "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead");
  vi.stubEnv("AUTH_DATABASE_URL", "mysql://auth:synthetic@aws.connect.psdb.cloud/egghead");
});
afterEach(() => vi.unstubAllEnvs());

describe("separate auth database capability", () => {
  it("uses the auth writer without opening the ordinary content connection", async () => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const { getEggheadMysqlPool } = await import("./local-docker");
    const auth = getAuthMysqlPool();
    await auth.execute(AUTH_QUERY_FINGERPRINTS.createSession, [
      "synthetic",
      "synthetic",
      new Date("2030-01-01"),
    ]);
    expect(driver.createPool.mock.calls[0]?.[0]).toMatchObject({
      user: "auth",
      multipleStatements: false,
    });
    const reader = getEggheadMysqlPool();
    expect(() => reader.execute(AUTH_QUERY_FINGERPRINTS.createSession, ["synthetic"])).toThrow(
      /non-read/,
    );
    expect(driver.createPool.mock.calls[1]?.[0]).toMatchObject({ user: "reader" });
    expect(driver.execute).toHaveBeenCalledOnce();
  });

  it("never falls back to the main database credential", async () => {
    vi.stubEnv("AUTH_DATABASE_URL", undefined);
    const { getAuthMysqlPool } = await import("./auth-database");
    expect(getAuthMysqlPool).toThrow("Beta auth requires AUTH_DATABASE_URL");
    expect(driver.createPool).not.toHaveBeenCalled();
  });

  it.each(["0", "true", undefined])("cannot allocate the writer with flag %s", async (flag) => {
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", flag);
    const { getAuthMysqlPool } = await import("./auth-database");
    expect(getAuthMysqlPool).toThrow("Beta auth writer is disabled");
    expect(driver.createPool).not.toHaveBeenCalled();
  });

  it("rejects a missing HMAC key before allocating the writer", async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    const { getAuthMysqlPool } = await import("./auth-database");
    expect(getAuthMysqlPool).toThrow("Beta auth requires the erasure suppression key");
    expect(driver.createPool).not.toHaveBeenCalled();
  });

  it("revokes an already allocated writer when the flag is disabled", async () => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const auth = getAuthMysqlPool();
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", undefined);
    expect(() => auth.execute(AUTH_QUERY_FINGERPRINTS.createSession, ["synthetic"])).toThrow(
      "Beta auth writer is disabled",
    );
    expect(driver.execute).not.toHaveBeenCalled();
  });

  it("rechecks the HMAC key on an already allocated writer", async () => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const auth = getAuthMysqlPool();
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    expect(() => auth.execute(AUTH_QUERY_FINGERPRINTS.createSession, ["synthetic"])).toThrow(
      "Beta auth requires the erasure suppression key",
    );
    expect(driver.execute).not.toHaveBeenCalled();
  });

  it.each(["mysql://auth:synthetic@localhost/unsafe", "not a database URL"])(
    "refuses an unapproved auth target without echoing its URL",
    async (url) => {
      vi.stubEnv("AUTH_DATABASE_URL", url);
      const { getAuthMysqlPool } = await import("./auth-database");
      expect(getAuthMysqlPool).toThrow("Beta auth database is not approved for this runtime");
      expect(driver.createPool).not.toHaveBeenCalled();
    },
  );
});

describe("auth SQL boundary", () => {
  it("pins every independently compiled published-adapter shape to the shared runtime list", async () => {
    const { assertAuthStatement } = await import("./auth-database");
    const compiled = compileAuthQueryShapes();
    expect(compiled).toEqual(AUTH_QUERY_FINGERPRINTS);
    for (const sql of Object.values(compiled)) expect(() => assertAuthStatement(sql)).not.toThrow();
    expect(driver.execute).not.toHaveBeenCalled();
    expect(driver.query).not.toHaveBeenCalled();
  });

  it("executes the published adapter's real queries through the guarded fake driver", async () => {
    const { drizzle } = await import("drizzle-orm/mysql2");
    const { mySqlDrizzleAdapter } = await import("@coursebuilder/adapter-drizzle/mysql");
    const { mysqlTable } = await import("./mysql-table");
    const { getAuthMysqlPool } = await import("./auth-database");
    const { createAuthJsAdapter } = await import("../server/auth-js-adapter");
    const adapter = mySqlDrizzleAdapter(
      drizzle(getAuthMysqlPool(), { mode: "default" }),
      mysqlTable,
    );
    const id = "synthetic";
    const at = new Date("2030-01-01");
    await adapter.getUser?.(id);
    await adapter.getUserByEmail?.(id);
    await adapter.getUserByAccount?.({ provider: "github", providerAccountId: id });
    await adapter.updateUser?.({ id, emailVerified: at });
    await createAuthJsAdapter(adapter, { fixedAccountInsert: true }).linkAccount?.({
      userId: id,
      type: "oauth",
      provider: "github",
      providerAccountId: id,
    });
    await adapter.createSession?.({ sessionToken: id, userId: id, expires: at });
    await adapter.getSessionAndUser?.(id);
    await adapter.updateSession?.({ sessionToken: id, expires: at });
    await adapter.deleteSession?.(id);
    await adapter.createVerificationToken?.({ identifier: id, token: id, expires: at });
    await adapter.useVerificationToken?.({ identifier: id, token: id });
    // Cover the published adapter's old-token DELETE branch as well as the
    // empty result above. Raw positional rows match its mysql2 query mode.
    driver.query.mockResolvedValueOnce([[[id, id, "2030-01-01 00:00:00", "2020-01-01 00:00:00"]]]);
    await adapter.useVerificationToken?.({ identifier: id, token: id });
    expect(driver.query.mock.calls.length).toBeGreaterThan(10);
  });

  it("refuses moving a user's primary key through the verification shape", async () => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const auth = getAuthMysqlPool();
    expect(() =>
      auth.query(AUTH_QUERY_FINGERPRINTS.verifyUser, ["other", new Date(), "original"]),
    ).toThrow();
    expect(driver.query).not.toHaveBeenCalled();
    await auth.query(AUTH_QUERY_FINGERPRINTS.verifyUser, ["original", new Date(), "original"]);
    expect(driver.query).toHaveBeenCalledOnce();
  });

  it.each([
    [{ id: "synthetic" }],
    [["synthetic"]],
    [undefined],
    [new Uint8Array([1])],
    [() => "synthetic"],
  ])("refuses structural bind expansion: %s", async (values) => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const auth = getAuthMysqlPool();
    expect(() => auth.query(AUTH_QUERY_FINGERPRINTS.userById, [values])).toThrow();
    expect(() => auth.query({ sql: AUTH_QUERY_FINGERPRINTS.userById, values: [values] })).toThrow();
    expect(driver.query).not.toHaveBeenCalled();
  });

  it("checks bind arity and rejects ambiguous values sources", async () => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const auth = getAuthMysqlPool();
    expect(() => auth.query(AUTH_QUERY_FINGERPRINTS.userById, [])).toThrow();
    expect(() =>
      auth.query({ sql: AUTH_QUERY_FINGERPRINTS.userById, values: ["synthetic"] }, ["other"]),
    ).toThrow();
    expect(driver.query).not.toHaveBeenCalled();
  });

  it.each(Object.entries(AUTH_QUERY_FINGERPRINTS))(
    "permits only the reviewed prepared shape %s",
    async (_name, sql) => {
      const { assertAuthStatement } = await import("./auth-database");
      expect(() => assertAuthStatement(sql)).not.toThrow();
      expect(() => assertAuthStatement(sql.replaceAll(" ", "\n  "))).not.toThrow();
      expect(() => assertAuthStatement(sql + " limit ?")).toThrow();
      expect(() => assertAuthStatement(sql.replace("?", "'synthetic'"))).toThrow();
      expect(() => assertAuthStatement(sql.replace("egghead_", "other_"))).toThrow();
    },
  );

  it.each([
    "insert into `egghead_User` (`id`, `email`) values (?, ?)",
    "SELECT * FROM egghead_User STRAIGHT_JOIN egghead_Purchase",
    "SELECT * FROM egghead_User WHERE id IN (TABLE egghead_Purchase)",
    "SELECT * FROM egghead_User WHERE EXISTS (SELECT 1 FROM egghead_Account)",
    "SELECT * FROM egghead_User WHERE EXISTS (SELECT 1 FROM egghead_Account )",
    "SELECT * FROM egghead_User LATERAL JOIN egghead_Purchase",
    "SELECT * FROM egghead_User WHERE id IN (VALUES ROW(1))",
    "select * from `egghead_Entitlement`",
    "select * from `egghead_Purchase`",
    "select * from `egghead_User` join `egghead_Purchase` on 1 = 1",
    "select * from `egghead_User` , `egghead_Purchase`",
    "select * from `egghead_User`.`egghead_Purchase`",
    "select * from `egghead_User` . `egghead_Purchase`",
    "select * from egghead_User . egghead_Purchase",
    "select * from `egghead_User`\n . `egghead_Purchase`",
    "select * from `egghead_Account` join `egghead_User` . `egghead_Purchase` on 1 = 1",
    "select * from information_schema.COLUMNS",
    "select * from `egghead_User` union select * from `egghead_Purchase`",
    "select * into outfile '/tmp/synthetic' from `egghead_User`",
    "insert into `egghead_Entitlement` (`userId`) values (?)",
    "update `egghead_User` set `name` = ? where `id` = ?",
    "update `egghead_User` set `fields` = ? where `id` = ?",
    "update `egghead_User` set `lastSeenAt` = ? where `id` = ?",
    "delete from `egghead_User` where `id` = ?",
    "delete from `egghead_Account` where `userId` = ?",
    "update `egghead_ErasureSuppression` set `liftedAt` = ?",
    "insert into `egghead_ResourceProgress` (`userId`) values (?)",
    "insert into `egghead_Purchase` (`userId`) values (?)",
    "create table `egghead_Session` (`id` int)",
    "insert into `egghead_User` (`id`) select `id` from `egghead_User`",
    "update `egghead_User` set `emailVerified` = ?",
    "delete from `egghead_Session`",
    "update `egghead_Session` set `userId` = ? where `sessionToken` = ?",
    "select 1; delete from `egghead_User`",
    "with x as (select 1) delete from `egghead_User`",
    "/* comment */ insert into `egghead_User` (`id`) values (?)",
  ])("refuses non-auth or profile mutation: %s", async (sql) => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const auth = getAuthMysqlPool();
    expect(() => auth.query(sql)).toThrow("Refusing a statement outside the beta auth capability");
    expect(() => auth.execute({ sql })).toThrow(
      "Refusing a statement outside the beta auth capability",
    );
    const connection = await auth.getConnection();
    expect(() => connection.execute(sql)).toThrow(
      "Refusing a statement outside the beta auth capability",
    );
    expect(driver.query).not.toHaveBeenCalled();
    expect(driver.execute).not.toHaveBeenCalled();
  });
});
