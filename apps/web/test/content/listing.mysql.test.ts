// MySQL 8.4. Load apps/builder-egghead/test/fixtures/live-schema.sql into an
// empty loopback *_test database, then set LISTING_MYSQL_TEST_URL for Vitest.
// All readers use one transaction so even a failed assertion leaves no rows.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { cacheLife } from "next/cache";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getContentIndex } from "../../src/content/content-index";
import { getCourseBySlug, readCourseBySlug } from "../../src/content/course";
import { getHomeContent } from "../../src/content/home";
import { topSearchInstructors } from "../../src/content/instructors";
import { getLessonById, getLessonBySlug } from "../../src/content/lesson";
import { getLessonPlayback } from "../../src/content/lesson-playback";
import { otherContentPath } from "../../src/content/old-lesson-address";
import { renamedPost } from "../../src/content/renamed-post";
import { getPublicContentBySlug } from "../../src/content/public-resource";
import { PublicContentPage } from "../../src/content/public-resource-page";
import { publishedResourceSql } from "../../src/content/publication";
import { STANDALONE_PUBLIC_CONTENT_FAMILIES } from "../../src/content/routes";
import { loadSearchIndexDocuments, searchContentPage } from "../../src/content/search";
import { getEggheadSitemapEntriesUncached } from "../../src/content/sitemap";
import { readFeedCourse, readInstructorFeed, readProFeedLessons } from "../../src/feeds/content";
import { courseFeedChannel } from "../../src/feeds/feeds";
import { articleCanonicalPathForLegacySlug } from "../../src/routing/article-alias";
import imported from "../routing/fixtures/content-gap-imported.json";

const testUrl = process.env["LISTING_MYSQL_TEST_URL"];
let db: mysql.Connection;
const queries: { sql: string; params: string[] }[] = [];
/** While it is set, no statement about who taught something gets an answer. */
let namesFail: Error | null = null;
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: () => null }));
vi.mock("../../src/content/typesense", () => ({ isEggheadTypesenseSearchConfigured: () => false }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: db.query.bind(db),
    execute: (sql: string, params: string[] = []) => {
      queries.push({ sql, params });
      if (namesFail && sql.includes("egghead_ContentContribution"))
        return Promise.reject(namesFail);
      return db.execute(sql, params);
    },
    end: async () => undefined,
  }),
}));

const inSitemap = async () =>
  (await getEggheadSitemapEntriesUncached()).map(({ url }) =>
    url.replace("https://egghead.io", ""),
  );
const inOpenClass = async () =>
  (await getCourseBySlug("open-class"))?.lessons.map((lesson) => lesson.canonicalPath);

/** Where the code of an article or a talk is, or undefined without a page. */
const codeOf = async (slug: string) =>
  (await getPublicContentBySlug(slug, [...STANDALONE_PUBLIC_CONTENT_FAMILIES]))?.codeLinks;

/** The rows of the unlisted cases in what a reader returned, without its other rows. */
const mine = (ids: readonly string[]) =>
  ids.flatMap((id) => id.match(/(?:open|quiet)-[a-z]+/g)?.at(-1) ?? []).toSorted();
const open = (...names: string[]) => names.map((name) => `open-${name}`).toSorted();
/** A row of its own name, by nobody in particular. */
const named = (slug: string, type: string, fields: object) => [
  slug,
  type,
  "x",
  JSON.stringify({ slug, title: slug, ...fields }),
];
/** What `renamedPost` answers for a post at this address. */
const pageAt = (path: string) => ({ slug: path.slice(path.lastIndexOf("/") + 1), path });
/** A post with the id and the ending that belong together, as the builder makes them. */
const retitled = (ending: string, fields: object, type = "post") => [
  `post_${ending}`,
  type,
  "x",
  JSON.stringify({ slug: `new-words~${ending}`, title: "New words", ...fields }),
];
const picture = (who: string) => `https://avatars.githubusercontent.com/${who}.png`;

async function plan(sql: string, params: string[]) {
  const [rows] = await db.execute<RowDataPacket[]>("EXPLAIN ANALYZE " + sql, params);
  return String(rows[0]?.["EXPLAIN"]);
}

describe.skipIf(!testUrl)("archive plans and public listing parity", () => {
  beforeAll(async () => {
    const url = new URL(testUrl ?? "");
    if (
      url.protocol !== "mysql:" ||
      url.hostname !== "127.0.0.1" ||
      !/^\/[a-zA-Z0-9_]+_test$/.test(url.pathname) ||
      url.search
    ) {
      throw new Error("Expected a disposable loopback MySQL test database");
    }
    db = await mysql.createConnection(url.toString());
    await db.beginTransaction();
    const [existing] = await db.query<RowDataPacket[]>(
      "SELECT 1 FROM egghead_ContentResource LIMIT 1",
    );
    expect(existing).toHaveLength(0);
    await db.query(`
      INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt)
      WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<199)
      SELECT CONCAT('bulk-', n.n, '-', m.n), IF(m.n < 50, 'lesson', 'videoResource'), 'owner',
             IF(m.n = 99,
                JSON_OBJECT('slug', CONCAT('show-', n.n), 'postType', 'podcast'),
                JSON_OBJECT('slug', CONCAT('bulk-', n.n, '-', m.n), 'body', REPEAT('x', 512))),
             TIMESTAMPADD(SECOND, IF(m.n = 99, 0, n.n * 100 + m.n), '2025-01-01')
      FROM seq n CROSS JOIN seq m WHERE m.n < 100
    `);
    const fixtures = [
      ["native", "article", {}],
      ["post", "post", { postType: "article", state: "PuBLished" }],
      ["override", "import", { postType: "article" }],
      ["other", "article", { postType: "talk" }],
      ["draft", "article", { state: "draft" }],
      ["private", "article", { visibility: "PRIVATE" }],
      ["hidden", "post", { postType: "article", visibilityState: "trashed" }],
      ["null-state", "article", { state: null }],
      ["deleted", "article", {}],
      ["empty", "article", { slug: "" }],
      ["retired", "lesson", { state: "retired" }],
      ["course", "course", { postType: "talk" }],
      ["post-course", "post", { postType: "course" }],
      ["post-lesson", "post", { postType: "lesson" }],
    ] as const;
    await db.query(
      `INSERT INTO egghead_ContentResource
      (id, type, createdById, fields, createdAt, deletedAt) VALUES ?`,
      [
        fixtures.map(([id, type, fields], index) => [
          id,
          type,
          "owner",
          JSON.stringify({ slug: id, ...fields }),
          new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
          id === "deleted" ? new Date() : null,
        ]),
      ],
    );
    await db.query(
      "INSERT INTO egghead_User (id, name, email) VALUES ('owner', 'Fixture', 'fixture@example.invalid')",
    );
    await db.query(`INSERT INTO egghead_ContentContribution (id, userId, contentId, contributionTypeId)
      SELECT id, 'owner', id, 'author' FROM egghead_ContentResource WHERE id NOT LIKE 'bulk-%'`);
  }, 30_000);

  afterAll(async () => {
    if (db) {
      await db.rollback();
      await db.end();
    }
  });

  const predicate = `resource.deletedAt IS NULL
      ${publishedResourceSql("resource")}
      AND resource.slug IS NOT NULL AND resource.slug != ''
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.postType')), resource.type) = ?`;
  // Hold the old read to the reverse walk observed in Insights, even if
  // the fixture's transient optimizer statistics favor a different plan.
  const previous = `SELECT resource.id, resource.type, resource.fields
      FROM egghead_ContentResource resource FORCE INDEX (createdAt_idx)
      WHERE ${predicate} ORDER BY resource.createdAt DESC LIMIT 96`;
  const previousCount = `SELECT COUNT(*) AS total FROM egghead_ContentResource resource WHERE ${predicate}`;

  it("replaces the sparse archive's second scan with one count and bounded primary key lookups", async () => {
    const countPlan = await plan(previousCount, ["article"]);
    const oldPlan = await plan(previous, ["article"]);
    const [oldRows] = await db.execute<RowDataPacket[]>(previous, ["article"]);
    queries.length = 0;
    const archive = await getContentIndex("article");
    const ids = archive.items.map((item) => item.id);
    expect(ids).toEqual(["override", "post", "native"]);
    expect(ids).toEqual(oldRows.map((row) => row["id"]));
    expect(archive.totalCount).toBe(oldRows.length);
    expect(queries).toHaveLength(1);
    const [listing] = queries;
    if (!listing) throw new Error("Missing archive query");
    const newPlan = await plan(listing.sql, listing.params);
    expect(countPlan).toMatch(/rows=20014 loops=1/);
    expect(oldPlan).toMatch(/using createdAt_idx.*rows=20014 loops=1/);
    expect(newPlan.match(/rows=20014 loops=1/g)).toHaveLength(1);
    expect(newPlan).toMatch(/detail using PRIMARY.*rows=1 loops=3/);
    expect(newPlan).not.toContain("using createdAt_idx");
  });

  it.each(STANDALONE_PUBLIC_CONTENT_FAMILIES)(
    "%s preserves the old total, ordered page and overrides on imported rows",
    async (family) => {
      await db.query("SAVEPOINT archive_cases");
      try {
        const cases = [
          { slug: "visible" },
          { slug: "hidden", visibilityState: "private" },
          { slug: "draft", state: "draft" },
          { slug: "" },
        ];
        await db.query(
          `INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt) VALUES ?`,
          [
            cases.map((fields, index) => [
              "case-" + index,
              "import",
              "owner",
              JSON.stringify({ ...fields, postType: family }),
              "2026-02-01 00:00:00",
            ]),
          ],
        );
        const [[count]] = await db.execute<RowDataPacket[]>(previousCount, [family]);
        const [rows] = await db.execute<RowDataPacket[]>(previous, [family]);
        const archive = await getContentIndex(family);
        expect(archive.totalCount).toBe(Number(count?.["total"]));
        expect(archive.items.map((item) => item.id)).toEqual(rows.map((row) => row["id"]));
        expect(archive.items[0]?.id).toBe("case-0");
        if (family === "podcast") {
          // The 200 imports share one timestamp across the limit.
          expect(archive.totalCount).toBe(201);
          expect(archive.items).toHaveLength(96);
        }
      } finally {
        await db.query("ROLLBACK TO SAVEPOINT archive_cases");
      }
    },
  );

  it("retains native and post lessons and courses, and returns zero for an empty family", async () => {
    const lessons = await getContentIndex("lesson");
    expect(lessons.totalCount).toBe(10_001);
    expect(lessons.items).toHaveLength(120);
    expect(lessons.items.slice(0, 3).map((item) => item.id)).toEqual([
      "post-lesson",
      "bulk-199-49",
      "bulk-199-48",
    ]);
    expect((await getContentIndex("course")).items.map((item) => item.id)).toEqual([
      "post-course",
      "course",
    ]);
    expect(await getContentIndex("campaign")).toMatchObject({ items: [], totalCount: 0 });
  });

  it("keeps each reader's family rules and publication exclusions", async () => {
    expect((await getHomeContent()).stats).toEqual({ courses: 2, lessons: 10_001, articles: 1 });
    expect(await topSearchInstructors()).toEqual([{ name: "Fixture", resourceCount: 8 }]);
    const page = await searchContentPage({ term: "", contentType: "article" });
    if (page.kind !== "page") throw new Error("Expected an article page");
    expect(page.results.map((item) => item.id)).toEqual(["override", "post", "native"]);
    expect(page.pagination.total).toBe(3);
  });

  describe("a post with a new title", () => {
    const lesson = { postType: "lesson", state: "published", visibility: "public" };
    beforeEach(async () => {
      await db.query("SAVEPOINT renamed");
      await db.query(
        "INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES ?",
        [
          [
            retitled("solo1", lesson),
            retitled("incls", lesson),
            retitled("class", { ...lesson, postType: "course" }),
            retitled("artic", { ...lesson, postType: "article" }),
            retitled("talks", { ...lesson, postType: "talk" }),
            retitled("showx", {
              ...lesson,
              postType: "podcast",
              contentResourceKind: "podcast-show",
            }),
            retitled("quiet", { ...lesson, visibility: "unlisted" }),
            retitled("priva", { ...lesson, visibility: "private" }),
            retitled("trash", { ...lesson, visibilityState: "trashed" }),
            retitled("draft", { ...lesson, state: "draft" }),
            retitled("archi", { ...lesson, state: "archived" }),
            retitled("goner", lesson),
            retitled("noslu", { ...lesson, slug: null }),
            retitled("event", { ...lesson, postType: "event" }),
            retitled("video", { state: "published" }, "videoResource"),
          ],
        ],
      );
      await db.query(
        "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES ('post_class', 'post_incls', 0)",
      );
      await db.query(
        "UPDATE egghead_ContentResource SET deletedAt = NOW() WHERE id = 'post_goner'",
      );
    });
    afterEach(async () => {
      await db.query("ROLLBACK TO SAVEPOINT renamed");
    });

    it.each([
      ["solo1", "lesson", "/new-words~solo1"],
      ["incls", "lesson", "/new-words~class/new-words~incls"],
      ["class", "course", "/new-words~class"],
      ["artic", "article", "/new-words~artic"],
      ["talks", "talk", "/new-words~talks"],
      ["showx", "podcast", "/new-words~showx"],
    ] as const)("is found by the ending of its old address: %s, a %s", async (end, kind, path) => {
      expect(await renamedPost(`old-words~${end}`)).toEqual(pageAt(path));
      expect(await renamedPost(`old-words~${end}`, kind)).toEqual(pageAt(path));
      expect(await renamedPost(`old-words~${end}`, "campaign")).toBeNull();
      // Nothing but the id is searched, so the lookup reads one row.
      const lookup = queries.findLast(({ params }) => params[0] === `post_${end}`);
      expect(await plan(lookup?.sql ?? "", lookup?.params ?? [])).toMatch(
        /Rows fetched before execution.*rows=1 loops=1/,
      );
    });

    it.each(["quiet", "priva", "trash", "draft", "archi", "goner", "noslu", "event", "video"])(
      "is not found when it isn't public, no more than a made-up one: %s",
      async (ending) => {
        expect(await renamedPost(`old-words~${ending}`)).toBeNull();
        expect(await renamedPost("old-words~zzzzz")).toBeNull();
      },
    );

    it("stands in the sitemap and the search index under its new address only", async () => {
      const rename = (words: string) =>
        db.query(
          "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.slug', ?) WHERE id = 'post_solo1'",
          [`${words}~solo1`],
        );
      const listed = async () => {
        const documents = await loadSearchIndexDocuments();
        return [
          (await inSitemap()).filter((path) => path.endsWith("~solo1")),
          documents.filter(({ id }) => id === "post_solo1").map(({ path }) => path),
        ];
      };
      expect(await listed()).toEqual([["/new-words~solo1"], ["/new-words~solo1"]]);
      await rename("newer-words");
      expect(await listed()).toEqual([["/newer-words~solo1"], ["/newer-words~solo1"]]);
      expect(await renamedPost("new-words~solo1")).toEqual(pageAt("/newer-words~solo1"));
      expect(await renamedPost("old-words~solo1")).toEqual(pageAt("/newer-words~solo1"));
    });
  });

  describe("what is unlisted", () => {
    // Each once open to all and once unlisted. One author has a part in all of
    // them, the other only in what is unlisted.
    const kinds = [
      ["lesson", "lesson", {}],
      ["retired", "lesson", { state: "retired" }],
      ["video", "post", { postType: "lesson" }],
      ["linked", "post", { postType: "lesson" }],
      ["nested", "post", { postType: "lesson" }],
      ["article", "post", { postType: "article" }],
      ["talk", "post", { postType: "talk" }],
      ["class", "post", { postType: "course" }],
    ] as const;
    beforeAll(async () => {
      await db.query("SAVEPOINT unlisted");
      await db.query(
        `INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt) VALUES ?`,
        [
          [
            ...kinds.flatMap(([name, type, fields]) =>
              (["open", "quiet"] as const).map((who) => [
                `${who}-${name}`,
                type,
                who,
                JSON.stringify({
                  slug: `${who}-${name}`,
                  title: `${who} ${name}`,
                  visibility: who === "quiet" ? "Unlisted" : "public",
                  videoUrl: `https://video.example.invalid/${who}-${name}.m3u8`,
                  publishedAt: "2026-03-01T00:00:00.000Z",
                  ...fields,
                }),
                "2026-03-01 00:00:00",
              ]),
            ),
            ["part", "section", "open", "{}", "2026-03-01 00:00:00"],
          ],
        ],
      );
      await db.query(
        "INSERT INTO egghead_User (id, name, email) VALUES ('open', 'Open Author', 'open@example.invalid'), ('quiet', 'Quiet Author', 'quiet@example.invalid')",
      );
      await db.query(`INSERT INTO egghead_ContentContribution (id, userId, contentId, contributionTypeId)
        SELECT id, 'open', id, 'author' FROM egghead_ContentResource WHERE createdById IN ('open', 'quiet')
        UNION ALL
        SELECT CONCAT('own-', id), 'quiet', id, 'author' FROM egghead_ContentResource WHERE createdById = 'quiet'`);
      await db.query(
        "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES ?",
        [
          [
            ["open-class", "open-linked", 0],
            ["open-class", "quiet-linked", 1],
            ["open-class", "part", 2],
            ["part", "open-nested", 0],
            ["part", "quiet-nested", 1],
          ],
        ],
      );
    });
    afterAll(async () => {
      if (db) await db.query("ROLLBACK TO SAVEPOINT unlisted");
    });

    // The totals have one more for each open row, and none for the unlisted ones.
    it.each([
      ["lesson", open("lesson", "linked", "nested", "video"), 10_005],
      ["article", open("article"), 4],
      ["talk", open("talk"), 3],
      ["course", open("class"), 3],
    ] as const)("is not in the %s index, and not in its count", async (family, listed, total) => {
      const index = await getContentIndex(family);
      expect(mine(index.items.map(({ id }) => id))).toEqual(listed);
      expect(index.totalCount).toBe(total);
    });

    it("is not on the home page, and not in its counts", async () => {
      const home = await getHomeContent();
      expect(mine(home.courses.map(({ id }) => id))).toEqual(open("class"));
      expect(mine(home.resources.map(({ id }) => id))).toEqual(open("article", "talk"));
      expect(home.stats).toEqual({ courses: 3, lessons: 10_005, articles: 2 });
    });

    const found = open("article", "class", "lesson", "linked", "nested", "talk", "video");
    it.each([
      ["open ", found],
      ["quiet ", []],
    ])("is not in search: %s", async (term, expected) => {
      const page = await searchContentPage({ term });
      if (page.kind !== "page") throw new Error("Expected a page");
      expect(mine(page.results.map(({ id }) => id))).toEqual(expected);
      expect(page.pagination.total).toBe(expected.length);
    });

    it("is not in the instructor filter or a new search index", async () => {
      const instructors = await topSearchInstructors();
      expect(instructors).toContainEqual({ name: "Open Author", resourceCount: 8 });
      expect(instructors.map(({ name }) => name)).not.toContain("Quiet Author");
      const documents = await loadSearchIndexDocuments({ limit: 50 });
      expect(mine(documents.map(({ id }) => id))).toEqual(found);
    });

    it("is not in the sitemap", async () => {
      const urls = (await getEggheadSitemapEntriesUncached()).map(({ url }) => url);
      expect(mine(urls)).toEqual(open(...kinds.map(([name]) => name)));
      expect(urls).toContain("https://egghead.io/open-class/open-nested");
    });

    // The course's page and its lesson pages leave such a lesson out as well.
    it.each([
      ["right in the course", "open-class", "open-linked", "/open-class/open-linked"],
      ["in a part of it", "part", "open-nested", "/open-class/open-nested"],
      ["with the whole part", "open-class", "part", "/open-class/open-nested"],
    ])(
      "a lesson taken out of its course leaves the sitemap: %s",
      async (_, from, taken, address) => {
        await db.query("SAVEPOINT taken");
        try {
          const before = await inSitemap();
          expect(before).toContain(address);
          expect(await inOpenClass()).toContain(address);
          await db.execute(
            "UPDATE egghead_ContentResourceResource SET deletedAt = NOW() WHERE resourceOfId = ? AND resourceId = ?",
            [from, taken],
          );
          expect(await inSitemap()).toEqual(before.filter((path) => path !== address));
          expect(await inOpenClass()).not.toContain(address);
        } finally {
          await db.query("ROLLBACK TO SAVEPOINT taken");
        }
      },
    );

    it("is in no feed of new lessons", async () => {
      const feed = await readProFeedLessons([]);
      expect(mine(feed.map(({ slug }) => slug))).toEqual(
        open("lesson", "linked", "nested", "video"),
      );
      const own = await readInstructorFeed("open-author");
      const slugs = own?.entries.map((entry) =>
        entry.kind === "course" ? entry.course.slug : entry.lesson.slug,
      );
      expect(mine(slugs ?? [])).toEqual(open("class", "lesson", "linked", "nested", "video"));
    });

    it.each([
      ["quiet-lesson", "/quiet-lesson"],
      ["quiet-retired", "/quiet-retired"],
      ["quiet-video", "/quiet-video"],
      ["quiet-linked", "/open-class/quiet-linked"],
      ["quiet-nested", "/open-class/quiet-nested"],
    ])("still opens by its address: %s", async (id, canonicalPath) => {
      expect(await getLessonById(id)).toMatchObject({ id, canonicalPath, unlisted: true });
      expect(await getLessonBySlug(id)).toMatchObject({ id, canonicalPath, unlisted: true });
      // Its video is read on its own, once the page has let the viewer in.
      expect(await getLessonPlayback(id)).toMatchObject({
        hlsUrl: `https://video.example.invalid/${id}.m3u8`,
      });
    });

    it("opens a course or an article too, and an old address still leads there", async () => {
      expect(await getCourseBySlug("quiet-class")).toMatchObject({
        id: "quiet-class",
        unlisted: true,
      });
      expect(await getPublicContentBySlug("quiet-article", ["article"])).toMatchObject({
        id: "quiet-article",
        unlisted: true,
      });
      expect(await otherContentPath("quiet-talk")).toBe("/quiet-talk");
      expect(await articleCanonicalPathForLegacySlug("quiet-article")).toBe("/quiet-article");
    });

    it("says of a public page that it is not unlisted", async () => {
      expect(await getLessonById("open-lesson")).toMatchObject({ unlisted: false });
      expect(await getCourseBySlug("open-class")).toMatchObject({ unlisted: false });
      expect(await getPublicContentBySlug("open-article", ["article"])).toMatchObject({
        unlisted: false,
      });
    });

    it("does not hide a public lesson in an unlisted course", async () => {
      await db.query("SAVEPOINT inside");
      try {
        await db.query(
          "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES ('quiet-class', 'open-lesson', 0)",
        );
        expect(await getLessonById("open-lesson")).toMatchObject({
          canonicalPath: "/quiet-class/open-lesson",
          unlisted: false,
        });
        const index = await getContentIndex("lesson");
        expect(index.items.map(({ id }) => id)).toContain("open-lesson");
        const urls = (await getEggheadSitemapEntriesUncached()).map(({ url }) => url);
        expect(urls).toContain("https://egghead.io/quiet-class/open-lesson");
        expect(urls).not.toContain("https://egghead.io/quiet-class");
        const feed = await readProFeedLessons([]);
        expect(feed.map(({ slug }) => slug)).toContain("open-lesson");
      } finally {
        await db.query("ROLLBACK TO SAVEPOINT inside");
      }
    });

    it("keeps the older courses' lessons out of the sitemap, and opens each in its course", async () => {
      // The other lessons came into courses that were here before. Those are open to find.
      const older = new Set(imported.courses);
      const inCourse = Object.entries(imported.lessons).flatMap(([lesson, address]) => {
        const [course = ""] = address.slice(1).split("/");
        return older.has(course) ? [{ lesson, course, address }] : [];
      });
      expect(inCourse).toHaveLength(116);
      const none: string[] = [];
      const listed = async () => {
        const ours = new Set(inCourse.flatMap(({ lesson, address }) => [address, `/${lesson}`]));
        return (await inSitemap()).filter((path) => ours.has(path)).toSorted();
      };
      await db.query("SAVEPOINT older");
      try {
        await db.query(
          "INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES ?",
          [
            [
              ...imported.courses.map((slug) => named(slug, "course", { visibility: "unlisted" })),
              ...inCourse.map(({ lesson }, i) =>
                named(lesson, "lesson", {
                  state: "retired",
                  visibility: "pro",
                  isProContent: i % 8 !== 0,
                  freeAccess: i % 8 === 0,
                }),
              ),
            ],
          ],
        );
        await db.query(
          "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES ?",
          [inCourse.map(({ lesson, course }, i) => [course, lesson, i])],
        );
        // The hidden course alone doesn't do it. Each lesson has to say so itself.
        expect(await listed()).toEqual(inCourse.map(({ address }) => address).toSorted());
        await db.query(
          "UPDATE egghead_ContentResource SET fields = JSON_SET(fields, '$.visibility', 'unlisted') WHERE id IN (?)",
          [inCourse.map(({ lesson }) => lesson)],
        );
        expect(await listed()).toEqual(none);
        const sitemap = await inSitemap();
        for (const course of imported.courses) expect(sitemap).not.toContain(`/${course}`);

        await Promise.all(
          inCourse.map(async ({ lesson, address }) => {
            const opened = { id: lesson, canonicalPath: address, unlisted: true };
            expect(await getLessonBySlug(lesson)).toMatchObject(opened);
            expect(await getLessonById(lesson)).toMatchObject(opened);
          }),
        );
        const inside = await Promise.all(
          imported.courses.map(async (slug) => (await getCourseBySlug(slug))?.lessons ?? []),
        );
        expect(
          inside
            .flat()
            .map(({ canonicalPath }) => canonicalPath)
            .toSorted(),
        ).toEqual(inCourse.map(({ address }) => address).toSorted());
      } finally {
        await db.query("ROLLBACK TO SAVEPOINT older");
      }
    });

    it("stays in its course's own list and feed", async () => {
      const course = await getCourseBySlug("open-class");
      const inside = ["open-linked", "quiet-linked", "open-nested", "quiet-nested"].toSorted();
      expect(mine(course?.lessons.map(({ id }) => id) ?? [])).toEqual(inside);
      expect(course?.lessonCount).toBe(4);
      const feed = await readFeedCourse("open-class", "playlist");
      expect(mine(feed?.lessons.map(({ slug }) => slug) ?? [])).toEqual(inside);
      // The card on the home page counts the lessons right in the course.
      const card = (await getHomeContent()).courses.find(({ id }) => id === "open-class");
      expect(card?.lessonCount).toBe(2);
    });
  });

  describe("who taught a course or a lesson", () => {
    const own = { name: "Own Teacher", image: picture("own-field") };
    const gravatar = "https://www.gravatar.com/avatar/made-from-an-address";

    beforeAll(async () => {
      const people = [
        ["maker", "Row Creator"],
        ["teacher", "Ada Teacher"],
        ["second", "Zoe Teacher"],
        // The first teacher's older account.
        ["zz-teacher", "ada teacher"],
        ["by-mail", "Gwen Gravatar", gravatar],
        ["elsewhere", "Eli Elsewhere", "https://elsewhere.example.invalid/eli.png"],
      ] as const;
      await db.query("INSERT INTO egghead_User (id, name, email, image) VALUES ?", [
        people.map(([id, name, image]) => [
          id,
          name,
          `${id}@example.invalid`,
          image ?? picture(id),
        ]),
      ]);
      const courses = [
        ["taught", {}],
        ["by-nobody", {}],
        ["by-two", {}],
        ["withdrawn", {}],
        ["says-itself", { instructor: own }],
        ["says-name", { instructor: { name: "ada  TEACHER" } }],
        ["says-other", { instructor: { name: "Own Teacher" } }],
        ["says-picture", { instructor: { image: picture("own-field") } }],
        ["says-by-mail", { instructor: { name: "Own Teacher", avatarUrl: gravatar } }],
        ["by-mail", {}],
      ] as const;
      await db.query(
        "INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt) VALUES ?",
        [
          courses.map(([id, fields]) => [
            id,
            "course",
            "maker",
            JSON.stringify({ slug: id, title: id, state: "published", ...fields }),
            "2026-03-02 00:00:00",
          ]),
        ],
      );
      const lessons = [
        ["lesson-taught", "lesson"],
        ["lesson-by-two", "post"],
        ["lesson-by-nobody", "lesson"],
        ["lesson-withdrawn", "post"],
        ["lesson-in-taught", "lesson"],
        ["lesson-by-mail", "lesson"],
        ["lesson-elsewhere", "post"],
        ["talk-given", "post", "talk"],
        ["talk-by-nobody", "talk", "talk"],
        ["talk-withdrawn", "post", "talk"],
        ["talk-deleted", "post", "talk"],
        ["article-by-mail", "post", "article"],
        ["article-written", "post", "article"],
        ["podcast-recorded", "post", "podcast"],
      ] as const;
      await db.query(
        "INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt) VALUES ?",
        [
          lessons.map(([id, type, postType = "lesson"]) => [
            id,
            type,
            "maker",
            JSON.stringify({ slug: id, title: id, state: "published", postType }),
            "2026-03-02 00:00:00",
          ]),
        ],
      );
      await db.query(
        "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES ?",
        [
          [
            ["by-nobody", "lesson-taught", 0],
            ["taught", "lesson-in-taught", 0],
          ],
        ],
      );
      const recorded = [
        ["talk-given", "second", 1, null],
        ["talk-given", "teacher", 1, null],
        ["talk-withdrawn", "teacher", 0, null],
        ["talk-deleted", "teacher", 1, new Date()],
        ["article-by-mail", "by-mail", 1, null],
        ["article-written", "teacher", 1, null],
        ["podcast-recorded", "teacher", 1, null],
        ["lesson-taught", "teacher", 1, null],
        ["lesson-by-mail", "by-mail", 1, null],
        ["lesson-elsewhere", "elsewhere", 1, null],
        ["by-mail", "by-mail", 1, null],
        ["lesson-by-two", "second", 1, null],
        ["lesson-by-two", "zz-teacher", 1, null],
        ["lesson-by-two", "teacher", 1, null],
        ["lesson-withdrawn", "teacher", 0, null],
        ["lesson-withdrawn", "second", 1, new Date()],
        ["taught", "teacher", 1, null],
        ["by-two", "second", 1, null],
        ["by-two", "zz-teacher", 1, null],
        ["by-two", "teacher", 1, null],
        ["withdrawn", "teacher", 0, null],
        ["withdrawn", "second", 1, new Date()],
        ["says-itself", "teacher", 1, null],
        ["says-name", "second", 1, null],
        ["says-name", "teacher", 1, null],
        ["says-other", "teacher", 1, null],
        ["says-picture", "teacher", 1, null],
      ] as const;
      await db.query(
        `INSERT INTO egghead_ContentContribution
          (id, contentId, userId, active, deletedAt, contributionTypeId) VALUES ?`,
        [
          recorded.map(([contentId, userId, active, deletedAt]) => [
            `${contentId}-${userId}`,
            contentId,
            userId,
            active,
            deletedAt,
            // Courses have the one kind and posts the other: both say who taught it.
            contentId.endsWith("taught") ? "instructor" : "author",
          ]),
        ],
      );
    });

    const ada = { name: "Ada Teacher", image: picture("teacher") };
    const zoe = { name: "Zoe Teacher", image: picture("second") };
    it.each([
      ["the one who taught it, not the one who created it", "taught", [ada]],
      ["nobody when nobody is recorded", "by-nobody", []],
      ["everybody who taught it, each once and in a fixed order", "by-two", [ada, zoe]],
      ["nobody whose record was withdrawn", "withdrawn", []],
      ["what the course says itself first", "says-itself", [own]],
      ["its own name with that person's picture", "says-name", [{ ...ada, name: "ada  TEACHER" }]],
      ["its own name without another's picture", "says-other", [{ ...own, image: null }]],
      ["a person's own picture, not the course's", "says-picture", [ada]],
      [
        "no picture made from an email address",
        "by-mail",
        [{ name: "Gwen Gravatar", image: null }],
      ],
      ["none that it says itself either", "says-by-mail", [{ ...own, image: null }]],
    ])("shows %s", async (_, slug, people) => {
      const course = await getCourseBySlug(slug);
      expect(course?.instructors).toEqual(people);
      expect(JSON.stringify(course)).not.toMatch(/Row Creator|maker/);
    });

    it.each([
      ["the one who taught it, not the one who created it", "lesson-taught", [ada]],
      ["everybody, in the course page's order", "lesson-by-two", [ada, zoe]],
      ["nobody when nobody is recorded", "lesson-by-nobody", []],
      ["nobody when only its course has a teacher", "lesson-in-taught", []],
      ["nobody whose record was withdrawn", "lesson-withdrawn", []],
      [
        "no picture made from an email address",
        "lesson-by-mail",
        [{ name: "Gwen Gravatar", image: null }],
      ],
      ["no picture from elsewhere", "lesson-elsewhere", [{ name: "Eli Elsewhere", image: null }]],
    ])("a lesson shows %s", async (_, id, people) => {
      for (const lesson of [await getLessonById(id), await getLessonBySlug(id)]) {
        expect(lesson?.id).toBe(id);
        // Name and picture, and nothing else about them.
        expect(lesson?.instructors).toEqual(people);
        expect(JSON.stringify(lesson)).not.toMatch(
          /Row Creator|maker|https:.*(gravatar|elsewhere)/,
        );
      }
    });

    it.each([
      ["with their picture", "ada-teacher", ada.image],
      ["without one made from an email address", "gwen-gravatar", null],
      ["without one from elsewhere", "eli-elsewhere", null],
    ])("a teacher's own feed: %s", async (_, slug, image) => {
      expect((await readInstructorFeed(slug))?.instructor.avatarUrl).toBe(image);
    });

    it.each([
      ["a talk shows who gave it", "talk-given", "talk", [ada, zoe], 1],
      ["a talk shows nobody when nobody is recorded", "talk-by-nobody", "talk", [], 1],
      ["a talk shows nobody whose record was withdrawn", "talk-withdrawn", "talk", [], 1],
      ["a talk shows nobody whose record was deleted", "talk-deleted", "talk", [], 1],
      ["an article shows who wrote it", "article-written", "article", [ada], 1],
      // Whether their records say who made them hasn't been looked at.
      ["a podcast doesn't ask", "podcast-recorded", "podcast", [], 0],
    ] as const)("%s", async (_, slug, family, people, asked) => {
      queries.length = 0;
      const page = await getPublicContentBySlug(slug, [family]);
      expect(page?.id).toBe(slug);
      expect(page?.people).toEqual(people);
      expect(JSON.stringify(page)).not.toMatch(/Row Creator|maker/);
      expect(queries.filter(({ sql }) => sql.includes("egghead_ContentContribution"))).toHaveLength(
        asked,
      );
    });

    it("reads where the code of a lesson, an article and a talk is, and of nothing closed", async () => {
      const code = {
        github: "https://github.com/eggheadio/a",
        codeUrl: "https://codesandbox.io/s/a",
      };
      const rows = [
        ["code-lesson", "lesson", {}],
        ["code-retired", "lesson", { state: "retired" }],
        ["code-post", "post", { postType: "lesson" }],
        ["code-article", "post", { postType: "article" }],
        ["code-talk", "talk", {}],
        ["code-study", "case-study", {}],
        ["code-draft", "lesson", { state: "draft" }],
        ["code-private", "lesson", { visibility: "private" }],
        ["code-draft-article", "article", { state: "draft" }],
      ] as const;
      await db.query(
        "INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES ?",
        [
          rows.map(([id, type, fields]) => [
            id,
            type,
            "maker",
            JSON.stringify({ slug: id, title: id, ...code, ...fields }),
          ]),
        ],
      );
      const links = { github: code.github, playground: code.codeUrl };
      const none = { github: null, playground: null };
      const lessons = ["code-lesson", "code-retired", "code-post"];
      expect(
        await Promise.all(
          lessons
            .flatMap((id) => [getLessonBySlug(id), getLessonById(id)])
            .map(async (lesson) => (await lesson)?.codeLinks),
        ),
      ).toEqual(Array.from({ length: 6 }, () => links));
      expect(await codeOf("code-article")).toEqual(links);
      expect(await codeOf("code-talk")).toEqual(links);
      expect(await codeOf("code-study")).toEqual(none);
      expect(await codeOf("talk-given")).toEqual(none);
      expect(await getLessonBySlug("code-draft")).toBeNull();
      expect(await getLessonBySlug("code-private")).toBeNull();
      expect(await codeOf("code-draft-article")).toBeUndefined();
    });

    it("knows a retired lesson from one that only lost its video in the first import", async () => {
      const lost = "Video source file not found during migration";
      const rows = [
        ["old-retired", { state: "retired" }, true],
        ["old-capitals", { state: "Retired" }, true],
        ["old-other-reason", { state: "retired", retiredReason: "Out of date" }, true],
        ["old-lost-video", { state: "retired", retiredReason: lost }, false],
        ["old-published", { state: "published" }, false],
        ["old-no-state", {}, false],
      ] as const;
      await db.query(
        "INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES ?",
        [
          rows.map(([id, fields]) => [
            id,
            "lesson",
            "maker",
            JSON.stringify({ slug: id, title: id, ...fields }),
          ]),
        ],
      );
      const read = await Promise.all(
        rows.map(async ([id]) => [
          (await getLessonBySlug(id))?.retired,
          (await getLessonById(id))?.retired,
        ]),
      );
      expect(read).toEqual(rows.map(([, , retired]) => [retired, retired]));
    });

    it("no picture made from an email address gets into an article's page", async () => {
      vi.stubGlobal("React", React);
      const article = await getPublicContentBySlug("article-by-mail", ["article"]);
      if (!article) throw new Error("Missing article");
      const page = await PublicContentPage({ eyebrow: "Article", resource: article });
      const html = renderToStaticMarkup(page);
      expect(html).toContain("Gwen Gravatar");
      expect(html).toContain(">GG</span>");
      expect(html + JSON.stringify(article)).not.toMatch(/<img|made-from-an-address|gravatar\.com/);
      vi.unstubAllGlobals();
    });

    describe("when the names can't be read", () => {
      const warnings = vi.spyOn(console, "warn");
      beforeEach(() => {
        namesFail = Object.assign(new Error("target: synthetic.primary"), { code: "SYNTHETIC" });
        warnings.mockReset();
        vi.mocked(cacheLife).mockClear();
      });
      afterEach(() => {
        namesFail = null;
      });

      it.each([
        ["a course", async () => (await getCourseBySlug("taught"))?.instructors, []],
        [
          "a course that names somebody itself",
          async () => (await getCourseBySlug("says-name"))?.instructors,
          [{ name: "ada  TEACHER", image: null }],
        ],
        ["a lesson", async () => (await getLessonBySlug("lesson-taught"))?.instructors, []],
        ["a talk", async () => (await getPublicContentBySlug("talk-given", ["talk"]))?.people, []],
      ])("%s comes without them, and is read again soon", async (_, read, people) => {
        expect(await read()).toEqual(people);
        // The marker and the code, never the text.
        expect(warnings.mock.calls).toEqual([
          ['[egghead-content] warning=names-unread {"code":"SYNTHETIC"}'],
        ]);
        // First the usual hours. The shorter time wins.
        expect(vi.mocked(cacheLife).mock.calls).toEqual([
          ["hours"],
          [{ stale: 60, revalidate: 60, expire: 300 }],
        ]);
        namesFail = null;
        vi.mocked(cacheLife).mockClear();
        expect(await read()).not.toEqual(people);
        expect(vi.mocked(cacheLife).mock.calls).toEqual([["hours"]]);
      });

      it("a check outside the pages fails instead of finding nobody", async () => {
        await expect(readCourseBySlug("taught")).rejects.toThrow("target: synthetic.primary");
        expect(vi.mocked(cacheLife)).not.toHaveBeenCalled();
      });
    });

    it("reads a lesson's teachers with one statement more", async () => {
      const statements = async (id: string) => {
        queries.length = 0;
        await getLessonById(id);
        return [
          queries.length,
          queries.filter(({ sql }) => sql.includes("egghead_ContentContribution")).length,
        ];
      };
      // The lesson, its course, its video, and now its teachers.
      expect(await statements("lesson-by-two")).toEqual([4, 1]);
      // In a course there can be one about its price as well.
      expect(await statements("lesson-taught")).toEqual([5, 1]);
    });

    it.each([
      ["the one who taught it", "taught", ada.name, ada.image],
      ["the first of two", "by-two", ada.name, ada.image],
      ["who the course says itself", "says-itself", own.name, own.image],
      ["egghead when nobody is recorded", "by-nobody", "egghead.io", null],
    ])("its feed names %s", async (_, slug, author, image) => {
      const feed = await readFeedCourse(slug, "course");
      if (!feed) throw new Error("Missing course feed");
      expect(feed.imageUrl).toBe(image);
      const channel = courseFeedChannel(feed);
      expect(channel.itunes?.author).toBe(author);
      expect(JSON.stringify(channel)).not.toMatch(/Row Creator|maker/);
    });
  });
});
