import { expect, it, vi } from "vitest";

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
import { DOUBLE_LESSONS, LOOK_ALIKE_COURSES, RECORDED_AGAIN } from "../../src/routing/look-alikes";

const lists = {
  course: "ORDER BY course.updatedAt",
  inCourse: "GROUP BY route.path",
  standalone: "WHERE NOT EXISTS",
};

it("lists a course that has copies once, and a double lesson under the name that stays", async () => {
  const full = [...new Set(LOOK_ALIKE_COURSES.values())];
  const double = [...DOUBLE_LESSONS].map(([goes, { course, stays }]) => ({ goes, course, stays }));
  const rows = {
    // As they are before the copies are off the lists, so that the order doesn't matter.
    course: [...LOOK_ALIKE_COURSES.keys(), ...full],
    inCourse: [
      ...[...LOOK_ALIKE_COURSES.keys(), ...full].map((course) => `/${course}/a-lesson`),
      ...double.flatMap(({ course, goes, stays }) => [`/${course}/${goes}`, `/${course}/${stays}`]),
    ],
    standalone: [
      ...double.map(({ goes }) => goes),
      ...RECORDED_AGAIN.keys(),
      "a-lesson-of-its-own",
    ],
  };
  execute.mockImplementation(async (sql: string) => [
    (sql.includes(lists.course)
      ? rows.course
      : sql.includes(lists.inCourse)
        ? rows.inCourse
        : sql.includes(lists.standalone)
          ? rows.standalone
          : []
    ).map((path) => ({ path, updatedAt: null })),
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
