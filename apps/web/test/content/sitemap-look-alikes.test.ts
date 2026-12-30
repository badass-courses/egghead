import { beforeEach, expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    execute,
    query: async () => [[{ Field: "slug" }]],
    end: vi.fn(),
  }),
}));

import { getEggheadSitemapEntriesUncached, SITEMAP_STATIC_PATHS } from "../../src/content/sitemap";
import { DOUBLE_LESSONS, LOOK_ALIKE_COURSES } from "@egghead/core/look-alikes";
import { RECORDED_AGAIN } from "../../src/routing/look-alikes";

const lists = {
  course: "ORDER BY course.updatedAt",
  links: "link.lessonId",
  lessons: "ORDER BY lesson.updatedAt",
};

beforeEach(() => {
  execute.mockReset();
});

it("lists every lesson once: under the first of its courses, or alone", async () => {
  // As the database hands them over: the home course first.
  const links = [
    ["in-two", "home", 0],
    ["in-two", "second", 0],
    ["let-go", "home", 1],
    ["kept-by-one", "second", 0],
    ["kept-by-one", "home", 1],
    ["no-address-first", null, 0],
    ["no-address-first", "home", 0],
    ["shared-name", "home", 0],
  ].map(([lessonId, courseSlug, removed]) => ({
    lessonId,
    lessonSlug: lessonId,
    courseSlug,
    removed,
  }));
  const lessons = [
    ...[...new Set(links.map(({ lessonId }) => lessonId))].map((id) => ({ id, slug: id })),
    { id: "another-row", slug: "Shared-Name" },
    { id: "alone", slug: "alone" },
  ];
  execute.mockImplementation(async (sql: string) => [
    sql.includes(lists.course)
      ? []
      : sql.includes(lists.links)
        ? links
        : sql.includes(lists.lessons)
          ? lessons
          : [],
  ]);
  const listed = (await getEggheadSitemapEntriesUncached()).map(({ url }) =>
    url.replace("https://egghead.io", ""),
  );
  expect(listed.filter((path) => !SITEMAP_STATIC_PATHS.some((own) => own === path))).toEqual([
    "/home/in-two",
    "/second/kept-by-one",
    "/home/no-address-first",
    "/home/shared-name",
    "/alone",
  ]);
});

it("lists a course that has copies once, and a double lesson under the name that stays", async () => {
  const full = [...new Set(LOOK_ALIKE_COURSES.values())];
  const double = [...DOUBLE_LESSONS].map(([goes, { course, stays }]) => ({ goes, course, stays }));
  const rows = {
    // As they are before the copies are off the lists, so that the order doesn't matter.
    course: [...LOOK_ALIKE_COURSES.keys(), ...full],
    // A copy has lessons of its own here, so that none is missing because of the order.
    inCourse: [
      ...[...LOOK_ALIKE_COURSES.keys(), ...full].map((course) => [course, "a-lesson"]),
      ...double.flatMap(({ course, goes, stays }) => [
        [course, goes],
        [course, stays],
      ]),
    ].map(([courseSlug, lessonSlug]) => ({
      lessonId: `${courseSlug} ${lessonSlug}`,
      courseSlug,
      lessonSlug,
      removed: 0,
    })),
    standalone: [...RECORDED_AGAIN.keys(), "a-lesson-of-its-own"],
  };
  const lessons = [
    ...rows.inCourse.map(({ lessonId, lessonSlug }) => ({ id: lessonId, slug: lessonSlug })),
    ...rows.standalone.map((slug) => ({ id: slug, slug })),
  ];
  execute.mockImplementation(async (sql: string) => [
    sql.includes(lists.course)
      ? rows.course.map((path) => ({ path, updatedAt: null }))
      : sql.includes(lists.links)
        ? rows.inCourse
        : sql.includes(lists.lessons)
          ? lessons
          : [],
  ]);
  const listed = (await getEggheadSitemapEntriesUncached()).map(({ url }) =>
    url.replace("https://egghead.io", ""),
  );
  expect(listed.toSorted()).toEqual(
    [
      ...SITEMAP_STATIC_PATHS,
      ...full.map((course) => `/${course}`),
      ...full.map((course) => `/${course}/a-lesson`),
      ...double.map(({ course, stays }) => `/${course}/${stays}`),
      "/a-lesson-of-its-own",
    ].toSorted(),
  );
});
