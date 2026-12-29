import { readFileSync } from "node:fs";
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from "mysql2/promise";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EGGHEAD_TYPESENSE_COLLECTION_SCHEMA } from "@egghead/core/typesense-schema";

import { PostSchema } from "../../src/lib/posts";
import {
  refreshPostInTypeSense,
  removePostFromTypeSense,
  upsertPostToTypeSense,
} from "../../src/lib/typesense/post";
import { searchResultFromLegacyDocument } from "../../../web/src/content/search";
import { instructorPodcastDate, parseInstructorPodcastDocuments } from "../../../web/src/feeds/instructor-podcast";
import { fakeOldIndex } from "./fake-old-index";

/**
 * The index the old site left, which egghead.io searches, as the mode without Rails
 * keeps it: read back with egghead.io's own reader, from rows in MySQL.
 */

// Opt in with OLD_INDEX_MYSQL_TEST_URL pointing at an empty local *_test schema.
const mysqlUrl = process.env["OLD_INDEX_MYSQL_TEST_URL"];
if (mysqlUrl) {
  const url = new URL(mysqlUrl);
  if (
    url.protocol !== "mysql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !/^\/\w+_test$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new Error("OLD_INDEX_MYSQL_TEST_URL must point to a local *_test database");
}

let pool: Pool;
let old = fakeOldIndex();
/** The new collection, when there is one. */
const staged = new Map<string, Record<string, unknown>>();
const wires = vi.hoisted(() => {
  // Read while modules load.
  process.env["NEXT_PUBLIC_APP_NAME"] = "egghead";
  process.env["SKIP_ENV_VALIDATION"] = "1";
  return {
    rails: vi.fn(() => {
      throw new Error("Rails is gone");
    }),
    stagedOffline: false,
    beforeStaged: async () => {},
    beforeQuery: async (_sql: string) => {},
  };
});
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ unstable_cache: (read: unknown) => read }));
vi.mock("@/lib/utils/logger", () => ({ logger: {} }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/egghead", () => ({
  getEggheadResource: wires.rails,
  getEggheadUserProfile: wires.rails,
}));
vi.mock("@/lib/typesense/client", () => ({
  getTypesenseCollectionName: () => "content_test",
  createTypesenseClient: () => ({
    collections: (name: string) => {
      if (name === "content_test") return old.collection;
      expect(name).toBe("staged_test");
      return {
        retrieve: async () => ({ ...EGGHEAD_TYPESENSE_COLLECTION_SCHEMA, name }),
        documents: (id?: string) => ({
          upsert: async (document: { id: string }) => {
            if (wires.stagedOffline) throw new Error("staged is down");
            await wires.beforeStaged();
            staged.set(document.id, document);
          },
          delete: async () => {
            if (wires.stagedOffline) throw new Error("staged is down");
            staged.delete(id ?? "");
          },
        }),
      };
    },
  }),
}));
vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/planetscale-serverless");
  const { Client } = await import("@planetscale/database");
  const schema = await import("@/db/schema");
  return { db: drizzle(new Client({}), { schema }), courseBuilderAdapter: {} };
});
// Keep PlanetScale Drizzle's queries, mapping and error text; change only the transport.
vi.mock("@planetscale/database", () => {
  class Client {
    constructor(
      _config: object,
      private readonly held?: PoolConnection,
    ) {}
    async execute(sql: string, params: unknown[], options: { as: string }) {
      await wires.beforeQuery(sql);
      const query = { sql, values: params, rowsAsArray: options.as === "array" };
      const [result] = await (this.held ?? pool).query(query);
      return Array.isArray(result)
        ? { rows: result }
        : { rowsAffected: result.affectedRows, insertId: String(result.insertId) };
    }
  }
  return { Client };
});

type Fields = Record<string, unknown>;
const WHEN = "2026-03-02 10:00:00";
const PUBLISHED = Date.parse("2026-01-05T00:00:00Z");

async function insert(id: string, fields: Fields, type = "post", createdById = "maker") {
  await pool.query(
    "INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    [
      id,
      type,
      createdById,
      JSON.stringify({
        title: `Title of ${id}`,
        slug: `slug-of-${id}`,
        postType: "lesson",
        state: "published",
        visibility: "public",
        access: "pro",
        body: "Text.",
        ...fields,
      }),
      WHEN,
      WHEN,
    ],
  );
  return id;
}
const change = (id: string, fields: Fields) =>
  pool.query(
    "UPDATE egghead_ContentResource SET fields = JSON_MERGE_PATCH(fields, ?) WHERE id = ?",
    [JSON.stringify(fields), id],
  );
const credit = (contentId: string, userId: string, kind = "author") =>
  pool.query(
    "INSERT INTO egghead_ContentContribution (id, contentId, userId, contributionTypeId) VALUES (?, ?, ?, ?)",
    [`${contentId}-${userId}-${kind}`, contentId, userId, kind],
  );
const link = (parent: string, child: string, position = 0) =>
  pool.query(
    "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES (?, ?, ?)",
    [parent, child, position],
  );
/** As the old site or the other mode put it in. */
const inSearch = (entry: Fields & { id: string; type: string }) =>
  old.entries.set(entry.id, { title: "Before", updated_at_timestamp: 1_700_000_000, ...entry });
const ids = () => [...old.entries.keys()].toSorted();
const entry = (id: string) => {
  const found = old.entries.get(id);
  if (!found) throw new Error(`${id} isn't in search, only ${ids().join(", ")}`);
  return found;
};
/** What a visitor gets for it on /q. */
const shown = (id: string) => {
  const { title, slug, path, type } = entry(id);
  return searchResultFromLegacyDocument({
    ...entry(id),
    title: String(title),
    slug: String(slug),
    path: String(path),
    type: String(type),
  });
};
/** The next write is slow: before it lands, `meanwhile` happens. */
function slowWrite(meanwhile: () => Promise<unknown>) {
  const write = old.upsert.getMockImplementation();
  old.upsert.mockImplementationOnce(async (written) => {
    await meanwhile();
    await write?.(written);
  });
}
/** The same mode as before the switch. It asks Rails, so only what it takes out is tried here. */
const goBack = () => {
  vi.stubEnv("BUILDER_CB_INDEX", undefined);
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
};
async function postOf(id: string) {
  const [[row]] = await pool.query<RowDataPacket[]>(
    "SELECT * FROM egghead_ContentResource WHERE id = ?",
    [id],
  );
  const fields: unknown = typeof row?.fields === "string" ? JSON.parse(row.fields) : row?.fields;
  return PostSchema.parse({ ...row, fields, resources: [] });
}

describe.skipIf(!mysqlUrl)("the old index in the mode without Rails", () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeAll(async () => {
    if (!mysqlUrl) return;
    pool = mysql.createPool({
      uri: mysqlUrl,
      connectionLimit: 4,
      dateStrings: true,
      multipleStatements: true,
    });
    await pool.query(readFileSync(new URL("../fixtures/live-schema.sql", import.meta.url), "utf8"));
    await pool.query("INSERT INTO egghead_User (id, name, email) VALUES ?", [
      [
        ["maker", "Row Maker", "maker@example.invalid"],
        ["ada", "Ada Teacher", "ada@example.invalid"],
        ["other-ada", "Ada Teacher", "other@example.invalid"],
        ["zoe", "Zoe Teacher", "zoe@example.invalid"],
        ["nameless", null, "nameless@example.invalid"],
      ],
    ]);
    await pool.query("INSERT INTO egghead_ContributionType (id, slug, name) VALUES ?", [
      ["author", "instructor", "editor"].map((kind) => [kind, kind, kind]),
    ]);
    const tag = { id: 1, label: "React", description: null, image_url: "https://example.invalid/r.png" };
    await pool.query("INSERT INTO egghead_Tag (id, type, fields) VALUES ?", [
      [
        ["react", "topic", JSON.stringify({ ...tag, name: "react", slug: "react" })],
        ["css", "topic", JSON.stringify({ name: "css" })],
        ["gone", "topic", JSON.stringify({ name: "gone" })],
      ],
    ]);
    await pool.query("UPDATE egghead_Tag SET deletedAt = NOW() WHERE id = 'gone'");
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    vi.stubEnv("BUILDER_CB_INDEX", "true");
    vi.stubEnv("BUILDER_CB_POSTS", "true");
    vi.stubEnv("BUILDER_INDEX_PAUSED", undefined);
    vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", undefined);
    old = fakeOldIndex();
    staged.clear();
    wires.stagedOffline = false;
    wires.beforeStaged = async () => {};
    wires.beforeQuery = async () => {};
    log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const table of ["ContentResource", "ContentResourceResource", "ContentContribution", "ContentResourceTag"])
      await pool.query(`DELETE FROM egghead_${table}`);
  });
  afterEach(() => {
    expect(wires.rails).not.toHaveBeenCalled();
    log.mockRestore();
    vi.unstubAllEnvs();
  });

  describe("an entry's id", () => {
    it.each<[string, string, Fields, string, string]>([
      ["a lesson with a number", "post_abcde", { eggheadLessonId: 10 }, "10", "lesson"],
      ["a new lesson", "post_abcde", {}, "abcde", "lesson"],
      ["a course with a number", "post_abcde", { postType: "course", eggheadPlaylistId: 20 }, "20", "playlist"],
      ["a new course", "post_abcde", { postType: "course" }, "abcde", "playlist"],
      ["an article", "post_abcde", { postType: "article", eggheadLessonId: 10 }, "abcde", "article"],
      ["a podcast with a number", "post_abcde", { postType: "podcast", eggheadLessonId: 10 }, "10", "podcast"],
      ["a new podcast", "post_abcde", { postType: "podcast" }, "abcde", "podcast"],
      ["a case study", "abcde", { postType: "case-study" }, "abcde", "case-study"],
      ["a talk with a number", "post_abcde", { postType: "talk", eggheadLessonId: 10 }, "10", "talk"],
      ["a tip that is a lesson now", "tip-0d-1a", { eggheadLessonId: 10 }, "10", "lesson"],
      // The number of a lesson that is somebody else's.
      ["a new lesson whose id is all digits", "post_12345", {}, "post_12345", "lesson"],
      ["an article whose id is all digits", "post_12345", { postType: "article" }, "12345", "article"],
      ["a case study whose id is all digits", "12345", { postType: "case-study" }, "12345", "case-study"],
      ["a story whose id is all digits", "post_12345", { postType: "success-story" }, "12345", "success-story"],
      ["a tip with a number", "post_abcde", { postType: "tip", eggheadLessonId: 10 }, "10", "tip"],
    ])("is found again for %s, in both modes", async (_, id, fields, expected, type) => {
      const others = [
        ["podcast_10", "podcast"],
        ["podcast_20", "podcast"],
        ["12345", "lesson"],
        ["lesson_12345", "lesson"],
      ] as const;
      for (const [other, kind] of others) if (other !== expected) inSearch({ id: other, type: kind });
      const before = ids();
      await insert(id, fields);
      await refreshPostInTypeSense(id);
      await refreshPostInTypeSense(id);
      expect(ids()).toEqual([...before, expected].toSorted());
      expect(entry(expected)).toMatchObject({ type, externalId: id.replace("post_", "") });
      // egghead.io's search leaves tips out.
      expect(shown(expected)?.href).toBe(type === "tip" ? undefined : `/slug-of-${id}`);

      await change(id, { state: "draft" });
      await refreshPostInTypeSense(id);
      expect(ids()).toEqual(before);

      // Also after going back: the other mode takes out what this one put in.
      await change(id, { state: "published" });
      await refreshPostInTypeSense(id);
      expect(ids()).toContain(expected);
      goBack();
      if (["lesson", "course", "article", "podcast"].includes(String(fields.postType ?? "lesson"))) {
        await removePostFromTypeSense(await postOf(id));
        expect(ids()).toEqual(before);
      }
    });

    it("stays the only one when the kind changes or the old site had called it otherwise", async () => {
      await insert("post_abcde", { eggheadLessonId: 10 });
      for (const [id, type] of [
        ["lesson_10", "lesson"],
        ["talk_10", "talk"],
        ["abcde", "article"],
      ] as const)
        inSearch({ id, type });
      old.remove.mockImplementationOnce(async ({ filter_by }) => {
        // Its own is in by then, so it's never missing.
        expect(ids()).toContain("10");
        for (const { document } of (await old.search({ q: "*", filter_by })).hits)
          old.entries.delete(document.id);
        return { num_deleted: 0 };
      });
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["10"]);
      await change("post_abcde", { postType: "article" });
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["abcde"]);
    });

    it.each([{}, { eggheadLessonId: 9 }])("of an imported row isn't touched: %j", async (number) => {
      await insert("cuid", number, "lesson");
      inSearch({ id: "lesson_9", type: "lesson", slug: "slug-of-cuid" });
      const before = structuredClone(entry("lesson_9"));
      await refreshPostInTypeSense("cuid");
      await change("cuid", { state: "draft" });
      await refreshPostInTypeSense("cuid");
      expect([...old.entries.values()]).toEqual([before]);
    });

    it.each([
      ["a course", "post_abcde", { postType: "course", eggheadPlaylistId: 20 }, "20", "lesson", "playlist_20"],
      ["a lesson", "post_abcde", { eggheadLessonId: 10 }, "10", "playlist", "lesson_10"],
      ["an article", "post_12345", { postType: "article" }, "12345", "lesson", "post_12345"],
    ])("leaves somebody else's where %s would go", async (_, id, fields, place, theirs, next) => {
      inSearch({ id: place, type: theirs, slug: "theirs" });
      const before = structuredClone(entry(place));
      await insert(id, fields);
      for (const _ of ["first", "second"]) {
        await refreshPostInTypeSense(id);
        expect(ids()).toEqual([place, next].toSorted());
        expect(entry(place)).toEqual(before);
      }
      await change(id, { state: "draft" });
      await refreshPostInTypeSense(id);
      expect([...old.entries.values()]).toEqual([before]);

      // The other mode finds it there too.
      await change(id, { state: "published" });
      await refreshPostInTypeSense(id);
      goBack();
      await removePostFromTypeSense(await postOf(id));
      expect([...old.entries.values()]).toEqual([before]);
      vi.stubEnv("BUILDER_CB_INDEX", "true");

      // Once that is free, it's the usual one again.
      await refreshPostInTypeSense(id);
      old.entries.delete(place);
      await refreshPostInTypeSense(id);
      expect(ids()).toEqual([place]);
    });

    it("isn't made when somebody else has the only one there is", async () => {
      inSearch({ id: "12345", type: "lesson", slug: "theirs" });
      const before = structuredClone(entry("12345"));
      await insert("12345", { postType: "case-study" });
      await expect(refreshPostInTypeSense("12345")).rejects.toThrow("No free place");
      expect([...old.entries.values()]).toEqual([before]);
      await change("12345", { state: "draft" });
      await refreshPostInTypeSense("12345");
      expect([...old.entries.values()]).toEqual([before]);
      await change("12345", { state: "published", postType: "something-new" });
      await expect(refreshPostInTypeSense("12345")).rejects.toThrow("No free place");
    });

    it("follows a podcast that becomes an article", async () => {
      inSearch({ id: "podcast_10", type: "podcast" });
      await insert("post_abcde", { postType: "podcast", eggheadLessonId: 10 });
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["10", "podcast_10"]);
      await change("post_abcde", { postType: "article" });
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["abcde", "podcast_10"]);
    });

    it("goes with a post that has a number and no row any more", async () => {
      const id = await insert("post_abcde", { eggheadLessonId: 10 });
      const post = await postOf(id);
      const drop = () => pool.query("DELETE FROM egghead_ContentResource WHERE id = ?", [id]);
      await refreshPostInTypeSense(id);
      inSearch({ id: "lesson_10", type: "lesson" });
      await drop();
      // An imported one never was ours to take out.
      await removePostFromTypeSense({ ...post, type: "lesson" });
      expect(ids()).toEqual(["10", "lesson_10"]);
      await removePostFromTypeSense(post);
      expect(ids()).toEqual([]);

      // The same when the row goes while a save is on its way.
      await insert(id, { eggheadLessonId: 10 });
      slowWrite(drop);
      await refreshPostInTypeSense(id);
      expect(old.upsert).toHaveBeenCalledTimes(2);
      expect(ids()).toEqual([]);

      // And when it goes just before the second look, the only one that reads the credits.
      await insert(id, { eggheadLessonId: 10 });
      slowWrite(async () => {
        wires.beforeQuery = async (sql) => {
          if (!sql.includes("egghead_ContentContribution")) return;
          wires.beforeQuery = async () => {};
          await drop();
        };
      });
      await refreshPostInTypeSense(id);
      expect(old.upsert).toHaveBeenCalledTimes(3);
      expect(ids()).toEqual([]);
    });

    it("goes with a withdrawn post although the database is down by then", async () => {
      const id = await insert("post_abcde", { eggheadLessonId: 10 });
      const down = async () => {
        throw new Error("the database is down");
      };
      slowWrite(async () => {
        await change(id, { state: "draft" });
        wires.beforeQuery = down;
      });
      await expect(refreshPostInTypeSense(id)).rejects.toThrow("the database is down");
      expect(old.upsert).toHaveBeenCalledTimes(1);
      expect(ids()).toEqual([]);

      // Nothing says what this one was, so nobody may think it's done.
      const removals = old.remove.mock.calls.length;
      let reads = 0;
      wires.beforeQuery = async () => {
        if (++reads > 1) await down();
      };
      await expect(refreshPostInTypeSense("post_fghij")).rejects.toThrow("the database is down");
      expect(old.remove).toHaveBeenCalledTimes(removals);
    });

    it("goes with a post that is deleted, and with one whose row is gone", async () => {
      await insert("post_abcde", { eggheadLessonId: 10 });
      await insert("post_fghij", {});
      for (const id of ["post_abcde", "post_fghij"]) await refreshPostInTypeSense(id);
      expect(ids()).toEqual(["10", "fghij"]);
      await pool.query("UPDATE egghead_ContentResource SET deletedAt = NOW() WHERE id = 'post_abcde'");
      await pool.query("DELETE FROM egghead_ContentResource WHERE id = 'post_fghij'");
      for (const id of ["post_abcde", "post_fghij"]) await refreshPostInTypeSense(id);
      expect(ids()).toEqual([]);
    });
  });

  it.each<[string, Fields, boolean]>([
    ["is published and public", {}, true],
    ["was imported without either mark", { state: null, visibility: null }, true],
    ["is a draft", { state: "draft" }, false],
    ["is archived", { state: "archived" }, false],
    ["is private", { visibility: "private" }, false],
    ["is private by the other mark", { visibilityState: "Private" }, false],
    ["is unlisted", { visibility: "unlisted" }, false],
    ["is unlisted by the other mark", { visibilityState: "unlisted" }, false],
  ])("a post that %s is in both indexes or in neither", async (_, fields, inIt) => {
    vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", "staged_test");
    await insert("post_abcde", { eggheadLessonId: 10 });
    await refreshPostInTypeSense("post_abcde");
    expect([ids(), [...staged.keys()]]).toEqual([["10"], ["post_abcde"]]);
    await change("post_abcde", fields);
    await refreshPostInTypeSense("post_abcde");
    expect([ids(), [...staged.keys()]]).toEqual(inIt ? [["10"], ["post_abcde"]] : [[], []]);
  });

  describe("what a visitor sees", () => {
    it("a new lesson with its teacher, course, tags, length and address", async () => {
      await insert("post_cours", { postType: "course", title: "The course", slug: "the-course", eggheadPlaylistId: 20 });
      await insert("section", {}, "section");
      await insert("post_abcde", { image: "https://example.invalid/l.png", description: "Short.", publishedAt: new Date(PUBLISHED).toISOString(), primaryTagId: "react" });
      await insert("gone-video", { duration: 30 }, "videoResource");
      await pool.query("UPDATE egghead_ContentResource SET deletedAt = NOW() WHERE id = 'gone-video'");
      await insert("video", { duration: 90.4 }, "videoResource");
      await link("post_cours", "section");
      await link("section", "post_abcde");
      await link("post_abcde", "gone-video");
      await link("post_abcde", "video", 1);
      await credit("post_abcde", "ada");
      await credit("post_abcde", "zoe", "editor");
      await pool.query("INSERT INTO egghead_ContentResourceTag (contentResourceId, tagId, position) VALUES ('post_abcde', 'react', 0), ('post_abcde', 'css', 1), ('post_abcde', 'gone', 2)");
      await refreshPostInTypeSense("post_abcde");
      expect(shown("abcde")).toEqual({
        id: "abcde",
        type: "lesson",
        title: "Title of post_abcde",
        slug: "slug-of-post_abcde",
        description: "Text.",
        href: "/slug-of-post_abcde",
        instructor: { name: "Ada Teacher", avatarUrl: null },
        course: { title: "The course", href: "/the-course" },
        tags: ["react", "css"],
        durationSeconds: 90,
        free: false,
      });
      expect(entry("abcde")).toMatchObject({
        summary: "Short.",
        image: "https://example.invalid/l.png",
        duration: 90,
        primary_tag: { id: "react", fields: { name: "react" } },
        published_at_timestamp: PUBLISHED,
        updated_at_timestamp: Date.parse("2026-03-02T10:00:00Z"),
        belongs_to_resource: 20,
      });
      // The live index makes a field of whatever comes in, and keeps it.
      expect(Object.keys(entry("abcde")).toSorted()).toEqual(
        ["_tags", "access_state", "belongs_to_resource", "belongs_to_resource_slug", "belongs_to_resource_title", "description", "duration", "externalId", "id", "image", "instructor", "instructor_name", "name", "path", "primary_tag", "primary_tag_image_url", "published_at_timestamp", "resources", "slug", "summary", "title", "type", "updated_at_timestamp"],
      );
      expect(entry("abcde").resources).toEqual([
        { id: "post_cours", title: "The course", slug: "the-course", eggheadPlaylistId: 20 },
      ]);
      expect(Object.keys(Object(entry("abcde").primary_tag)).toSorted()).toEqual([
        "createdAt",
        "fields",
        "id",
        "type",
        "updatedAt",
      ]);
      expect(entry("abcde").primary_tag).not.toHaveProperty("fields.id");
    });

    it.each<[string, Fields, boolean]>([
      ["free", { access: "free" }, true],
      ["for members", { access: "pro" }, false],
      ["for members although an old mark says free", { access: "pro", isProContent: true, freeForever: true }, false],
      ["free although a late mark says pro", { access: "pro", isProContent: false }, true],
    ])("a lesson that is %s, with and without a number", async (_, fields, free) => {
      await insert("post_abcde", fields);
      await insert("post_fghij", { ...fields, eggheadLessonId: 10 });
      for (const id of ["post_abcde", "post_fghij"]) await refreshPostInTypeSense(id);
      expect([shown("abcde")?.free, shown("10")?.free]).toEqual([free, free]);
    });

    it("keeps its length, address and first date through a save", async () => {
      inSearch({
        id: "10",
        type: "lesson",
        slug: "slug-of-post_abcde",
        path: "/lessons/slug-of-post_abcde",
        duration: 125,
        published_at_timestamp: PUBLISHED / 1000,
        instructor_name: "Zoe Teacher",
        instructor: { slug: "zoe-teacher", avatar_url: "https://example.invalid/z.png" },
      });
      await insert("post_abcde", { eggheadLessonId: 10, publishedAt: "2026-02-20T00:00:00.000Z" });
      for (const _ of ["first", "second"]) {
        await refreshPostInTypeSense("post_abcde");
        expect(entry("10")).toMatchObject({
          duration: 125,
          path: "/lessons/slug-of-post_abcde",
          published_at_timestamp: PUBLISHED,
          instructor: { slug: "zoe-teacher" },
        });
      }
      // The teacher's feed reads seconds or milliseconds by the time of the save.
      const [document] = parseInstructorPodcastDocuments([entry("10")]);
      expect(document && instructorPodcastDate(document)?.getTime()).toBe(PUBLISHED);
      await change("post_abcde", { title: "Renamed", slug: "renamed~abcde" });
      await refreshPostInTypeSense("post_abcde");
      expect(shown("10")).toMatchObject({ title: "Renamed", href: "/renamed~abcde", durationSeconds: 125 });
    });

    it("keeps what only one of its entries knew", async () => {
      const known = { type: "lesson", slug: "slug-of-post_abcde" };
      inSearch({ id: "10", ...known });
      inSearch({
        id: "lesson_10",
        ...known,
        path: "/lessons/slug-of-post_abcde",
        duration: 125,
        published_at_timestamp: PUBLISHED / 1000,
      });
      await insert("post_abcde", { eggheadLessonId: 10 });
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["10"]);
      expect(entry("10")).toMatchObject({
        path: "/lessons/slug-of-post_abcde",
        duration: 125,
        published_at_timestamp: PUBLISHED,
      });
    });

    it("a lesson with odd values in its fields", async () => {
      await insert("post_abcde", {
        postType: null,
        publishedAt: "",
        published_at: "soon",
        body: 5,
        description: {},
        image: false,
        primaryTagId: 1,
        podcastShowSlug: 2,
      });
      await refreshPostInTypeSense("post_abcde");
      expect(shown("abcde")).toMatchObject({ type: "lesson", title: "Title of post_abcde" });
      expect(entry("abcde").published_at_timestamp).toBeUndefined();
    });

    it("a lesson although its entry, or another one of the teacher's, has odd values", async () => {
      const odd = { duration: "long", published_at_timestamp: "then", path: 5 };
      await insert("cuid", { slug: "older-lesson" }, "lesson");
      await credit("cuid", "ada", "instructor");
      inSearch({ id: "lesson_9", type: "lesson", slug: "older-lesson", instructor_name: 5, ...odd });
      inSearch({ id: "abcde", type: "lesson", slug: 5, ...odd });
      await insert("post_abcde", {});
      await credit("post_abcde", "ada");
      await refreshPostInTypeSense("post_abcde");
      expect(shown("abcde")).toMatchObject({
        href: "/slug-of-post_abcde",
        instructor: { name: "Ada Teacher" },
        durationSeconds: null,
      });
    });

    it("follows the course: its name, and leaving it", async () => {
      await insert("post_cours", { postType: "course", title: "The course", slug: "the-course" });
      await insert("post_abcde", {});
      await link("post_cours", "post_abcde");
      await upsertPostToTypeSense(await postOf("post_cours"), "save");
      expect(shown("abcde")?.course).toEqual({ title: "The course", href: "/the-course" });
      expect(entry("abcde").resources).toEqual([{ id: "post_cours", title: "The course", slug: "the-course" }]);
      await change("post_cours", { title: "Another name" });
      await upsertPostToTypeSense(await postOf("post_cours"), "save");
      expect(shown("abcde")?.course?.title).toBe("Another name");
      await pool.query("DELETE FROM egghead_ContentResourceResource");
      await refreshPostInTypeSense("post_abcde");
      expect(shown("abcde")?.course).toBeNull();
    });

    it("a podcast at its show's address, and a case study where it was", async () => {
      await insert("post_abcde", { postType: "podcast", podcastShowSlug: "a-show" });
      await insert("y258z", { postType: "case-study", slug: "somebody" });
      inSearch({ id: "y258z", type: "case-study", slug: "somebody", path: "/case-studies/somebody" });
      for (const id of ["post_abcde", "y258z"]) await refreshPostInTypeSense(id);
      expect(shown("abcde")?.href).toBe("/a-show/slug-of-post_abcde");
      expect(entry("y258z")).toMatchObject({ title: "Title of y258z", path: "/case-studies/somebody" });
      expect(ids()).toEqual(["abcde", "y258z"]);
    });
  });

  describe("the teacher", () => {
    const ADA = {
      instructor_name: "Ada Teacher",
      instructor: { id: 5, slug: "ada-teacher", avatar_url: "https://example.invalid/a.png" },
    };
    const teacher = (id: string) => {
      const { instructor_name, instructor } = entry(id);
      return { instructor_name, instructor };
    };

    it("is whoever is recorded, with the details from another of their posts", async () => {
      // An imported lesson, which only its address finds.
      await insert("cuid", { slug: "older-lesson" }, "lesson");
      await credit("cuid", "ada", "instructor");
      inSearch({ id: "lesson_9", type: "lesson", slug: "older-lesson", ...ADA });
      await insert("post_abcde", {});
      await credit("post_abcde", "ada");
      await refreshPostInTypeSense("post_abcde");
      expect(teacher("abcde")).toEqual(ADA);
    });

    it("gets nothing from somebody with the same name", async () => {
      await insert("cuid", { slug: "older-lesson" }, "lesson");
      await credit("cuid", "other-ada", "instructor");
      inSearch({ id: "lesson_9", type: "lesson", slug: "older-lesson", ...ADA });
      await insert("post_abcde", {});
      await credit("post_abcde", "ada");
      await refreshPostInTypeSense("post_abcde");
      expect(teacher("abcde")).toEqual({ instructor_name: "Ada Teacher", instructor: { name: "Ada Teacher" } });
    });

    it("gets nothing from an entry that names their coauthor", async () => {
      await insert("cuid", { slug: "older-lesson" }, "lesson");
      await credit("cuid", "zoe", "instructor");
      await credit("cuid", "ada", "instructor");
      inSearch({ id: "lesson_9", type: "lesson", slug: "older-lesson", ...ADA });
      await insert("post_abcde", {});
      await credit("post_abcde", "zoe");
      await refreshPostInTypeSense("post_abcde");
      expect(teacher("abcde")).toEqual({ instructor_name: "Zoe Teacher", instructor: { name: "Zoe Teacher" } });
    });

    it("among several is the owner, else whoever search names, else the first by id", async () => {
      await insert("post_abcde", {}, "post", "zoe");
      await credit("post_abcde", "ada");
      await credit("post_abcde", "zoe");
      await refreshPostInTypeSense("post_abcde");
      expect(entry("abcde").instructor_name).toBe("Zoe Teacher");
      await pool.query("UPDATE egghead_ContentResource SET createdById = 'maker'");
      await refreshPostInTypeSense("post_abcde");
      expect(entry("abcde").instructor_name).toBe("Zoe Teacher");
      old.entries.clear();
      await refreshPostInTypeSense("post_abcde");
      expect(entry("abcde").instructor_name).toBe("Ada Teacher");
    });

    it("keeps the details when the address changes", async () => {
      await insert("post_abcde", { slug: "a-new-one" });
      await credit("post_abcde", "ada");
      inSearch({ id: "abcde", type: "lesson", slug: "the-one-before", ...ADA });
      await refreshPostInTypeSense("post_abcde");
      expect([entry("abcde").slug, teacher("abcde")]).toEqual(["a-new-one", ADA]);
    });

    it("is the owner although search names a coauthor", async () => {
      await insert("post_abcde", {}, "post", "zoe");
      await credit("post_abcde", "ada");
      await credit("post_abcde", "zoe");
      inSearch({ id: "abcde", type: "lesson", ...ADA });
      await refreshPostInTypeSense("post_abcde");
      expect(entry("abcde").instructor_name).toBe("Zoe Teacher");
    });

    it("changes with the record, and nothing of the one before stays", async () => {
      await insert("post_abcde", {});
      await credit("post_abcde", "zoe");
      inSearch({ id: "abcde", type: "lesson", ...ADA });
      await refreshPostInTypeSense("post_abcde");
      expect(teacher("abcde")).toEqual({ instructor_name: "Zoe Teacher", instructor: { name: "Zoe Teacher" } });
    });

    it("without a record stays as search has it, and is the owner for a new post", async () => {
      await insert("post_abcde", {});
      await refreshPostInTypeSense("post_abcde");
      expect(entry("abcde").instructor_name).toBe("Row Maker");
      await insert("post_fghij", { eggheadLessonId: 10 });
      inSearch({ id: "10", type: "lesson", ...ADA });
      await refreshPostInTypeSense("post_fghij");
      expect(teacher("10")).toEqual(ADA);
    });

    it("without a name doesn't keep a post out of search", async () => {
      await insert("post_abcde", {});
      await credit("post_abcde", "nameless");
      await refreshPostInTypeSense("post_abcde");
      expect(shown("abcde")).toMatchObject({ title: "Title of post_abcde", instructor: null });
      expect(log).toHaveBeenCalledWith("Post post_abcde has a teacher without a name");
    });
  });

  describe("when two save at once", () => {
    it("ends with the later one, although the earlier one lands last", async () => {
      vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", "staged_test");
      await insert("post_abcde", { access: "free", isProContent: false });
      const later = () => change("post_abcde", { access: "pro", isProContent: true });
      slowWrite(later);
      await refreshPostInTypeSense("post_abcde");
      expect(shown("abcde")?.free).toBe(false);
      expect(old.upsert).toHaveBeenCalledTimes(2);

      await change("post_abcde", { access: "free", isProContent: false });
      await refreshPostInTypeSense("post_abcde");
      expect(staged.get("post_abcde")?.["freeForever"]).toBe(true);
      wires.beforeStaged = async () => {
        wires.beforeStaged = async () => {};
        await later();
      };
      await refreshPostInTypeSense("post_abcde");
      expect(staged.get("post_abcde")?.["freeForever"]).toBe(false);
    });

    it("has one entry when the later one changed the kind", async () => {
      await insert("post_abcde", { eggheadLessonId: 10 });
      slowWrite(async () => {
        await change("post_abcde", { postType: "article" });
        inSearch({ id: "abcde", type: "article" });
      });
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["abcde"]);
      expect(entry("abcde").title).toBe("Title of post_abcde");
    });

    it("has one entry when the other one made its own after ours was read", async () => {
      await insert("post_abcde", { eggheadLessonId: 10 });
      slowWrite(async () => inSearch({ id: "abcde", type: "article" }));
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["10"]);
    });

    it("says so when it never comes to rest, and not over the time of the save", async () => {
      await insert("post_abcde", {});
      let round = 0;
      for (const _ of [1, 2, 3]) slowWrite(() => change("post_abcde", { title: `Title ${++round}` }));
      await expect(refreshPostInTypeSense("post_abcde")).rejects.toThrow("changed again");
      expect(old.upsert).toHaveBeenCalledTimes(3);
      await pool.query("UPDATE egghead_ContentResource SET createdAt = NULL, updatedAt = NULL");
      await refreshPostInTypeSense("post_abcde");
      expect(old.upsert).toHaveBeenCalledTimes(4);
      expect(entry("abcde").title).toBe("Title 3");
    });
  });

  describe("a course's lessons", () => {
    beforeEach(async () => {
      await insert("post_cours", { postType: "course", title: "The course", slug: "the-course" });
      for (const [position, id] of ["post_abcde", "post_fghij", "post_klmno"].entries()) {
        await insert(id, {});
        await link("post_cours", id, position);
      }
    });
    const courses = () =>
      ["abcde", "fghij", "klmno"].map((id) => old.entries.get(id)?.["belongs_to_resource_title"]);

    it("follow it also when one doesn't say that it is a lesson", async () => {
      await change("post_klmno", { postType: null });
      await upsertPostToTypeSense(await postOf("post_cours"), "save");
      expect(courses()).toEqual(["The course", "The course", "The course"]);
    });

    it("follow it in this index while the new collection is down", async () => {
      vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", "staged_test");
      wires.stagedOffline = true;
      const course = await postOf("post_cours");
      await expect(upsertPostToTypeSense(course, "publish")).rejects.toThrow("staged is down");
      expect(entry("cours").title).toBe("The course");
      expect(courses()).toEqual(["The course", "The course", "The course"]);
    });

    it("follow it although one of them, or the course itself, fails", async () => {
      const write = old.upsert.getMockImplementation();
      const course = await postOf("post_cours");
      for (const [broken, expected] of [
        ["abcde", [undefined, "The course", "The course"]],
        ["cours", ["The course", "The course", "The course"]],
      ] as const) {
        old.upsert.mockImplementation(async (written) => {
          if (written.id === broken) throw new Error(`${broken} is broken`);
          await write?.(written);
        });
        await expect(upsertPostToTypeSense(course, "save")).rejects.toThrow(`${broken} is broken`);
        expect(courses()).toEqual(expected);
      }
    });
  });

  describe("together with the new collection", () => {
    beforeEach(() => vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", "staged_test"));
    const failure = (indexes: string[]) =>
      JSON.stringify({ event: "builder_index_refresh_failed", resourceId: "post_abcde", indexes });

    it("is written although that one is down, and the other way round", async () => {
      await insert("post_abcde", { title: "First" });
      wires.stagedOffline = true;
      await expect(refreshPostInTypeSense("post_abcde")).rejects.toThrow("staged is down");
      expect([entry("abcde").title, staged.size]).toEqual(["First", 0]);
      expect(log).toHaveBeenLastCalledWith(failure(["staged"]));
      wires.stagedOffline = false;

      await change("post_abcde", { title: "Second" });
      old.upsert.mockRejectedValueOnce(new Error("old is down"));
      await expect(refreshPostInTypeSense("post_abcde")).rejects.toThrow("old is down");
      expect(staged.get("post_abcde")).toMatchObject({ title: "Second" });
      expect(log).toHaveBeenLastCalledWith(failure(["old"]));

      await refreshPostInTypeSense("post_abcde");
      expect(entry("abcde").title).toBe("Second");

      await change("post_abcde", { state: "draft" });
      old.remove.mockRejectedValueOnce(new Error("old is down"));
      wires.stagedOffline = true;
      await expect(refreshPostInTypeSense("post_abcde")).rejects.toThrow("old is down");
      expect(log).toHaveBeenLastCalledWith(failure(["old", "staged"]));
      expect([ids(), staged.size]).toEqual([["abcde"], 1]);
      wires.stagedOffline = false;
      await refreshPostInTypeSense("post_abcde");
      expect([ids(), staged.size]).toEqual([[], 0]);
    });

    it("says so when only the earlier entries couldn't go", async () => {
      await insert("post_abcde", { eggheadLessonId: 10 });
      inSearch({ id: "lesson_10", type: "lesson" });
      old.remove.mockRejectedValueOnce(new Error("old is down"));
      await expect(refreshPostInTypeSense("post_abcde")).rejects.toThrow("old is down");
      expect(ids()).toEqual(["10", "lesson_10"]);
      await refreshPostInTypeSense("post_abcde");
      expect(ids()).toEqual(["10"]);
    });

    it("takes the kinds that one refuses", async () => {
      for (const [id, postType] of [
        ["post_abcde", "talk"],
        ["y258z", "case-study"],
      ] as const) {
        await insert(id, { postType });
        await expect(refreshPostInTypeSense(id)).rejects.toThrow("postType");
      }
      expect(ids()).toEqual(["abcde", "y258z"]);
      expect(staged.size).toBe(0);
    });

    it("writes nothing anywhere while indexing is paused", async () => {
      await insert("post_abcde", {});
      vi.stubEnv("BUILDER_INDEX_PAUSED", "true");
      await expect(refreshPostInTypeSense("post_abcde")).rejects.toThrow("paused");
      expect([old.entries.size, staged.size]).toEqual([0, 0]);
    });
  });
});
