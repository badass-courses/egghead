import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import type { PoolOptions } from "mysql2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "../../src/app/api/marketing/cio/route";
import { marketingOptOut } from "../../src/db/marketing-opt-out";
import { allowedListStatement } from "../../src/marketing/list-database";
import { mailPost, unsubscribePage } from "../../src/marketing/page-routes";
import { WEB_PROJECT } from "../../src/subscriptions/production";

/** The pool the code asks for is recorded, and so is what is sent to it. */
const driver = vi.hoisted(() => ({
  asked: new Array<PoolOptions>(),
  sent: new Array<string>(),
  onConnection: (_connection: unknown): void => undefined,
}));
vi.mock("mysql2/promise", async (importOriginal) => {
  const real = await importOriginal<typeof import("mysql2/promise")>();
  class Connection {
    query = async ({ sql }: { sql: string }) => {
      driver.sent.push(sql);
      return [[], []];
    };
    release = () => driver.sent.push("release");
    destroy = () => driver.sent.push("destroy");
  }
  class Pool extends Connection {
    pool = {
      on: (_event: string, work: (connection: unknown) => void) => {
        driver.onConnection = work;
      },
    };
    getConnection = async () => new Connection();
  }
  const createPool = (options: PoolOptions) => {
    driver.asked.push(options);
    return new Pool();
  };
  return { ...real, default: { ...real, createPool } };
});
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: async () => null }));

const HOST = "synthetic.connect.psdb.cloud";
const login = (user: string, database = "egghead", host = HOST) =>
  `mysql://${user}:synthetic-password@${host}/${database}?sslaccept=strict`;
const LIVE = {
  EGGHEAD_RUNTIME: "production",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_ID: WEB_PROJECT,
  DATABASE_URL: login("reader"),
  AUTH_DATABASE_URL: login("auth"),
  MARKETING_LIST_DATABASE_URL: login("list"),
};
const REFUSED = new Error("Marketing list configuration is unavailable");
let alarms: string[];

/** A fresh copy of the code: the pool is kept for the life of the module. */
async function load(env: Record<string, string | undefined> = {}) {
  for (const [name, value] of Object.entries({ ...LIVE, ...env })) vi.stubEnv(name, value);
  vi.resetModules();
  return import("../../src/marketing/list-database");
}
beforeEach(() => {
  driver.asked.length = 0;
  driver.sent.length = 0;
  alarms = [];
  vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    alarms.push(line.join(" "));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("the login", () => {
  it("opens the live primary once, in UTC", async () => {
    const { getMarketingListDatabase } = await load();
    expect(getMarketingListDatabase()).toBe(getMarketingListDatabase());
    expect(driver.asked).toEqual([
      {
        host: HOST,
        port: 3306,
        user: "list",
        password: "synthetic-password",
        database: "@primary",
        ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
        timezone: "Z",
        connectionLimit: 4,
        connectTimeout: 5_000,
        queueLimit: 50,
        multipleStatements: false,
        stream: expect.any(Function),
      },
    ]);
    const query = vi.fn();
    driver.onConnection({ query });
    expect(query).toHaveBeenCalledWith("SET time_zone = '+00:00'", expect.any(Function));
    expect(alarms).toEqual([]);
  });

  it.each([
    ["no login", { MARKETING_LIST_DATABASE_URL: undefined }],
    ["an empty one", { MARKETING_LIST_DATABASE_URL: "" }],
    ["not a URL", { MARKETING_LIST_DATABASE_URL: "synthetic-password" }],
    ["no name", { MARKETING_LIST_DATABASE_URL: `mysql://:synthetic-password@${HOST}/egghead` }],
    ["no password", { MARKETING_LIST_DATABASE_URL: `mysql://list@${HOST}/egghead` }],
    ["another database", { MARKETING_LIST_DATABASE_URL: login("list", "other") }],
    [
      "another host",
      { MARKETING_LIST_DATABASE_URL: login("list", "egghead", "other.connect.psdb.cloud") },
    ],
    ["a local host", { MARKETING_LIST_DATABASE_URL: login("list", "egghead", "127.0.0.1") }],
    ["the reader's login", { MARKETING_LIST_DATABASE_URL: login("reader") }],
    ["the sign-in login", { MARKETING_LIST_DATABASE_URL: login("auth") }],
    ["a name that can't be decoded", { MARKETING_LIST_DATABASE_URL: login("abc%zz") }],
    ["the progress login", { PROGRESS_WRITER_DATABASE_URL: login("list") }],
    ["the membership login", { SUBSCRIPTION_WRITER_DATABASE_URL: login("list") }],
    ["a shared login written another way", { AUTH_DATABASE_URL: login("%6Cist") }],
    ["the grant login", { GRANT_WRITER_DATABASE_URL: login("list") }],
    ["the grant map login", { GRANT_MAP_PROVISION_DATABASE_URL: login("list") }],
    ["the grant smoke login", { GRANT_PS_SMOKE_DATABASE_URL: login("list") }],
    ["the renewal login", { RENEWAL_DATABASE_URL: login("list") }],
    ["the renewal reader", { RENEWAL_READER_DATABASE_URL: login("list") }],
    ["the Stripe shadow login", { STRIPE_SHADOW_DATABASE_URL: login("list") }],
    ["a preview", { VERCEL_ENV: "preview" }],
    ["another project", { VERCEL_PROJECT_ID: "prj_other" }],
    ["read-only mode", { EGGHEAD_DB_READ_ONLY: "session" }],
    ["beta", { EGGHEAD_RUNTIME: "beta", EGGHEAD_BETA_DB_APPROVED: "true" }],
  ])("is refused with an alarm, and nothing else is tried: %s", async (_why, env) => {
    const { getMarketingListDatabase } = await load(env);
    expect(getMarketingListDatabase).toThrow(REFUSED);
    expect(driver.asked).toEqual([]);
    expect(alarms).toEqual(["marketing_list_login count=1 alert=marketing-list-login"]);
  });

  it("isn't stopped by a typo in another login", async () => {
    const { getMarketingListDatabase } = await load({ RENEWAL_DATABASE_URL: login("abc%zz") });
    getMarketingListDatabase();
    expect(driver.asked.map(({ user }) => user)).toEqual(["list"]);
    expect(alarms).toEqual([]);
  });

  it("is the shared database in a local run, or a local one of its own", async () => {
    const local = "mysql://root:root@127.0.0.1:3307/coursebuilder_test";
    const shared = await load({
      EGGHEAD_RUNTIME: "local",
      DATABASE_URL: local,
      MARKETING_LIST_DATABASE_URL: undefined,
    });
    shared.getMarketingListDatabase();
    expect(driver.asked.map(({ user }) => user)).toEqual(["root"]);
    const own = await load({
      EGGHEAD_RUNTIME: "local",
      DATABASE_URL: local,
      MARKETING_LIST_DATABASE_URL: local.replace("root:", "list:"),
    });
    own.getMarketingListDatabase();
    expect(driver.asked.map(({ user }) => user)).toEqual(["root", "list"]);
    const live = await load({ EGGHEAD_RUNTIME: "local", DATABASE_URL: local });
    expect(live.getMarketingListDatabase).toThrow("Refusing non-local MySQL URL");
  });
});

describe("the entries", () => {
  const origin = "https://egghead.io";
  const unsubscribe = () =>
    mailPost(
      new Request(`${origin}/api/marketing/unsubscribe`, {
        method: "POST",
        headers: { origin, "content-type": "application/x-www-form-urlencoded" },
        body: "cio_id=co_123456789abcd",
      }),
      "unsubscribe",
    );
  const live = (env: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries({ ...LIVE, ...env })) vi.stubEnv(name, value);
  };

  it("never ask for the login while their switches are off", async () => {
    live({ MARKETING_LIST_DATABASE_URL: undefined });
    expect((await unsubscribe()).status).toBe(404);
    expect(unsubscribePage(new Request(`${origin}/unsubscribed`)).status).toBe(404);
    const notice = new Request(`${origin}/api/marketing/cio`, { method: "POST", body: "{}" });
    expect((await POST(notice)).status).toBe(404);
    expect(alarms).toEqual([]);
    expect(driver.asked).toEqual([]);
  });

  it("answer an unsaved unsubscribe with 500 and an alarm that names the login", async () => {
    live({
      MARKETING_LIST_DATABASE_URL: undefined,
      EGGHEAD_MARKETING_PAGES: "true",
      EGGHEAD_MARKETING_OPT_OUT: "true",
    });
    expect((await unsubscribe()).status).toBe(500);
    expect(alarms).toEqual([
      "marketing_list_login count=1 alert=marketing-list-login",
      "marketing_page_failed count=1 alert=marketing-save",
    ]);
    expect(driver.asked).toEqual([]);
  });

  it("answer an unsaved report with 500 and the same alarm", async () => {
    live({
      MARKETING_LIST_DATABASE_URL: undefined,
      EGGHEAD_MARKETING_CIO_REPORTS: "true",
      EGGHEAD_MARKETING_OPT_OUT: "true",
      CUSTOMERIO_WEBHOOK_SIGNING_KEY: "synthetic-signing",
      EGGHEAD_MARKETING_HMAC_KEY: "synthetic-marketing",
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({
      event_id: "notice",
      metric: "unsubscribed",
      timestamp: Number(timestamp),
      data: { recipient: "member@example.invalid", customer_id: "co_123456789abcd" },
    });
    const signature = createHmac("sha256", "synthetic-signing")
      .update(`v0:${timestamp}:${body}`)
      .digest("hex");
    const headers = {
      "content-type": "application/json",
      "x-cio-signature": signature,
      "x-cio-timestamp": timestamp,
    };
    const notice = new Request(`${origin}/api/marketing/cio`, { method: "POST", body, headers });
    expect((await POST(notice)).status).toBe(500);
    expect(alarms).toEqual([
      "marketing_list_login count=1 alert=marketing-list-login",
      "marketing_report count=1 alert=marketing-report-retry",
    ]);
    expect(driver.asked).toEqual([]);
  });
});

describe("the statements", () => {
  it.each([
    "begin",
    "commit",
    "rollback",
    "set transaction isolation level read committed",
    "select `id` from `egghead_MarketingOptOut` where `egghead_MarketingOptOut`.`id` = ? for update",
    "SELECT identifier FROM egghead_MarketingOptOut\n  WHERE id='marketing-key-v1' FOR SHARE",
    "select `id` from `egghead_User` where `id` = ? for update",
    "select 1 from `egghead_MemberEmailChange` for update",
    "select 1 from `egghead_ErasureSuppression` for share",
    // The mail links of the old site.
    "select 1 from `egghead_MarketingDeliveryLink` where `deliveryHash` = ? for share",
    "SELECT suppressionKeyFingerprint FROM egghead_LegacyIdentityIndexLock WHERE id=1 FOR SHARE",
    "SELECT 1 FROM egghead_MarketingOptOut FORCE INDEX (MarketingOptOut_refused) WHERE source='x' LIMIT 100",
    "insert into `egghead_MarketingOptOut` (`id`) values (?) on duplicate key update `id` = `id`",
    "insert into `egghead_MarketingSavedChoice` (`cioId`) values (?)",
    "update `egghead_MarketingOptOut` set `endedAt` = UTC_TIMESTAMP(3) where `id` = ?",
  ])("allow %s", (statement) => {
    expect(allowedListStatement(statement)).toBe(true);
  });

  it.each([
    "delete from `egghead_MarketingOptOut` where `id` = ?",
    "update `egghead_MarketingOptOut` set `endedAt` = null",
    "update `egghead_User` set `email` = ? where `id` = ?",
    "update `egghead_ErasureSuppression` set `liftedAt` = null where `hmac` = ?",
    "update `egghead_MarketingDeliveryLink` set `sameAddress` = 1 where `deliveryHash` = ?",
    "update `egghead_MarketingOptOut`, `egghead_User` set `email` = ? where `id` = ?",
    "update `egghead_MarketingOptOut` join `egghead_User` set `email` = ? where 1",
    "insert into `egghead_User` (`id`) values (?)",
    "insert into `egghead_MarketingOptOut` (`id`) select `id` from `egghead_Purchase`",
    "replace into `egghead_MarketingOptOut` (`id`) values (?)",
    "select * from `egghead_Purchase`",
    "select * from `egghead_User`, `egghead_Purchase`",
    "select * from `egghead_User` `u`, `egghead_Purchase` `p`",
    "select * from `egghead_User` inner join `egghead_Purchase` on 1",
    "select (select `token` from `egghead_Session` limit 1) from `egghead_User`",
    "select * from information_schema.tables",
    "select * from `egghead_User` into outfile '/x'",
    "select * from `egghead_User`; delete from `egghead_User`",
    "select * from `egghead_User` -- x",
    "select * from `egghead_User` /* x */",
    "select 1",
    "drop table `egghead_MarketingOptOut`",
    "truncate table `egghead_MarketingOptOut`",
    "set session sql_mode = ''",
    "call x()",
    "",
  ])("refuse %s", (statement) => {
    expect(allowedListStatement(statement)).toBe(false);
  });

  it("are checked in a transaction too, and a refused one is rolled back", async () => {
    const { getMarketingListDatabase } = await load();
    const list = getMarketingListDatabase();
    const outside = new Error("Statement outside the marketing list");
    await expect(list.delete(marketingOptOut).where(eq(marketingOptOut.id, "x"))).rejects.toThrow(
      outside,
    );
    expect(driver.sent).toEqual([]);
    await expect(
      list.transaction((tx) => tx.delete(marketingOptOut).where(eq(marketingOptOut.id, "x"))),
    ).rejects.toThrow(outside);
    expect(driver.sent).toEqual(["begin", "rollback", "release"]);
    // Drizzle hasn't started its cleanup yet when it sends this one.
    driver.sent.length = 0;
    await expect(
      list.transaction(async () => {}, { isolationLevel: "serializable" }),
    ).rejects.toThrow(outside);
    expect(driver.sent).toEqual(["destroy"]);
  });
});
