// sec-20261121-009: Mux playback is unsigned, so a playback id in any render
// path lets a denied viewer stream a pro lesson. These tests render the real
// lesson routes against a fake database and assert that a denied viewer's
// output names no Mux id or URL, while allowed and free viewers keep the player.
//
// "Output" is every server-rendered host element plus every prop handed to a
// client component (what Next serializes into the RSC flight payload). Suspense
// renders both its fallback (the static shell) and its children (the streamed
// island), because a visitor receives both.
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const h = vi.hoisted(() => {
  const CLIENT = Symbol.for("egghead.test.client-component");
  type Marker = ((props: Record<string, unknown>) => null) & { [CLIENT]?: string };
  function client(name: string): Marker {
    // The tree walker below intercepts markers; rendering one is a test bug.
    const component: Marker = () => {
      throw new Error(`client component ${name} rendered on the server`);
    };
    component[CLIENT] = name;
    return component;
  }
  const course: { value: unknown } = { value: null };
  return {
    CLIENT,
    client,
    course,
    execute: vi.fn(),
    currentUser: vi.fn(),
    currentUserFromRequest: vi.fn(),
    ready: vi.fn(),
    cookies: vi.fn(),
    headers: vi.fn(),
  };
});

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/headers", () => ({ headers: h.headers, cookies: h.cookies }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("not-found");
  },
  permanentRedirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("next/link", () => ({ default: h.client("Link") }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    execute: h.execute,
    query: async () => [[]],
    end: async () => undefined,
  }),
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: h.currentUser,
  getCurrentUserFromRequest: h.currentUserFromRequest,
}));
vi.mock("../../src/subscriptions/configuration", () => ({ subscriptionCheckoutReady: h.ready }));
vi.mock("../../src/content/lesson-progress-read", () => ({
  getLessonProgressSnapshot: async () => ({}),
}));
vi.mock("../../src/content/lesson-transcript", () => ({
  getLessonVideoTranscript: async () => null,
}));
// Client components ("use client" modules) become markers whose props land in the output.
vi.mock("skullet/react", () => ({ SkeletonBox: h.client("SkeletonBox") }));
vi.mock("../../src/content/lesson-mux-player", () => ({
  LessonMuxPlayer: h.client("LessonMuxPlayer"),
}));
vi.mock("../../src/content/lesson-html-video", () => ({
  LessonHtmlVideo: h.client("LessonHtmlVideo"),
}));
vi.mock("../../src/content/lesson-progress-status", () => ({
  LessonProgressStatus: h.client("LessonProgressStatus"),
  LessonProgressControl: h.client("LessonProgressControl"),
  LessonProgressFeedback: h.client("LessonProgressFeedback"),
}));
vi.mock("../../src/progress/lesson-progress-provider", () => ({
  CoursePlaybackProvider: h.client("CoursePlaybackProvider"),
  LessonProgressProvider: h.client("LessonProgressProvider"),
}));
vi.mock("../../src/content/mux-player-context", () => ({
  MuxPlayerProvider: h.client("MuxPlayerProvider"),
}));
vi.mock("../../src/content/lesson-transcript-renderer", () => ({
  LessonTranscriptBody: h.client("LessonTranscriptBody"),
}));
vi.mock("../../src/content/course-progress-curriculum", () => ({
  CourseLessonProgressNavigation: h.client("CourseLessonProgressNavigation"),
  CoursePageProgressCurriculum: h.client("CoursePageProgressCurriculum"),
}));
vi.mock("../../src/content/course-lesson-list", () => ({
  CourseCurriculum: h.client("CourseCurriculum"),
  courseDurationLabel: () => null,
}));
vi.mock("../../src/content/markdown-content", () => ({
  MarkdownContent: h.client("MarkdownContent"),
}));
// Other route branches: no course, podcast or public resource by these slugs.
vi.mock("../../src/content/course", () => ({
  getCourseBySlug: async () => h.course.value,
  getCourseLesson: (course: { lessons: Array<{ slug: string }> }, slug: string) =>
    course.lessons.find((lesson) => lesson.slug === slug) ?? null,
  getCourseStaticParams: async () => [],
  getCourseLessonStaticParams: async () => [],
}));
vi.mock("../../src/content/course-page", () => ({ CoursePageStatic: h.client("CoursePage") }));
vi.mock("../../src/content/podcast", () => ({
  getPodcastShowBySlug: async () => null,
  getPodcastShowStaticParams: async () => [],
  getPodcastEpisode: () => null,
  getPodcastEpisodeStaticParams: async () => [],
}));
vi.mock("../../src/content/podcast-page", () => ({
  PodcastShowPageStatic: h.client("PodcastShow"),
  PodcastEpisodePageStatic: h.client("PodcastEpisode"),
}));
vi.mock("../../src/content/public-resource", () => ({
  getPublicContentBySlug: async () => null,
  getPublicContentStaticParams: async () => [],
}));
vi.mock("../../src/content/public-route", () => ({ renderPublicContentRoute: () => null }));

import type { CourseForPage } from "../../src/content/course";
import CollectionEntryPage, {
  generateMetadata as collectionEntryMetadata,
} from "../../src/app/[slug]/[entry]/page";
import RootContentPage, { generateMetadata as rootMetadata } from "../../src/app/[slug]/page";
import LessonEmbedPage, {
  generateMetadata as embedMetadata,
} from "../../src/app/lessons/[slug]/embed/page";

const PLAYBACK_ID = "SyntheticPlaybackId00leak";
const LESSON_SLUG = "synthetic-pro-lesson";
const COURSE_SLUG = "synthetic-course";
const MUX_MARKERS = ["image.mux.com", "stream.mux.com", "mux.com/", PLAYBACK_ID];
// A lesson that still plays from the host before Mux. Its address isn't signed either.
const OLD_STREAM = "https://old-host.example/synthetic-stream/hls/synthetic-stream.m3u8";
const oldVideoFields: Fields = { hlsUrl: OLD_STREAM };

type Fields = Record<string, unknown>;

function lessonFields(
  access: Fields,
  thumbnailUrl = `https://image.mux.com/${PLAYBACK_ID}/thumbnail.png`,
): Fields {
  return {
    slug: LESSON_SLUG,
    title: "Synthetic lesson",
    description: "A synthetic lesson",
    state: "published",
    // A stored poster can itself be a Mux URL; it must not become the public poster.
    thumbnailUrl,
    ...access,
  };
}

const muxVideoFields: Fields = {
  muxPlaybackId: PLAYBACK_ID,
  hlsUrl: `https://stream.mux.com/${PLAYBACK_ID}.m3u8`,
};

/** Who is recorded as having taught the lesson. */
let teachers: { contentId: string; userId: string; name: string; image: string | null }[] = [];

/* Answers each lesson query by shape, so old and new readers both work. */
function serveDatabase(fields: Fields, parentCourse: boolean, videoFields = muxVideoFields) {
  const lesson = {
    id: "synthetic-lesson-id",
    type: "lesson",
    fields,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  h.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("AS videoFields")) return [[{ fields, videoFields }]];
    if (sql.includes("FROM egghead_ContentContribution")) return [teachers];
    if (sql.includes("AS freeRows")) return [[{ freeRows: 0, proRows: 0 }]];
    if (sql.includes("directLink.resourceOfId")) {
      return [
        parentCourse
          ? [
              {
                id: "synthetic-course-id",
                type: "course",
                fields: { slug: COURSE_SLUG, title: "Synthetic course" },
                createdAt: new Date(0),
                position: 0,
              },
            ]
          : [],
      ];
    }
    if (sql.includes("'videoResource'")) {
      return [
        [
          {
            id: "synthetic-video-id",
            type: "videoResource",
            fields: videoFields,
            createdAt: new Date(0),
            position: 0,
          },
        ],
      ];
    }
    if (sql.includes("FROM egghead_ContentResource lesson")) return [[lesson]];
    throw new Error(`unexpected query: ${sql.slice(0, 120)}`);
  });
}

function syntheticCourse(freeForever: boolean): CourseForPage {
  const courseLesson = {
    id: "synthetic-lesson-id",
    title: "Synthetic lesson",
    slug: LESSON_SLUG,
    description: "A synthetic lesson",
    duration: 60,
    position: 0,
    freeForever,
    isProContent: !freeForever,
    sectionId: null,
    canonicalPath: `/${COURSE_SLUG}/${LESSON_SLUG}`,
  };
  return {
    id: "synthetic-course-id",
    title: "Synthetic course",
    slug: COURSE_SLUG,
    description: "A synthetic course",
    body: null,
    state: "published",
    visibilityState: null,
    unlisted: false,
    access: "pro",
    instructors: [],
    legacyRailsPlaylistId: null,
    lessonCount: 1,
    canonicalPath: `/${COURSE_SLUG}`,
    legacyPath: `/courses/${COURSE_SLUG}`,
    lessons: [courseLesson],
    sections: [],
  };
}

function clientName(type: unknown): string | null {
  if (typeof type !== "function") return null;
  const name: unknown = Reflect.get(type, h.CLIENT);
  return typeof name === "string" ? name : null;
}

/* Serializes a client component's data props the way flight would expose them. */
function flightProps(props: Record<string, unknown>) {
  const data: Record<string, unknown> = {};
  const slots: unknown[] = [];
  for (const [key, value] of Object.entries(props)) {
    if (key === "children" || React.isValidElement(value)) {
      slots.push(value);
    } else if (typeof value !== "function") {
      data[key] = value;
    }
  }
  return { data: JSON.stringify(data), slots };
}

/* A tiny server renderer: runs server components (async included) and keeps
   client components as markers carrying their serialized props. */
async function resolveTree(node: unknown): Promise<React.ReactNode> {
  const value = await node;
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (Array.isArray(value)) {
    return React.createElement(
      React.Fragment,
      null,
      ...(await Promise.all(value.map(resolveTree))),
    );
  }
  if (!React.isValidElement(value)) return null;

  const { type } = value;
  const props = propsRecord(value.props);

  if (type === React.Fragment) return resolveTree(props["children"]);
  if (type === React.Suspense) {
    return React.createElement(
      React.Fragment,
      null,
      await resolveTree(props["fallback"]),
      await resolveTree(props["children"]),
    );
  }
  if (typeof type === "string") {
    return React.cloneElement(value, undefined, await resolveTree(props["children"]));
  }

  const name = clientName(type);
  if (name) {
    const { data, slots } = flightProps(props);
    return React.createElement(
      "client-component",
      { "data-name": name, "data-props": data },
      ...(await Promise.all(slots.map(resolveTree))),
    );
  }
  if (typeof type === "function") {
    const rendered: unknown = Reflect.apply(type, undefined, [props]);
    return resolveTree(rendered);
  }
  return null;
}

function propsRecord(props: unknown): Record<string, unknown> {
  return props && typeof props === "object" ? Object.fromEntries(Object.entries(props)) : {};
}

async function renderOutput(page: Promise<React.ReactNode>) {
  return renderToStaticMarkup(React.createElement(React.Fragment, null, await resolveTree(page)));
}

function expectNoMux(output: string) {
  for (const marker of MUX_MARKERS) expect(output).not.toContain(marker);
}

type Viewer = "signed-out" | "signed-in-without-access" | "member";

function asViewer(viewer: Viewer) {
  h.currentUser.mockResolvedValue(viewer === "signed-out" ? null : { id: "synthetic-user" });
  h.currentUserFromRequest.mockResolvedValue({
    user: viewer === "signed-out" ? null : { id: "synthetic-user" },
    contentAccess:
      viewer === "member"
        ? { granted: true, reason: "subscription" }
        : { granted: false, reason: viewer === "signed-out" ? "anonymous" : "denied" },
  });
}

const slugParams = (slug: string) => Promise.resolve({ slug });
const entryParams = (slug: string, entry: string) => Promise.resolve({ slug, entry });

async function renderStandalone() {
  const [page, metadata] = await Promise.all([
    renderOutput(RootContentPage({ params: slugParams(LESSON_SLUG) })),
    rootMetadata({ params: slugParams(LESSON_SLUG) }),
  ]);
  return { page, metadata: JSON.stringify(metadata) };
}

async function renderCourseLesson() {
  const [page, metadata] = await Promise.all([
    renderOutput(CollectionEntryPage({ params: entryParams(COURSE_SLUG, LESSON_SLUG) })),
    collectionEntryMetadata({ params: entryParams(COURSE_SLUG, LESSON_SLUG) }),
  ]);
  return { page, metadata: JSON.stringify(metadata) };
}

async function renderEmbed() {
  const [page, metadata] = await Promise.all([
    renderOutput(LessonEmbedPage({ params: slugParams(LESSON_SLUG) })),
    embedMetadata({ params: slugParams(LESSON_SLUG) }),
  ]);
  return { page, metadata: JSON.stringify(metadata) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubGlobal("React", React);
  h.ready.mockReturnValue(false);
  h.headers.mockResolvedValue(new Headers());
  h.course.value = null;
  teachers = [];
});

/** The names a page shows as its teachers, in order. */
const teachersOn = (page: string) =>
  page
    .split('<span class="sr-only">Instructor: </span>')
    .slice(1)
    .map((person) => /<span class="truncate">([^<]+)</.exec(person)?.[1]);

describe("a lesson page names who teaches it", () => {
  const ada = { contentId: "synthetic-lesson-id", userId: "ada", name: "Ada Teacher", image: null };
  const zoe = { ...ada, userId: "zoe", name: "Zoe Teacher" };

  it.each([
    ["nobody when nobody is recorded", "signed-out", true, []],
    ["one person", "signed-out", true, [ada]],
    ["one person", "signed-out", false, [ada]],
    ["one person", "signed-in-without-access", true, [ada]],
    ["one person", "member", true, [ada]],
    ["everybody, in the order they were read", "member", false, [ada, zoe]],
  ] as const)("%s: %s, paid %s", async (_, viewer, isProContent, recorded) => {
    asViewer(viewer);
    teachers = [...recorded];
    const shown = recorded.map(({ name }) => name);
    serveDatabase(lessonFields({ isProContent }), false);
    const { page } = await renderStandalone();
    expect(teachersOn(page)).toEqual(shown);
    // One column as wide as the page: a long word in the title breaks instead of widening it.
    expect(page).toMatch(/<div class="grid grid-cols-1 gap-3"><header/);
    // Right under the title and the text, before the player.
    const underText = page.split("A synthetic lesson</p>")[1]?.split("data-video-state")[0] ?? "";
    expect(teachersOn(underText)).toEqual(shown);

    h.course.value = syntheticCourse(!isProContent);
    serveDatabase(lessonFields({ isProContent }), true);
    const course = await renderCourseLesson();
    // Twice in what is sent: while the progress loads, and in what takes its place.
    expect(teachersOn(course.page)).toEqual([...shown, ...shown]);
    expect(course.page.match(/<div class="order-2 grid grid-cols-1 gap-3 /g)).toHaveLength(2);
  });

  it("nobody when only its course has a teacher", async () => {
    asViewer("signed-out");
    h.course.value = {
      ...syntheticCourse(false),
      instructors: [{ name: "Cy Course", image: null }],
    };
    serveDatabase(lessonFields({ isProContent: true }), true);
    const { page } = await renderCourseLesson();
    expect(page).toContain("Synthetic lesson");
    expect(teachersOn(page)).toEqual([]);
  });

  const gravatar = "https://www.gravatar.com/avatar/made-from-an-address";
  // How a picture that may be shown looks is in course-instructors.test.tsx.
  it.each([
    ["made from the email address", gravatar],
    [
      "the same inside another address",
      `https://res.cloudinary.com/x/image/fetch/${encodeURIComponent(gravatar)}`,
    ],
    ["from elsewhere", "https://elsewhere.example.invalid/ada.png"],
  ])("a picture's address stays out of the page and the embed: %s", async (_, image) => {
    teachers = [{ ...ada, image }];
    const told = /gravatar|elsewhere/i;
    // Paid, for a member: what the player gets of the lesson is in here as well.
    asViewer("member");
    serveDatabase(lessonFields({ isProContent: true }), false);
    const { page } = await renderStandalone();
    expect(teachersOn(page)).toEqual(["Ada Teacher"]);
    expect(page).not.toMatch(told);
    const paid = await renderEmbed();
    asViewer("signed-out");
    serveDatabase(lessonFields({ isProContent: false }), false);
    const free = await renderEmbed();
    expect(paid.page).toContain("LessonMuxPlayer");
    expect(free.page).toContain("LessonMuxPlayer");
    expect(paid.page + free.page).not.toMatch(/Ada|githubusercontent|gravatar|elsewhere/i);
  });
});

describe("a pro lesson refuses a denied viewer without naming its Mux stream", () => {
  for (const viewer of ["signed-out", "signed-in-without-access"] as const) {
    it(`standalone page, ${viewer}`, async () => {
      asViewer(viewer);
      serveDatabase(lessonFields({ isProContent: true }), false);
      const { page, metadata } = await renderStandalone();
      expect(page).toContain('data-video-state="gated"');
      expect(page).not.toContain("LessonMuxPlayer");
      expectNoMux(page);
      expectNoMux(metadata);
    });

    it(`course lesson page, ${viewer}`, async () => {
      asViewer(viewer);
      h.course.value = syntheticCourse(false);
      serveDatabase(lessonFields({ isProContent: true }), true);
      const { page, metadata } = await renderCourseLesson();
      expect(page).toContain('data-video-state="gated"');
      expect(page).not.toContain("LessonMuxPlayer");
      expectNoMux(page);
      expectNoMux(metadata);
    });

    it(`embed page, ${viewer}`, async () => {
      asViewer(viewer);
      serveDatabase(lessonFields({ isProContent: true }), false);
      const { page, metadata } = await renderEmbed();
      expect(page).toContain('data-video-state="gated"');
      expectNoMux(page);
      expectNoMux(metadata);
    });
  }
});

/** Every way on that a page's locked player offers, in order. */
function waysOn(page: string) {
  return [...page.matchAll(/data-props="([^"]*data-access-cta[^"]*)"[^>]*>([^<]*)</g)].map(
    ([, props = "", label]) => {
      const link: unknown = JSON.parse(props.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
      const { href } = z.object({ href: z.string() }).parse(link);
      return [label, href];
    },
  );
}

describe("a paid lesson tells someone without access how to go on", () => {
  const lesson = encodeURIComponent(`/lessons/${LESSON_SLUG}`);
  const pricing = `/pricing?checkout=individual&returnTo=${lesson}`;
  const plans = ["See membership plans", pricing];
  const signIn = ["Sign in", `/login?callbackUrl=${lesson}`];
  const getPro = ["Get Pro", pricing];
  const browse = ["Browse courses", "/courses"];
  const apex = "https://egghead.io";
  const other = "https://egghead-web.example";
  it.each([
    ["signed out, plans on sale", apex, "signed-out", true, [plans, signIn]],
    ["signed out, nothing on sale", apex, "signed-out", false, [signIn]],
    ["signed in, plans on sale", apex, "signed-in-without-access", true, [getPro]],
    ["signed in, nothing on sale", apex, "signed-in-without-access", false, [browse]],
    ["another host, signed out", other, "signed-out", true, [getPro]],
    ["another host, signed out, nothing on sale", other, "signed-out", false, [signIn]],
    ["another host, signed in", other, "signed-in-without-access", true, [getPro]],
    [
      "another host, signed in, nothing on sale",
      other,
      "signed-in-without-access",
      false,
      [browse],
    ],
  ] as const)(
    "%s: lesson page, course lesson and embed",
    async (_name, host, viewer, onSale, ways) => {
      vi.stubEnv("EGGHEAD_RUNTIME", "production");
      vi.stubEnv("NEXT_PUBLIC_APP_URL", host);
      h.ready.mockReturnValue(onSale);
      asViewer(viewer);
      serveDatabase(lessonFields({ isProContent: true }), false);
      const outputs = [await renderStandalone(), await renderEmbed()];
      h.course.value = syntheticCourse(false);
      serveDatabase(lessonFields({ isProContent: true }), true);
      outputs.push(await renderCourseLesson());

      for (const { page } of outputs) {
        expect(page).toContain("This lesson is available with an active egghead membership.");
        expect(waysOn(page)).toEqual(ways);
        expect(page).not.toContain("LessonMuxPlayer");
        expectNoMux(page);
      }
    },
  );
});

describe("an old stream reaches the Mux player only for a viewer with access", () => {
  const oldLesson = (access: Fields) => lessonFields(access, "https://old-host.example/poster.png");

  for (const viewer of ["signed-out", "signed-in-without-access", "member"] as const) {
    it(`standalone, course lesson and embed pages, ${viewer}`, async () => {
      asViewer(viewer);
      const outputs = [];
      serveDatabase(oldLesson({ isProContent: true }), false, oldVideoFields);
      outputs.push(await renderStandalone(), await renderEmbed());
      h.course.value = syntheticCourse(false);
      serveDatabase(oldLesson({ isProContent: true }), true, oldVideoFields);
      outputs.push(await renderCourseLesson());

      for (const { page, metadata } of outputs) {
        expect(metadata).not.toContain("synthetic-stream");
        if (viewer === "member") {
          expect(page).toContain('data-name="LessonMuxPlayer"');
          expect(page).toContain(OLD_STREAM);
        } else {
          expect(page).toContain('data-video-state="gated"');
          expect(page).not.toContain("LessonMuxPlayer");
          expect(page).not.toContain("synthetic-stream");
        }
        expect(page).not.toContain("LessonHtmlVideo");
      }
    });
  }

  it("a free one plays signed out, whatever the browser holds", async () => {
    asViewer("signed-out");
    serveDatabase(oldLesson({ isProContent: false }), false, oldVideoFields);
    expect((await renderStandalone()).page).toContain(OLD_STREAM);
    expect((await renderEmbed()).page).toContain(OLD_STREAM);
    expect(h.cookies).not.toHaveBeenCalled();
    expect(h.headers).not.toHaveBeenCalled();
  });
});

describe("a stored Mux poster in any spelling stays out of a denied render", () => {
  for (const thumbnailUrl of [
    `//image.mux.com:443/${PLAYBACK_ID}/thumbnail.png`,
    `https://image.mux.com./${PLAYBACK_ID}/thumbnail.png`,
    `image.mux.com/${PLAYBACK_ID}/thumbnail.png`,
  ]) {
    it(`standalone and course lesson pages, signed-out, poster ${thumbnailUrl}`, async () => {
      asViewer("signed-out");
      serveDatabase(lessonFields({ isProContent: true }, thumbnailUrl), false);
      const standalone = await renderStandalone();
      expect(standalone.page).toContain('data-video-state="gated"');
      expect(standalone.page).not.toContain(PLAYBACK_ID);

      h.course.value = syntheticCourse(false);
      serveDatabase(lessonFields({ isProContent: true }, thumbnailUrl), true);
      const course = await renderCourseLesson();
      expect(course.page).toContain('data-video-state="gated"');
      expect(course.page).not.toContain(PLAYBACK_ID);
    });
  }

  it("keeps an ordinary stored poster for the denied placeholder", async () => {
    asViewer("signed-out");
    const poster = "https://res.cloudinary.com/demo/image/upload/v1/lesson.png";
    serveDatabase(lessonFields({ isProContent: true }, poster), false);
    const { page } = await renderStandalone();
    expect(page).toContain(poster);
    expectNoMux(page);
  });
});

describe("an allowed viewer still gets the player", () => {
  it("member on a pro standalone lesson", async () => {
    asViewer("member");
    serveDatabase(lessonFields({ isProContent: true }), false);
    const { page } = await renderStandalone();
    expect(page).toContain('data-name="LessonMuxPlayer"');
    expect(page).toContain(PLAYBACK_ID);
    expect(page).toContain("image.mux.com");
  });

  it("member on a pro course lesson", async () => {
    asViewer("member");
    h.course.value = syntheticCourse(false);
    serveDatabase(lessonFields({ isProContent: true }), true);
    const { page } = await renderCourseLesson();
    expect(page).toContain('data-name="LessonMuxPlayer"');
    expect(page).toContain(PLAYBACK_ID);
  });
});

describe("a free lesson keeps its poster and player for everyone", () => {
  for (const viewer of ["signed-out", "signed-in-without-access"] as const) {
    it(`standalone free lesson, ${viewer}`, async () => {
      asViewer(viewer);
      serveDatabase(lessonFields({ isProContent: false }), false);
      const { page } = await renderStandalone();
      expect(page).toContain('data-name="LessonMuxPlayer"');
      expect(page).toContain(`https://image.mux.com/${PLAYBACK_ID}/thumbnail.webp`);
      expect(h.currentUserFromRequest).not.toHaveBeenCalled();
    });

    it(`free-forever course lesson, ${viewer}`, async () => {
      asViewer(viewer);
      h.course.value = syntheticCourse(true);
      serveDatabase(lessonFields({ isProContent: false }), true);
      const { page } = await renderCourseLesson();
      expect(page).toContain('data-name="LessonMuxPlayer"');
      expect(page).toContain(`https://image.mux.com/${PLAYBACK_ID}/thumbnail.webp`);
    });
  }

  for (const count of [4, 5_000]) {
    it(`signed out with ${count} finished lessons: lesson page, course lesson and embed`, async () => {
      asViewer("signed-out");
      const value = JSON.stringify(Array.from({ length: count }, (_, index) => `lesson-${index}`));
      h.cookies.mockResolvedValue({ get: () => ({ value }) });
      const pages = async (isProContent: boolean) => {
        h.course.value = null;
        serveDatabase(lessonFields({ isProContent }), false);
        const alone = [await renderStandalone(), await renderEmbed()];
        h.course.value = syntheticCourse(!isProContent);
        serveDatabase(lessonFields({ isProContent }), true);
        return [...alone, await renderCourseLesson()].map(({ page }) => page);
      };
      for (const page of await pages(false)) {
        expect(page).toContain('data-name="LessonMuxPlayer"');
        expect(page).toContain(PLAYBACK_ID);
        expect(page).not.toContain("Sign in to continue");
      }
      // Nothing about the visitor is read, so the page can be cached for everyone.
      expect(h.cookies).not.toHaveBeenCalled();
      expect(h.headers).not.toHaveBeenCalled();
      expect(h.currentUser).not.toHaveBeenCalled();
      expect(h.currentUserFromRequest).not.toHaveBeenCalled();

      for (const page of await pages(true)) {
        expect(page).toContain('data-video-state="gated"');
        expect(page).not.toContain("LessonMuxPlayer");
        expectNoMux(page);
      }
    });
  }

  it("embed, signed out", async () => {
    asViewer("signed-out");
    serveDatabase(lessonFields({ isProContent: false }), false);
    const { page } = await renderEmbed();
    expect(page).toContain('data-name="LessonMuxPlayer"');
    expect(page).not.toContain("Access required");
  });
});

it.each([true, false])(
  "uses only visible lesson text for previews, paid %s",
  async (isProContent) => {
    asViewer("signed-out");
    serveDatabase(
      lessonFields({
        isProContent,
        description: "",
        body: "Learn **use_state** with `__init__`.",
        transcript: "TranscriptOnly",
        duration: 93,
      }),
      false,
    );
    const standalone = await renderStandalone();
    h.course.value = syntheticCourse(!isProContent);
    serveDatabase(
      lessonFields({
        isProContent,
        description: "",
        body: "Learn **use_state** with `__init__`.",
        transcript: "TranscriptOnly",
        duration: 93,
      }),
      true,
    );
    const nested = await renderCourseLesson();
    for (const output of [standalone, nested]) {
      const script =
        output.page.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1] ?? "";
      expect(output.page.replace(script, "")).toContain("Learn **use_state**");
      expect(output.metadata).toContain("Learn use_state with __init__.");
      expectNoMux(script + output.metadata);
      expect(script + output.metadata).not.toMatch(
        /TranscriptOnly|contentUrl|embedUrl|VideoObject|\.m3u8/,
      );
      expect(JSON.parse(script)).toMatchObject({
        "@context": "https://schema.org",
        "@graph": expect.arrayContaining([
          expect.objectContaining({
            "@type": "LearningResource",
            isAccessibleForFree: !isProContent,
            timeRequired: "PT93S",
            description: "Learn use_state with __init__.",
            ...(output === nested
              ? { isPartOf: expect.objectContaining({ "@type": "Course" }) }
              : {}),
          }),
        ]),
      });
    }
    const embed = await renderEmbed();
    expect(embed.page + embed.metadata).not.toMatch(/ld\+json|openGraph|twitter/);
  },
);
