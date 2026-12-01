import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const driver = vi.hoisted(() => {
  const query = vi.fn(async () => [[]]);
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
    await auth.execute("insert into `egghead_Session` (`sessionToken`) values (?)", ["synthetic"]);
    expect(driver.createPool.mock.calls[0]?.[0]).toMatchObject({
      user: "auth",
      multipleStatements: false,
    });
    const reader = getEggheadMysqlPool();
    expect(() =>
      reader.execute("insert into `egghead_Session` (`sessionToken`) values (?)", ["synthetic"]),
    ).toThrow(/non-read/);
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
    expect(() =>
      auth.execute("insert into `egghead_Session` (`sessionToken`) values (?)", ["synthetic"]),
    ).toThrow("Beta auth writer is disabled");
    expect(driver.execute).not.toHaveBeenCalled();
  });

  it("rechecks the HMAC key on an already allocated writer", async () => {
    const { getAuthMysqlPool } = await import("./auth-database");
    const auth = getAuthMysqlPool();
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    expect(() =>
      auth.execute("insert into `egghead_Session` (`sessionToken`) values (?)", ["synthetic"]),
    ).toThrow("Beta auth requires the erasure suppression key");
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
  it("accepts the shipped schema's real Drizzle auth SQL without executing it", async () => {
    const { drizzle } = await import("drizzle-orm/mysql2");
    const { eq } = await import("drizzle-orm");
    const schema = await import("./schema");
    const { getAuthMysqlPool, assertAuthStatement } = await import("./auth-database");
    const db = drizzle(getAuthMysqlPool(), { mode: "default", schema });
    const at = new Date("2030-01-01");
    const statements = [
      db
        .update(schema.users)
        .set({ id: "synthetic", emailVerified: at })
        .where(eq(schema.users.id, "synthetic"))
        .toSQL().sql,
      db
        .insert(schema.accounts)
        .values({
          userId: "synthetic",
          provider: "github",
          providerAccountId: "synthetic",
          type: "oauth",
        })
        .toSQL().sql,
      db
        .insert(schema.sessions)
        .values({ sessionToken: "synthetic", userId: "synthetic", expires: at })
        .toSQL().sql,
      db
        .update(schema.sessions)
        .set({ expires: at })
        .where(eq(schema.sessions.sessionToken, "synthetic"))
        .toSQL().sql,
      db.delete(schema.sessions).where(eq(schema.sessions.sessionToken, "synthetic")).toSQL().sql,
      db
        .insert(schema.verificationTokens)
        .values({ identifier: "member@example.test", token: "synthetic", expires: at })
        .toSQL().sql,
      db
        .delete(schema.verificationTokens)
        .where(eq(schema.verificationTokens.token, "synthetic"))
        .toSQL().sql,
      db
        .select({ user: schema.users, session: schema.sessions })
        .from(schema.sessions)
        .innerJoin(schema.users, eq(schema.sessions.userId, schema.users.id))
        .toSQL().sql,
    ];
    for (const statement of statements) expect(() => assertAuthStatement(statement)).not.toThrow();
    const newUserSql = db
      .insert(schema.users)
      .values({ id: "synthetic", email: "member@example.test" })
      .toSQL().sql;
    expect(() => assertAuthStatement(newUserSql)).toThrow(
      "Refusing a statement outside the beta auth capability",
    );
    expect(driver.execute).not.toHaveBeenCalled();
    expect(driver.query).not.toHaveBeenCalled();
  });

  it.each([
    "select * from `egghead_User` where `email` = ?",
    "select `hmac` from `egghead_ErasureSuppression` where `hmac` = ?",
    "select * from `egghead_VerificationToken` where `token` = ?",
    "select * from `egghead_Session` inner join `egghead_User` on `egghead_User`.`id` = `egghead_Session`.`userId`",
    "insert into `egghead_Account` (`userId`) values (?)",
    "insert into `egghead_Session` (`sessionToken`) values (?)",
    "insert into `egghead_VerificationToken` (`token`) values (?)",
    "update `egghead_User` set `id` = ?, `emailVerified` = ? where `id` = ?",
    "update `egghead_Session` set `expires` = ? where `sessionToken` = ?",
    "delete from `egghead_Session` where `sessionToken` = ?",
    "delete from `egghead_VerificationToken` where `token` = ?",
  ])("permits the required auth statement: %s", async (sql) => {
    const { assertAuthStatement } = await import("./auth-database");
    expect(() => assertAuthStatement(sql)).not.toThrow();
  });

  it.each([
    "insert into `egghead_User` (`id`, `email`) values (?, ?)",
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
