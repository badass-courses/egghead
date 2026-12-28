import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { contentRefreshKey } from "@egghead/core/content-refresh";
import { CONTENT_REFRESH_PATH, verifyMembershipRequest } from "@egghead/core/membership-request";
import mysql, { type Pool, type PoolConnection } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** Which pages of egghead.io a save in the builder has made again. */

// Opt in with REFRESH_WEB_MYSQL_TEST_URL pointing at a disposable local *_test schema.
const mysqlUrl = process.env["REFRESH_WEB_MYSQL_TEST_URL"];
if (mysqlUrl) {
  const url = new URL(mysqlUrl);
  if (
    url.protocol !== "mysql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !/^\/\w+_test$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("REFRESH_WEB_MYSQL_TEST_URL must point to a local *_test database");
}

let pool: Pool;
const statements: string[] = [];
const mocks = vi.hoisted(() => ({ after: vi.fn<(work: () => Promise<void>) => void>() }));
vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ after: mocks.after }));
// Keep PlanetScale Drizzle's queries, mapping and error text; change only the transport.
vi.mock("@planetscale/database", () => {
  class Client {
    constructor(
      _config: object,
      private readonly held?: PoolConnection,
    ) {}
    async transaction<T>(work: (client: Client) => Promise<T>) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const result = await work(new Client({}, connection));
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    }
    async execute(sql: string, params: unknown[], options: { as: string }) {
      statements.push(sql);
      const query = { sql, values: params, rowsAsArray: options.as === "array" };
      const [result] = await (this.held ?? pool).query(query);
      return Array.isArray(result)
        ? { rows: result }
        : { rowsAffected: result.affectedRows, insertId: String(result.insertId) };
    }
  }
  return { Client };
});
vi.mock("@/db", async () => {
  const { Client } = await import("@planetscale/database");
  const { drizzle } = await import("drizzle-orm/planetscale-serverless");
  const schema = await import("@/db/schema");
  return { db: drizzle(new Client({}), { schema }) };
});

const prefix = "refresh_" + randomUUID().replaceAll("-", "");
const tables: string[] = [];
const PAYMENT_KEY = "a".repeat(64);
const KEY = contentRefreshKey(PAYMENT_KEY) ?? "";
const requests: Request[] = [];
const logs: unknown[][] = [];
let answer = 204;

/** Everything egghead.io was asked to make again. */
async function asked() {
  const all = await Promise.all(
    requests.map((request) => verifyMembershipRequest(request, CONTENT_REFRESH_PATH, KEY)),
  );
  const list = (input: unknown, name: "ids" | "slugs"): string[] =>
    typeof input === "object" && input !== null ? Reflect.get(input, name) : [];
  return {
    ids: all.flatMap((signed) => list(signed?.input, "ids")).toSorted(),
    slugs: all.flatMap((signed) => list(signed?.input, "slugs")).toSorted(),
  };
}
const pages = (...ids: string[]) => ({
  ids: ids.toSorted(),
  slugs: ids.map((id) => `${id}~x`).toSorted(),
});

describe.skipIf(!mysqlUrl)("refreshing egghead.io after a save, on MySQL", () => {
  let refreshWeb: typeof import("@/lib/posts/refresh-web").refreshWeb;
  let pagesBeforeDelete: typeof import("@/lib/posts/refresh-web").pagesBeforeDelete;
  let refreshWebNow: typeof import("@/lib/posts/refresh-web").refreshWebNow;

  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_NAME", prefix);
    vi.stubEnv("SKIP_ENV_VALIDATION", "true");
    pool = mysql.createPool({ uri: mysqlUrl, connectionLimit: 4, dateStrings: true });
    const ddl = readFileSync(
      new URL("../fixtures/live-schema.sql", import.meta.url),
      "utf8",
    ).split(";");
    for (const name of ["ContentResource", "ContentResourceResource"]) {
      const statement = ddl.find((part) =>
        part.trimStart().startsWith("CREATE TABLE `egghead_" + name + "` ("),
      );
      if (!statement) throw new Error("Missing schema for " + name);
      await pool.query(statement.replace("egghead_", prefix + "_"));
      tables.push(`${prefix}_${name}`);
    }
    ({ pagesBeforeDelete, refreshWeb, refreshWebNow } = await import("@/lib/posts/refresh-web"));

    const add = (id: string, type: string, deleted = false) =>
      pool.query(
        `INSERT INTO ${prefix}_ContentResource (id, type, createdById, fields, deletedAt) VALUES (?, ?, 'owner', ?, ?)`,
        [
          id,
          type,
          JSON.stringify({ title: id, slug: `${id}~x`, transcript: "word ".repeat(1000) }),
          deleted ? "2026-01-01 00:00:00" : null,
        ],
      );
    const link = (parent: string, child: string, deleted = false) =>
      pool.query(
        `INSERT INTO ${prefix}_ContentResourceResource (resourceOfId, resourceId, deletedAt) VALUES (?, ?, ?)`,
        [parent, child, deleted ? "2026-01-01 00:00:00" : null],
      );
    for (const id of ["course", "other", "direct", "inside", "elsewhere", "alone"])
      await add(id, "post");
    await add("imported", "lesson");
    await add("gone", "post", true);
    await add("section", "section");
    for (const id of ["video", "loose"]) await add(id, "videoResource");
    await add("raw-transcript-video", "raw-transcript");
    await link("course", "direct");
    await link("course", "imported");
    await link("course", "section");
    await link("section", "inside");
    await link("other", "elsewhere");
    await link("other", "gone", true);
    await link("inside", "video");
    await link("video", "raw-transcript-video");
    for (const id of ["keeper", "removed", "closed", "left"]) await add(id, "post");
    await link("keeper", "removed");
    await link("closed", "left");
    await add("long", "post");
    for (let i = 0; i < 40; i++) {
      await add(`part_${i}`, "post");
      await link("long", `part_${i}`);
    }
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    try {
      if (tables.length) await pool.query("DROP TABLE " + tables.join(", "));
    } finally {
      await pool?.end();
    }
  });
  beforeEach(() => {
    requests.length = 0;
    statements.length = 0;
    logs.length = 0;
    answer = 204;
    mocks.after.mockReset();
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", PAYMENT_KEY);
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(new Request(url, init));
      return new Response(null, { status: answer });
    });
    vi.spyOn(console, "error").mockImplementation((...line: unknown[]) => void logs.push(line));
  });

  it.each([
    ["a lesson in a section: it and its course", "inside", pages("inside", "course")],
    ["a lesson right in the course", "direct", pages("direct", "course")],
    ["a post on its own", "alone", pages("alone")],
    ["a course: it and every lesson in it", "course", pages("course", "direct", "imported", "inside")],
    ["a section: its course and its lessons", "section", pages("course", "inside")],
    ["a deleted lesson with a deleted link: its own page has to go", "gone", pages("gone", "other")],
    ["a video: its lesson", "video", pages("inside")],
    ["a video in no lesson", "loose", pages()],
  ])("%s", async (_, saved, expected) => {
    const count = expected.ids.length ? 1 : 0;
    expect(await refreshWebNow([saved])).toEqual({ requests: count, missed: 0 });
    expect(requests).toHaveLength(count);
    expect(await asked()).toEqual(expected);
    // No body and no transcript is read, only the address in them.
    const read = statements.join();
    expect(read).toContain("json_extract(");
    expect(read.replace(/json_extract\([^)]*\)/g, "")).not.toContain("`fields`");
  });

  it("adds the old address, and what was taken out of a course", async () => {
    expect(await refreshWebNow(["other", "alone"], ["alone~old"])).toMatchObject({ missed: 0 });
    const { ids, slugs } = pages("other", "elsewhere", "gone", "alone");
    expect(await asked()).toEqual({ ids, slugs: [...slugs, "alone~old"].toSorted() });
  });

  it("a row that is removed: the pages read before go along, with the course it was in", async () => {
    const remove = (table: string, column: string, id: string) =>
      pool.query(`DELETE FROM ${prefix}_${table} WHERE ${column} = ?`, [id]);
    const lesson = await pagesBeforeDelete("removed");
    await remove("ContentResource", "id", "removed");
    expect(await refreshWebNow(["removed"], [], lesson)).toMatchObject({ missed: 0 });
    expect(await asked()).toEqual(pages("removed", "keeper"));
    // The link from its course is still there, so that one is found without them.
    requests.length = 0;
    await refreshWebNow(["removed"], ["removed~x"]);
    expect(await asked()).toEqual({ ids: ["keeper"], slugs: ["keeper~x", "removed~x"] });
    // A removed course takes its links along. Its lessons are known from before.
    requests.length = 0;
    const course = await pagesBeforeDelete("closed");
    await remove("ContentResourceResource", "resourceOfId", "closed");
    await remove("ContentResource", "id", "closed");
    refreshWeb(["closed"], [], course);
    await mocks.after.mock.calls[0]?.[0]();
    expect(await asked()).toEqual(pages("closed", "left"));
    expect(logs).toEqual([]);
  });

  it("a failed read before a delete is one line, and the delete goes on", async () => {
    const query = vi.spyOn(pool, "query").mockRejectedValue(new Error("private"));
    expect(await pagesBeforeDelete("alone")).toEqual([]);
    query.mockRestore();
    expect(logs).toEqual([[JSON.stringify({ event: "builder_web_refresh_failed" })]]);
    vi.stubEnv("VERCEL_ENV", "preview");
    statements.length = 0;
    expect(await pagesBeforeDelete("alone")).toEqual([]);
    expect(statements).toEqual([]);
  });

  it("a long course takes several requests", async () => {
    expect(await refreshWebNow(["long"])).toEqual({ requests: 3, missed: 0 });
    expect(requests).toHaveLength(3);
    const parts = Array.from({ length: 40 }, (_, i) => `part_${i}`);
    expect(await asked()).toEqual(pages("long", ...parts));
  });

  it("says how much is missing when egghead.io takes only a part", async () => {
    const answers = [204, 401, 204];
    vi.stubGlobal("fetch", async () => new Response(null, { status: answers.shift() ?? 500 }));
    refreshWeb(["long"]);
    await mocks.after.mock.calls[0]?.[0]();
    expect(answers).toEqual([]);
    expect(logs).toEqual([
      [JSON.stringify({ event: "builder_web_refresh_failed", requests: 3, missed: 1 })],
    ]);
  });

  it.each([400, 401, 404])("says so when egghead.io refuses (%s)", async (status) => {
    answer = status;
    refreshWeb(["alone"]);
    await mocks.after.mock.calls[0]?.[0]();
    expect(requests).toHaveLength(1);
    expect(logs).toEqual([
      [JSON.stringify({ event: "builder_web_refresh_failed", requests: 1, missed: 1 })],
    ]);
  });

  it("does it after the answer, and a failure is one line that doesn't reach the save", async () => {
    refreshWeb(["alone"]);
    expect(statements).toEqual([]);
    expect(requests).toEqual([]);
    answer = 401;
    const work = mocks.after.mock.calls[0]?.[0];
    if (!work) throw new Error("Nothing was planned");
    await work();
    expect(requests).toHaveLength(1);
    const refused = { event: "builder_web_refresh_failed", requests: 1, missed: 1 };
    const first = [JSON.stringify(refused)];
    expect(logs).toEqual([first]);
    const line = [JSON.stringify({ event: "builder_web_refresh_failed" })];
    // The database is away.
    const query = vi.spyOn(pool, "query").mockRejectedValue(new Error("private"));
    await work();
    query.mockRestore();
    expect(logs).toEqual([first, line]);
    // Outside a request Next throws.
    mocks.after.mockImplementation(() => {
      throw new Error("outside a request scope");
    });
    expect(() => refreshWeb(["alone"])).not.toThrow();
    expect(logs).toEqual([first, line, line]);
  });

  it.each([
    ["VERCEL_ENV", "preview"],
    ["VERCEL_ENV", undefined],
  ])("does nothing with %s=%s, with or without a key", async (name, value) => {
    vi.stubEnv(name, value);
    expect(await refreshWebNow(["alone"])).toEqual({ requests: 0, missed: 0 });
    vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", undefined);
    refreshWeb(["alone"]);
    expect(mocks.after).not.toHaveBeenCalled();
    expect(await refreshWebNow(["alone"])).toEqual({ requests: 0, missed: 0 });
    expect(statements).toEqual([]);
    expect(requests).toEqual([]);
    expect(logs).toEqual([]);
  });

  it.each([undefined, "", PAYMENT_KEY.toUpperCase(), PAYMENT_KEY.slice(1)])(
    "on the live builder, a missing or malformed key (%s) is one line for a save and an error for the job",
    async (key) => {
      vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", key);
      expect(() => refreshWeb(["alone"])).not.toThrow();
      await mocks.after.mock.calls[0]?.[0]();
      expect(logs).toEqual([[JSON.stringify({ event: "builder_web_refresh_failed" })]]);
      await expect(refreshWebNow(["alone"])).rejects.toThrow("missing or malformed");
      expect(requests).toEqual([]);
    },
  );
});
