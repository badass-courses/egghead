// Who a course's page says taught it.
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: () => null }));

import type { CourseForPage } from "../../src/content/course";
import { CoursePageStatic } from "../../src/content/course-page";

const picture = (name: string) => `https://avatars.githubusercontent.com/${name}`;

async function page(instructors: CourseForPage["instructors"]) {
  const course: CourseForPage = {
    id: "a-course",
    title: "A course",
    slug: "a-course",
    description: "About it.",
    body: null,
    state: "published",
    visibilityState: "public",
    unlisted: false,
    access: "pro",
    instructors,
    legacyRailsPlaylistId: null,
    lessonCount: 0,
    canonicalPath: "/a-course",
    legacyPath: "/courses/a-course",
    lessons: [],
    sections: [],
  };
  return renderToStaticMarkup(await CoursePageStatic({ course, curriculumComponent: null }));
}

/** What stands under the course's title and text. */
const underTitle = (html: string) => html.split("About it.</p>")[1]?.split("<aside")[0] ?? "";
/** The names, each with the word before it that only a screen reader gets. */
const names = (html: string) => [
  ...html.matchAll(/<span class="sr-only">Instructor: <\/span>.*?<span class="truncate">([^<]+)</g),
];

it("leaves no line, no picture and no gap when nobody is recorded", async () => {
  const html = await page([]);
  expect(html).toContain("A course");
  expect(html).not.toMatch(/instructor|<img|\bby\b/i);
  // Only the ends of what surrounds the title.
  expect(underTitle(html).replaceAll(/<\/\w+>/g, "")).toBe("");
});

it("shows the instructor with their picture", async () => {
  const html = await page([{ name: "Ada Teacher", image: picture("ada") }]);
  expect(names(html).map(([, name]) => name)).toEqual(["Ada Teacher"]);
  // On an element without a role some screen readers skip a label.
  expect(underTitle(html)).not.toContain("aria-label");
  // One column as wide as the page: a long word in the title breaks instead of widening it.
  expect(html).toMatch(/<div class="grid grid-cols-1 gap-3"[^>]*><header class="grid grid-cols-1 /);
  expect(html).toMatch(/<h1 class="min-w-0 [^"]*\bbreak-words\b/);
  expect(underTitle(html)).toContain(encodeURIComponent(picture("ada")));
});

it("shows initials without a picture, or with one from elsewhere", async () => {
  const htmls = await Promise.all([
    page([{ name: "Ada Teacher", image: null }]),
    page([{ name: "Ada Teacher", image: "https://elsewhere.example.invalid/ada.png" }]),
    page([{ name: "Ada Teacher", image: "https://www.gravatar.com/avatar/made-from-an-address" }]),
  ]);
  for (const html of htmls) {
    expect(underTitle(html)).toContain(">AT</span>");
    expect(html).not.toContain("<img");
  }
});

it("shows everybody who taught it, each beside their own picture", async () => {
  const html = await page([
    { name: "Ada Teacher", image: picture("ada") },
    { name: "Zoe Teacher", image: picture("zoe") },
  ]);
  expect(names(html).map(([, name]) => name)).toEqual(["Ada Teacher", "Zoe Teacher"]);
  const [, ada = "", zoe = ""] = html.split("Instructor: ");
  expect(ada).toContain(encodeURIComponent(picture("ada")));
  expect(ada).not.toContain(encodeURIComponent(picture("zoe")));
  expect(zoe).toContain(encodeURIComponent(picture("zoe")));
});
