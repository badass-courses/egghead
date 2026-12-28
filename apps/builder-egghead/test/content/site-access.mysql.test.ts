import { readFileSync } from "node:fs";
import mysql, { type Pool, type PoolConnection } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";
import type { Post } from "../../src/lib/posts";
import { getCourseBySlug } from "../../../web/src/content/course";
import { getLessonBySlug } from "../../../web/src/content/lesson";
import { lessonRequiresAccess } from "../../../web/src/content/lesson-access";

/**
 * Who can watch a lesson: what the builder shows and saves, next to what
 * egghead.io's own reader makes of the same rows. The mode is the one that also
 * writes to Rails.
 */

// Opt in with SITE_ACCESS_MYSQL_TEST_URL pointing at an empty local *_test schema.
const mysqlUrl = process.env["SITE_ACCESS_MYSQL_TEST_URL"];
if (mysqlUrl) {
  const url = new URL(mysqlUrl);
  if (
    url.protocol !== "mysql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !/^\/\w+_test$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("SITE_ACCESS_MYSQL_TEST_URL must point to a local *_test database");
}

let pool: Pool;
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  rails: vi.fn(),
  /** Runs once, right before a save writes our row. */
  meanwhile: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (read: unknown) => read,
}));
// The site has a copy of Next of its own.
vi.mock("../../../web/node_modules/next/cache.js", () => ({
  cacheLife: vi.fn(),
  cacheTag: vi.fn(),
}));
vi.mock("../../../web/src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: pool.query.bind(pool),
    execute: pool.query.bind(pool),
    end: async () => undefined,
  }),
}));
vi.mock("@/lib/pricing-query", () => ({}));
vi.mock("@/lib/utils/logger", () => ({ logger: {} }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.rails }));
vi.mock("@/lib/egghead/auth", () => ({ getEggheadUserProfile: async () => ({ id: 7 }) }));
vi.mock("@/lib/posts-version-query", () => ({ createNewPostVersion: vi.fn() }));
vi.mock("@/lib/posts/refresh-web", () => ({ refreshWeb: vi.fn(), pagesBeforeDelete: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({ upsertPostToTypeSense: vi.fn() }));
vi.mock("@coursebuilder/video-processing/mux", () => ({ getMuxAsset: vi.fn() }));
// Keep PlanetScale Drizzle's queries, mapping and error text; change only the transport.
vi.mock("@planetscale/database", () => {
  class Client {
    constructor(
      _config: object,
      private readonly held?: PoolConnection,
    ) {}
    async transaction<T>(work: (client: Client) => Promise<T>) {
      await mocks.meanwhile();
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
  return {
    db: drizzle(new Client({}), { schema }),
    courseBuilderAdapter: { getVideoResource: vi.fn() },
  };
});

type Fields = Record<string, unknown>;

/** The marks of published lessons, the first six as they are in the live table. */
const MARKS: Record<string, Fields> = {
  "says pro, Rails says free": { access: "pro", isProContent: false },
  "Rails says free": { isProContent: false },
  "Rails says paid": { isProContent: true },
  "no mark at all": {},
  "says pro": { access: "pro" },
  "says free": { access: "free" },
  "says free, Rails says paid": { access: "free", is_pro_content: true },
  "the two Rails marks disagree": { isProContent: false, is_pro_content: true },
  "older free mark, says pro": { access: "pro", freeAccess: true },
  "older paid mark, says free": { access: "free", freeAccess: false },
  "oldest free mark": { free_forever: true },
  "oldest free mark is off": { free_forever: false },
  "manifest says free": { freeForever: true },
  "marks that aren't true or false": { isProContent: "true", freeAccess: 0 },
};

/** Where the lesson is, and which other rows have its address. */
const PLACES: Record<string, { parents?: string[]; removed?: boolean; twins?: Fields[] }> = {
  "on its own": {},
  "in a course": { parents: ["live-course"] },
  "in a course by a section": { parents: ["live-section"] },
  "in a course of the old kind": { parents: ["old-course"] },
  "taken out of a course": { parents: ["live-course"], removed: true },
  "in a draft course": { parents: ["draft-course"] },
  "in a private course": { parents: ["private-course"] },
  "in a course with its state in capitals": { parents: ["loud-course"] },
  "in a course whose state is null": { parents: ["null-course"] },
  "in a deleted course": { parents: ["deleted-course"] },
  "in a draft section": { parents: ["draft-section"] },
  "in a course, with a free twin": { parents: ["live-course"], twins: [{ isProContent: false }] },
  "in a course, with a paid twin": { parents: ["live-course"], twins: [{ is_pro_content: true }] },
  "in a course, with twins that disagree": {
    parents: ["live-course"],
    twins: [{ isProContent: false }, { isProContent: true }],
  },
  "in a course, with a draft twin": {
    parents: ["live-course"],
    twins: [{ isProContent: false, state: "draft" }],
  },
  "in a course, with a twin that isn't a lesson": {
    parents: ["live-course"],
    twins: [{ isProContent: false, postType: "article" }],
  },
  "with a twin, on its own": { twins: [{ isProContent: true }] },
};

const cases = (["post", "lesson"] as const).flatMap((type) =>
  Object.keys(PLACES).flatMap((place) =>
    Object.keys(MARKS).map((marks) => ({ type, place, marks })),
  ),
);

describe.skipIf(!mysqlUrl)("who can watch, in the builder and on egghead.io", () => {
  let getPost: typeof import("@/lib/posts/read").getPost;
  let updatePost: typeof import("@/lib/posts/write").updatePost;

  const insert = (id: string, type: string, fields: Fields, deleted = false) =>
    pool.query(
      "INSERT INTO egghead_ContentResource (id, type, createdById, fields, currentVersionId, deletedAt) VALUES (?, ?, 'owner', ?, 'version~old', ?)",
      [
        id,
        type,
        JSON.stringify({ title: id, slug: id, state: "published", visibility: "public", ...fields }),
        deleted ? "2026-01-01 00:00:00" : null,
      ],
    );
  const link = (parent: string, child: string, removed = false) =>
    pool.query(
      "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, deletedAt) VALUES (?, ?, ?)",
      [parent, child, removed ? "2026-01-01 00:00:00" : null],
    );
  const stored = async (id: string): Promise<Fields> => {
    const [rows] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT fields FROM egghead_ContentResource WHERE id = ?",
      [id],
    );
    return rows[0]?.["fields"];
  };
  let made = 0;
  /** A new lesson in the table. Every one has an address of its own. */
  const lesson = async (marks: Fields, place = "on its own", type = "post") => {
    const id = `lesson-${++made}`;
    await insert(id, type, { postType: "lesson", eggheadLessonId: made, body: "old", ...marks });
    for (const parent of PLACES[place]?.parents ?? [])
      await link(parent, id, PLACES[place]?.removed);
    for (const [index, fields] of (PLACES[place]?.twins ?? []).entries())
      await insert(`${id}-twin-${index}`, "post", { postType: "lesson", slug: id, ...fields });
    return id;
  };
  /** What a visitor gets. The address can change with the title. */
  const site = async (id: string) => {
    const slug = String((await stored(id))["slug"]);
    const page = await getLessonBySlug(slug);
    if (page?.id !== id) throw new Error(`egghead.io shows ${page?.id} at ${slug}`);
    return lessonRequiresAccess(page) ? "pro" : "free";
  };
  const shown = async (id: string) => (await getPost(id))?.fields.access;
  /** Everything of the form but the access, as the editor's page sends it. */
  const save = async (id: string, changes: Partial<Post["fields"]> = {}) => {
    const post = await getPost(id);
    if (!post) throw new Error("no post");
    const { access: _shown, ...fields } = post.fields;
    return updatePost({ id, fields: { ...fields, ...changes } });
  };
  /** What the saves told Rails about access: null leaves it as it is. */
  const railsAccess = () =>
    mocks.rails.mock.calls.flatMap(([sql, values]) => {
      // Not the one that points a lesson at its new version.
      if (!/UPDATE (lessons|playlists) SET\s+state/.test(sql)) return [];
      return [values[sql.includes("UPDATE lessons") ? 9 : 7]];
    });

  beforeAll(async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
    vi.stubEnv("SKIP_ENV_VALIDATION", "true");
    pool = mysql.createPool({ uri: mysqlUrl, connectionLimit: 4, dateStrings: true });
    const ddl = readFileSync(
      new URL("../fixtures/live-schema.sql", import.meta.url),
      "utf8",
    ).split(";");
    for (const name of ["ContentResource", "ContentResourceResource", "ContentResourceTag", "Tag", "User"]) {
      const statement = ddl.find((part) =>
        part.trimStart().startsWith("CREATE TABLE `egghead_" + name + "` ("),
      );
      if (!statement) throw new Error("Missing schema for " + name);
      await pool.query(statement);
    }
    ({ getPost } = await import("@/lib/posts/read"));
    ({ updatePost } = await import("@/lib/posts/write"));

    const course = { postType: "course", access: "pro" };
    await insert("live-course", "post", course);
    await insert("old-course", "course", {});
    await insert("draft-course", "post", { ...course, state: "draft" });
    await insert("private-course", "post", { ...course, visibilityState: "private" });
    await insert("loud-course", "post", { ...course, state: "PUBLISHED", visibility: "Public" });
    await insert("null-course", "post", { ...course, state: null });
    await insert("deleted-course", "post", course, true);
    await insert("live-section", "section", {});
    await insert("draft-section", "section", { state: "draft" });
    await link("live-course", "live-section");
    await link("live-course", "draft-section");
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("BUILDER_CB_POSTS", undefined);
    mocks.rails.mockResolvedValue({ rows: [{ id: 1 }] });
    mocks.meanwhile.mockReset();
    const user = {
      id: "owner",
      roles: [{ id: "role", name: "contributor", active: true, description: null }],
    };
    mocks.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) });
  });

  it("shows what egghead.io does, for every mark in every place", async () => {
    const different: object[] = [];
    const seen = new Set<string>();
    for (const { type, place, marks } of cases) {
      const id = await lesson(MARKS[marks] ?? {}, place, type);
      const [builder, page] = [await shown(id), await site(id)];
      seen.add(page);
      if (builder !== page) different.push({ type, place, marks, builder, page });
    }
    expect(different).toEqual([]);
    expect([...seen].toSorted()).toEqual(["free", "pro"]);
  }, 120_000);

  it("a save of the text or the title changes nothing about it, here or in Rails", async () => {
    const changed: object[] = [];
    for (const { type, place, marks } of cases) {
      // A twin has the old address, so only the text there.
      const title = PLACES[place]?.twins ? {} : { title: "Another title" };
      const id = await lesson(MARKS[marks] ?? {}, place, type);
      const [before, was] = [await stored(id), await site(id)];
      mocks.rails.mockClear();
      await save(id, { body: "new", ...title });
      const after = await stored(id);
      expect(after["body"]).toBe("new");
      const kept = [
        "access",
        "accessState",
        "isProContent",
        "is_pro_content",
        "freeAccess",
        "free_forever",
        "freeForever",
      ].every((mark) => after[mark] === before[mark]);
      const [now, rails] = [await site(id), railsAccess()];
      if (!kept || now !== was || rails.length !== 1 || rails[0] !== null)
        changed.push({ type, place, marks, was, now, after, rails });
    }
    expect(changed).toEqual([]);
  }, 180_000);

  it("a choice counts on egghead.io and in Rails, there and back", async () => {
    const wrong: object[] = [];
    for (const { type, place, marks } of cases) {
      const id = await lesson(MARKS[marks] ?? {}, place, type);
      const was = await site(id);
      const other = was === "pro" ? "free" : "pro";
      for (const access of [other, was] as const) {
        mocks.rails.mockClear();
        const saved = await save(id, { access });
        const result = [saved.fields.access, await shown(id), await site(id)];
        const rails = railsAccess();
        if (result.some((now) => now !== access) || rails.join() !== String(access === "pro"))
          wrong.push({ type, place, marks, access, result, rails });
      }
    }
    expect(wrong).toEqual([]);
  }, 240_000);

  it("a lesson can be paid without a course", async () => {
    const id = await lesson({ access: "free" });
    await save(id, { access: "pro" });
    expect(await site(id)).toBe("pro");
  });

  it("keeps what someone else chose while this save was running", async () => {
    const id = await lesson({ access: "pro", isProContent: false }, "in a course");
    mocks.meanwhile.mockImplementationOnce(async () => {
      await save(id, { access: "pro" });
    });
    await save(id, { body: "new" });
    expect(await stored(id)).toMatchObject({ body: "new", access: "pro", isProContent: true });
    expect(await site(id)).toBe("pro");
    // The save of the text went to Rails first, and left the access alone there too.
    expect(railsAccess()).toEqual([null, true]);
  });

  it("two saves at the same moment: the choice stays", async () => {
    for (let round = 0; round < 20; round++) {
      const id = await lesson({ access: "pro", isProContent: false });
      await Promise.all([
        save(id, { body: "new" }),
        save(id, { access: "pro" }),
        save(id, { description: "new" }),
      ]);
      expect(await site(id), `round ${round}`).toBe("pro");
    }
  }, 60_000);

  it("the same for a course", async () => {
    const wrong: object[] = [];
    const MARKED: Fields[] = [
      { accessState: "free", access: "pro" },
      { accessState: "pro", access: "free" },
      { accessState: "public" },
      { freeForever: true },
      { access: "pro" },
      { access: "free" },
      {},
      { visibility: "unlisted" },
    ];
    for (const [index, marks] of MARKED.entries()) {
      const id = `course-${index}`;
      await insert(id, "post", { postType: "course", eggheadPlaylistId: index + 1, ...marks });
      const page = async () => (await getCourseBySlug(id))?.access;
      const [before, was] = [await stored(id), await page()];
      if ((await shown(id)) !== was) wrong.push({ marks, was, shown: await shown(id) });
      mocks.rails.mockClear();
      await save(id, { body: "new" });
      const after = await stored(id);
      if (
        railsAccess().some((access) => access !== null) ||
        ["access", "accessState", "freeForever"].some((mark) => after[mark] !== before[mark])
      )
        wrong.push({ marks, after });
      const other = was === "pro" ? "free" : "pro";
      mocks.rails.mockClear();
      await save(id, { access: other });
      if ((await page()) !== other || (await shown(id)) !== other || railsAccess().join() !== other)
        wrong.push({ marks, other, page: await page(), rails: railsAccess() });
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});
