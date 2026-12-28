import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "mysql2/promise";
import type { AuthStatements } from "./auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "./auth-query-fingerprints";
import { compileAuthQueryShapes } from "../../test/auth/auth-query-shapes";
import { adapterEmailCases, adapterEmailRows } from "../../test/auth/adapter-email-cases";

const driver = vi.hoisted(() => {
  const query = vi.fn(async (_sql: unknown, _params?: unknown[]): Promise<[unknown[][]]> => [[]]);
  const execute = vi.fn(async (_sql: unknown, _params?: unknown[]): Promise<[unknown[][]]> => [[]]);
  const connection = {
    query,
    execute,
    beginTransaction: vi.fn(async (): Promise<void> => {}),
    commit: vi.fn(async (): Promise<void> => {}),
    rollback: vi.fn(async (): Promise<void> => {}),
    release: vi.fn(),
    destroy: vi.fn(),
  };
  const pool = {
    query,
    execute,
    pool: { on: vi.fn<(event: string, listener: unknown) => void>() },
    getConnection: async () => connection,
  };
  return {
    query,
    execute,
    connection,
    pool,
    createPool: vi.fn<(options: unknown) => typeof pool>(() => pool),
  };
});
vi.mock("mysql2/promise", () => ({ default: { createPool: driver.createPool } }));

// Deliberately malformed inputs cannot satisfy mysql2's differing query/execute
// overloads. Invoke dynamically to test the runtime boundary, without casts.
function invokeUnknownStatement(
  connection: Pick<Pool, "query" | "execute">,
  method: "query" | "execute",
  statement: unknown,
  values?: unknown,
): unknown {
  return Reflect.apply(
    connection[method],
    connection,
    values === undefined ? [statement] : [statement, values],
  );
}

const typeCast = () => null;

/** Stands in for utf8mb4_0900_ai_ci: accents and compatibility forms fold away. */
const fold = (value: unknown) =>
  String(value).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  driver.query.mockResolvedValue([[]]);
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("EGGHEAD_BETA_DB_APPROVED", "true");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
  vi.stubEnv("DATABASE_URL", "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead");
  vi.stubEnv("AUTH_DATABASE_URL", "mysql://auth:synthetic@aws.connect.psdb.cloud/egghead");
});
afterEach(() => vi.unstubAllEnvs());

describe("verified MySQL TLS options", () => {
  it.each([
    "mysql://aws.connect.psdb.cloud/egghead",
    "mysql://aws.connect.psdb.cloud/egghead?sslaccept=accept_invalid_certs",
    "mysql://localhost/fixture?sslaccept=strict",
  ])("verifies chain, hostname and TLS minimum without connecting: %s", async (url) => {
    const { mysqlConnectionOptionsFromUrl } = await import("./local-docker");
    expect(mysqlConnectionOptionsFromUrl(url).ssl).toEqual({
      rejectUnauthorized: true,
      verifyIdentity: true,
      minVersion: "TLSv1.2",
    });
    expect(driver.createPool).not.toHaveBeenCalled();
  });
  it("keeps ordinary local Docker connections without TLS", async () => {
    const { mysqlConnectionOptionsFromUrl } = await import("./local-docker");
    expect(mysqlConnectionOptionsFromUrl("mysql://127.0.0.1/fixture").ssl).toBeUndefined();
    expect(driver.createPool).not.toHaveBeenCalled();
  });
});

async function runAuthTransaction(operation: () => Promise<string>) {
  const { getAuthMysqlPool } = await import("./auth-database");
  const { authTransaction } = await import("./auth-transaction");
  return authTransaction(operation, getAuthMysqlPool());
}
describe("one auth transaction", () => {
  const used = () =>
    (["commit", "rollback", "release", "destroy"] as const).filter(
      (step) => driver.connection[step].mock.calls.length === 1,
    );
  it("commits what the operation did", async () => {
    expect(await runAuthTransaction(async () => "done")).toBe("done");
    expect(used()).toEqual(["commit", "release"]);
  });
  it("rolls back and throws the first error", async () => {
    const failed = runAuthTransaction(async () => Promise.reject(new Error("the first error")));
    await expect(failed).rejects.toThrow("the first error");
    expect(used()).toEqual(["rollback", "release"]);
  });
  it("closes a connection that cannot roll back, and still throws the first error", async () => {
    driver.connection.rollback.mockRejectedValueOnce(new Error("rollback failed"));
    const failed = runAuthTransaction(async () => Promise.reject(new Error("the first error")));
    await expect(failed).rejects.toThrow("the first error");
    // Never back to the pool with its transaction still open.
    expect(used()).toEqual(["rollback", "destroy"]);
  });
});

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
      ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
      multipleStatements: false,
    });
    const reader = getEggheadMysqlPool();
    expect(() => reader.execute(AUTH_QUERY_FINGERPRINTS.createSession, ["synthetic"])).toThrow(
      /non-read/,
    );
    expect(driver.createPool.mock.calls[1]?.[0]).toMatchObject({
      user: "reader",
      ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
    });
    expect(driver.execute).toHaveBeenCalledOnce();
    // Canary-unset beta keeps its connection setup, but its Date parameters
    // are written as UTC like the canary's: the token readers decode UTC.
    // Each of the two pools listens for its logins, and for nothing else.
    expect(driver.pool.pool.on).toHaveBeenCalledTimes(2);
    expect(driver.createPool.mock.calls[0]?.[0]).toMatchObject({ timezone: "Z" });
    expect(driver.createPool.mock.calls[0]?.[0]).not.toHaveProperty("queueLimit");
  });

  it("initializes canary SQL connections to UTC and closes failed setup without exposing causes", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", "1");
    vi.stubEnv("AUTH_SECRET", "synthetic");
    vi.stubEnv("SEND_EMAILS", "true");
    vi.stubEnv("POSTMARK_API_KEY", "synthetic");
    vi.stubEnv("POSTMARK_FROM_EMAIL", "fixture@example.test");
    const { getAuthMysqlPool } = await import("./auth-database");
    const { withLoginOnlyRequestPhase } = await import("../coursebuilder/login-only-deferred-work");
    await withLoginOnlyRequestPhase(async () => {
      getAuthMysqlPool();
    });
    expect(driver.createPool.mock.calls[0]?.[0]).toMatchObject({ timezone: "Z" });
    const [event, listener] = driver.pool.pool.on.mock.lastCall ?? [];
    expect(event).toBe("connection");
    if (typeof listener !== "function") throw new Error("Missing auth connection setup");
    const raw = {
      query: vi.fn<(sql: string, callback: (error: Error | null) => void) => void>(),
      destroy: vi.fn(),
    };
    Reflect.apply(listener, undefined, [raw]);
    expect(raw.query).toHaveBeenCalledWith("SET time_zone = '+00:00'", expect.any(Function));
    const callback = raw.query.mock.calls[0]?.[1];
    if (!callback) throw new Error("Missing UTC setup callback");
    callback(null);
    expect(raw.destroy).not.toHaveBeenCalled();
    callback(new Error("synthetic private SQL cause"));
    expect(raw.destroy).toHaveBeenCalledOnce();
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

const loadPool = async () => {
  const { AuthTimeLimitError, getAuthMysqlPool } = await import("./auth-database");
  return { pool: getAuthMysqlPool(), late: new AuthTimeLimitError() };
};
const save = async (client: AuthStatements) =>
  client.execute(AUTH_QUERY_FINGERPRINTS.createSession, ["one", "two", "2030-01-01"]);
describe("work with a time limit on the auth pool", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives back the answer and the connection, and nothing may be asked afterwards", async () => {
    const { pool } = await loadPool();
    const kept: AuthStatements[] = [];
    const answer = await pool.within(2000, async (client) => {
      kept.push(client);
      await save(client);
      return "done";
    });
    expect(answer).toBe("done");
    expect(driver.connection.execute).toHaveBeenCalledOnce();
    expect(driver.connection.release).toHaveBeenCalledOnce();
    expect(driver.connection.destroy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(await Promise.allSettled(kept.map(save))).toEqual([
      { status: "rejected", reason: new Error("Auth connection lease is closed") },
    ]);
  });

  it("closes the connection when a statement hangs", async () => {
    const { pool, late } = await loadPool();
    driver.connection.execute.mockReturnValueOnce(new Promise<never>(() => {}));
    const socket = new Socket().on("error", () => {});
    const inner = Object.assign(new EventEmitter(), { stream: socket });
    vi.spyOn(driver.pool, "getConnection").mockResolvedValueOnce(
      Object.assign({ ...driver.connection }, { connection: inner }),
    );
    let over = false;
    const asked = expect(pool.within(2000, save).finally(() => (over = true))).rejects.toThrow(
      late,
    );
    await vi.advanceTimersByTimeAsync(1999);
    expect(over).toBe(false);
    expect(driver.connection.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    expect(driver.connection.destroy).toHaveBeenCalledOnce();
    // For good, and not with a goodbye only.
    expect(socket.destroyed).toBe(true);
    expect(driver.connection.release).not.toHaveBeenCalled();
  });

  it("counts the wait for a connection, and gives one that comes too late back unused", async () => {
    const { pool, late } = await loadPool();
    // The connection is there after three seconds.
    vi.spyOn(driver.pool, "getConnection").mockImplementationOnce(
      async () => new Promise((come) => setTimeout(come, 3000, driver.connection)),
    );
    const work = vi.fn(async () => "done");
    const asked = expect(pool.within(2000, work)).rejects.toThrow(late);
    await vi.advanceTimersByTimeAsync(2000);
    await asked;
    expect(driver.connection.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(driver.connection.release).toHaveBeenCalledOnce();
    expect(driver.connection.destroy).not.toHaveBeenCalled();
    expect(work).not.toHaveBeenCalled();
  });

  it("checks each statement as the pool does, and passes an error on", async () => {
    const { pool } = await loadPool();
    await expect(
      pool.within(2000, async (client) => client.execute("DELETE FROM egghead_User")),
    ).rejects.toThrow("Refusing a statement outside the beta auth capability");
    expect(driver.connection.execute).not.toHaveBeenCalled();
    expect(driver.connection.release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("installed adapter exact-email patch through web's auth writer", () => {
  it.each(adapterEmailCases)("$name", async ({ input, emails, match }) => {
    driver.query.mockImplementation(async (statement) => {
      const sql = typeof statement === "string" ? statement : Reflect.get(Object(statement), "sql");
      return [
        typeof sql === "string" && sql.includes("egghead_ErasureSuppression")
          ? []
          : adapterEmailRows(emails),
      ];
    });
    const { getAuthCourseBuilderAdapter } = await import("./adapter");
    const user = await getAuthCourseBuilderAdapter().getUserByEmail?.(input);
    expect(user?.id ?? null).toBe(match === null ? null : `synthetic-user-${match}`);
    const lookup = driver.query.mock.calls.find(([statement]) => {
      const sql = Reflect.get(Object(statement), "sql");
      return typeof sql === "string" && sql.includes("from `egghead_User`");
    });
    expect(lookup?.[1]).toEqual([input.trim().normalize("NFC").toLowerCase()]);
  });
});

describe("account lift versus persistent erasure tombstone", () => {
  it("permits account access but refuses generic send and imports for the same lifted identity", async () => {
    const { suppressionHmac } = await import("@egghead/core/erasure-suppression");
    const hmac = await suppressionHmac("payer@example.invalid", "synthetic-erasure-key");
    driver.query.mockImplementation(async (statement) => {
      const sql = typeof statement === "string" ? statement : Reflect.get(Object(statement), "sql");
      return [
        typeof sql === "string" &&
        sql.includes("egghead_ErasureSuppression") &&
        !sql.toLowerCase().includes("is null")
          ? [[hmac]]
          : [],
      ];
    });
    const { runtimeSuppressionCheck } = await import("../access/erasure-suppression");
    expect(await runtimeSuppressionCheck("access")("payer@example.invalid")).toBe(false);
    expect(await runtimeSuppressionCheck("send")("payer@example.invalid")).toBe(true);
    expect(await runtimeSuppressionCheck("import")("payer@example.invalid")).toBe(true);
  });
  it("keeps generic mail suppressed while the private fixed-template requested-link provider honours the lift", async () => {
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("SEND_EMAILS", "true");
    const { suppressionHmac } = await import("@egghead/core/erasure-suppression");
    const hmac = await suppressionHmac("payer@example.invalid", "synthetic-erasure-key");
    driver.query.mockImplementation(async (statement) => {
      const sql = typeof statement === "string" ? statement : Reflect.get(Object(statement), "sql");
      return [
        typeof sql === "string" &&
        sql.includes("egghead_ErasureSuppression") &&
        !sql.toLowerCase().includes("is null")
          ? [[hmac]]
          : [],
      ];
    });
    const { sendEmail } = await import("../coursebuilder/email-delivery");
    const { createPostmarkEmailProvider } = await import("../coursebuilder/email-provider");
    vi.stubEnv("CREATE_USER_ON_LOGIN", "false");
    driver.query.mockImplementation(async (statement) => {
      const sql: unknown =
        typeof statement === "string" ? statement : Reflect.get(Object(statement), "sql");
      return [
        typeof sql === "string" && sql.includes("egghead_ErasureSuppression")
          ? sql.toLowerCase().includes("is null")
            ? []
            : [[hmac]]
          : adapterEmailRows(["payer@example.invalid"]),
      ];
    });
    const fetchEmail = vi.fn(async () => new Response(null, { status: 200 }));
    const email = {
      from: "fixture@example.invalid",
      to: "payer@example.invalid",
      subject: "fixture",
      text: "fixture",
      html: "fixture",
    };
    const options = {
      apiKey: "synthetic",
      deliveryEnabled: true,
      fetchEmail,
      log: () => undefined,
    };
    expect((await sendEmail(email, options)).status).toBe("erased");
    expect(fetchEmail).not.toHaveBeenCalled();
    const network = vi.spyOn(globalThis, "fetch").mockImplementation(fetchEmail);
    try {
      const raw = createPostmarkEmailProvider({ from: email.from, apiKey: "synthetic" });
      const provider = { ...raw, ...raw.options };
      await provider.sendVerificationRequest({
        identifier: email.to,
        url: "https://fixture.example.test/api/auth/callback/postmark?token=synthetic",
        provider,
        token: "synthetic",
        expires: new Date(),
        request: new Request("https://fixture.example.test"),
        theme: {},
      });
      expect(fetchEmail).toHaveBeenCalledTimes(1);
      const requestBody = network.mock.calls[0]?.[1]?.body;
      if (typeof requestBody !== "string") throw new Error("Expected synthetic provider JSON body");
      expect(JSON.parse(requestBody)).toMatchObject({
        Subject: "Log in to egghead",
      });
    } finally {
      network.mockRestore();
    }
  });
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
    const { createAuthDatabase } = await import("./adapter");
    const { mySqlDrizzleAdapter } = await import("@coursebuilder/adapter-drizzle/mysql");
    const { mysqlTable } = await import("./mysql-table");
    const { getAuthMysqlPool } = await import("./auth-database");
    const { createAuthJsAdapter } = await import("../server/auth-js-adapter");
    const adapter = mySqlDrizzleAdapter(createAuthDatabase(getAuthMysqlPool()), mysqlTable);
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

  it("compiles the exact-token peek to the allowlisted tokenByPair shape", async () => {
    const { createAuthDatabase, tokenByPairQuery } = await import("./adapter");
    const { getAuthMysqlPool } = await import("./auth-database");
    const db = createAuthDatabase(getAuthMysqlPool());
    const { sql } = tokenByPairQuery(db, { identifier: "x", token: "y" }).toSQL();
    expect(sql).toBe(AUTH_QUERY_FINGERPRINTS.tokenByPair);
  });

  describe("exact token redemption through the constrained auth adapter (sec-20261214-057)", () => {
    // A token table behind the guarded driver that matches identifiers the way
    // utf8mb4_0900_ai_ci does. Every statement still passes the SQL allowlist.
    function tokenTable(rows: Array<[identifier: string, createdAt: string]>) {
      const statements: string[] = [];
      driver.query.mockImplementation(async (statement, params) => {
        const sql: unknown = Reflect.get(Object(statement), "sql");
        if (typeof sql !== "string") return [[]];
        statements.push(sql);
        const [identifier, token] = Array.isArray(params) ? params : [];
        const matched = rows.filter(([stored]) => fold(stored) === fold(identifier));
        if (sql === AUTH_QUERY_FINGERPRINTS.tokenByPair && token === "hashed")
          return [
            matched.map(([stored, createdAt]) => [
              stored,
              "hashed",
              "2030-01-01 00:00:00",
              createdAt,
            ]),
          ];
        if (sql === AUTH_QUERY_FINGERPRINTS.deleteToken)
          for (const row of matched) rows.splice(rows.indexOf(row), 1);
        return [[]];
      });
      return { rows, statements };
    }
    const old = "2020-01-01 00:00:00";

    it("redeems the exact pair once, then not again", async () => {
      const table = tokenTable([["jose@example.test", old]]);
      const { getAuthCourseBuilderAdapter } = await import("./adapter");
      const adapter = getAuthCourseBuilderAdapter();
      const pair = { identifier: "jose@example.test", token: "hashed" };
      expect((await adapter.useVerificationToken?.(pair))?.identifier).toBe("jose@example.test");
      expect(await adapter.useVerificationToken?.(pair)).toBeNull();
      expect(table.rows).toEqual([]);
      expect(
        table.statements.filter((sql) => sql === AUTH_QUERY_FINGERPRINTS.deleteToken),
      ).toHaveLength(1);
    });

    it("refuses a look-alike's token for the plain address without deleting it", async () => {
      const table = tokenTable([["jos\u00e9@example.test", old]]);
      const { getAuthCourseBuilderAdapter } = await import("./adapter");
      await expect(
        getAuthCourseBuilderAdapter().useVerificationToken?.({
          identifier: "jose@example.test",
          token: "hashed",
        }),
      ).resolves.toBeNull();
      expect(table.rows).toEqual([["jos\u00e9@example.test", old]]);
      expect(table.statements).toEqual([AUTH_QUERY_FINGERPRINTS.tokenByPair]);
    });

    it("refuses a look-alike identifier before any token statement", async () => {
      const table = tokenTable([["jose@example.test", old]]);
      const { getAuthCourseBuilderAdapter } = await import("./adapter");
      await expect(
        getAuthCourseBuilderAdapter().useVerificationToken?.({
          identifier: "jos\u00e9@example.test",
          token: "hashed",
        }),
      ).resolves.toBeNull();
      expect(table.statements).toEqual([]);
      expect(table.rows).toHaveLength(1);
    });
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

  it.each(["query", "execute"] as const)(
    "%s forwards only fresh data-property options and dense binds",
    async (method) => {
      const { getAuthMysqlPool } = await import("./auth-database");
      const source = {
        sql: AUTH_QUERY_FINGERPRINTS.userById,
        values: ["synthetic"],
        rowsAsArray: true,
        typeCast,
      };
      await invokeUnknownStatement(getAuthMysqlPool(), method, source);
      const forwarded: unknown =
        method === "query" ? driver.query.mock.calls[0]?.[0] : driver.execute.mock.calls[0]?.[0];
      const values =
        method === "query" ? driver.query.mock.calls[0]?.[1] : driver.execute.mock.calls[0]?.[1];
      expect(forwarded).not.toBe(source);
      expect(forwarded).toMatchObject({ sql: source.sql, rowsAsArray: true, typeCast });
      expect(Object.getOwnPropertyDescriptor(forwarded, "sql")).toEqual({
        value: source.sql,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      expect(values).toEqual(["synthetic"]);
      expect(values).not.toBe(source.values);
    },
  );

  it.each(["query", "execute"] as const)(
    "%s refuses option accessors without calling them",
    async (method) => {
      const { getAuthMysqlPool } = await import("./auth-database");
      let reads = 0;
      const get = () => {
        reads++;
        return AUTH_QUERY_FINGERPRINTS.userById;
      };
      for (const key of ["sql", "values", "rowsAsArray", "typeCast"]) {
        const source = {
          sql: AUTH_QUERY_FINGERPRINTS.userById,
          values: ["synthetic"],
          rowsAsArray: true,
          typeCast,
        };
        Object.defineProperty(source, key, { enumerable: true, get });
        expect(() => invokeUnknownStatement(getAuthMysqlPool(), method, source)).toThrow();
      }
      expect(reads).toBe(0);
      expect(driver.query).not.toHaveBeenCalled();
      expect(driver.execute).not.toHaveBeenCalled();
    },
  );

  it.each(["query", "execute"] as const)(
    "%s refuses an index getter that appends after the old arity check",
    async (method) => {
      const { getAuthMysqlPool } = await import("./auth-database");
      const source = ["synthetic"];
      let reads = 0;
      Object.defineProperty(source, "0", {
        enumerable: true,
        get() {
          reads++;
          source.push("appended");
          return "synthetic";
        },
      });
      expect(() =>
        invokeUnknownStatement(
          getAuthMysqlPool(),
          method,
          AUTH_QUERY_FINGERPRINTS.userById,
          source,
        ),
      ).toThrow();
      expect(source.length).toBe(1);
      expect(reads).toBe(0);
      expect(driver.query).not.toHaveBeenCalled();
      expect(driver.execute).not.toHaveBeenCalled();
    },
  );

  it.each(["query", "execute"] as const)(
    "%s refuses inherited indexed values and array subclasses",
    async (method) => {
      const { getAuthMysqlPool } = await import("./auth-database");
      const inherited = Array<unknown>(1);
      Object.setPrototypeOf(
        inherited,
        Object.create(Array.prototype, { 0: { value: "synthetic" } }),
      );
      class Values extends Array<string> {}
      for (const values of [inherited, new Values("synthetic")]) {
        expect(() =>
          invokeUnknownStatement(
            getAuthMysqlPool(),
            method,
            AUTH_QUERY_FINGERPRINTS.userById,
            values,
          ),
        ).toThrow();
      }
      expect(driver.query).not.toHaveBeenCalled();
      expect(driver.execute).not.toHaveBeenCalled();
    },
  );

  it.each(["query", "execute"] as const)(
    "%s refuses extra own string or symbol keys on binds",
    async (method) => {
      const { getAuthMysqlPool } = await import("./auth-database");
      for (const key of ["extra", Symbol("extra")]) {
        const values = ["synthetic"];
        Object.defineProperty(values, key, { value: "extra" });
        expect(() =>
          invokeUnknownStatement(getAuthMysqlPool(), method, {
            sql: AUTH_QUERY_FINGERPRINTS.userById,
            values,
          }),
        ).toThrow();
      }
      expect(driver.query).not.toHaveBeenCalled();
      expect(driver.execute).not.toHaveBeenCalled();
    },
  );

  it.each(["query", "execute"] as const)(
    "%s refuses non-plain statement objects",
    async (method) => {
      const { getAuthMysqlPool } = await import("./auth-database");
      class Statement {
        sql = AUTH_QUERY_FINGERPRINTS.userById;
        values = ["synthetic"];
      }
      expect(() => invokeUnknownStatement(getAuthMysqlPool(), method, new Statement())).toThrow();
      expect(driver.query).not.toHaveBeenCalled();
      expect(driver.execute).not.toHaveBeenCalled();
    },
  );

  it.each(["query", "execute"] as const)(
    "%s rejects sparse binds including embedded values and checked-out connections",
    async (method) => {
      const { getAuthMysqlPool } = await import("./auth-database");
      const auth = getAuthMysqlPool();
      const sparse = Array<unknown>(1);
      expect(() =>
        invokeUnknownStatement(auth, method, AUTH_QUERY_FINGERPRINTS.userById, sparse),
      ).toThrow();
      expect(() =>
        invokeUnknownStatement(auth, method, {
          sql: AUTH_QUERY_FINGERPRINTS.userById,
          values: sparse,
        }),
      ).toThrow();
      const connection = await auth.getConnection();
      expect(() =>
        invokeUnknownStatement(connection, method, AUTH_QUERY_FINGERPRINTS.userById, sparse),
      ).toThrow();
      expect(driver.query).not.toHaveBeenCalled();
      expect(driver.execute).not.toHaveBeenCalled();
    },
  );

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
