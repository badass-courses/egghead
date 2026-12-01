import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn(), end: vi.fn() }));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({ createLocalMysqlConnection: async () => db }));

import { getCourseLessonStaticParams, readCourseBySlug } from "../../src/content/course";
import { collapseCourseCurriculumRows } from "../../src/content/course-curriculum";
import { canonicalLessonOrderSql, lessonPublicationRank } from "../../src/content/canonical-order";
import { parentCourseRouteContextsForLessonIds } from "../../src/content/lesson-route-context";

function lesson(id: string, state: string, position: number, slug = "synthetic-lesson") {
  return {
    id,
    type: "lesson",
    fields: { slug, state, title: id },
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    position,
    resourceKind: "lesson",
    sectionId: null,
    linkDeleted: false,
  };
}

let direct: ReturnType<typeof lesson>[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  direct = [];
  db.query.mockResolvedValue([[]]);
  db.end.mockResolvedValue(undefined);
  db.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("creator.name AS creatorName")) {
      return [
        [{ id: "synthetic-course", fields: { slug: "synthetic-course", state: "published" } }],
      ];
    }
    if (sql.includes("FROM egghead_ContentResourceResource link")) {
      expect(sql).toContain("AND link.deletedAt IS NULL");
      return [direct.filter((row) => !row.linkDeleted)];
    }
    throw new Error("Unexpected synthetic reader query");
  });
});

describe("actual uncached course curriculum reader", () => {
  it("keeps the published copy over two retired copies at the first occurrence position", async () => {
    direct = [
      lesson("retired-a", "retired", 1),
      lesson("published", "published", 9),
      lesson("retired-b", "retired", 2),
    ];
    const course = await readCourseBySlug("synthetic-course");
    expect(course?.lessons.map(({ id, position }) => ({ id, position }))).toEqual([
      { id: "published", position: 1 },
    ]);
    expect(db.end).toHaveBeenCalledOnce();
  });

  it("keeps exactly one retired-only copy with deterministic position and id ties", async () => {
    direct = [
      lesson("retired-z", "retired", 8),
      lesson("retired-b", "retired", 2),
      lesson("retired-a", "retired", 2),
    ];
    expect((await readCourseBySlug("synthetic-course"))?.lessons.map(({ id }) => id)).toEqual([
      "retired-a",
    ]);
  });

  it("does not show an otherwise published child through a deleted membership", async () => {
    direct = [
      { ...lesson("hidden", "published", 1, "hidden"), linkDeleted: true },
      lesson("visible", "published", 2, "visible"),
    ];
    expect((await readCourseBySlug("synthetic-course"))?.lessons.map(({ id }) => id)).toEqual([
      "visible",
    ]);
  });

  it("does not lose nonduplicate slugs and collapses duplicates across direct and section paths", async () => {
    const section = {
      ...lesson("section", "published", 3),
      type: "section",
      resourceKind: "section",
      fields: { slug: "section", state: "published", title: "Section" },
    };
    direct = [lesson("retired", "retired", 1), lesson("unique", "retired", 4, "unique"), section];
    const original = db.execute.getMockImplementation();
    db.execute.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM egghead_ContentResourceResource childLink")) {
        expect(sql).toContain("AND childLink.deletedAt IS NULL");
        return [[{ ...lesson("published", "published", 8), sectionId: "section" }]];
      }
      if (!original) throw new Error("Missing synthetic reader");
      return original(sql);
    });
    const course = await readCourseBySlug("synthetic-course");
    expect(course?.lessons.map(({ id, position }) => ({ id, position }))).toEqual([
      { id: "published", position: 1 },
      { id: "unique", position: 4 },
    ]);
    expect(course?.sections[0]?.lessons.map(({ id }) => id)).toEqual(["published"]);
  });
});

it("uses the same publication preference as canonical SQL", () => {
  expect([
    lessonPublicationRank("published"),
    lessonPublicationRank("retired"),
    lessonPublicationRank("draft"),
  ]).toEqual([0, 1, 2]);
  const sql = canonicalLessonOrderSql("lesson");
  for (const alias of ["canonicalLink", "canonicalLessonLink", "canonicalSectionLink"])
    expect(sql).toContain(`${alias}.deletedAt IS NULL`);
  expect(sql).toContain("WHEN 'published' THEN 0");
});

it("keeps position and id tie-breaking independent of incoming array order", () => {
  const rows = [
    lesson("z", "published", 9),
    lesson("a", "published", 2),
    lesson("retired", "retired", 1),
  ];
  expect(collapseCourseCurriculumRows(rows).map(({ id, position }) => ({ id, position }))).toEqual([
    { id: "a", position: 1 },
  ]);
  expect(collapseCourseCurriculumRows(rows.toReversed())).toEqual(
    collapseCourseCurriculumRows(rows),
  );
});

it("static course routes ignore tombstoned direct, child and section links", async () => {
  db.query.mockImplementation(async (sql: string) => {
    if (sql.startsWith("SHOW COLUMNS")) return [[]];
    for (const alias of ["directLink", "lessonLink", "sectionLink"])
      expect(sql).toContain(`${alias}.deletedAt IS NULL`);
    return [[]];
  });
  expect(await getCourseLessonStaticParams()).toEqual([]);
});

it("parent-route contexts ignore tombstoned direct, child and section links", async () => {
  db.execute.mockImplementation(async (sql: string) => {
    for (const alias of ["directLink", "lessonLink", "sectionLink"])
      expect(sql).toContain(`${alias}.deletedAt IS NULL`);
    return [[]];
  });
  // The real helper only needs execute; no connection or database writes occur.
  const { createLocalMysqlConnection } = await import("../../src/db/local-docker");
  const connection = await createLocalMysqlConnection();
  expect(await parentCourseRouteContextsForLessonIds(connection, ["synthetic-lesson"])).toEqual(
    new Map(),
  );
});
