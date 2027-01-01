// The site's own login can only read here, as on live. Everything that saves,
// locks or looks up a choice goes in through its real entry. One that saves or
// locks through the site's login is refused by MySQL, and after each test nobody
// may have asked for that login at all, which covers those that only read. Needs MARKETING_MYSQL_URL on a disposable `marketing_test`.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { InngestTestEngine } from "@inngest/test";

import { liftColumns, suppressionTable } from "../../../scripts/marketing-lift-fixture";
import { useSiteLogins } from "../../../scripts/marketing-logins";
import { POST } from "../src/app/api/marketing/cio/route";
import { closeEggheadDatabase, getEggheadDatabase } from "../src/db/adapter";
import { assertLocalDockerDatabaseUrl } from "../src/db/local-docker";
import { marketingOptOut } from "../src/db/marketing-opt-out";
import { inngest } from "../src/inngest/client";
import { marketingRecover } from "../src/inngest/marketing-delivery";
import {
  closeMarketingListDatabase,
  getMarketingListDatabase,
} from "../src/marketing/list-database";
import { markerRow } from "../src/marketing/marker";
import { confirmationPage, mailPost } from "../src/marketing/page-routes";
import { parseReport } from "../src/marketing/report";
import { checkPreference, sealPreference } from "../src/marketing/report-preferences";
import { mapInOrder } from "../src/subscriptions/grants/in-order";
import { runDeliveryJob } from "./content/marketing-delivery-job";
import { marked, relayCall, relaySettings } from "./content/marketing-relay";

const session = vi.hoisted(() => ({ id: "member" }));
const later = vi.hoisted((): Promise<unknown>[] => []);
vi.mock("next/server", () => ({ after: (work: Promise<unknown>) => void later.push(work) }));
vi.mock("../src/db/adapter", { spy: true });
vi.mock("../src/coursebuilder/current-user", () => ({ getCurrentUser: async () => session }));

const origin = "http://localhost:3000";
const contact = "co_123456789abcd";
const email = "member@example.invalid";
const key = "synthetic-marketing";
const signingKey = "synthetic-signing";
const rootUrl = process.env["MARKETING_MYSQL_URL"] ?? "";
const address = () => new URL("/marketing_login_test", rootUrl).href;
const migration = (name: string) =>
  readFileSync(new URL("../src/" + name, import.meta.url), "utf8");
let admin: mysql.Pool;
let alarms: unknown[][];
let sent: unknown[];
let preferences: string;

beforeAll(async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  assert.equal(assertLocalDockerDatabaseUrl(rootUrl).database, "marketing_test");
  const setup = await mysql.createConnection(rootUrl);
  await setup.query("CREATE DATABASE marketing_login_test");
  await setup.end();
  admin = mysql.createPool({ uri: address(), multipleStatements: true });
  await admin.query(migration("marketing/migrations/0001-marketing-opt-out.sql"));
  await admin.query(migration("marketing/migrations/0002-marketing-delivery.sql"));
  await admin.query(migration("marketing/migrations/0003-marketing-delivered.sql"));
  await admin.query(migration("signup/migrations/0004-member-email-change.sql"));
  await admin.query(
    "CREATE TABLE egghead_User (id VARCHAR(255) PRIMARY KEY, email VARCHAR(255) UNIQUE, createdAt DATETIME(3))",
  );
  await admin.query("INSERT INTO egghead_User VALUES ('member',?,'2021-01-01')", [email]);
  await admin.query(suppressionTable);
  await admin.query(liftColumns);
  await useSiteLogins(admin, address());
});
afterAll(async () => {
  await closeMarketingListDatabase();
  await closeEggheadDatabase();
  await admin.end();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  for (const [name, value] of Object.entries({
    NEXT_PUBLIC_APP_URL: origin,
    EGGHEAD_MARKETING_OPT_OUT: "true",
    EGGHEAD_MARKETING_PAGES: "true",
    EGGHEAD_MARKETING_CONFIRM: "true",
    EGGHEAD_MARKETING_CIO_REPORTS: "true",
    EGGHEAD_MARKETING_DELIVERY: "false",
    EGGHEAD_MARKETING_HMAC_KEY: key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-block",
    CUSTOMERIO_WEBHOOK_SIGNING_KEY: signingKey,
    ...relaySettings,
  }))
    vi.stubEnv(name, value);
  await admin.query(
    "DELETE FROM egghead_MarketingSavedChoice; DELETE FROM egghead_MarketingOptOut",
  );
  const { id, eventKey, kind, identifier, source, refusedAt } = markerRow(key);
  await admin.query(
    "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES (?,?,?,?,?,?)",
    [id, eventKey, kind, identifier, source, refusedAt],
  );
  alarms = [];
  sent = [];
  later.length = 0;
  preferences = '{"topics":{"topic_5":false}}';
  vi.spyOn(console, "info").mockReturnValue(undefined);
  vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => void alarms.push(line));
  vi.spyOn(inngest, "send").mockImplementation(async (event: unknown) => {
    sent.push(event);
    return { ids: ["accepted"] };
  });
  customerIo();
});
afterEach(async () => {
  await Promise.all(later);
  // Counted first: putting the mocks back may also forget the calls.
  const asked = vi.mocked(getEggheadDatabase).mock.calls.length;
  vi.mocked(getEggheadDatabase).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(asked).toBe(0);
});

/** One profile, which a stop turns off. */
function customerIo() {
  let unsubscribed = false;
  const identifiers = { id: contact, cio_id: "profile", email };
  const answer = async (url: string, init: RequestInit) => {
    const call = relayCall(url, init);
    if (call.stop) unsubscribed = true;
    if (call.stop) return marked(Response.json({}));
    return marked(
      call.find
        ? Response.json({ results: [{ cio_id: identifiers.cio_id }] })
        : Response.json({
            customer: {
              identifiers,
              unsubscribed,
              attributes: { cio_subscription_preferences: preferences },
            },
          }),
    );
  };
  vi.stubGlobal("fetch", vi.fn(answer));
}

const rows = async (table = "egghead_MarketingOptOut") => {
  const [found] = await admin.query<RowDataPacket[]>("SELECT * FROM ??", [table]);
  return found.filter((row) => row["kind"] !== "key");
};
const kinds = async () => (await rows()).map((row) => String(row["kind"])).toSorted();
const post = (path: "confirm" | "unsubscribe", form: Record<string, string>) =>
  mailPost(
    new Request(`${origin}/api/marketing/${path}`, {
      method: "POST",
      headers: { origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
    }),
    path,
  );
const unsubscribe = () => post("unsubscribe", { cio_id: contact });
const proofIn = async (page: Response) => {
  const proof = /name="proof" value="([^"]+)"/.exec(await page.text())?.[1];
  assert.ok(proof);
  return proof;
};
const notice = (fields: object = { recipient: email }) =>
  JSON.stringify({
    event_id: "notice",
    metric: "unsubscribed",
    timestamp: Math.floor(Date.now() / 1000),
    data: { customer_id: contact, email_address: email, cio_id: "profile", ...fields },
  });
function report(body = notice()) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", signingKey)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  return POST(
    new Request("https://egghead.io/api/marketing/cio", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-cio-signature": signature,
        "x-cio-timestamp": timestamp,
      },
    }),
  );
}

it("has a site login that can neither write the list nor lock it", async () => {
  const site = getEggheadDatabase();
  const denied = { errno: 1142 };
  await expect(site.insert(marketingOptOut).values(markerRow("other"))).rejects.toMatchObject(
    denied,
  );
  await expect(site.select().from(marketingOptOut).for("update")).rejects.toMatchObject(denied);
  expect(await site.select().from(marketingOptOut)).toHaveLength(1);
  vi.mocked(getEggheadDatabase).mockClear();
});

it("passes the operator's check, and the site's own login doesn't", async () => {
  const sql = migration("marketing/list-login-check.sql");
  const check = async (uri: string | undefined) => {
    const connection = await mysql.createConnection({ uri: uri ?? "", multipleStatements: true });
    try {
      return await connection.query(sql);
    } finally {
      await connection.end();
    }
  };
  const before = await rows();
  const [results] = await check(process.env["MARKETING_LIST_DATABASE_URL"]);
  expect(Array.isArray(results) && results[2]).toEqual([{ id: "marketing-key-v1" }]);
  expect(await rows()).toEqual(before);
  await expect(check(process.env["DATABASE_URL"])).rejects.toMatchObject({ errno: 1142 });
});

it("saves an unsubscribe, and the undo takes it back", async () => {
  const page = await unsubscribe();
  expect(page.status).toBe(200);
  expect(await kinds()).toEqual(["address", "contact", "user"]);
  const back = await post("confirm", { proof: await proofIn(page) });
  expect(back.status).toBe(200);
  expect((await rows()).every((row) => row["endReason"] === "click")).toBe(true);
  expect(alarms).toEqual([]);
});

it("offers the way back on /confirmed, and takes it", async () => {
  await unsubscribe();
  const page = await confirmationPage(new Request(`${origin}/confirmed`));
  expect(page.status).toBe(200);
  expect((await post("confirm", { proof: await proofIn(page) })).status).toBe(200);
  const open = (await rows()).filter((row) => row["endedAt"] === null);
  expect(open.map((row) => row["kind"])).toEqual(["contact"]);
  expect(alarms).toEqual([]);
});

it("saves a refusal reported to the receiver", async () => {
  expect((await report()).status).toBe(200);
  expect(await kinds()).toEqual(["address", "cio", "contact"]);
  expect(alarms).toEqual([]);
});

it("saves a preference the check finds, and knows it again", async () => {
  preferences = '{"channels":{"email":false}}';
  const payload = sealPreference(parseReport(Buffer.from(notice({}))));
  expect(await checkPreference(payload)).toBe("saved");
  expect(await kinds()).toEqual(["address", "cio", "contact"]);
  preferences = "";
  expect(await checkPreference(payload, "awaiting-refusal")).toBe("replay");
  expect(alarms).toEqual([]);
});

it("delivers the stop, keeps the choices, and finds one that is left", async () => {
  vi.stubEnv("EGGHEAD_MARKETING_DELIVERY", "true");
  expect((await unsubscribe()).status).toBe(200);
  const refusalId = (await rows()).find((row) => row["kind"] === "contact")?.["id"];
  assert.ok(typeof refusalId === "string");
  await Promise.all(later);
  expect(sent).toContainEqual({ name: "egghead/marketing.deliver", data: { refusalId } });

  const found = await new InngestTestEngine({
    function: marketingRecover,
    steps: [{ id: "Check refusals 0", handler: () => ({ ids: ["accepted"] }) }],
  }).execute();
  expect(found.error).toBeUndefined();
  expect(found.result).toBe(2);

  const { result, error } = await runDeliveryJob({ refusalId }, async () => {});
  expect(error).toBeUndefined();
  expect(result).toBe("delivered");
  const saved = await rows("egghead_MarketingSavedChoice");
  expect(saved.map((row) => [row["cioId"], row["choices"]])).toEqual([
    ["profile", { topics: { topic_5: false } }],
  ]);
  expect((await rows()).find((row) => row["id"] === refusalId)?.["deliveredAt"]).not.toBeNull();
  expect(alarms).toEqual([]);
});

/** The database answers this statement with an error, and the connection stays open. */
async function failing(statement: string) {
  const connection = await admin.getConnection();
  const prototype: unknown = Object.getPrototypeOf(connection);
  connection.release();
  assert.ok(prototype instanceof Object && "query" in prototype);
  const { query } = prototype;
  assert.ok(typeof query === "function");
  let times = 0;
  const spy = vi.fn(function (this: unknown, ...asked: unknown[]): unknown {
    const [options] = asked;
    if (!(options instanceof Object && "sql" in options && options.sql === statement))
      return Reflect.apply(query, this, asked);
    times += 1;
    return Promise.reject(new Error("synthetic refusal"));
  });
  Object.defineProperty(prototype, "query", { value: spy, configurable: true, writable: true });
  return () => {
    Reflect.deleteProperty(prototype, "query");
    return times;
  };
}

it.each([
  ["begin", unsubscribe],
  ["set transaction isolation level read committed", report],
])("still has a connection after `%s` failed five times", async (statement, save) => {
  const works = await failing(statement);
  try {
    // The pool has four, as on live.
    const answers = await mapInOrder([1, 2, 3, 4, 5], async () => (await save()).status);
    expect(answers).toEqual([500, 500, 500, 500, 500]);
  } finally {
    expect(works()).toBe(5);
  }
  expect(await kinds()).toEqual([]);
  expect((await save()).status).toBe(200);
});

/** A save that goes straight to the list, and then does `end`. */
function saveAnd(end: () => void) {
  const { id: _marker, ...row } = markerRow(key);
  return getMarketingListDatabase().transaction(async (tx) => {
    await tx.insert(marketingOptOut).values({ ...row, id: "left", eventKey: "left", kind: "cio" });
    end();
  });
}

it("keeps nothing of a save whose rollback failed", async () => {
  const works = await failing("rollback");
  try {
    const saving = saveAnd(() => {
      throw new Error("changed its mind");
    });
    await expect(saving).rejects.toThrow("synthetic refusal");
  } finally {
    expect(works()).toBe(1);
  }
  // On the same connection this would have kept the row.
  await getMarketingListDatabase().transaction(async () => {});
  expect(await rows()).toEqual([]);
});

it("rolls back a save whose commit failed, and passes its error on", async () => {
  const works = await failing("commit");
  try {
    // Closing the connection here would hide the error behind the rollback's.
    await expect(saveAnd(() => {})).rejects.toThrow("synthetic refusal");
  } finally {
    expect(works()).toBe(1);
  }
  expect(await rows()).toEqual([]);
  expect((await unsubscribe()).status).toBe(200);
});

it("says so and answers no 200 when the login can't be used", async () => {
  await closeMarketingListDatabase();
  const login = process.env["MARKETING_LIST_DATABASE_URL"];
  process.env["MARKETING_LIST_DATABASE_URL"] = process.env["DATABASE_URL"];
  try {
    // Here the setting holds the reader: every save is refused by the database.
    expect((await unsubscribe()).status).toBe(500);
    expect((await report()).status).toBe(500);
    expect(await kinds()).toEqual([]);
    expect(alarms).toEqual([
      ["marketing_page_failed count=1 alert=marketing-save"],
      ["marketing_report count=1 alert=marketing-report-retry"],
    ]);
  } finally {
    await closeMarketingListDatabase();
    process.env["MARKETING_LIST_DATABASE_URL"] = login;
  }
});
