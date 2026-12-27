import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Framework cache/request boundaries, auth/progress seams and child UI are
// replaced. Every content reader, publication predicate, join, route handler
// and MySQL query is real, as is the retired lesson's player decision.
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/server", () => ({ connection: vi.fn() }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: vi.fn(),
  getCurrentUserFromRequest: vi.fn(),
}));
vi.mock("../../src/progress/anonymous-lesson-progress", () => ({
  ANONYMOUS_LESSON_LIMIT: 3,
  anonymousLessonAccess: vi.fn(),
}));
vi.mock("../../src/content/lesson-html-video", () => ({ LessonHtmlVideo: vi.fn() }));
vi.mock("../../src/content/lesson-mux-player", () => ({ LessonMuxPlayer: vi.fn() }));
vi.mock("../../src/progress/lesson-progress-provider", () => ({ LessonProgressProvider: vi.fn() }));
vi.mock("../../src/content/lesson-progress-read", () => ({ getLessonProgressSnapshot: vi.fn() }));
vi.mock("../../src/content/lesson-progress-status", () => ({ LessonProgressStatus: vi.fn() }));
vi.mock("../../src/content/mux-player-context", () => ({ MuxPlayerProvider: vi.fn() }));
vi.mock("../../src/content/lesson-transcript", () => ({ getLessonVideoTranscript: vi.fn() }));
vi.mock("../../src/content/lesson-transcript-renderer", () => ({ LessonTranscriptBody: vi.fn() }));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: vi.fn() }));
vi.mock("../../src/content/lesson-page", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/content/lesson-page")>()),
  LessonAccessExperience: () => null,
  StandaloneLessonPageStatic: () => null,
  LessonEmbedPageStatic: () => null,
  CourseLessonPageStatic: () => null,
  LessonFactsExperience: () => null,
}));
vi.mock("../../src/content/course-page", () => ({ CoursePageStatic: () => null }));
vi.mock("../../src/content/course-progress-experience", () => ({
  CourseProgressCurriculumExperience: () => null,
  CourseLessonProgressExperience: () => null,
}));

import RootContentPage from "../../src/app/[slug]/page";
import CollectionEntryPage from "../../src/app/[slug]/[entry]/page";
import LessonLegacyRedirectPage from "../../src/app/lessons/[slug]/page";
import LessonEmbedPage from "../../src/app/lessons/[slug]/embed/page";
import { getLessonById, getLessonBySlug } from "../../src/content/lesson";
import { LessonPlayerExperience } from "../../src/content/lesson-page";
import { getCourseBySlug } from "../../src/content/course";
import { readProFeedLessons, readFeedCourse } from "../../src/feeds/content";
import { GET as proFeed } from "../../src/app/lessons/pro_feed/route";

const testUrl = process.env["FEEDS_MYSQL_TEST_URL"];
const prefix = "free_mode_proof_";
const courseSlug = `${prefix}course`;
const cases = [
  { name: "draft", fields: { state: "draft" }, deleted: false },
  { name: "private", fields: { state: "published", visibility: "private" }, deleted: false },
  { name: "deleted", fields: { state: "published" }, deleted: true },
  // JSON null is the literal string 'null' to the existing page SQL and is
  // excluded. Missing state is a separate legacy case, tested as a control.
  { name: "json_null", fields: { state: null }, deleted: false },
] as const;
const controlNames = ["published", "missing_state"];
// Pages the old site also opened at /lessons/<slug>, and where they are now.
const others = [
  { name: "article", type: "post", fields: { postType: "article" }, path: null },
  { name: "talk", type: "talk", fields: {}, path: null },
  { name: "post_course", type: "post", fields: { postType: "course" }, path: null },
  {
    name: "show",
    type: "post",
    fields: { postType: "podcast", contentResourceKind: "podcast-show" },
    path: null,
  },
  {
    name: "episode",
    type: "post",
    fields: {
      postType: "podcast",
      contentResourceKind: "podcast-episode",
      podcastShowSlug: `${prefix}show`,
    },
    path: `/${prefix}show/${prefix}episode`,
  },
  // MySQL gives these as the text "null", which isn't the address of a show.
  {
    name: "null_show",
    type: "post",
    fields: { postType: "podcast", contentResourceKind: null, podcastShowSlug: null },
    path: null,
  },
] as const;
// The episode is published, but it only opens under its show, and that is a draft.
const hidden = [
  {
    name: "hidden_show",
    type: "post",
    fields: { postType: "podcast", contentResourceKind: "podcast-show", state: "draft" },
    deleted: false,
  },
  {
    name: "hidden_episode",
    type: "post",
    fields: {
      postType: "podcast",
      contentResourceKind: "podcast-episode",
      podcastShowSlug: `${prefix}hidden_show`,
    },
    deleted: false,
  },
];
const ids = [
  ...hidden.map(({ name }) => `${prefix}${name}`),
  ...others.map(({ name }) => `${prefix}${name}`),
  ...cases.map(({ name }) => `${prefix}article_${name}`),
  `${prefix}tip`,
  ...cases.map(({ name }) => `${prefix}${name}`),
  ...controlNames.map((name) => `${prefix}${name}`),
  `${prefix}retired`,
  `${prefix}course`,
];

// The existing feeds:mysql-test runner creates/stamps this disposable schema.
// Never seed a production/dev database, even if a caller passes its URL.
describe.skipIf(!testUrl)("free mode publication through real MySQL readers and routes", () => {
  let db: mysql.Connection;
  beforeAll(async () => {
    if (!testUrl) throw new Error("FEEDS_MYSQL_TEST_URL is required");
    const url = new URL(testUrl);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      !url.pathname.endsWith("_feeds_test")
    ) {
      throw new Error("Free mode reader proof requires a disposable loopback feeds test database");
    }
    vi.stubGlobal("React", React);
    vi.stubEnv("DATABASE_URL", testUrl);
    vi.stubEnv("EGGHEAD_RUNTIME", "local");
    vi.stubEnv("EGGHEAD_FREE_MODE", "1");
    db = await mysql.createConnection(testUrl);
    const [owners] = await db.query<RowDataPacket[]>(
      "SELECT owner FROM feeds_test_owner WHERE owner = 'feeds-mysql-test'",
    );
    if (owners.length !== 1) throw new Error("Fixture ownership marker is missing");
    const rows: { name: string; type?: string; fields: object; deleted: boolean }[] = [
      ...others.map((other) => ({ ...other, deleted: false })),
      ...hidden,
      ...cases.map(({ name, fields, deleted }) => ({
        name: `article_${name}`,
        type: "post",
        fields: { ...fields, postType: "article" },
        deleted,
      })),
      // Published, but nothing the site has a page for.
      { name: "tip", type: "post", fields: { postType: "note" }, deleted: false },
      { name: "course", fields: { state: "published" }, deleted: false },
      ...cases,
      { name: "retired", fields: { state: "retired" }, deleted: false },
      { name: "published", fields: { state: "published" }, deleted: false },
      { name: "missing_state", fields: {}, deleted: false },
    ];
    await Promise.all(
      rows.map(({ name, type, fields, deleted }) =>
        db.execute(
          "INSERT INTO egghead_ContentResource (id, type, fields, createdById, createdAt, updatedAt, deletedAt) VALUES (?, ?, ?, 'synthetic_free_mode_author', NOW(), NOW(), ?)",
          [
            `${prefix}${name}`,
            type ?? (name === "course" ? "course" : "lesson"),
            JSON.stringify({
              slug: `${prefix}${name}`,
              title: `Synthetic ${name}`,
              access: "pro",
              muxPlaybackId: `synthetic_${name}`,
              ...fields,
            }),
            deleted ? new Date() : null,
          ],
        ),
      ),
    );
    const links: [string, string][] = [
      ...ids.filter((id) => id !== courseSlug).map((id): [string, string] => [courseSlug, id]),
      [`${prefix}show`, `${prefix}episode`],
      [`${prefix}hidden_show`, `${prefix}hidden_episode`],
    ];
    await Promise.all(
      links.map(([parent, id], position) =>
        db.execute(
          "INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position) VALUES (?, ?, ?)",
          [parent, id, position],
        ),
      ),
    );
  });
  afterAll(async () => {
    if (db) {
      await db.execute(
        `DELETE FROM egghead_ContentResourceResource WHERE resourceId IN (${ids.map(() => "?").join(",")})`,
        ids,
      );
      await db.execute(
        `DELETE FROM egghead_ContentResource WHERE id IN (${ids.map(() => "?").join(",")})`,
        ids,
      );
      await db.end();
    }
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  for (const { name } of cases) {
    it(`${name} is not found by page readers/routes and preserves documented member-feed visibility`, async () => {
      const slug = `${prefix}${name}`;
      expect(await getLessonBySlug(slug)).toBeNull();
      expect(await getLessonById(slug)).toBeNull();
      await expect(RootContentPage({ params: Promise.resolve({ slug }) })).rejects.toThrow(
        "NEXT_HTTP_ERROR_FALLBACK;404",
      );
      await expect(LessonLegacyRedirectPage({ params: Promise.resolve({ slug }) })).rejects.toThrow(
        "NEXT_HTTP_ERROR_FALLBACK;404",
      );
      await expect(
        CollectionEntryPage({ params: Promise.resolve({ slug: courseSlug, entry: slug }) }),
      ).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
      await expect(LessonEmbedPage({ params: Promise.resolve({ slug }) })).rejects.toThrow(
        "NEXT_HTTP_ERROR_FALLBACK;404",
      );
      const course = await getCourseBySlug(courseSlug);
      expect(course?.lessons.some((lesson) => lesson.id === slug)).toBe(false);
      expect((await readProFeedLessons([])).some((lesson) => lesson.id === slug)).toBe(false);
      expect(
        (await readFeedCourse(courseSlug, "course"))?.lessons.some((lesson) => lesson.id === slug),
      ).toBe(false);
      const response = await proFeed(new Request("https://egghead.io/lessons/pro_feed"));
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(`synthetic_${name}`);
    });
  }

  it.each(others)(
    "the old lesson address of the $name leads to its page",
    async ({ name, path }) => {
      const slug = `${prefix}${name}`;
      await expect(
        LessonLegacyRedirectPage({ params: Promise.resolve({ slug }) }),
      ).rejects.toMatchObject({ digest: `NEXT_REDIRECT;replace;${path ?? `/${slug}`};308;` });
    },
  );

  it("the old lesson address of a course leads to it, though its lessons are linked", async () => {
    await expect(
      LessonLegacyRedirectPage({ params: Promise.resolve({ slug: courseSlug }) }),
    ).rejects.toMatchObject({ digest: `NEXT_REDIRECT;replace;/${courseSlug};308;` });
  });

  it.each([
    ...cases.map(({ name }) => `article_${name}`),
    ...hidden.map(({ name }) => name),
    "tip",
    "unknown",
  ])("the old lesson address of %s is a 404", async (name) => {
    await expect(
      LessonLegacyRedirectPage({ params: Promise.resolve({ slug: `${prefix}${name}` }) }),
    ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });

  it("retired metadata stays routeable but real playback and member downloads are excluded", async () => {
    const slug = `${prefix}retired`;
    const lesson = await getLessonBySlug(slug);
    expect(lesson?.state).toBe("retired");
    if (!lesson) throw new Error("Expected routeable retired metadata");
    expect((await getLessonById(slug))?.state).toBe("retired");
    expect(renderToStaticMarkup(await LessonPlayerExperience({ lesson }))).toBe("");
    expect((await readProFeedLessons([])).some((entry) => entry.id === slug)).toBe(false);
    expect(
      (await readFeedCourse(courseSlug, "course"))?.lessons.some((entry) => entry.id === slug),
    ).toBe(false);
    const response = await proFeed(new Request("https://egghead.io/lessons/pro_feed"));
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("synthetic_retired");
  });

  it("the published control is present in the actual course, page/embed and anonymous feed", async () => {
    const slug = `${prefix}published`;
    expect((await getLessonBySlug(slug))?.id).toBe(slug);
    expect((await getCourseBySlug(courseSlug))?.lessons.some((lesson) => lesson.id === slug)).toBe(
      true,
    );
    await expect(
      CollectionEntryPage({ params: Promise.resolve({ slug: courseSlug, entry: slug }) }),
    ).resolves.toBeTruthy();
    await expect(LessonEmbedPage({ params: Promise.resolve({ slug }) })).resolves.toBeTruthy();
    const response = await proFeed(new Request("https://egghead.io/lessons/pro_feed"));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("synthetic_published/high.mp4");
  });

  it("missing legacy state keeps the existing published default, unlike a draft", async () => {
    const slug = `${prefix}missing_state`;
    expect((await getLessonBySlug(slug))?.state).toBeNull();
    await expect(LessonEmbedPage({ params: Promise.resolve({ slug }) })).resolves.toBeTruthy();
    expect((await readProFeedLessons([])).some((lesson) => lesson.id === slug)).toBe(true);
  });
});
