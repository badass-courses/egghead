import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getAbility } from "@/ability";

/** A tag is hidden by its `deletedAt`: authors can't choose it, and its row stays. */

// Opt in with HIDDEN_TAGS_MYSQL_TEST_URL pointing at a disposable local *_test schema.
const mysqlUrl = process.env["HIDDEN_TAGS_MYSQL_TEST_URL"];
if (mysqlUrl) {
  const url = new URL(mysqlUrl);
  if (
    url.protocol !== "mysql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !/^\/\w+_test$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("HIDDEN_TAGS_MYSQL_TEST_URL must point to a local *_test database");
}

let pool: Pool;
const statements: string[] = [];
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  pg: vi.fn(),
  taggings: vi.fn(),
  refreshWeb: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  // Nothing is kept, so each call is a new load.
  unstable_cache: (load: unknown) => load,
  revalidateTag: () => {},
  revalidatePath: () => {},
}));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: {} }));
vi.mock("@/lib/pricing-query", () => ({}));
vi.mock("@/lib/posts/refresh-web", () => ({ refreshWeb: mocks.refreshWeb }));
vi.mock("@/lib/egghead", () => ({ writeLegacyTaggingsToEgghead: mocks.taggings }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.pg }));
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

const prefix = "tags_" + randomUUID().replaceAll("-", "");
const tables: string[] = [];
const rows = async (sql: string) => (await pool.query<RowDataPacket[]>(sql))[0];
const attached = async () =>
  (await rows(`SELECT tagId FROM ${prefix}_ContentResourceTag ORDER BY tagId`)).map(
    (row): unknown => row["tagId"],
  );

function signIn(id: string) {
  const role = { id: "contributor", name: "contributor", description: null, active: true };
  const user = { id, roles: [role] };
  mocks.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) });
}
const topic = (name: string) => ({
  name,
  label: name,
  slug: name,
  description: null,
  contexts: ["topics"],
  image_url: null,
});
const HIDDEN_AT = "2026-01-02 00:00:00.000";

describe.skipIf(!mysqlUrl)("hidden tags in the editor, on MySQL", () => {
  let getTags: typeof import("@/lib/tags-query").getTags;
  let getEditorTags: typeof import("@/lib/tags-query").getEditorTags;
  let addTagToPost: typeof import("@/lib/posts/write").addTagToPost;

  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_NAME", prefix);
    vi.stubEnv("SKIP_ENV_VALIDATION", "true");
    for (const name of [
      "BUILDER_CB_POSTS",
      "EGGHEAD_BUILDER_LOCAL_TAGS",
      "EGGHEAD_BUILDER_CLASSIC_EDITOR_FROZEN",
      "EGGHEAD_BUILDER_TAG_WRITES_PAUSED",
    ])
      vi.stubEnv(name, undefined);
    pool = mysql.createPool({ uri: mysqlUrl, connectionLimit: 4, dateStrings: true });
    const ddl = readFileSync(
      new URL("../fixtures/live-schema.sql", import.meta.url),
      "utf8",
    ).split(";");
    for (const name of ["ContentResource", "ContentResourceTag", "Tag"]) {
      const statement = ddl.find((part) =>
        part.trimStart().startsWith("CREATE TABLE `egghead_" + name + "` ("),
      );
      if (!statement) throw new Error("Missing schema for " + name);
      await pool.query(statement.replace("egghead_", prefix + "_"));
      tables.push(`${prefix}_${name}`);
    }
    ({ getTags, getEditorTags } = await import("@/lib/tags-query"));
    ({ addTagToPost } = await import("@/lib/posts/write"));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    try {
      if (tables.length) await pool.query("DROP TABLE " + tables.join(", "));
    } finally {
      await pool?.end();
    }
  });
  beforeEach(async () => {
    vi.resetAllMocks();
    for (const table of tables) await pool.query(`DELETE FROM ${table}`);
    await pool.query(
      `INSERT INTO ${prefix}_ContentResource (id, type, createdById, fields) VALUES ('lesson', 'post', 'author', '{"title":"Lesson"}')`,
    );
    for (const [id, type, deletedAt] of [
      ["tag_1", "topic", null],
      ["tag_2", "topic", HIDDEN_AT],
      ["tag_3", "category", null],
    ])
      await pool.query(
        `INSERT INTO ${prefix}_Tag (id, type, fields, deletedAt) VALUES (?, ?, ?, ?)`,
        [id, type, JSON.stringify(topic(`name-${id}`)), deletedAt],
      );
    signIn("author");
    statements.length = 0;
  });

  it("offers every tag but the hidden one", async () => {
    expect((await getTags()).map((tag) => tag.id).toSorted()).toEqual(["tag_1", "tag_3"]);
  });

  it("doesn't add a hidden tag again when Rails still lists it", async () => {
    const listed = [
      { id: 1, ...topic("name-tag_1") },
      { id: 2, ...topic("renamed in Rails") },
      { id: 4, ...topic("new in Rails") },
    ];
    vi.stubGlobal("fetch", async () => Response.json(listed));
    mocks.pg.mockResolvedValue({ rows: [] });
    const before = await rows(`SELECT * FROM ${prefix}_Tag WHERE id = 'tag_2'`);
    for (const _load of ["first", "second"])
      expect((await getEditorTags()).map((tag) => tag.id).toSorted()).toEqual([
        "tag_1",
        "tag_3",
        "tag_4",
      ]);
    // Only the new one was written, once, and the hidden row is as it was.
    expect(statements.filter((sql) => !sql.startsWith("select"))).toHaveLength(1);
    expect(await rows(`SELECT * FROM ${prefix}_Tag WHERE id = 'tag_2'`)).toEqual(before);
    expect(before[0]).toMatchObject({ deletedAt: HIDDEN_AT });
  });

  it.each([
    ["is hidden", "tag_2"],
    ["doesn't exist", "tag_9"],
    ["only differs in case from one that does", "TAG_1"],
  ])("refuses a tag that %s, before it writes anything", async (_, id) => {
    await expect(addTagToPost("lesson", id)).rejects.toThrow("Unknown tag");
    expect(statements.filter((sql) => !sql.startsWith("select"))).toEqual([]);
    expect(await attached()).toEqual([]);
    expect(mocks.refreshWeb).not.toHaveBeenCalled();
    expect(mocks.taggings).not.toHaveBeenCalled();
  });

  it("still adds a visible one, in Rails as well, and makes the first one primary", async () => {
    await addTagToPost("lesson", "tag_1");
    await addTagToPost("lesson", "tag_3");
    expect(await attached()).toEqual(["tag_1", "tag_3"]);
    expect(mocks.refreshWeb).toHaveBeenCalledTimes(2);
    expect(mocks.taggings.mock.calls).toEqual([["lesson"], ["lesson"]]);
    const [post] = await rows(
      `SELECT fields->>'$.primaryTagId' AS primaryTagId FROM ${prefix}_ContentResource`,
    );
    expect(post).toEqual({ primaryTagId: "tag_1" });
  });

  it("doesn't tell somebody who can't edit the post whether a tag exists", async () => {
    signIn("other");
    for (const id of ["tag_1", "tag_2"])
      await expect(addTagToPost("lesson", id)).rejects.toThrow("Unauthorized");
    expect(await attached()).toEqual([]);
  });
});
