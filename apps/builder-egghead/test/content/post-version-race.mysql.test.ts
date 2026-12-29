import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Opening a post in the editor loads it twice at once, in the layout and in
 * the page. Each load creates the post's first version when it has none.
 */

// Opt in with POST_VERSION_MYSQL_TEST_URL pointing at a disposable local *_test schema.
const mysqlUrl = process.env["POST_VERSION_MYSQL_TEST_URL"];
if (mysqlUrl) {
  const url = new URL(mysqlUrl);
  if (
    url.protocol !== "mysql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !/^\/\w+_test$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("POST_VERSION_MYSQL_TEST_URL must point to a local *_test database");
}

let pool: Pool;
/** Called before every statement; a test uses it to line up two loads. */
let before: (sql: string, inTransaction: boolean) => Promise<void> = async () => {};

vi.mock("server-only", () => ({}));
// getPost never signs anyone in; its module imports this for other reads.
vi.mock("@/server/auth", () => ({ getServerAuthSession: async () => ({}) }));
vi.mock("next/cache", () => ({
  unstable_cache: (load: unknown) => load,
  revalidateTag: () => {},
  revalidatePath: () => {},
}));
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
      await before(sql, Boolean(this.held));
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

const prefix = "version_" + randomUUID().replaceAll("-", "");
const versions = `${prefix}_ContentResourceVersion`;
const tables: string[] = [];
const rows = async (sql: string) => (await pool.query<RowDataPacket[]>(sql))[0];

/** Holds the first `count` statements that match until all of them have arrived. */
function meet(count: number, matches: (sql: string, inTransaction: boolean) => boolean) {
  const all = Promise.withResolvers<void>();
  let arrived = 0;
  before = async (sql, inTransaction) => {
    if (arrived >= count || !matches(sql, inTransaction)) return;
    if (++arrived === count) all.resolve();
    await all.promise;
  };
  return () => arrived;
}
const isInsert = (sql: string) => sql.startsWith("insert into") && sql.includes(versions);

const reasons = (results: PromiseSettledResult<unknown>[]) =>
  results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));

describe.skipIf(!mysqlUrl)("first version of a post, on MySQL", () => {
  let getPost: typeof import("@/lib/posts/read").getPost;
  let createNewPostVersion: typeof import("@/lib/posts-version-query").createNewPostVersion;

  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_NAME", prefix);
    vi.stubEnv("SKIP_ENV_VALIDATION", "true");
    pool = mysql.createPool({ uri: mysqlUrl, connectionLimit: 4, dateStrings: true });
    const ddl = readFileSync(new URL("../fixtures/live-schema.sql", import.meta.url), "utf8").split(
      ";",
    );
    for (const name of [
      "ContentResource",
      "ContentResourceVersion",
      "ContentResourceResource",
      "ContentResourceTag",
      "Tag",
    ]) {
      const statement = ddl.find((part) =>
        part.trimStart().startsWith("CREATE TABLE `egghead_" + name + "` ("),
      );
      if (!statement) throw new Error("Missing schema for " + name);
      await pool.query(statement.replace("egghead_", prefix + "_"));
      tables.push(`${prefix}_${name}`);
    }
    ({ getPost } = await import("@/lib/posts/read"));
    ({ createNewPostVersion } = await import("@/lib/posts-version-query"));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    try {
      if (tables.length) await pool.query("DROP TABLE " + tables.join(", "));
    } finally {
      await pool?.end();
    }
  });
  beforeEach(async () => {
    before = async () => {};
    await pool.query(`DELETE FROM ${versions}`);
    await pool.query(`DELETE FROM ${prefix}_ContentResource`);
    await pool.query(
      `INSERT INTO ${prefix}_ContentResource (id, type, createdById, fields) VALUES ('post_1', 'post', 'owner', ?)`,
      [
        JSON.stringify({
          title: "First",
          slug: "first~1",
          postType: "article",
          state: "draft",
          visibility: "unlisted",
          access: "pro",
        }),
      ],
    );
  });

  it("opens for both loads, with one version and the post pointing at it", async () => {
    const arrived = meet(2, isInsert);
    const loads = await Promise.all([getPost("first~1"), getPost("post_1")]);
    expect(arrived()).toBe(2);
    const stored = await rows(`SELECT id, resourceId, versionNumber FROM ${versions}`);
    expect(stored).toEqual([
      { id: expect.stringMatching(/^version~/), resourceId: "post_1", versionNumber: 1 },
    ]);
    const id = String(stored[0]?.["id"]);
    expect(loads.map((post) => post?.currentVersionId)).toEqual([id, id]);
    expect(await rows(`SELECT currentVersionId FROM ${prefix}_ContentResource`)).toEqual([
      { currentVersionId: id },
    ]);
  });

  it("still fails on any other duplicate", async () => {
    const post = await getPost("post_1");
    if (!post) throw new Error("No post");
    // Two different edits that both take the next version number.
    const edits = ["one", "two"].map((title) => ({
      ...post,
      fields: { ...post.fields, title },
    }));
    const arrived = meet(2, isInsert);
    const results = await Promise.allSettled(edits.map((edit) => createNewPostVersion(edit)));
    expect(arrived()).toBe(2);
    expect(results.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(reasons(results).join()).toContain("uq_resource_version_number");
  });

  it("opens the editor without borrowing a version from another post", async () => {
    await getPost("post_1");
    await pool.query(`UPDATE ${versions} SET resourceId='post_2'`);
    await pool.query(`UPDATE ${prefix}_ContentResource SET currentVersionId=NULL`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await getPost("post_1")).toMatchObject({ id: "post_1", currentVersionId: null });
      expect(log).toHaveBeenCalledWith("Post version belongs to another post", "post_1");
      expect(await rows(`SELECT resourceId FROM ${versions}`)).toEqual([{ resourceId: "post_2" }]);
    } finally {
      log.mockRestore();
    }
  });

  it("logs the row id and paths without invalid values", async () => {
    await pool.query(
      `UPDATE ${prefix}_ContentResource SET fields=JSON_SET(fields,'$.postType','other-kind')`,
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await getPost("post_1")).toBeNull();
      expect(log.mock.calls).toEqual([["Error parsing post", "post_1", [["fields", "postType"]]]]);
    } finally {
      log.mockRestore();
    }
  });

  it("restores the matching pointer when a second save moved it since the read", async () => {
    const first = await getPost("post_1");
    if (!first) throw new Error("Missing first post");
    await createNewPostVersion({ ...first, fields: { ...first.fields, body: "Another edit" } });
    await createNewPostVersion(first);
    expect(await rows(`SELECT currentVersionId FROM ${prefix}_ContentResource`)).toEqual([
      { currentVersionId: first.currentVersionId },
    ]);
  });

  it("still fails on any other database error", async () => {
    before = async (sql) => {
      if (isInsert(sql)) throw new Error("connection lost");
    };
    await expect(getPost("post_1")).rejects.toThrow("connection lost");
    expect(await rows(`SELECT id FROM ${versions}`)).toEqual([]);
  });

  it("still fails when the same version belongs to another post", async () => {
    // Without a slug, two posts with the same text get the same version id.
    const post = await getPost("post_1");
    if (!post) throw new Error("No post");
    const same = { ...post, currentVersionId: null, fields: { ...post.fields, slug: "" } };
    const arrived = meet(2, isInsert);
    const results = await Promise.allSettled([
      createNewPostVersion(same),
      createNewPostVersion({ ...same, id: "post_2" }),
    ]);
    expect(arrived()).toBe(2);
    expect(results.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(reasons(results).join()).toContain("Post version belongs to another post");
  });

  it.each([2, 3])("starts a new chain when restoring the first of %i versions", async (length) => {
    const first = await getPost("post_1");
    if (!first?.currentVersionId) throw new Error("No first version");
    const edit = { ...first };
    const expected = [];
    for (let n = 2; n <= length; n++) {
      const parentVersionId = edit.currentVersionId;
      edit.fields = { ...first.fields, title: "Edit " + n };
      await createNewPostVersion(edit);
      expected.push({ id: edit.currentVersionId, parentVersionId });
    }
    await pool.query(`DELETE FROM ${versions} WHERE id = ?`, [first.currentVersionId]);
    await createNewPostVersion({ ...edit, fields: first.fields });
    expect(
      await rows(`SELECT id, parentVersionId FROM ${versions} ORDER BY versionNumber`),
    ).toEqual([...expected, { id: first.currentVersionId, parentVersionId: null }]);
  });

  it("rejects a same-text post without changing the existing pointer", async () => {
    const first = await getPost("post_1");
    if (!first) throw new Error("No post");
    const same = { ...first, currentVersionId: null, fields: { ...first.fields, slug: "" } };
    await createNewPostVersion(same);
    await pool.query(
      `INSERT INTO ${prefix}_ContentResource (id, type, createdById, fields)
      VALUES ('post_2', 'post', 'owner', ?)`,
      [JSON.stringify(same.fields)],
    );
    const before = await rows(
      `SELECT id, currentVersionId FROM ${prefix}_ContentResource ORDER BY id`,
    );
    await expect(createNewPostVersion({ ...same, id: "post_2" })).rejects.toThrow(
      /Post version belongs to another post/,
    );
    expect(
      await rows(`SELECT id, currentVersionId FROM ${prefix}_ContentResource ORDER BY id`),
    ).toEqual(before);
  });
});
