import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import mysql, { type Pool, type PoolConnection } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";
import type { Post, PostAccess, PostAction } from "../../src/lib/posts";
import { refreshPostInTypeSense, upsertPostToTypeSense } from "../../src/lib/typesense/post";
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
  device: vi.fn(),
  rails: vi.fn(),
  /** Runs once, right before a save writes our row. */
  meanwhile: vi.fn(),
  afterRead: vi.fn(),
  afterVersionInsert: vi.fn(),
  afterCommit: vi.fn(),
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
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.device }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.rails }));
vi.mock("@/lib/egghead/auth", () => ({ getEggheadUserProfile: async () => ({ id: 7 }) }));
vi.mock("@/lib/posts/refresh-web", () => ({ refreshWeb: vi.fn(), pagesBeforeDelete: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({
  upsertPostToTypeSense: vi.fn(),
  refreshPostInTypeSense: vi.fn(),
}));
vi.mock("@coursebuilder/video-processing/mux", () => ({ getMuxAsset: vi.fn() }));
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
        // A competing write now needs a second connection, before this one locks the row.
        await mocks.meanwhile();
        const result = await work(new Client({}, connection));
        await connection.commit();
        await mocks.afterCommit();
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
      if (this.held && Array.isArray(result)) await mocks.afterRead(this.held);
      if (this.held && /^insert into `egghead_ContentResourceVersion`/i.test(sql))
        await mocks.afterVersionInsert(this.held);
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
  // On live, most lessons have only this one.
  "the import says free": { freeAccess: true },
  "the import says paid": { freeAccess: false },
  "marks that aren't true or false": { isProContent: "true", freeAccess: 0 },
};

/** All of them, as a choice leaves them. */
const chosen = (access: "free" | "pro") => ({
  access,
  accessState: access,
  isProContent: access === "pro",
  is_pro_content: access === "pro",
  freeAccess: access === "free",
  free_forever: access === "free",
  freeForever: access === "free",
});

/** Where the lesson is, and which other rows have its address. */
type Place = { parents?: string[]; removed?: boolean; twins?: (Fields & { type?: string })[] };
const PLACES: Record<string, Place> = {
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
  "in a course, with a free twin of the old kind": {
    parents: ["live-course"],
    twins: [{ type: "lesson", isProContent: false, postType: undefined }],
  },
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
  "in a course, with a private twin": {
    parents: ["live-course"],
    twins: [{ isProContent: false, visibilityState: "PRIVATE" }],
  },
  "in a course, with a twin that has it as text": {
    parents: ["live-course"],
    twins: [{ isProContent: "false" }],
  },
  "in a course, with a twin that has no state": {
    parents: ["live-course"],
    twins: [{ isProContent: false, state: undefined }],
  },
  "in a course, with a twin whose state is null": {
    parents: ["live-course"],
    twins: [{ isProContent: false, state: null }],
  },
  "in a course, with a twin whose visibility is null": {
    parents: ["live-course"],
    twins: [{ isProContent: false, visibility: null, visibilityState: null }],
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
  async function updatePost(
    input: { id: string; fields: Partial<Post["fields"]> },
    action: PostAction = "save",
    access?: PostAccess,
  ) {
    const { writePostUpdateToDatabase } = await import("@/lib/posts/write-internal");
    const { usesCourseBuilderPosts } = await import("@/lib/posts-new-query");
    const currentPost = await getPost(input.id, { initializeVersion: !usesCourseBuilderPosts() });
    if (!currentPost) throw new Error("Missing post");
    const { ClientPostUpdateSchema, sentAccess } = await import("@/lib/posts/client-update");
    const postUpdate = ClientPostUpdateSchema.parse(input);
    return writePostUpdateToDatabase({
      currentPost,
      postUpdate,
      action,
      updatedById: "owner",
      chosenAccess: access ?? sentAccess(currentPost, postUpdate),
    });
  }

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
    for (const [index, { type: kind = "post", ...fields }] of (PLACES[place]?.twins ?? []).entries())
      await insert(`${id}-twin-${index}`, kind, { postType: "lesson", slug: id, ...fields });
    return id;
  };
  /** What a visitor gets. The address can change with the title. */
  const site = async (id: string): Promise<"free" | "pro"> => {
    const slug = String((await stored(id))["slug"]);
    const page = await getLessonBySlug(slug);
    if (page?.id !== id) throw new Error(`egghead.io shows ${page?.id} at ${slug}`);
    return lessonRequiresAccess(page) ? "pro" : "free";
  };
  const shown = async (id: string) => (await getPost(id))?.fields.access;
  /** A partial update leaves access alone unless supplied. */
  const save = async (id: string, changes: Partial<Post["fields"]> = {}) => {
    const post = await getPost(id);
    if (!post) throw new Error("no post");
    const { access: _shown, ...fields } = post.fields;
    return updatePost({ id, fields: { ...fields, ...changes } });
  };
  /** The mode without Rails. */
  const newMode = () => {
    vi.stubEnv("BUILDER_CB_POSTS", "true");
    vi.stubEnv("BUILDER_CB_INDEX", "true");
    vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", "staged_test");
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
    for (const name of [
      "ContentContribution",
      "ContentResource",
      "ContentResourceVersion",
      "ContentResourceResource",
      "ContentResourceTag",
      "Tag",
      "User",
      "ContributionType",
    ]) {
      const statement = ddl.find((part) =>
        part.trimStart().startsWith("CREATE TABLE `egghead_" + name + "` ("),
      );
      if (!statement) throw new Error("Missing schema for " + name);
      await pool.query(statement);
    }
    ({ getPost } = await import("@/lib/posts/read"));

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
    for (const name of ["BUILDER_CB_POSTS", "BUILDER_CB_INDEX", "BUILDER_TYPESENSE_STAGED_COLLECTION"])
      vi.stubEnv(name, undefined);
    mocks.rails.mockResolvedValue({ rows: [{ id: 1 }] });
    mocks.meanwhile.mockReset();
    mocks.afterRead.mockReset();
    mocks.afterVersionInsert.mockReset();
    mocks.afterCommit.mockReset();
    const user = {
      id: "owner",
      roles: [{ id: "role", name: "contributor", active: true, description: null }],
    };
    mocks.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) });
    mocks.device.mockResolvedValue({ user, ability: getAbility({ user }) });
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

  it.each([
    ["without the access", false],
    ["with the access that was shown", true],
  ])("a save of the text or the title %s changes nothing about it", async (_, sent) => {
    const changed: object[] = [];
    for (const { type, place, marks } of cases) {
      const id = await lesson(MARKS[marks] ?? {}, place, type);
      // A twin has the old address, so only the text there. Otherwise each has its own title:
      // the address is made from it, and its random end alone can come up twice.
      const title = PLACES[place]?.twins ? {} : { title: `Another title ${id}` };
      const [before, was] = [await stored(id), await site(id)];
      mocks.rails.mockClear();
      await save(id, { body: "new", ...title, ...(sent && { access: was }) });
      const after = await stored(id);
      expect(after["body"]).toBe("new");
      const kept = Object.keys(chosen(was)).every((mark) => after[mark] === before[mark]);
      const [now, rails] = [await site(id), railsAccess()];
      // Search gets the post with what applies on the page.
      expect(vi.mocked(upsertPostToTypeSense).mock.lastCall?.[0]).toMatchObject({
        id,
        fields: { access: now },
      });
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
        expect(vi.mocked(upsertPostToTypeSense).mock.lastCall?.[0]).toBe(saved);
        const result = [saved.fields.access, await shown(id), await site(id)];
        const rails = railsAccess();
        const after = await stored(id);
        if (
          result.some((now) => now !== access) ||
          rails.join() !== String(access === "pro") ||
          Object.entries(chosen(access)).some(([mark, value]) => after[mark] !== value)
        )
          wrong.push({ type, place, marks, access, result, rails, after });
      }
    }
    expect(wrong).toEqual([]);
  }, 240_000);

  it("a lesson can be paid without a course", async () => {
    const id = await lesson({ access: "free" });
    await save(id, { access: "pro" });
    expect(await site(id)).toBe("pro");
  });

  it("a choice counts although it applied already, for when the course changes", async () => {
    const id = await lesson({});
    expect(await shown(id)).toBe("free");
    mocks.rails.mockClear();
    await updatePost({ id, fields: { title: "A lesson" } }, "save", "free");
    expect(await stored(id)).toMatchObject(chosen("free"));
    expect(railsAccess()).toEqual([false]);
    await link("live-course", id);
    expect([await shown(id), await site(id)]).toEqual(["free", "free"]);
  });

  it("publishing a draft leaves it as the reader showed it", async () => {
    const id = await lesson({ state: "draft", access: "pro" });
    mocks.rails.mockClear();
    const fields = { title: "A lesson", state: "published" } as const;
    expect((await updatePost({ id, fields }, "publish")).fields.access).toBe("pro");
    expect(await site(id)).toBe("pro");
    // Rails has it from when the lesson was made.
    expect(railsAccess()).toEqual([null]);
  });

  const waitForRowLock = () =>
    vi.waitFor(async () => {
      const [waiting] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT 1 FROM performance_schema.data_lock_waits wait
           JOIN performance_schema.data_locks held
             ON held.ENGINE_LOCK_ID = wait.REQUESTING_ENGINE_LOCK_ID
          WHERE held.OBJECT_SCHEMA = DATABASE()`,
      );
      expect(waiting).toHaveLength(1);
    }, 10_000);

  it("waits for a save that is running, and keeps all it changed", async () => {
    const id = await lesson({ access: "free", summary: "old" });
    const before = await stored(id);
    const other = await pool.getConnection();
    try {
      await other.beginTransaction();
      const [[row]] = await other.query<mysql.RowDataPacket[]>(
        "SELECT fields FROM egghead_ContentResource WHERE id = ? FOR UPDATE",
        [id],
      );
      const saving = updatePost({ id, fields: { title: "Another title" } });
      await waitForRowLock();
      const theirs = { ...row?.["fields"], body: "theirs", summary: "theirs", ...chosen("pro") };
      await other.query("UPDATE egghead_ContentResource SET fields = ? WHERE id = ?", [
        JSON.stringify(theirs),
        id,
      ]);
      await other.commit();
      const { slug } = (await saving).fields;
      expect(await stored(id)).toEqual({
        ...before,
        ...chosen("pro"),
        body: "theirs",
        summary: "theirs",
        title: "Another title",
        slug,
      });
    } finally {
      // Does nothing after the commit.
      await other.rollback();
      other.release();
    }
  }, 30_000);

  it("keeps what someone else chose while this save was running", async () => {
    const id = await lesson({ access: "pro", isProContent: false }, "in a course");
    mocks.meanwhile.mockImplementationOnce(async () => {
      await save(id, { access: "pro" });
    });
    // Sent along as it was shown, so it's no choice, whatever applies by then.
    expect(await shown(id)).toBe("free");
    await save(id, { body: "new", access: "free" });
    expect(await stored(id)).toMatchObject({ body: "new", access: "pro", isProContent: true });
    expect(await site(id)).toBe("pro");
    // The save of the text went to Rails first, and left the access alone there too.
    expect(railsAccess()).toEqual([null, true]);
  });

  it("keeps a withdrawal made while a save of the title was running", async () => {
    const id = await lesson({ access: "free" });
    const withdrawn = { state: "draft", visibility: "private" } as const;
    mocks.meanwhile.mockImplementationOnce(async () => {
      await save(id, withdrawn);
    });
    await updatePost({ id, fields: { title: "Another title" } });
    expect(await stored(id)).toMatchObject({ ...withdrawn, title: "Another title" });
    // The save of the title is the last to tell search, and says what is stored now.
    const told = vi.mocked(upsertPostToTypeSense).mock.calls.map(([post]) => post.fields);
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ ...withdrawn, title: "Another title" });
    // It told Rails before the withdrawal did, so that is what Rails has.
    const rails = mocks.rails.mock.calls.filter(([sql]) => /UPDATE lessons SET\s+state/.test(sql));
    expect(rails.map(([, [state, , visibility]]) => [state, visibility])).toEqual([
      ["published", "indexed"],
      ["approved", "hidden"],
    ]);
  });

  describe("publication during a save", () => {
    beforeEach(newMode);

    const listed = async () => (await getCourseBySlug("live-course"))?.lessons.map(({ id }) => id);
    const device = async (id: string, action = "save", lastKnownState?: string) => {
      const { PUT } = await import("@/app/api/posts/route");
      return PUT(
        new NextRequest("https://builder.test/api/posts?action=" + action, {
          method: "PUT",
          body: JSON.stringify({
            id,
            lastKnownState,
            fields: { title: id, body: "edited", state: "published" },
          }),
        }),
      );
    };

    it.each([
      ["archive", "archived"],
      ["unpublish", "draft"],
    ] as const)("keeps the device edit and the %s from a second connection", async (action, state) => {
      const publishedAt = "2020-03-04T05:06:07.000Z";
      const id = await lesson({ publishedAt }, "in a course");
      expect(await listed()).toContain(id);
      mocks.meanwhile.mockImplementationOnce(() => updatePost({ id, fields: { title: id } }, action));
      const response = await device(id, "save", "published");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ fields: { state, body: "edited" } });
      expect(await stored(id)).toMatchObject({
        state,
        body: "edited",
        firstPublishedAt: publishedAt,
        publishedAt: null,
        published_at: null,
      });
      expect(await listed()).not.toContain(id);
      expect(vi.mocked(upsertPostToTypeSense).mock.lastCall?.[0].fields.state).toBe(state);
      expect(mocks.rails).not.toHaveBeenCalled();
    });

    it("makes an archive wait once the save has read the row", async () => {
      const id = await lesson({});
      let archive: ReturnType<typeof updatePost> | undefined;
      mocks.afterRead.mockImplementationOnce(async () => {
        archive = updatePost({ id, fields: { title: id } }, "archive");
        // The archive can finish only after the save commits.
        await waitForRowLock();
      });
      const response = await device(id);
      await archive;
      expect(response.status).toBe(200);
      expect(await stored(id)).toMatchObject({ state: "archived", body: "edited" });
    }, 30_000);

    it("keeps a text-only save when another connection archives the post", async () => {
      const id = await lesson({});
      mocks.meanwhile.mockImplementationOnce(() =>
        updatePost({ id, fields: { title: id } }, "archive"),
      );
      const post = await updatePost({ id, fields: { title: id, body: "edited" } });
      expect(post.fields).toMatchObject({ state: "archived", body: "edited" });
      expect((await device(id, "publish")).status).toBe(200);
      await save(id, { body: "another edit" });
      expect(await stored(id)).toMatchObject({ state: "published", body: "another edit" });
    });

    it.each([
      ["draft", "archive", "archived"],
      ["published", "unpublish", "draft"],
    ] as const)("checks the initial %s state when publish overlaps %s", async (start, action, state) => {
      const id = await lesson({ state: start }, "in a course");
      let changed: Fields | undefined;
      mocks.meanwhile.mockImplementationOnce(async () => {
        await updatePost({ id, fields: { title: id } }, action);
        changed = await stored(id);
      });
      const response = await device(id, "publish");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "post_state_conflict",
        currentState: state,
      });
      expect(await stored(id)).toEqual(changed);
      expect(upsertPostToTypeSense).toHaveBeenCalledTimes(1);
      expect((await device(id)).status).toBe(200);
      expect(await stored(id)).toMatchObject({ state, body: "edited" });
      expect(await listed()).not.toContain(id);
      if (state === "draft") {
        expect((await device(id, "publish")).status).toBe(200);
        expect(await listed()).toContain(id);
      }
    });

    const unversionedLesson = async (marks: Fields = {}) => {
      const id = await lesson(marks);
      await pool.query("UPDATE egghead_ContentResource SET currentVersionId = NULL WHERE id = ?", [id]);
      return id;
    };
    const versions = async (id: string) => {
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT fields->>'$.body' AS body FROM egghead_ContentResourceVersion WHERE resourceId = ? ORDER BY versionNumber",
        [id],
      );
      return rows.map((row) => row["body"]);
    };

    it("reports a version conflict and rolls back the whole device edit", async () => {
      const id = await unversionedLesson();
      const before = await stored(id);
      const other = await unversionedLesson({ ...before, body: "edited" });
      const otherPost = await getPost(other);
      expect(otherPost?.id).toBe(other);
      const response = await device(id);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "post_version_collision" });
      expect(await stored(id)).toEqual(before);
      expect(await versions(id)).toEqual([]);
      expect(await versions(other)).toEqual(["edited"]);
    });

    it.each(["earlier", "missing"])("keeps the current text when the referenced version is %s", async (kind) => {
      const id = await unversionedLesson();
      const first = await getPost(id);
      if (!first?.currentVersionId) throw new Error("Missing first version");
      if (kind === "missing")
        await pool.query("DELETE FROM egghead_ContentResourceVersion WHERE id = ?", [first.currentVersionId]);
      await pool.query(
        "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.body', 'middle') WHERE id = ?",
        [id],
      );
      expect((await device(id)).status).toBe(200);
      const [history] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT child.fields->>'$.body' AS body, parent.fields->>'$.body' AS previous
         FROM egghead_ContentResourceVersion child
         LEFT JOIN egghead_ContentResourceVersion parent ON parent.id = child.parentVersionId
         WHERE child.resourceId = ? ORDER BY child.versionNumber`,
        [id],
      );
      expect(history).toEqual([
        ...(kind === "earlier" ? [{ body: "old", previous: null }] : []),
        { body: "middle", previous: kind === "earlier" ? "old" : null },
        { body: "edited", previous: "middle" },
      ]);
    });

    it("recreates a missing version with a matching ID without making it its own parent", async () => {
      const id = await unversionedLesson();
      const original = await getPost(id);
      if (!original?.currentVersionId) throw new Error("Missing first version");
      await pool.query("DELETE FROM egghead_ContentResourceVersion WHERE id = ?", [original.currentVersionId]);
      expect((await device(id)).status).toBe(200);
      const [history] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT fields->>'$.body' AS body, parentVersionId FROM egghead_ContentResourceVersion WHERE resourceId = ? ORDER BY versionNumber",
        [id],
      );
      expect(history).toEqual([
        { body: "old", parentVersionId: null },
        { body: "edited", parentVersionId: original.currentVersionId },
      ]);
    });

    it("moves the pointer back to the first version when its text returns", async () => {
      const id = await unversionedLesson();
      const first = await getPost(id);
      if (!first?.currentVersionId) throw new Error("Missing first version");
      expect((await device(id)).status).toBe(200);
      expect((await getPost(id))?.currentVersionId).not.toBe(first.currentVersionId);
      await updatePost({ id, fields: { title: id, body: "old" } });
      expect((await getPost(id))?.currentVersionId).toBe(first.currentVersionId);
      expect(await versions(id)).toEqual(["old", "edited"]);
    });

    it("versions both edits when both commit before either writer reads back", async () => {
      const { writePostUpdateToDatabase } = await import("@/lib/posts/write-internal");
      const id = await unversionedLesson();
      const currentPost = await getPost(id);
      if (!currentPost) throw new Error("Missing lesson");
      const write = (body: string, updatedById: string, action: "save" | "archive") =>
        writePostUpdateToDatabase({
          currentPost,
          postUpdate: { id, fields: { title: id, body } },
          action,
          updatedById,
        });
      // Both started from the same post. Hold the first response until the second edit commits.
      mocks.afterCommit.mockImplementationOnce(() => write("second edit", "second", "archive"));
      await write("first edit", "first", "save");
      const [history] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT child.fields->>'$.body' AS body, child.fields->>'$.state' AS state,
                child.createdById, parent.fields->>'$.body' AS previous
         FROM egghead_ContentResourceVersion child
         LEFT JOIN egghead_ContentResourceVersion parent ON parent.id = child.parentVersionId
         WHERE child.resourceId = ? ORDER BY child.versionNumber`,
        [id],
      );
      expect(history).toEqual([
        { body: "old", state: "published", createdById: "owner", previous: null },
        { body: "first edit", state: "published", createdById: "first", previous: "old" },
        { body: "second edit", state: "archived", createdById: "second", previous: "first edit" },
      ]);
      expect(await stored(id)).toMatchObject({ body: "second edit" });
    });

    it("reads the latest version number through the save transaction", async () => {
      const id = await unversionedLesson();
      await getPost(id);
      expect((await device(id)).status).toBe(200);
      expect(await versions(id)).toEqual(["old", "edited"]);
      // Only a lookup on the locked connection can see this uncommitted change.
      mocks.afterRead.mockImplementationOnce((connection: PoolConnection) =>
        connection.query(
          "UPDATE egghead_ContentResourceVersion SET versionNumber = 3 WHERE resourceId = ? AND versionNumber = 2",
          [id],
        ),
      );
      await updatePost({ id, fields: { title: id, body: "next edit" } });
      const [numbers] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT versionNumber FROM egghead_ContentResourceVersion WHERE resourceId = ? ORDER BY versionNumber",
        [id],
      );
      expect(numbers.map((row) => row["versionNumber"])).toEqual([1, 3, 4]);
    });

    it("uses the stored original as parent even when its pointer was missing", async () => {
      const id = await unversionedLesson();
      const original = await getPost(id);
      await pool.query("UPDATE egghead_ContentResource SET currentVersionId = NULL WHERE id = ?", [id]);
      expect((await device(id)).status).toBe(200);
      const [children] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT parentVersionId FROM egghead_ContentResourceVersion WHERE resourceId = ? AND versionNumber = 2",
        [id],
      );
      expect(children).toEqual([{ parentVersionId: original?.currentVersionId }]);
    });

    it("rolls back both texts if the edited version cannot be written", async () => {
      const id = await unversionedLesson();
      mocks.afterVersionInsert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("insert failed"));
      const response = await device(id, "archive");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Failed to update post" });
      expect(await stored(id)).toMatchObject({ state: "published", body: "old" });
      expect(await versions(id)).toEqual([]);
      expect(refreshPostInTypeSense).not.toHaveBeenCalled();
    });

    it("keeps the original text when writing its first version fails", async () => {
      const id = await unversionedLesson();
      const before = await stored(id);
      mocks.afterVersionInsert.mockRejectedValueOnce(new Error("version write failed"));
      expect((await device(id, "archive")).status).toBe(500);
      expect(await stored(id)).toEqual(before);
      expect(await versions(id)).toEqual([]);
      expect(upsertPostToTypeSense).not.toHaveBeenCalled();
    });

    it("reads the original again when it retries a deadlocked first save", async () => {
      const id = await unversionedLesson();
      mocks.afterVersionInsert.mockImplementationOnce((connection: PoolConnection) =>
        connection.query("SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213"),
      );
      mocks.meanwhile.mockResolvedValueOnce(undefined).mockImplementationOnce(() =>
        pool.query(
          "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.body', 'new original') WHERE id = ?",
          [id],
        ),
      );
      expect((await device(id)).status).toBe(200);
      expect(await versions(id)).toEqual(["new original", "edited"]);
      expect(upsertPostToTypeSense).toHaveBeenCalledTimes(1);
    });

    it("refuses a publish archived between attempts and leaves no versions", async () => {
      const id = await unversionedLesson({ state: "draft" });
      mocks.afterVersionInsert.mockImplementationOnce((connection: PoolConnection) =>
        connection.query("SIGNAL SQLSTATE '40001' SET MYSQL_ERRNO = 1213"),
      );
      mocks.meanwhile.mockResolvedValueOnce(undefined).mockImplementationOnce(() =>
        pool.query(
          "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.state', 'archived') WHERE id = ?",
          [id],
        ),
      );
      const response = await device(id, "publish");
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "post_state_conflict", currentState: "archived" });
      expect(await stored(id)).toMatchObject({ state: "archived", body: "old" });
      expect(await versions(id)).toEqual([]);
      expect(upsertPostToTypeSense).not.toHaveBeenCalled();
    });

    it("stops after a second deadlock and leaves the post untouched", async () => {
      const id = await unversionedLesson();
      const error = new Error("Deadlock found (errno 1213) (sqlstate 40001)");
      mocks.afterVersionInsert.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      expect((await device(id)).status).toBe(500);
      expect(mocks.afterVersionInsert).toHaveBeenCalledTimes(2);
      expect(await stored(id)).toMatchObject({ body: "old" });
      expect(await versions(id)).toEqual([]);
    });

    it("keeps the version another save added before the first edit got the lock", async () => {
      const id = await unversionedLesson();
      mocks.meanwhile.mockImplementationOnce(() =>
        updatePost({ id, fields: { title: id, body: "earlier edit" } }),
      );
      expect((await device(id)).status).toBe(200);
      expect(await versions(id)).toEqual(["old", "earlier edit", "edited"]);
      const [parents] = await pool.query<mysql.RowDataPacket[]>(
        `SELECT parent.fields->>'$.body' AS body FROM egghead_ContentResourceVersion child
         JOIN egghead_ContentResourceVersion parent ON parent.id = child.parentVersionId
         WHERE child.resourceId = ? AND child.versionNumber = 3`,
        [id],
      );
      expect(parents).toEqual([{ body: "earlier edit" }]);
    });

    it("keeps the original text as the first version on a device save", async () => {
      const id = await unversionedLesson();
      expect((await device(id)).status).toBe(200);
      expect(await versions(id)).toEqual(["old", "edited"]);
    });

    it("compares the device's last known state before publishing, even on a first edit", async () => {
      const id = await unversionedLesson({ state: "archived" });
      const before = await stored(id);
      expect((await device(id, "publish", "unknown")).status).toBe(400);
      const result = await device(id, "publish", "draft");
      expect(result.status).toBe(409);
      expect(await result.json()).toMatchObject({
        code: "post_state_conflict",
        currentState: "archived",
      });
      expect(await stored(id)).toEqual(before);
      expect(await versions(id)).toEqual([]);
      expect(upsertPostToTypeSense).not.toHaveBeenCalled();
    });

    it.each(["prefetched", "writer"])("leaves no version after a refused %s publish", async (caller) => {
      const { writePostUpdateToDatabase } = await import("@/lib/posts/write-internal");
      const id = await unversionedLesson({ state: "draft" });
      mocks.meanwhile.mockImplementationOnce(() =>
        pool.query(
          "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.state', 'archived') WHERE id = ?",
          [id],
        ),
      );
      const postUpdate = { id, fields: { title: id, body: "edited" } };
      const publishing = caller === "prefetched"
        ? updatePost(postUpdate, "publish")
        : writePostUpdateToDatabase({ postUpdate, action: "publish", updatedById: "owner" });
      await expect(publishing).rejects.toMatchObject({ currentState: "archived" });
      expect(await stored(id)).toMatchObject({ state: "archived", body: "old" });
      expect(await versions(id)).toEqual([]);
    });

    it.each([
      ["private", "public"],
      ["public", "private"],
    ] as const)("publishes with visibility changed from %s to %s during the request", async (before, visibility) => {
      const id = await lesson({ state: "draft", visibility: before });
      mocks.meanwhile.mockImplementationOnce(() => updatePost({ id, fields: { title: id, visibility } }));
      expect((await device(id, "publish")).status).toBe(200);
      expect(await stored(id)).toMatchObject({ state: "published", visibility, visibilityState: visibility });
    });

    it("only checks the device's last known state on publish", async () => {
      const id = await lesson({});
      for (const action of ["save", "unpublish", "archive"]) {
        expect((await device(id, action, "archived")).status).toBe(200);
      }
      expect(await stored(id)).toMatchObject({ state: "archived", body: "edited" });
      expect((await device(id, "publish", "archived")).status).toBe(200);
    });

    it("saves and publishes an uncontested edit through the API", async () => {
      const id = await lesson({ state: "draft" });
      expect((await device(id)).status).toBe(200);
      expect(await stored(id)).toMatchObject({ body: "edited", state: "draft" });
      expect((await device(id, "publish", "draft")).status).toBe(200);
      expect(await stored(id)).toMatchObject({ body: "edited", state: "published" });
    });

    it("ignores the new option with CourseBuilder posts off", async () => {
      vi.stubEnv("BUILDER_CB_POSTS", "false");
      const id = await lesson({ state: "draft" });
      expect((await device(id, "publish", "unknown")).status).toBe(200);
      expect(await stored(id)).toMatchObject({ state: "published", body: "edited" });
      expect(mocks.rails).toHaveBeenCalled();
    });

    const incomplete = {
      code: "post_saved_update_incomplete",
      error: "Your changes were saved, but finishing the update failed.",
    };

    it("reports the saved archive even if both search attempts fail", async () => {
      const id = await lesson({});
      vi.mocked(upsertPostToTypeSense).mockRejectedValueOnce(new Error("search offline"));
      vi.mocked(refreshPostInTypeSense).mockRejectedValueOnce(new Error("still offline"));
      const response = await device(id, "archive");
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(incomplete);
      expect(await stored(id)).toMatchObject({ body: "edited", state: "archived" });
      expect(refreshPostInTypeSense).toHaveBeenCalledWith(id);
    });

    it("reports the saved edit and refreshes search when the post cannot be parsed", async () => {
      const id = await lesson({});
      mocks.afterCommit.mockImplementationOnce(() =>
        pool.query(
          "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.title', 42) WHERE id = ?",
          [id],
        ),
      );
      const response = await device(id);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(incomplete);
      expect(await stored(id)).toMatchObject({ body: "edited" });
      expect(refreshPostInTypeSense).toHaveBeenCalledWith(id);
    });

    it("reports a delete after the edit committed", async () => {
      const { deletePostFromDatabase: deletePost } = await import("@/lib/posts/write-internal");
      const id = await lesson({});
      mocks.afterCommit.mockImplementationOnce(() => deletePost(id));
      const response = await device(id);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "post_state_conflict",
        currentState: "deleted",
        error: "Your changes were saved. The post was then deleted.",
      });
      expect(await stored(id)).toMatchObject({ state: "deleted", body: "edited" });
      expect(upsertPostToTypeSense).not.toHaveBeenCalled();
    });

    it("tells the device when the post was deleted and leaves the text alone", async () => {
      const { deletePostFromDatabase: deletePost } = await import("@/lib/posts/write-internal");
      const id = await lesson({}, "in a course");
      mocks.meanwhile.mockImplementationOnce(() => deletePost(id));
      const response = await device(id);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "post_state_conflict",
        currentState: "deleted",
      });
      expect(await stored(id)).toMatchObject({ state: "deleted", body: "old" });
      expect(await listed()).not.toContain(id);
      expect(upsertPostToTypeSense).not.toHaveBeenCalled();
      expect(refreshPostInTypeSense).toHaveBeenCalledWith(id);
    });
  });

  it("without Rails: a save leaves the access alone, and a choice counts", async () => {
    newMode();
    const wrong: object[] = [];
    // This mode only saves rows of type post.
    for (const { type, place, marks } of cases.filter((one) => one.type === "post")) {
      const id = await lesson(MARKS[marks] ?? {}, place, type);
      const [before, was] = [await stored(id), await site(id)];
      await save(id, { body: "new", access: was });
      const after = await stored(id);
      expect(after["body"]).toBe("new");
      const kept = Object.keys(chosen(was)).every((mark) => after[mark] === before[mark]);
      const other = was === "pro" ? "free" : "pro";
      const now = await site(id);
      await save(id, { access: other });
      const [then, all] = [await site(id), await stored(id)];
      if (
        !kept ||
        now !== was ||
        then !== other ||
        Object.entries(chosen(other)).some(([mark, value]) => all[mark] !== value)
      )
        wrong.push({ type, place, marks, was, now, then, after, all });
    }
    expect(wrong).toEqual([]);
    expect(mocks.rails).not.toHaveBeenCalled();
  }, 180_000);

  it.each([
    ["with Rails", () => {}],
    ["without Rails", newMode],
  ])("%s, a typo corrected while the course is withdrawn doesn't make it free", async (_, mode) => {
    mode();
    const course = `withdrawn-${++made}`;
    await insert(course, "post", { postType: "course", access: "pro", state: "draft" });
    const id = await lesson({});
    await link(course, id);
    expect([await shown(id), await site(id)]).toEqual(["free", "free"]);
    await save(id, { body: "new", access: "free" });
    await pool.query(
      "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.state', 'published') WHERE id = ?",
      [course],
    );
    expect([await shown(id), await site(id)]).toEqual(["pro", "pro"]);
  });

  it.each(["on its own", "in a course"])(
    "without Rails, a new lesson published %s is for members until its author opens it",
    async (place) => {
      newMode();
      const id = await lesson({ state: "draft", ...chosen("pro") }, place);
      const fields = { title: "A lesson" };
      const published = await updatePost({ id, fields }, "publish");
      expect(published.fields).toMatchObject({ state: "published", access: "pro" });
      expect(await site(id)).toBe("pro");
      await updatePost({ id, fields }, "save", "free");
      expect([await shown(id), await site(id)]).toEqual(["free", "free"]);
    },
  );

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

  it("hands over the teacher's record, and leaves the others", async () => {
    const { db } = await import("@/db");
    const { moveTeacherCredit } = await import("@/lib/posts/credits");
    await pool.query(
      "INSERT INTO egghead_ContributionType (id, slug, name) VALUES ('a', 'author', 'Author'), ('i', 'instructor', 'Instructor'), ('e', 'editor', 'Editor')",
    );
    /** Who has which record after it was handed to "next". The owner is "import". */
    const after = async (...credits: [user: string, type: string, active?: boolean][]) => {
      const id = await lesson({});
      for (const [index, [user, type, active = true]] of credits.entries())
        await pool.query(
          "INSERT INTO egghead_ContentContribution (id, userId, contentId, contributionTypeId, active) VALUES (?, ?, ?, ?, ?)",
          [`${id}-${index}`, user, id, type, active],
        );
      await db.transaction((tx) =>
        moveTeacherCredit(tx, { id, createdById: "import" }, "next", "a"),
      );
      const [rows] = await pool.query<mysql.RowDataPacket[]>(
        "SELECT CONCAT(userId, ' ', contributionTypeId) AS credit FROM egghead_ContentContribution WHERE contentId = ? ORDER BY credit",
        [id],
      );
      return rows.map(({ credit }) => credit);
    };
    expect(await after()).toEqual(["next a"]);
    expect(await after(["import", "a"], ["import", "e"])).toEqual(["import e", "next a"]);
    expect(await after(["old", "i"], ["else", "e"])).toEqual(["else e", "next i"]);
    expect(await after(["old", "i", false])).toEqual(["next a", "old i"]);
    expect(await after(["one", "a"], ["two", "a"])).toEqual(["next a", "one a", "two a"]);
    expect(await after(["import", "a"], ["next", "a"])).toEqual(["next a"]);
    await expect(after(["one", "a"], ["two", "i"])).rejects.toThrow("several teachers");
  });

  it("a course without a kind of its own stays a course", async () => {
    await insert("imported-course", "course", { eggheadPlaylistId: 99, accessState: "pro" });
    expect((await getPost("imported-course"))?.fields.postType).toBe("course");
    await save("imported-course", { body: "new" });
    expect(await stored("imported-course")).toMatchObject({ postType: "course", body: "new" });
    expect((await getCourseBySlug("imported-course"))?.access).toBe("pro");
  });

  it.each([
    ["without the access", false],
    ["with the access that was shown", true],
  ])("the same for a course, its text saved %s", async (_, sent) => {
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
      const id = `course-${index}-${sent}`;
      await insert(id, "post", { postType: "course", eggheadPlaylistId: index + 1, ...marks });
      const page = async () => (await getCourseBySlug(id))?.access;
      const [before, was] = [await stored(id), await page()];
      if ((await shown(id)) !== was) wrong.push({ marks, was, shown: await shown(id) });
      mocks.rails.mockClear();
      await save(id, { body: "new", ...(sent && { access: was }) });
      const after = await stored(id);
      if (
        railsAccess().length !== 1 ||
        railsAccess()[0] !== null ||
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
