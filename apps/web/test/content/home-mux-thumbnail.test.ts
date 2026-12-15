// sec-20261121-009 part b: a home course card shows a linked lesson's Mux
// poster (which names its unsigned stream). The lesson must be free on its
// own page and published, not merely free-forever and undeleted.
import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    execute: db.execute,
    query: async () => [[]],
    end: async () => undefined,
  }),
}));

import { getHomeContent } from "../../src/content/home";

beforeEach(() => {
  db.execute.mockReset();
  db.execute.mockResolvedValue([[]]);
});

function normalized(sql: string) {
  return sql.replace(/\s+/g, " ");
}

async function courseThumbnailSubquery() {
  await getHomeContent();
  const courseSql = db.execute.mock.calls
    .map((call) => normalized(String(call[0])))
    .find((sql) => sql.includes("'course' AS family"));
  if (!courseSql) throw new Error("home course query not issued");
  const start = courseSql.indexOf("(SELECT COALESCE(");
  const end = courseSql.indexOf("AS muxPlaybackId");
  return courseSql.slice(start, end);
}

it("only takes a course card poster from a published linked lesson", async () => {
  const subquery = await courseThumbnailSubquery();
  expect(subquery).toContain(
    "AND LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(lesson.fields, '$.state')), 'published')) = 'published'",
  );
  expect(subquery).toContain("JSON_EXTRACT(lesson.fields, '$.visibility')");
  expect(subquery).toContain("JSON_EXTRACT(lesson.fields, '$.visibilityState')");
});

it("refuses a fields-only free lesson that a same-slug Rails row marks pro", async () => {
  const subquery = await courseThumbnailSubquery();
  expect(subquery).toContain("FROM egghead_ContentResource sameSlug");
  expect(subquery).toContain("JSON_EXTRACT(sameSlug.fields, '$.isProContent')");
});
