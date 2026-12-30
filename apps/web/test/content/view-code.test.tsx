// The links to the code of a lesson, an article or a talk, and the notice on a retired lesson.
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: () => "[text]" }));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUserFromRequest: vi.fn() }));
vi.mock("../../src/content/lesson-progress-read", () => ({ getLessonProgressSnapshot: vi.fn() }));
vi.mock("../../src/content/lesson-progress-status", () => ({ LessonProgressStatus: () => null }));
vi.mock("../../src/content/lesson-transcript", () => ({
  getLessonVideoTranscript: async () => null,
}));
vi.mock("../../src/content/page-head", async (original) => ({
  ...(await original<typeof import("../../src/content/page-head")>()),
  StructuredData: () => null,
}));

import { type CodeLinks, codeLinksFromFields, NO_CODE } from "../../src/content/code-links";
import type { CourseForPage } from "../../src/content/course";
import type { LessonForPage } from "../../src/content/lesson";
import {
  CourseLessonDetails,
  CourseLessonPageStatic,
  LessonEmbedPageStatic,
  StandaloneLessonPageStatic,
} from "../../src/content/lesson-page";
import type { PublicContentResource } from "../../src/content/public-resource";
import { PublicContentPage } from "../../src/content/public-resource-page";
import { ViewCode } from "../../src/content/view-code";

const REPO = "https://github.com/eggheadio/example/tree/lesson-1";
const SANDBOX = "https://codesandbox.io/s/example?file=/src/App.js&view=split";

beforeEach(() => {
  vi.stubGlobal("React", React);
});

describe("the stored addresses", () => {
  it.each([
    ["both", { github: REPO, codeUrl: SANDBOX }, REPO, SANDBOX],
    ["only the repository", { github: REPO }, REPO, null],
    ["only the playground", { codeUrl: SANDBOX }, null, SANDBOX],
    ["neither", {}, null, null],
    ["empty ones, as the builder's form saves them", { github: "", codeUrl: " " }, null, null],
    ["the word null", { github: "null", codeUrl: "null" }, null, null],
    ["the same one twice", { github: REPO, codeUrl: REPO }, REPO, null],
    ["another site as GitHub", { github: SANDBOX }, null, SANDBOX],
    [
      "another site as GitHub, and a playground",
      { github: "https://a.test/", codeUrl: SANDBOX },
      null,
      SANDBOX,
    ],
    [
      "a site that only looks like GitHub",
      { github: "https://notgithub.com/a" },
      null,
      "https://notgithub.com/a",
    ],
    ["a gist", { github: "https://gist.github.com/a/1" }, "https://gist.github.com/a/1", null],
    ["one that never had https", { codeUrl: "http://jsbin.com/a" }, null, "http://jsbin.com/a"],
    ["spaces around it", { github: ` ${REPO}\n` }, REPO, null],
  ])("%s", (_, fields, github, playground) => {
    expect(codeLinksFromFields(fields)).toEqual({ github, playground });
  });

  it.each([
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,hello",
    "vbscript:a",
    "file:///etc/hosts",
    "ftp://github.com/a",
    "//github.com/a",
    "github.com/a",
    "/lessons/a",
    "https://",
    "https://github.com@elsewhere.test/a",
    "https://me:secret@github.com/a",
    "https://:secret@github.com/a",
    42,
    null,
    { href: REPO },
  ])("leaves out %j", (value) => {
    expect(codeLinksFromFields({ github: value, codeUrl: value })).toEqual(NO_CODE);
  });
});

const lesson: LessonForPage = {
  id: "a-lesson",
  title: "A lesson",
  slug: "a-lesson",
  description: "About it.",
  instructors: [],
  body: "Text",
  codeLinks: NO_CODE,
  duration: 60,
  freeForever: false,
  isProContent: true,
  courseLinked: false,
  parentCourseId: null,
  parentCourseSlug: null,
  parentCourseTitle: null,
  parentCourseLegacyRailsPlaylistId: null,
  coursePlaylistIds: [],
  canonicalPath: "/a-lesson",
  legacyPath: "/lessons/a-lesson",
  hasTranscript: false,
  hasSrt: false,
  state: "published",
  retired: false,
  visibilityState: "indexed",
  unlisted: false,
  hasVideo: true,
  videoPosterUrl: null,
  videoResourceId: null,
};
const course: CourseForPage = {
  id: "a-course",
  title: "A course",
  slug: "a-course",
  description: "",
  body: null,
  state: "published",
  visibilityState: "public",
  unlisted: false,
  access: "pro",
  instructors: [],
  legacyRailsPlaylistId: null,
  lessonCount: 0,
  canonicalPath: "/a-course",
  legacyPath: "/courses/a-course",
  lessons: [],
  sections: [],
};
const resource: PublicContentResource = {
  id: "a-page",
  family: "article",
  title: "A page",
  slug: "a-page",
  description: "About it.",
  body: "Text",
  codeLinks: NO_CODE,
  people: [],
  canonicalPath: "/a-page",
  unlisted: false,
  imageUrl: null,
  mediaUrl: "https://media.example.test/a.mp3",
  videoHlsUrl: null,
  videoDashUrl: null,
  thumbnailUrl: null,
  contentResourceKind: null,
  podcastShowSlug: null,
  sourcePath: "/a-page",
  sourceDisposition: "synthetic",
};

/** Each page with a mark where its player goes. */
const pages: Record<string, (codeLinks: CodeLinks) => Promise<React.ReactNode>> = {
  "a lesson by itself": (codeLinks) =>
    StandaloneLessonPageStatic({ accessComponent: "[player]", lesson: { ...lesson, codeLinks } }),
  "a lesson in its course": (codeLinks) =>
    CourseLessonPageStatic({
      course,
      factsComponent: "[facts]",
      lesson: { ...lesson, codeLinks },
      player: "[player]",
      progressComponent: "[title]",
    }),
  "an article": (codeLinks) =>
    PublicContentPage({ eyebrow: "Article", resource: { ...resource, codeLinks } }),
  "a talk": (codeLinks) =>
    PublicContentPage({ eyebrow: "Talk", resource: { ...resource, family: "talk", codeLinks } }),
};
const KIND: Record<string, string> = { "an article": "article", "a talk": "talk" };
/** Every link that leaves for the code, with its words. */
const codeLinksIn = (html: string) =>
  [
    ...html.matchAll(
      /<a [^>]*href="([^"]+)" rel="noopener noreferrer" target="_blank"[^>]*>(.*?)<\/a>/g,
    ),
  ].map(([, href = "", inside = ""]) => [
    href.replaceAll("&amp;", "&"),
    inside.replaceAll(/<.*?>/g, ""),
  ]);

describe.each(Object.entries(pages))("%s", (name, page) => {
  const render = async (codeLinks: CodeLinks) => renderToStaticMarkup(await page(codeLinks));
  const playground = [SANDBOX, `View code for this ${KIND[name] ?? "lesson"}`];
  const github = [REPO, "View code on GitHub"];

  it("links to both, in a new tab, after the player and before the text", async () => {
    const html = await render({ github: REPO, playground: SANDBOX });
    expect(codeLinksIn(html)).toEqual([playground, github]);
    const [before = "", after = ""] = html.split("View code for");
    expect(before).toMatch(/\[player\]|<\/audio>/);
    expect(before).not.toContain("[text]");
    expect(after).toContain("[text]");
  });

  it("links to the only one there is", async () => {
    expect(codeLinksIn(await render({ github: REPO, playground: null }))).toEqual([github]);
    expect(codeLinksIn(await render({ github: null, playground: SANDBOX }))).toEqual([playground]);
  });

  it("has nothing in that place without one, not even an empty line", async () => {
    const both = { github: REPO, playground: SANDBOX };
    const line = renderToStaticMarkup(<ViewCode kind={KIND[name] ?? "lesson"} links={both} />);
    const html = await render(both);
    expect(html).toContain(line);
    expect(await render(NO_CODE)).toBe(html.replace(line, ""));
  });
});

describe("a retired lesson", () => {
  const NOTICE = "⚠️ This lesson is retired and might contain outdated information.";
  const places: Record<string, (shown: LessonForPage) => Promise<React.ReactNode>> = {
    "by itself": (shown) =>
      StandaloneLessonPageStatic({ accessComponent: "[player]", lesson: shown }),
    // What stands under the player while its progress loads, and once it's there.
    "in its course, at first": (shown) =>
      CourseLessonPageStatic({
        course,
        factsComponent: null,
        lesson: shown,
        player: null,
        progressComponent: (
          <CourseLessonDetails header={shown.title} lesson={shown} navigation={null} />
        ),
      }),
  };
  it.each(Object.entries(places))("%s says so under its title, and only then", async (_, place) => {
    const html = renderToStaticMarkup(await place({ ...lesson, retired: true }));
    const [before = "", after] = html.split(NOTICE);
    expect(after).toBeDefined();
    expect(before).toContain("A lesson");
    const current = renderToStaticMarkup(await place({ ...lesson, state: "retired" }));
    expect(current).not.toMatch(/retired|role="note"/);
    expect(html.replace(/<p [^>]*role="note">.*?<\/p>/, "")).toBe(current);
  });
});

it("asks nothing of the other site until somebody clicks", async () => {
  const html = renderToStaticMarkup(
    await pages["a lesson by itself"]?.({ github: REPO, playground: SANDBOX }),
  );
  expect(html).not.toMatch(/<(?:img|iframe|link|script)/);
  expect(html.split("codesandbox.io")).toHaveLength(2);
  expect(html.split("github.com")).toHaveLength(2);
});

it("keeps the links out of the player other sites embed", async () => {
  const html = renderToStaticMarkup(
    await LessonEmbedPageStatic({
      accessComponent: "[player]",
      lesson: { ...lesson, codeLinks: { github: REPO, playground: SANDBOX } },
    }),
  );
  expect(html).toContain("[player]");
  expect(html).not.toMatch(/github|codesandbox/);
});
