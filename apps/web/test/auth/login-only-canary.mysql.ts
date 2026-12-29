import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { LINK_WINDOW_MS } from "../../src/coursebuilder/send-window";
import { AUTH_QUERY_FINGERPRINTS } from "../../src/db/auth-query-fingerprints";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";

// Explicit separate physical proof: no database/application modules mocked.
// This command requires a new suite-owned DB in a disposable loopback MySQL.
const BASE = "https://local-canary.example.test";
const EMAIL = "physical-member@example.test";
const KEY = "synthetic-physical-canary-key";
const cookies = new Map<string, string>();
const links: string[] = [];
let admin: mysql.Connection;
// The server-wide time zone before this proof set its own, put back at the end.
let serverZone = "";
let fetches = 0;
let mailFails = false;
let mailStatus = 200;
const GITHUB_ID = 42_000_003;
let githubEmails = new Array<string>();
const safeLogs: unknown[][] = [];
const platform = vi.hoisted(() => ({ afterTasks: new Array<() => Promise<void>>() }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  after: (task: () => Promise<void>) => platform.afterTasks.push(task),
}));
async function flushAfter() {
  await Promise.all(platform.afterTasks.splice(0).map((task) => task()));
}

beforeAll(async () => {
  const raw = process.env["LOGIN_CANARY_MYSQL_URL"];
  if (!raw) throw new Error("LOGIN_CANARY_MYSQL_URL is required for this explicit physical proof");
  const target = new URL(raw);
  if (
    target.protocol !== "mysql:" ||
    !["127.0.0.1", "localhost"].includes(target.hostname) ||
    target.pathname !== "/login_canary_test"
  )
    throw new Error("Physical canary proof requires a new loopback login_canary_test database");
  const server = new URL(target);
  server.pathname = "/";
  admin = await mysql.createConnection({ uri: server.toString(), multipleStatements: true });
  const [zones] = await admin.query<mysql.RowDataPacket[]>("SELECT @@global.time_zone AS zone");
  serverZone = String(zones[0]?.["zone"] ?? "");
  await admin.query("SET GLOBAL time_zone = '-07:00'");
  await admin.query("SET SESSION time_zone = '-07:00'");
  await admin.query("CREATE DATABASE login_canary_test");
  await admin.changeUser({ database: "login_canary_test" });
  await admin.query(
    await readFile(
      new URL("../../../builder-egghead/test/fixtures/live-schema.sql", import.meta.url),
      "utf8",
    ),
  );
  // The current live-schema fixture already includes suppression. Compare its
  // full native shape against the canonical DDL rather than double-creating it
  // or swallowing an existing-table error. This reference table is suite-owned.
  const expectedTable = "canary_expected_suppression";
  const expectedDdl = await readFile(
    new URL("../../../../scripts/sql/erasure-suppression.sql", import.meta.url),
    "utf8",
  );
  await admin.query(
    expectedDdl.replace("CREATE TABLE egghead_ErasureSuppression", `CREATE TABLE ${expectedTable}`),
  );
  const definitions = await Promise.all(
    ["egghead_ErasureSuppression", expectedTable].map(async (table) => {
      const [rows] = await admin.query<Array<mysql.RowDataPacket & { "Create Table": string }>>(
        `SHOW CREATE TABLE \`${table}\``,
      );
      const definition = rows[0]?.["Create Table"];
      if (!definition) throw new Error("Missing native suppression schema");
      return definition.replace(`CREATE TABLE \`${table}\``, "CREATE TABLE suppression_schema");
    }),
  );
  expect(definitions[0]).toBe(definitions[1]);
  await admin.query(`DROP TABLE ${expectedTable}`);
  await admin.query("CREATE USER 'canary_reader'@'%' IDENTIFIED BY ''");
  await admin.query("CREATE USER 'canary_auth'@'%' IDENTIFIED BY ''");
  await admin.query("GRANT SELECT ON login_canary_test.* TO 'canary_reader'@'%'");
  await admin.query(
    "GRANT SELECT, UPDATE (id, emailVerified, fields, name) ON login_canary_test.egghead_User TO 'canary_auth'@'%'",
  );
  await admin.query(
    "GRANT SELECT, INSERT, UPDATE, DELETE ON login_canary_test.egghead_Session TO 'canary_auth'@'%'",
  );
  await admin.query(
    "GRANT SELECT, INSERT, DELETE ON login_canary_test.egghead_VerificationToken TO 'canary_auth'@'%'",
  );
  await admin.query(
    "GRANT SELECT ON login_canary_test.egghead_ErasureSuppression TO 'canary_auth'@'%'",
  );
  // GitHub sign-in finds a stored link, Disconnect deletes it, nothing writes one.
  await admin.query(
    "GRANT SELECT, DELETE ON login_canary_test.egghead_Account TO 'canary_auth'@'%'",
  );
  await admin.query(
    "INSERT INTO egghead_User (id,email,fields,createdAt) VALUES ('physical-member',?,'{}','2026-12-01 00:00:00')",
    [EMAIL],
  );
  const reader = new URL(target);
  reader.username = "canary_reader";
  reader.password = "";
  const auth = new URL(target);
  auth.username = "canary_auth";
  auth.password = "";
  for (const [name, value] of Object.entries({
    EGGHEAD_RUNTIME: "local",
    EGGHEAD_LOGIN_ONLY_CANARY: "1",
    DATABASE_URL: reader.toString(),
    AUTH_DATABASE_URL: auth.toString(),
    AUTH_SECRET: "synthetic-physical-secret",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: KEY,
    AUTH_URL: BASE,
    SEND_EMAILS: "true",
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "fixture@example.test",
    GITHUB_CLIENT_ID: "synthetic",
    GITHUB_CLIENT_SECRET: "synthetic",
    CREATE_USER_ON_LOGIN: "true",
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal("AsyncLocalStorage", AsyncLocalStorage);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "synthetic", token_type: "bearer", scope: "" });
    if (url === "https://api.github.com/user")
      return Response.json({ id: GITHUB_ID, login: "octo", name: null, email: null });
    if (url.startsWith("https://api.github.com/user/emails"))
      return Response.json(
        githubEmails.map((email, index) => ({ email, primary: index === 0, verified: true })),
      );
    if (url !== "https://api.postmarkapp.com/email")
      throw new Error("Unexpected physical-proof network");
    if (typeof init?.body !== "string") throw new Error("Missing synthetic mail");
    const body: unknown = JSON.parse(init.body);
    const text = body && typeof body === "object" ? Reflect.get(body, "TextBody") : null;
    if (typeof text !== "string") throw new Error("Missing text body");
    const link = text.match(
      /https:\/\/local-canary\.example\.test\/api\/auth\/callback\/postmark\?[^\s<>]+/,
    )?.[0];
    if (!link) throw new Error("No synthetic callback link");
    if (mailFails) throw new Error(`${EMAIL} ${link}`);
    if (mailStatus !== 200) return Response.json({ ErrorCode: 1 }, { status: mailStatus });
    fetches++;
    links.push(link.replaceAll("&amp;", "&"));
    return Response.json({ MessageID: "synthetic" });
  });
  for (const name of ["info", "warn", "error", "log", "debug"] as const)
    vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
      safeLogs.push(args);
    });
});
beforeEach(async () => {
  cookies.clear();
  links.length = 0;
  fetches = 0;
  mailFails = false;
  mailStatus = 200;
  githubEmails = [EMAIL];
  safeLogs.length = 0;
  platform.afterTasks.length = 0;
  await Promise.all(
    ["Session", "VerificationToken", "ErasureSuppression", "Account", "User"].map((table) =>
      admin.query(`DELETE FROM egghead_${table}`),
    ),
  );
  await admin.execute(
    "INSERT INTO egghead_User (id,email,fields,createdAt) VALUES ('physical-member',?,'{}','2026-12-01 00:00:00')",
    [EMAIL],
  );
});
async function endPools() {
  const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
  const { getAuthMysqlPool } = await import("../../src/db/auth-database");
  await getEggheadMysqlPool().end();
  const { withLoginOnlyDeferredWork, deferLoginOnlyToken, deferLoginOnlyDelivery } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  await withLoginOnlyDeferredWork(async () => {
    await getAuthMysqlPool("request").end();
    deferLoginOnlyToken(async () => {
      await getAuthMysqlPool("deferred-token").end();
      return false;
    });
    deferLoginOnlyDelivery(() => {});
  });
  await flushAfter();
}
afterAll(async () => {
  // Each step runs whatever the ones before it did, and every failure is reported.
  const steps = [
    // First: suites run later on the same server read NOW() in its own zone again.
    async () => {
      if (serverZone) await admin.query("SET GLOBAL time_zone = ?", [serverZone]);
    },
    // Throws when the setup failed.
    endPools,
    async () => admin?.end(),
  ];
  const failures: unknown[] = [];
  await mapInOrder(steps, async (step) => {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (failures.length > 0) throw new AggregateError(failures, "the clean-up failed");
});
async function request(
  path: string,
  body?: URLSearchParams,
  jar = cookies,
  runAfter = true,
): Promise<Response> {
  const { NextRequest } = await import("next/server");
  const { GET, POST } = await import("../../src/app/api/auth/[...nextauth]/route");
  const req = new NextRequest(path.startsWith("https:") ? path : `${BASE}/api/auth/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      "content-type": "application/x-www-form-urlencoded",
    },
    ...(body ? { body } : {}),
  });
  const response = body ? await POST(req) : await GET(req);
  for (const cookie of response.headers.getSetCookie()) {
    const first = cookie.split(";")[0];
    const index = first?.indexOf("=") ?? -1;
    if (first && index > 0) jar.set(first.slice(0, index), first.slice(index + 1));
  }
  if (runAfter) await flushAfter();
  // An emailed link's first request sends the browser back once. Do as it does.
  const again = response.status === 307 ? response.headers.get("location") : null;
  if (again && /[?&]again=/.test(req.url)) throw new Error("Sent back twice");
  return again ? request(new URL(again, req.url).href, body, jar, runAfter) : response;
}
async function signIn(email: string, runAfter = true) {
  const json: unknown = await (await request("csrf")).json();
  const csrf = json && typeof json === "object" ? Reflect.get(json, "csrfToken") : null;
  if (typeof csrf !== "string") throw new Error("Missing physical CSRF");
  return request(
    "signin/postmark",
    new URLSearchParams({ email, csrfToken: csrf, callbackUrl: `${BASE}/profile` }),
    cookies,
    runAfter,
  );
}
async function count(table: "User" | "Session" | "VerificationToken" | "Account") {
  const [rows] = await admin.query<Array<mysql.RowDataPacket & { n: number }>>(
    `SELECT COUNT(*) AS n FROM egghead_${table}`,
  );
  return Number(rows[0]?.n);
}
async function tokenRows(where: string) {
  const [rows] = await admin.query<Array<mysql.RowDataPacket & { n: number }>>(
    `SELECT COUNT(*) AS n FROM egghead_VerificationToken WHERE ${where}`,
  );
  return Number(rows[0]?.n);
}
/** Links and their bindings. The send limit's markers sit in the same table and open nothing. */
const linkRows = () => tokenRows("token NOT LIKE 'sent-%'");
const sendMarks = () => tokenRows("token LIKE 'sent-%'");
it("physical reader stays SELECT-only and constrained writer cannot create users", async () => {
  const { getEggheadMysqlPool } = await import("../../src/db/local-docker");
  const { getAuthMysqlPool } = await import("../../src/db/auth-database");
  await expect(
    getEggheadMysqlPool().execute("UPDATE egghead_User SET emailVerified=NOW()"),
  ).rejects.toMatchObject({ code: "ER_TABLEACCESS_DENIED_ERROR" });
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  await withLoginOnlyRequestPhase(async () => {
    expect(() =>
      getAuthMysqlPool("request").execute("INSERT INTO egghead_User (id,email) VALUES (?,?)", [
        "no",
        "no@example.test",
      ]),
    ).toThrow("outside the beta auth capability");
  });
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  await expect(
    authConfig.adapter?.createUser?.({ id: "no", email: "no@example.test", emailVerified: null }),
  ).rejects.toThrow("registration is closed");
  expect(await count("User")).toBe(1);
});
it("real MySQL callback consumes one token, verifies existing user and reads its real session", async () => {
  await signIn(EMAIL);
  expect(fetches).toBe(1);
  expect(await linkRows()).toBe(2);
  const link = links.at(-1);
  if (!link) throw new Error("No synthetic link");
  expect((await request(link)).headers.get("location")).toBe(`${BASE}/profile`);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "physical-member", email: EMAIL },
  });
  expect(await linkRows()).toBe(0);
  expect(await count("Session")).toBe(1);
  expect(await count("User")).toBe(1);
  cookies.clear();
  await request(link);
  expect(await (await request("session")).json()).toBeNull();
  expect(await count("Session")).toBe(1);
});
it("physical pre-ack traces are read-only and identical; member token transaction runs after acknowledgment", async () => {
  await admin.query(
    "UPDATE performance_schema.setup_consumers SET ENABLED='YES' WHERE NAME IN ('events_statements_current','events_statements_history_long')",
  );
  await signIn(EMAIL); // warm the auth connection and its one-time UTC setup
  const identities = ["member", "unknown", "suppressed", "erased"];
  let expectedReads: string[] | undefined;
  const sample = async (index: number): Promise<void> => {
    const identity = identities[index];
    if (!identity) return;
    await admin.query("DELETE FROM egghead_VerificationToken");
    await admin.query("DELETE FROM egghead_ErasureSuppression");
    if (identity === "suppressed" || identity === "erased")
      await admin.execute(
        "INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'local_canary_proof')",
        [await suppressionHmac(EMAIL, KEY)],
      );
    if (identity === "erased") await admin.query("DELETE FROM egghead_User");
    const [markerRows] = await admin.query<Array<mysql.RowDataPacket & { marker: string }>>(
      "SELECT CAST(COALESCE(MAX(TIMER_START),0) AS CHAR) AS marker FROM performance_schema.events_statements_history_long WHERE THREAD_ID IN (SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_USER='canary_auth')",
    );
    const preparedSql =
      "SELECT SQL_TEXT AS shape, CAST(SUM(COUNT_EXECUTE) AS CHAR) AS executions FROM performance_schema.prepared_statements_instances WHERE OWNER_THREAD_ID IN (SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_USER='canary_auth') GROUP BY SQL_TEXT";
    const [beforePrepared] =
      await admin.query<Array<mysql.RowDataPacket & { shape: string; executions: string }>>(
        preparedSql,
      );
    const previousExecutions = new Map(
      beforePrepared.map((row) => [row.shape, Number(row.executions)]),
    );
    const marker = markerRows[0]?.marker;
    if (!marker) throw new Error("Missing physical trace cursor");
    await signIn(identity === "unknown" ? "physical-unknown@example.test" : EMAIL, false);
    const [rows] = await admin.execute<
      Array<mysql.RowDataPacket & { shape: string | null; event: string; thread: number }>
    >(
      "SELECT DIGEST_TEXT AS shape, EVENT_NAME AS event, THREAD_ID AS thread FROM performance_schema.events_statements_history_long WHERE THREAD_ID IN (SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_USER='canary_auth') AND TIMER_START > ? ORDER BY TIMER_START",
      [marker],
    );
    const shapes = rows.flatMap((row) =>
      row.shape ? [row.shape] : row.event === "statement/com/Execute" ? ["EXECUTE PREPARED"] : [],
    );
    const [afterPrepared] =
      await admin.query<Array<mysql.RowDataPacket & { shape: string; executions: string }>>(
        preparedSql,
      );
    const prepared = afterPrepared
      .map((row) => ({
        shape: row.shape,
        executions: Number(row.executions) - (previousExecutions.get(row.shape) ?? 0),
      }))
      .filter((row) => row.executions > 0);
    const reads = shapes.filter((shape) => /^SELECT\b/i.test(shape));
    const transaction = shapes.filter((shape) => !/^(SELECT|SET)\b/i.test(shape));
    expect(reads).toHaveLength(6);
    if (expectedReads) expect(reads).toEqual(expectedReads);
    else expectedReads = reads;
    expect(reads.map((shape) => (shape.includes("egghead_User") ? "user" : "suppression"))).toEqual(
      ["suppression", "user", "suppression", "suppression", "user", "suppression"],
    );
    expect(transaction).toEqual([]);
    expect(prepared).toEqual([]);
    expect(await count("VerificationToken")).toBe(0);
    process.stdout.write(
      `CANARY_SQL_TRACE ${JSON.stringify({ identity, phase: "pre-ack", reads, transaction, prepared })}\n`,
    );
    await flushAfter();
    const [postRows] = await admin.execute<
      Array<mysql.RowDataPacket & { shape: string | null; event: string; thread: number }>
    >(
      "SELECT DIGEST_TEXT AS shape, EVENT_NAME AS event, THREAD_ID AS thread FROM performance_schema.events_statements_history_long WHERE THREAD_ID IN (SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_USER='canary_auth') AND TIMER_START > ? ORDER BY TIMER_START",
      [marker],
    );
    const postShapes = postRows
      .flatMap((row) =>
        row.shape ? [row.shape] : row.event === "statement/com/Execute" ? ["EXECUTE PREPARED"] : [],
      )
      .slice(shapes.length);
    const postTransaction = postShapes.filter((shape) => !/^(SELECT|SET)\b/i.test(shape));
    const [postPrepared] =
      await admin.query<Array<mysql.RowDataPacket & { shape: string; executions: string }>>(
        preparedSql,
      );
    const postExecutions = postPrepared
      .map((row) => ({
        shape: row.shape,
        executions: Number(row.executions) - (previousExecutions.get(row.shape) ?? 0),
      }))
      .filter((row) => row.executions > 0);
    const preReadThreads = new Set(
      rows.filter((row) => row.shape?.startsWith("SELECT")).map((row) => row.thread),
    );
    const postReadRows = postRows
      .slice(rows.length)
      .filter((row) => row.shape?.startsWith("SELECT"));
    const readsUseSeparateConnections = postReadRows.every(
      (row) => !preReadThreads.has(row.thread),
    );
    expect(readsUseSeparateConnections).toBe(true);
    if (identity === "member") {
      // Three eligibility reads before persistence and again before delivery,
      // plus the token-writer and final-send suppression guards: all deferred.
      expect(
        postReadRows.map((row) => (row.shape?.includes("egghead_User") ? "user" : "suppression")),
      ).toEqual([
        "suppression",
        "user",
        "suppression",
        "suppression",
        "suppression",
        "user",
        "suppression",
        "suppression",
      ]);
      expect(postTransaction).toEqual([
        // The send limit: read this address's markers, then write one.
        "EXECUTE PREPARED",
        "EXECUTE PREPARED",
        expect.stringMatching(/^(START TRANSACTION|BEGIN)/i),
        "EXECUTE PREPARED",
        "EXECUTE PREPARED",
        expect.stringMatching(/^COMMIT/i),
      ]);
      expect(postExecutions).toHaveLength(2);
      expect(postExecutions).toEqual(
        expect.arrayContaining([
          { shape: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, executions: 1 },
          { shape: AUTH_QUERY_FINGERPRINTS.createToken, executions: 3 },
        ]),
      );
      expect(await linkRows()).toBe(2);
      expect(await sendMarks()).toBe(1);
      expect(fetches).toBe(2); // warm delivery, then the deferred member delivery
    } else {
      expect(postTransaction).toEqual([]);
      expect(postExecutions).toEqual([]);
      expect(await count("VerificationToken")).toBe(0);
      expect(postShapes).toEqual([]);
    }
    process.stdout.write(
      `CANARY_SQL_TRACE ${JSON.stringify({ identity, phase: "post-ack", reads: postShapes.filter((shape) => /^SELECT\b/i.test(shape)), readsUseSeparateConnections, transaction: postTransaction, prepared: postExecutions })}\n`,
    );
    return sample(index + 1);
  };
  await sample(0);
}, 15_000);
it("token and issuing-id binding commit after the response, ahead of mail", async () => {
  await signIn(EMAIL, false);
  expect(fetches).toBe(0);
  expect(platform.afterTasks).toHaveLength(1);
  expect(await count("VerificationToken")).toBe(0);
  expect(await count("Session")).toBe(0);
  await flushAfter();
  expect(fetches).toBe(1);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  await request(link);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "physical-member" },
  });
  expect(await linkRows()).toBe(0);
});
it("unknown and preissued-then-suppressed identities produce no session/mail", async () => {
  cookies.clear();
  const baseline = fetches;
  await signIn("physical-unknown@example.test");
  expect(fetches).toBe(baseline);
  expect(await count("VerificationToken")).toBe(0);
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  const hash = await suppressionHmac(EMAIL, KEY);
  await admin.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'local_canary_proof')",
    [hash],
  );
  await signIn(EMAIL);
  expect(fetches).toBe(baseline + 1);
  // Only the send before the suppression was counted.
  expect(await sendMarks()).toBe(1);
  await request(link);
  expect(await (await request("session")).json()).toBeNull();
  expect(await count("Session")).toBe(0);
  expect(await linkRows()).toBe(0);
  expect(await count("User")).toBe(1);
  expect(Object.keys(await (await request("providers")).json())).toEqual(["github", "postmark"]);
  const output = JSON.stringify(safeLogs);
  expect(output).not.toContain(EMAIL);
  for (const url of links) expect(output).not.toContain(url);
});
it("a delivery outage stays generic and emits only the fixed redacted operational failure", async () => {
  mailFails = true;
  const response = await signIn(EMAIL);
  expect(response.headers.get("location")).toBe(
    `${BASE}/api/auth/verify-request?provider=postmark&type=email`,
  );
  expect(fetches).toBe(0);
  expect(await count("Session")).toBe(0);
  expect(
    safeLogs.filter((args) =>
      String(args[0]).startsWith("[auth] Login-only email delivery failed"),
    ),
  ).toEqual([
    ["[auth] Login-only email delivery failed cause=unanswered alert=signin-email-not-sent"],
  ]);
  expect(JSON.stringify(safeLogs)).not.toContain(EMAIL);
  expect(JSON.stringify(safeLogs)).not.toContain("/callback/postmark?");
});
it("two physically overlapping callbacks claim one token and the losing browser never authenticates", async () => {
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic concurrent link");
  const [rows] = await admin.execute<Array<mysql.RowDataPacket & { token: string }>>(
    "SELECT token FROM egghead_VerificationToken WHERE identifier=?",
    [EMAIL],
  );
  const token = rows[0]?.token;
  if (!token) throw new Error("Missing stored token");
  const jars = [new Map(cookies), new Map(cookies)];
  await admin.beginTransaction();
  await admin.execute(
    "SELECT token FROM egghead_VerificationToken WHERE identifier=? AND token=? FOR UPDATE",
    [EMAIL, token],
  );
  const pending = Promise.all(jars.map((jar) => request(link, undefined, jar)));
  try {
    // Both real auth connections have read the token and are blocked deleting
    // the held row. This proves overlap, not a sequential replay or sleep race.
    await vi.waitFor(
      async () => {
        const [waiting] = await admin.query<Array<mysql.RowDataPacket & { n: number }>>(
          "SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID) AS n " +
            "FROM performance_schema.data_lock_waits AS w " +
            "JOIN performance_schema.data_locks AS l ON l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID " +
            "WHERE l.OBJECT_SCHEMA='login_canary_test' AND l.OBJECT_NAME='egghead_VerificationToken'",
        );
        expect(Number(waiting[0]?.n)).toBe(2);
      },
      { timeout: 3000, interval: 20 },
    );
  } catch (error) {
    await admin.rollback();
    await pending;
    throw error;
  }
  await admin.rollback();
  const responses = await pending;
  const winners = responses.filter(
    (response) => response.headers.get("location") === `${BASE}/profile`,
  );
  expect(winners).toHaveLength(1);
  expect(await count("Session")).toBe(1);
  expect(await linkRows()).toBe(0);
  await Promise.all(
    responses.map(async (response, index) => {
      const jar = jars[index];
      if (!jar) throw new Error("Missing isolated browser");
      const session: unknown = await (await request("session", undefined, jar)).json();
      if (response.headers.get("location") === `${BASE}/profile`) {
        expect(session).toMatchObject({ user: { id: "physical-member", email: EMAIL } });
      } else {
        expect(session).toBeNull();
        await request(link, undefined, jar);
        expect(await (await request("session", undefined, jar)).json()).toBeNull();
      }
    }),
  );
  expect(await count("Session")).toBe(1);
});
it("a refused link burns only its exact pair and cannot revive when suppression is lifted", async () => {
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  await admin.execute(
    "INSERT INTO egghead_VerificationToken (identifier,token,expires) VALUES (?,?,?)",
    [EMAIL, "other-synthetic-pair", new Date(Date.now() + 60_000)],
  );
  await admin.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'local_canary_proof')",
    [await suppressionHmac(EMAIL, KEY)],
  );
  await request(link);
  expect(await count("Session")).toBe(0);
  const [remaining] = await admin.execute<Array<mysql.RowDataPacket & { token: string }>>(
    "SELECT token FROM egghead_VerificationToken WHERE identifier=?",
    [EMAIL],
  );
  expect(remaining.map((row) => row.token)).toEqual(["other-synthetic-pair"]);
  await admin.execute("UPDATE egghead_ErasureSuppression SET liftedAt=NOW(3)");
  await request(link);
  expect(await (await request("session")).json()).toBeNull();
  expect(await count("Session")).toBe(0);
  expect(await linkRows()).toBe(1);
});
it.each([-5000, 5000])(
  "a replacement before first click refuses with %sms app-clock skew",
  async (skew) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + skew);
    await signIn(EMAIL);
    clock.mockRestore();
    const link = links.at(-1);
    if (!link) throw new Error("Missing synthetic link");
    await admin.execute("DELETE FROM egghead_User");
    await admin.execute(
      "INSERT INTO egghead_User (id,email,fields) VALUES ('replacement',?,'{}')",
      [EMAIL],
    );
    const refused = await request(link);
    expect(refused.headers.get("location")).toBe(`${BASE}/login?error=Verification`);
    expect(await (await request("session")).json()).toBeNull();
    expect(await count("Session")).toBe(0);
    expect(await linkRows()).toBe(0);
    await request(link);
    expect(await (await request("session")).json()).toBeNull();
    expect(await count("Session")).toBe(0);
  },
);
it("an address gets three links in the window, the last one still works, and later it can ask again", async () => {
  await signIn(EMAIL);
  await signIn(EMAIL);
  await signIn(EMAIL);
  expect(fetches).toBe(3);
  const last = links.at(-1);
  if (!last) throw new Error("Missing synthetic link");
  const refused = await signIn(EMAIL);
  // The browser is told the same; only the mail and the link are missing.
  expect(refused.status).toBe(302);
  expect(fetches).toBe(3);
  expect(await sendMarks()).toBe(3);
  expect(await linkRows()).toBe(6);
  // Every link outlives the window, so there is always one that works.
  expect(
    await tokenRows(
      `token NOT LIKE 'sent-%' AND expires <= DATE_ADD(NOW(), INTERVAL ${LINK_WINDOW_MS / 1000} SECOND)`,
    ),
  ).toBe(0);
  await request(last);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "physical-member" },
  });
  cookies.clear();
  // By the server's clock: this session isn't in UTC, the app's own is.
  await admin.execute(
    "UPDATE egghead_VerificationToken SET expires=DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE token LIKE 'sent-%'",
  );
  await signIn(EMAIL);
  expect(fetches).toBe(4);
  expect(await sendMarks()).toBe(3);
});
it("a sign-in email the mail service refuses isn't counted; one that may have gone is", async () => {
  mailStatus = 422;
  await mapInOrder([1, 2, 3, 4], () => signIn(EMAIL));
  expect(await sendMarks()).toBe(0);
  mailStatus = 500;
  await signIn(EMAIL);
  mailStatus = 200;
  mailFails = true;
  await signIn(EMAIL);
  expect(await sendMarks()).toBe(2);
  mailFails = false;
  expect(fetches).toBe(0);
  await signIn(EMAIL);
  await signIn(EMAIL);
  expect(fetches).toBe(1);
});
/** The marker of one press of the sign-up form's button, as send-window.ts names it. */
const pressMark = (state: "held" | "sent", name: string) =>
  createHash("sha256").update(`${state}:${name}`).digest("hex");
it("the marker for an email about to go gives up after two seconds, and its place in the pool is free", async () => {
  const { emailLimit } = await import("../../src/coursebuilder/send-window");
  const { getAuthMysqlPool } = await import("../../src/db/auth-database");
  const { withLoginOnlyDeferredWork, deferLoginOnlyToken, deferLoginOnlyDelivery } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  // As the sign-up's start runs, after the answer.
  const asDeferred = async (work: () => Promise<void>) => {
    await withLoginOnlyDeferredWork(async () => {
      deferLoginOnlyToken(async () => {
        await work();
        return false;
      });
      deferLoginOnlyDelivery(() => {});
    });
    await flushAfter();
  };
  const start = new Date();
  const holder = await mysql.createConnection({
    uri: process.env["LOGIN_CANARY_MYSQL_URL"] ?? "",
    timezone: "Z",
  });
  const waits: number[] = [];
  // One more than the pool has places, so a place that stays taken would show.
  const stuck = ["stuck-press-1", "stuck-press-2", "stuck-press-3"];
  const later = ["later-press-1", "later-press-2", "later-press-3"];
  try {
    await asDeferred(async () => {
      const auth = () => getAuthMysqlPool("deferred-token");
      const limits = await mapInOrder(stuck, async (name) => {
        const limit = emailLimit(auth());
        expect(await limit.first(name, EMAIL, start)).toBe(true);
        return limit;
      });
      const [held] = await admin.query<Array<mysql.RowDataPacket & { identifier: string }>>(
        "SELECT DISTINCT identifier FROM egghead_VerificationToken",
      );
      expect(held).toHaveLength(1);
      // Another transaction holds the rows they are about to save, so saving them waits.
      await holder.beginTransaction();
      await mapInOrder(stuck, (name) =>
        holder.execute(
          "INSERT INTO egghead_VerificationToken (identifier, token, expires) VALUES (?, ?, ?)",
          [held[0]?.identifier ?? "", pressMark("sent", name), start],
        ),
      );
      await Promise.all(
        limits.map(async (limit) => {
          const before = performance.now();
          await limit.sent(start);
          waits.push(performance.now() - before);
        }),
      );
      // Still held. `first` says yes without a database too, so only the rows below prove it.
      await Promise.all(later.map((name) => emailLimit(auth()).first(name, EMAIL, start)));
      await holder.rollback();
    });
    expect(waits).toHaveLength(stuck.length);
    expect(Math.min(...waits)).toBeGreaterThan(1900);
    expect(Math.max(...waits)).toBeLessThan(5000);
    const marks = later.map((name) => pressMark("held", name));
    const [saved] = await admin.query<mysql.RowDataPacket[]>(
      "SELECT token FROM egghead_VerificationToken WHERE token IN (?)",
      [marks],
    );
    expect(saved).toHaveLength(later.length);
  } finally {
    await holder.end();
  }
}, 20_000);
it("a sign-in link that can't be saved isn't counted", async () => {
  // The binding row needs its own insert; a trigger refuses only that one.
  await admin.query(
    "CREATE TRIGGER refuse_binding BEFORE INSERT ON egghead_VerificationToken FOR EACH ROW BEGIN IF NEW.identifier LIKE 'login-only-user:%' THEN SIGNAL SQLSTATE '45000'; END IF; END",
  );
  try {
    await signIn(EMAIL);
  } finally {
    await admin.query("DROP TRIGGER refuse_binding");
  }
  expect(fetches).toBe(0);
  expect(await sendMarks()).toBe(0);
  expect(await linkRows()).toBe(0);
});
it("a send limit's marker can't be used as a sign-in link", async () => {
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  const [rows] = await admin.query<
    Array<mysql.RowDataPacket & { identifier: string; token: string }>
  >("SELECT identifier,token FROM egghead_VerificationToken WHERE token LIKE 'sent-%'");
  const [marker] = rows;
  if (!marker || rows.length !== 1) throw new Error("Expected one marker");
  await mapInOrder([marker.identifier, EMAIL], async (email) => {
    const forged = new URL(link);
    forged.searchParams.set("email", email);
    forged.searchParams.set("token", marker.token);
    await request(forged.href);
    expect(await (await request("session")).json()).toBeNull();
  });
  expect(await sendMarks()).toBe(1);
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  // Even past Auth.js, which looks up only hashed tokens, it names nobody.
  await expect(authConfig.adapter?.useVerificationToken?.(marker)).resolves.toBeNull();
  expect(await count("Session")).toBe(0);
  await request(link);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "physical-member" },
  });
});
it("the physical binding row cannot be used as a sign-in token", async () => {
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  const [rows] = await admin.execute<
    Array<mysql.RowDataPacket & { identifier: string; token: string }>
  >(
    "SELECT identifier,token FROM egghead_VerificationToken WHERE identifier <> ? AND token NOT LIKE 'sent-%'",
    [EMAIL],
  );
  const binding = rows[0];
  if (!binding) throw new Error("Missing physical binding");
  expect(binding.identifier).not.toContain("@");
  expect(binding.token).toBe("physical-member");
  const { authConfig } = await import("../../src/coursebuilder/auth-config");
  await expect(authConfig.adapter?.useVerificationToken?.(binding)).resolves.toBeNull();
  const forged = new URL(link);
  forged.searchParams.set("email", binding.identifier);
  forged.searchParams.set("token", binding.token);
  await request(forged.href);
  expect(await (await request("session")).json()).toBeNull();
  expect(await linkRows()).toBe(2);
  await request(link);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "physical-member" },
  });
  expect(await linkRows()).toBe(0);
});
it("a bound link remains valid with a different token lifetime", async () => {
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  await admin.execute(
    "UPDATE egghead_VerificationToken SET expires=DATE_ADD(NOW(), INTERVAL 10 MINUTE)",
  );
  await request(link);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "physical-member" },
  });
  expect(await linkRows()).toBe(0);
});
it("an unbound token is refused and burned", async () => {
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  await admin.execute("DELETE FROM egghead_VerificationToken WHERE identifier <> ?", [EMAIL]);
  await request(link);
  expect(await (await request("session")).json()).toBeNull();
  expect(await count("Session")).toBe(0);
  expect(await count("VerificationToken")).toBe(0);
});
async function githubSignIn() {
  const json: unknown = await (await request("csrf")).json();
  const csrf = json && typeof json === "object" ? Reflect.get(json, "csrfToken") : null;
  if (typeof csrf !== "string") throw new Error("Missing physical CSRF");
  const start = await request(
    "signin/github",
    new URLSearchParams({ csrfToken: csrf, callbackUrl: `${BASE}/profile` }),
  );
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const answer = await request(`callback/github?${new URLSearchParams({ code: "c", state })}`);
  const session: unknown = await (await request("session")).json();
  return { location: answer.headers.get("location"), session };
}
async function seedSecondMember(email: string) {
  await admin.execute(
    "INSERT INTO egghead_User (id,email,fields,createdAt) VALUES ('physical-second',?,'{}','2026-12-01 00:00:00')",
    [email],
  );
}
function seedGithubLink(userId: string) {
  return admin.execute(
    "INSERT INTO egghead_Account (userId,type,provider,providerAccountId) VALUES (?,'oauth','github',?)",
    [userId, String(GITHUB_ID)],
  );
}
const NO_MEMBER = `${BASE}/login?error=GithubNoMember`;
it.each([1, 2])("GitHub matches a verified address and writes no link (sign-in %i)", async () => {
  githubEmails = ["physical-unknown@example.test", EMAIL.toUpperCase()];
  expect(await githubSignIn()).toMatchObject({
    location: `${BASE}/profile`,
    session: { user: { id: "physical-member", email: EMAIL } },
  });
  expect(await count("Account")).toBe(0);
  expect(await count("User")).toBe(1);
  expect(await count("Session")).toBe(1);
});
it("a GitHub sign-in ends the session it replaces in that browser", async () => {
  await githubSignIn();
  await seedSecondMember("physical-second@example.test");
  githubEmails = ["physical-second@example.test"];
  expect(await githubSignIn()).toMatchObject({ session: { user: { id: "physical-second" } } });
  expect(await count("Session")).toBe(1);
});
it("a GitHub link decides when the verified address belongs to another member", async () => {
  await seedSecondMember("physical-second@example.test");
  await seedGithubLink("physical-second");
  expect(await githubSignIn()).toMatchObject({
    location: `${BASE}/profile`,
    session: { user: { id: "physical-second" } },
  });
  expect(await count("Account")).toBe(1);
});
it("a GitHub sign-in leaves its time on the member, and signing out doesn't take it away", async () => {
  await admin.execute("UPDATE egghead_User SET fields=? WHERE id='physical-member'", [
    '{"legacyRailsUserId":"42","nested":{"kept":[1]}}',
  ]);
  await seedGithubLink("physical-member");
  expect(await githubSignIn()).toMatchObject({ session: { user: { id: "physical-member" } } });
  const json: unknown = await (await request("csrf")).json();
  const csrf = json && typeof json === "object" ? Reflect.get(json, "csrfToken") : null;
  await request("signout", new URLSearchParams({ csrfToken: String(csrf) }));
  expect(await count("Session")).toBe(0);
  const [accounts] = await admin.query<mysql.RowDataPacket[]>(
    "SELECT userId, access_token FROM egghead_Account",
  );
  expect(accounts).toEqual([{ userId: "physical-member", access_token: null }]);
  const [users] = await admin.query<mysql.RowDataPacket[]>(
    "SELECT fields, legacyRailsUserId FROM egghead_User",
  );
  expect(users).toEqual([
    {
      fields: {
        legacyRailsUserId: "42",
        nested: { kept: [1] },
        githubSignedInAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      },
      legacyRailsUserId: "42",
    },
  ]);
});
async function disconnectGithub(sessionToken: string) {
  const { disconnectMemberGithub } = await import("../../src/server/login-only-github");
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  return withLoginOnlyRequestPhase(async () =>
    disconnectMemberGithub({
      actorUserId: "physical-member",
      profileUserId: "physical-member",
      emailSignInAvailable: true,
      sessionToken,
    }),
  );
}
async function githubBox() {
  const { getPrivateAccountProfile } = await import("../../src/profile/data");
  const profile = await getPrivateAccountProfile({
    actorUserId: "physical-member",
    profileUserId: "physical-member",
    requestCountry: null,
    emailAuthConfigured: true,
  });
  return profile?.memberGithub;
}
it.each([
  ["an empty object", "{}", {}],
  ["no value", null, {}],
  ["other keys", '{"legacyRailsUserId":"42","nested":{"kept":[1]}}', undefined],
])("Disconnect keeps the member's other fields: %s", async (_kind, fields, kept) => {
  await admin.execute("UPDATE egghead_User SET fields=? WHERE id='physical-member'", [fields]);
  await seedSecondMember("physical-second@example.test");
  await seedGithubLink("physical-member");
  await admin.execute(
    "INSERT INTO egghead_Account (userId,type,provider,providerAccountId) VALUES ('physical-member','oauth','egghead','1'),('physical-second','oauth','github','1')",
  );
  await admin.execute(
    "INSERT INTO egghead_Session (sessionToken,userId,expires) VALUES ('here','physical-member','2037-01-01'),('elsewhere','physical-member','2037-01-01'),('theirs','physical-second','2037-01-01')",
  );
  expect(await githubBox()).toBe("connected");
  expect(await disconnectGithub("here")).toEqual({ status: "disconnected" });
  expect(await githubBox()).toBe("disconnected");
  const [users] = await admin.query<mysql.RowDataPacket[]>(
    "SELECT id, fields, legacyRailsUserId FROM egghead_User ORDER BY id",
  );
  expect(users).toEqual([
    {
      id: "physical-member",
      fields: {
        ...(kept ?? JSON.parse(fields ?? "{}")),
        githubDisconnectedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
      },
      legacyRailsUserId: kept ? null : "42",
    },
    { id: "physical-second", fields: {}, legacyRailsUserId: null },
  ]);
  const [accounts] = await admin.query<mysql.RowDataPacket[]>(
    "SELECT userId, provider FROM egghead_Account ORDER BY userId",
  );
  expect(accounts).toEqual([
    { userId: "physical-member", provider: "egghead" },
    { userId: "physical-second", provider: "github" },
  ]);
  const [sessions] = await admin.query<mysql.RowDataPacket[]>(
    "SELECT sessionToken FROM egghead_Session ORDER BY sessionToken",
  );
  expect(sessions.map((row): unknown => row["sessionToken"])).toEqual(["here", "theirs"]);
  // GitHub no longer signs them in, even with a link stored later. Email does.
  await seedGithubLink("physical-member");
  expect(await githubSignIn()).toEqual({ location: NO_MEMBER, session: null });
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  await request(link);
  expect(await (await request("session")).json()).toMatchObject({
    user: { id: "physical-member" },
  });
});
/** Wait until one statement is held up by another transaction's lock. */
async function oneLockWait() {
  await vi.waitFor(
    async () => {
      const [rows] = await admin.query<Array<mysql.RowDataPacket & { waiting: number }>>(
        "SELECT COUNT(*) AS waiting FROM performance_schema.data_lock_waits",
      );
      expect(Number(rows[0]?.waiting)).toBe(1);
    },
    { timeout: 5000 },
  );
}
it("a GitHub sign-in waits for a Disconnect already under way, then is refused", async () => {
  // Hold the member's row as an unfinished Disconnect does, then let it finish.
  await admin.beginTransaction();
  await admin.execute(
    "UPDATE egghead_User SET fields=JSON_SET(fields,'$.githubDisconnectedAt','x') WHERE id='physical-member'",
  );
  const answer = githubSignIn();
  try {
    await oneLockWait();
  } finally {
    await admin.commit();
  }
  expect(await answer).toEqual({
    location: `${BASE}/login?error=OAuthCallbackError`,
    session: null,
  });
  expect(await count("Session")).toBe(0);
});
it("a Disconnect waits for a sign-in already under way, then ends its session", async () => {
  const store = (token: string) =>
    admin.execute(
      "INSERT INTO egghead_Session (sessionToken,userId,expires) VALUES (?,'physical-member','2037-01-01')",
      [token],
    );
  await store("here");
  // As a sign-in does: lock the member's row, then store a session. The session
  // comes after the Disconnect has started, so it must take that lock first too.
  await admin.beginTransaction();
  await admin.query("SELECT id FROM egghead_User WHERE id='physical-member' FOR UPDATE");
  const answer = disconnectGithub("here");
  try {
    await oneLockWait();
    await store("late");
  } finally {
    await admin.commit();
  }
  expect(await answer).toEqual({ status: "disconnected" });
  const [sessions] = await admin.query<mysql.RowDataPacket[]>(
    "SELECT sessionToken FROM egghead_Session",
  );
  expect(sessions).toEqual([{ sessionToken: "here" }]);
});
it.each(["SELECT", "DELETE"])(
  "a Disconnect without %s on the links changes nothing",
  async (privilege) => {
    const table = "login_canary_test.egghead_Account";
    await seedGithubLink("physical-member");
    await admin.execute(
      "INSERT INTO egghead_Session (sessionToken,userId,expires) VALUES ('here','physical-member','2037-01-01'),('elsewhere','physical-member','2037-01-01')",
    );
    await admin.query(`REVOKE ${privilege} ON ${table} FROM 'canary_auth'@'%'`);
    try {
      await expect(disconnectGithub("here")).rejects.toMatchObject({
        code: expect.stringMatching(/ACCESS_DENIED/),
      });
    } finally {
      await admin.query(`GRANT ${privilege} ON ${table} TO 'canary_auth'@'%'`);
    }
    expect(await githubBox()).toBe("connected");
    expect([await count("Account"), await count("Session")]).toEqual([1, 2]);
  },
);
it("saves a display name on the auth login, or changes nothing", async () => {
  await seedSecondMember("physical-second@example.test");
  await admin.query("UPDATE egghead_User SET name='Before', fields='{\"kept\":[1]}'");
  const { saveMemberName } = await import("../../src/server/login-only-profile");
  const { updatePrivateProfileName } = await import("../../src/profile/data");
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  const owner = { actorUserId: "physical-member", profileUserId: "physical-member" };
  const save = async (name: string) =>
    withLoginOnlyRequestPhase(async () => saveMemberName({ ...owner, name }));
  const refusal = { code: expect.stringMatching(/ACCESS_DENIED/) };
  const names = async () => {
    const [rows] = await admin.query<mysql.RowDataPacket[]>(
      "SELECT name, fields FROM egghead_User ORDER BY id",
    );
    return rows.map(({ name, fields }): unknown => [name, fields]);
  };
  // The content login cannot do it.
  await expect(updatePrivateProfileName({ ...owner, name: "After" })).rejects.toMatchObject(
    refusal,
  );
  await save("Åsa 🥚");
  // The same name again changes no row, and still counts as saved.
  await save("Åsa 🥚");
  const stored = [
    ["Åsa 🥚", { kept: [1] }],
    ["Before", { kept: [1] }],
  ];
  expect(await names()).toEqual(stored);
  await admin.query("REVOKE UPDATE (name) ON egghead_User FROM 'canary_auth'@'%'");
  try {
    await expect(save("After")).rejects.toMatchObject(refusal);
  } finally {
    await admin.query("GRANT UPDATE (name) ON egghead_User TO 'canary_auth'@'%'");
  }
  expect(await names()).toEqual(stored);
});
it("the auth login still cannot write a link or another member column", async () => {
  const auth = await mysql.createConnection(process.env["AUTH_DATABASE_URL"] ?? "");
  try {
    const refused = [
      "INSERT INTO egghead_Account (userId,type,provider,providerAccountId) VALUES ('a','oauth','github','2')",
      "UPDATE egghead_Account SET userId='a'",
      "UPDATE egghead_User SET email='a@example.test'",
      "UPDATE egghead_User SET role='admin'",
      "DELETE FROM egghead_User",
    ].map((statement) =>
      expect(auth.query(statement)).rejects.toMatchObject({
        code: expect.stringMatching(/ACCESS_DENIED/),
      }),
    );
    await Promise.all(refused);
  } finally {
    await auth.end();
  }
});
const REFUSED = ["unknown", "look-alike", "two members", "suppressed", "linked and suppressed"];
it.each([...REFUSED, "erased, link left behind"])(
  "GitHub refuses with one answer and writes nothing: %s",
  async (kind) => {
    if (kind.startsWith("erased")) await seedGithubLink("physical-erased");
    if (kind.startsWith("erased")) githubEmails = ["physical-erased@example.test"];
    if (kind === "unknown") githubEmails = ["physical-unknown@example.test"];
    // The database's own comparison matches this one to the member.
    if (kind === "look-alike") githubEmails = ["physical-mémber@example.test"];
    if (kind === "two members") {
      await seedSecondMember("physical-second@example.test");
      githubEmails = [EMAIL, "physical-second@example.test"];
    }
    if (kind.includes("suppressed"))
      await admin.execute(
        "INSERT INTO egghead_ErasureSuppression (hmac,source) VALUES (?,'local_canary_proof')",
        [await suppressionHmac(EMAIL, KEY)],
      );
    if (kind === "linked and suppressed") {
      await seedGithubLink("physical-member");
      githubEmails = ["physical-unknown@example.test"];
    }
    expect(await githubSignIn()).toEqual({ location: NO_MEMBER, session: null });
    expect(await count("Session")).toBe(0);
    expect(JSON.stringify(safeLogs)).not.toContain("example.test");
  },
);
it("auth reads UTC instants when the MySQL default and admin session are non-UTC", async () => {
  await admin.execute("UPDATE egghead_User SET emailVerified='2030-01-01 00:00:00' WHERE email=?", [
    EMAIL,
  ]);
  const { getAuthCourseBuilderAdapter } = await import("../../src/db/adapter");
  const { withLoginOnlyRequestPhase } =
    await import("../../src/coursebuilder/login-only-deferred-work");
  const user = await withLoginOnlyRequestPhase(async () =>
    getAuthCourseBuilderAdapter().getUserByEmail?.(EMAIL),
  );
  expect(user?.emailVerified).toEqual(new Date("2030-01-01T07:00:00.000Z"));
});
it("a link refused for a now-missing user is burned before a replacement identity can exist", async () => {
  await signIn(EMAIL);
  const link = links.at(-1);
  if (!link) throw new Error("Missing synthetic link");
  await admin.execute("DELETE FROM egghead_User");
  await request(link);
  expect(await linkRows()).toBe(0);
  expect(await count("Session")).toBe(0);
  await admin.execute("INSERT INTO egghead_User (id,email,fields) VALUES ('replacement',?,'{}')", [
    EMAIL,
  ]);
  await request(link);
  expect(await (await request("session")).json()).toBeNull();
  expect(await count("Session")).toBe(0);
});
