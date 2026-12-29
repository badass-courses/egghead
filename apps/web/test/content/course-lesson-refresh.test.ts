// A save names what was saved and the courses it's in, by address. The page of a
// course's lesson reads its course, so it's made again when the course changes.
import { cacheTag } from "next/cache";
import { expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: async () => [[{ Field: "slug" }]],
    execute,
    end: async () => undefined,
  }),
}));
vi.mock("../../src/content/lesson", () => ({
  getLessonById: async (id: string) => ({
    id,
    title: "A lesson",
    description: "",
    instructors: [],
    state: "published",
  }),
}));
vi.mock("../../src/content/podcast", () => ({ getPodcastShowBySlug: async () => null }));
vi.mock("../../src/content/podcast-page", () => ({ PodcastEpisodePageStatic: () => null }));
vi.mock("../../src/content/course-progress-experience", () => ({
  CourseLessonProgressExperience: () => null,
}));
vi.mock("../../src/content/lesson-page", () => ({
  CourseLessonPageStatic: () => null,
  LessonPlayerExperience: () => null,
  LessonFactsExperience: () => null,
}));

import CourseLessonPage, { generateMetadata } from "../../src/app/[slug]/[entry]/page";

it.each([
  ["page", CourseLessonPage],
  ["title", generateMetadata],
])("the %s of a course's lesson is made again with its course", async (_, render) => {
  const row = { type: "post", createdAt: new Date(0), updatedAt: new Date(0) };
  const lesson = { slug: "a-lesson~abc", title: "A lesson", postType: "lesson" };
  const course = { slug: "a-course~abc", title: "A course", postType: "course" };
  execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM egghead_ContentContribution")) return [[]];
    return sql.includes("FROM egghead_ContentResourceResource link")
      ? [
          [
            {
              ...row,
              id: "l",
              position: 0,
              resourceKind: "lesson",
              sectionId: null,
              fields: lesson,
            },
          ],
        ]
      : [[{ ...row, id: "c", fields: course }]];
  });
  vi.mocked(cacheTag).mockClear();
  await render({ params: Promise.resolve({ slug: "A-Course~abc", entry: "a-lesson~abc" }) });
  // As asked for, and as stored: a save names the second one.
  expect(cacheTag).toHaveBeenCalledWith("egghead-course:A-Course~abc");
  expect(cacheTag).toHaveBeenCalledWith("egghead-course:a-course~abc");
});
