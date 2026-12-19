// MySQL 8.4. Load apps/builder-egghead/test/fixtures/live-schema.sql into an
// empty loopback *_test database, then set LISTING_MYSQL_TEST_URL for Vitest.
// All readers use one transaction so even a failed assertion leaves no rows.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { getContentIndex } from "../../src/content/content-index";
import { getHomeContent } from "../../src/content/home";
import { topSearchInstructors } from "../../src/content/instructors";
import { publishedResourceSql } from "../../src/content/publication";
import { STANDALONE_PUBLIC_CONTENT_FAMILIES } from "../../src/content/routes";
import { searchContentPage } from "../../src/content/search";

const testUrl = process.env["LISTING_MYSQL_TEST_URL"];
let db: mysql.Connection;
const queries: { sql: string; params: string[] }[] = [];
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/content/typesense", () => ({ isEggheadTypesenseSearchConfigured: () => false }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: db.query.bind(db),
    execute: (sql: string, params: string[] = []) => {
      queries.push({ sql, params });
      return db.execute(sql, params);
    },
    end: async () => undefined,
  }),
}));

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
});
