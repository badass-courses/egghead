import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ready: vi.fn(),
  execute: vi.fn(),
  end: vi.fn(),
  currentUser: vi.fn(),
  currentUserFromRequest: vi.fn(),
  cookies: vi.fn(),
  headers: vi.fn(),
  entitlementLookup: vi.fn(),
  evaluateAccess: vi.fn(),
  stripeAdapter: vi.fn(),
  railsTransport: vi.fn(),
}));

vi.mock("../../src/subscriptions/configuration", () => ({
  subscriptionCheckoutReady: mocks.ready,
}));
vi.mock("../../src/access/evaluate", () => ({
  readAccessEntitlementsForUser: mocks.entitlementLookup,
  evaluateContentAccessForUser: mocks.evaluateAccess,
}));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getStripeProvider: mocks.stripeAdapter,
}));

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/headers", () => ({ headers: mocks.headers, cookies: mocks.cookies }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({ execute: mocks.execute, end: mocks.end }),
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: mocks.currentUser,
  getCurrentUserFromRequest: mocks.currentUserFromRequest,
}));
vi.mock("../../src/content/lesson-html-video", () => ({
  LessonHtmlVideo: () => "lesson-video",
}));
vi.mock("../../src/content/lesson-mux-player", () => ({
  LessonMuxPlayer: ({ source }: { source: object }) => `mux-video ${JSON.stringify(source)}`,
}));
vi.mock("../../src/progress/lesson-progress-provider", () => ({ LessonProgressProvider: vi.fn() }));
vi.mock("../../src/content/course-lesson-list", () => ({
  CourseCurriculum: vi.fn(),
  courseDurationLabel: vi.fn(),
}));
vi.mock("../../src/content/lesson-progress-read", () => ({ getLessonProgressSnapshot: vi.fn() }));
vi.mock("../../src/content/lesson-progress-status", () => ({ LessonProgressStatus: vi.fn() }));
vi.mock("../../src/content/mux-player-context", () => ({ MuxPlayerProvider: vi.fn() }));
vi.mock("../../src/content/lesson-transcript", () => ({ getLessonVideoTranscript: vi.fn() }));
vi.mock("../../src/content/lesson-transcript-renderer", () => ({ LessonTranscriptBody: vi.fn() }));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: vi.fn() }));

import type { JsonFields } from "../../src/content/fields";
import { getLessonById } from "../../src/content/lesson";
import {
  LessonEmbedPageStatic,
  LessonFactsExperience,
  LessonPlayerExperience,
} from "../../src/content/lesson-page";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  // Match Next's automatic JSX runtime when Vitest uses the classic transform.
  vi.stubGlobal("React", React);
  // No live Rails client exists in this app. Watch its network transport
  // rather than inventing a client dependency purely to make a mock pass.
  vi.stubGlobal("fetch", mocks.railsTransport);
  mocks.ready.mockReturnValue(false);
  mocks.currentUser.mockResolvedValue(null);
  mocks.currentUserFromRequest.mockResolvedValue({
    contentAccess: { granted: false, reason: "denied" },
  });
  mocks.headers.mockResolvedValue(new Headers());
  // This browser has finished four lessons signed out, as many as it keeps.
  mocks.cookies.mockResolvedValue({ get: () => ({ value: '["one","two","three","four"]' }) });
});

afterEach(() => vi.unstubAllGlobals());

function expectNoCommerceOrEntitlementReads() {
  expect(mocks.entitlementLookup).not.toHaveBeenCalled();
  expect(mocks.evaluateAccess).not.toHaveBeenCalled();
  expect(mocks.stripeAdapter).not.toHaveBeenCalled();
  expect(mocks.railsTransport).not.toHaveBeenCalled();
}

async function playback(fields: JsonFields, courseLinked = false) {
  // Drop any unread source row a denied render left queued.
  mocks.execute.mockReset();
  const lessonRow = {
    id: "synthetic-lesson",
    type: fields["postType"] ? "post" : "lesson",
    fields: {
      slug: "synthetic-lesson",
      title: "Synthetic lesson",
      videoUrl: "https://example.com/video.mp4",
      ...fields,
    },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  mocks.execute
    .mockResolvedValueOnce([[lessonRow]])
    .mockResolvedValueOnce([
      courseLinked
        ? [
            {
              ...lessonRow,
              id: "synthetic-course",
              type: "course",
              fields: { slug: "synthetic-course" },
            },
          ]
        : [],
    ])
    .mockResolvedValueOnce([[]])
    // Who teaches it: nobody recorded.
    .mockResolvedValueOnce([[]]);
  const lesson = await getLessonById("synthetic-lesson");
  if (!lesson) throw new Error("Expected synthetic lesson");
  const lessonReads = mocks.execute.mock.calls.map(([sql]) => String(sql));
  // The player reads sources only after access is granted.
  mocks.execute.mockResolvedValueOnce([[{ fields: lessonRow.fields, videoFields: null }]]);
  const html = renderToStaticMarkup(await LessonPlayerExperience({ lesson }));
  return { html, lesson, lessonReads };
}

it("shows loading controls only while lesson access is pending", async () => {
  const { lesson, html } = await playback({ isProContent: true });
  const Pending = React.lazy(() => new Promise<{ default: () => null }>(() => {}));
  const pending = renderToStaticMarkup(
    await LessonEmbedPageStatic({ lesson, accessComponent: React.createElement(Pending) }),
  );

  expect(pending).toContain('data-video-state="pending"');
  expect(pending).toContain("Loading lesson video");
  expect(pending).toContain("<span skullet-bar");
  expect(pending).not.toContain("https://example.com/video.mp4");
  expect(html).not.toContain("Loading lesson video");
});

for (const fields of [
  { isProContent: true },
  { is_pro_content: true },
  { freeAccess: false },
  { postType: "lesson", access: "pro" },
]) {
  it(`gates standalone ${JSON.stringify(fields)} signed out and opens it to a paying user`, async () => {
    const denied = await playback(fields);
    expect(denied.lesson.courseLinked).toBe(false);
    expect(denied.lesson.isProContent).toBe(true);
    expect(denied.html).toContain('data-video-state="gated"');
    expect(denied.html).not.toContain("lesson-video");
    expect(mocks.cookies).not.toHaveBeenCalled();

    mocks.currentUserFromRequest.mockResolvedValue({
      contentAccess: { granted: true, reason: "subscription" },
    });
    const allowed = await playback(fields);
    expect(allowed.html).toContain("lesson-video");
    expect(allowed.html).not.toContain('data-video-state="gated"');
    expect(mocks.currentUserFromRequest).toHaveBeenCalledTimes(2);
  });
}

for (const viewer of [null, { id: "learner" }, { id: "staff", role: "admin" }]) {
  it(`free mode plays a published pro Mux lesson for ${viewer?.id ?? "anonymous"} without access lookups`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", "1");
    mocks.currentUser.mockResolvedValue(viewer);
    const { html, lesson } = await playback(
      {
        state: "published",
        isProContent: true,
        muxPlaybackId: "synthetic-public-playback",
      },
      true,
    );
    expect(html).toContain("mux-video");
    expect(html).not.toContain("Sign in");
    const facts = renderToStaticMarkup(await LessonFactsExperience({ lesson }));
    expect(facts).toContain('data-access-reason="free"');
    expect(facts).toContain("Free");
    expect(mocks.currentUserFromRequest).not.toHaveBeenCalled();
    expect(mocks.currentUser).not.toHaveBeenCalled();
    expect(mocks.cookies).not.toHaveBeenCalled();
    expectNoCommerceOrEntitlementReads();
  });

  it(`free mode does not expose a draft through the public player to ${viewer?.id ?? "anonymous"}`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", "1");
    mocks.currentUser.mockResolvedValue(viewer);
    mocks.currentUserFromRequest.mockResolvedValue({
      contentAccess: { granted: true, reason: "staff" },
    });
    const { html } = await playback({ state: "draft", isProContent: true });
    expect(html).not.toContain("lesson-video");
    expect(html).not.toContain("Sign in");
    expect(html).not.toContain("See membership plans");
    expectNoCommerceOrEntitlementReads();
  });
}

for (const value of ["1", undefined, "0", "true"]) {
  it(`flag ${value}: a free lesson plays signed out after four finished lessons`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", value);
    mocks.ready.mockReturnValue(true);
    const { html, lesson } = await playback({ state: "published", isProContent: false });
    expect(html).toBe("lesson-video");
    const facts = renderToStaticMarkup(await LessonFactsExperience({ lesson }));
    expect(facts).toContain('data-access-reason="free"');
    // Nothing about the visitor is asked.
    expect(mocks.cookies).not.toHaveBeenCalled();
    expect(mocks.headers).not.toHaveBeenCalled();
    expect(mocks.currentUser).not.toHaveBeenCalled();
    expect(mocks.currentUserFromRequest).not.toHaveBeenCalled();
    expectNoCommerceOrEntitlementReads();
  });
}

it.each([
  ["no transcript", {}, false],
  ["a transcript", { transcript: "Hello" }, true],
  ["subtitles", { srt: "1" }, true],
])("the facts name the transcript only when there is one: %s", async (_name, fields, named) => {
  const { lesson } = await playback({ state: "published", isProContent: false, ...fields });
  const facts = renderToStaticMarkup(await LessonFactsExperience({ lesson }));
  expect(facts.includes("Transcript")).toBe(named);
  expect(facts.includes("Available")).toBe(named);
  expect(facts).toContain("Access");
  expect(facts).not.toContain("Needs source");
});

it("a lesson lookup is empty only when there is no such lesson, never when the database fails", async () => {
  mocks.execute.mockReset().mockResolvedValue([[]]);
  expect(await getLessonById("synthetic-lesson")).toBeNull();
  mocks.execute.mockRejectedValue(new Error("no connection"));
  await expect(getLessonById("synthetic-lesson")).rejects.toThrow("no connection");
});

for (const videoUrl of [
  "https://old-host.example/lesson/hls/lesson.m3u8",
  "https://old-host.example/lesson/hls/LESSON.M3U8?v=2",
]) {
  it(`gives a stream to the Mux player, which Firefox needs: ${videoUrl}`, async () => {
    const { html } = await playback({ isProContent: false, videoUrl });
    expect(html).toContain("mux-video");
    expect(html).toContain(`{&quot;src&quot;:&quot;${videoUrl}&quot;}`);
  });
}

for (const videoUrl of [
  "https://old-host.example/lesson.mp4",
  "https://old-host.example/lesson.m3u8.mp4",
]) {
  it(`keeps a plain file in a plain video: ${videoUrl}`, async () => {
    expect((await playback({ isProContent: false, videoUrl })).html).toBe("lesson-video");
  });
}

it("prefers a Mux playback id over an old stream", async () => {
  const { html } = await playback({
    isProContent: false,
    muxPlaybackId: "synthetic-playback",
    videoUrl: "https://old-host.example/lesson.m3u8",
  });
  expect(html).toContain("mux-video {&quot;playbackId&quot;:&quot;synthetic-playback&quot;}");
  expect(html).not.toContain("old-host.example");
});

it("keeps an author-free standalone CB lesson post on the free path", async () => {
  const { html } = await playback({ postType: "lesson", access: "free" });
  expect(html).toContain("lesson-video");
  expect(mocks.currentUserFromRequest).not.toHaveBeenCalled();
});

it("preserves author-free CB course posts without consulting duplicate Rails rows", async () => {
  const { html, lesson, lessonReads } = await playback(
    { postType: "lesson", access: "free" },
    true,
  );
  expect(lesson.courseLinked).toBe(true);
  expect(lesson.freeForever).toBe(true);
  expect(html).toContain("lesson-video");
  expect(mocks.currentUserFromRequest).not.toHaveBeenCalled();
  // The lesson, its course, its video and who teaches it.
  expect(lessonReads).toHaveLength(4);
  expect(lessonReads.filter((sql) => sql.includes("freeRows"))).toEqual([]);
});

it("keeps a free-forever course lesson on the free path even with older pro intent", async () => {
  const { html, lesson } = await playback({ isProContent: false, freeAccess: false }, true);
  expect(lesson.courseLinked).toBe(true);
  expect(lesson.freeForever).toBe(true);
  expect(html).toContain("lesson-video");
  expect(mocks.currentUserFromRequest).not.toHaveBeenCalled();
});

it("offers Pro on the gated lesson only while sales are open, then plays after access is granted", async () => {
  const fields = { isProContent: true };
  const closed = await playback(fields, true);
  // The address that pricing accepts too, so the way to the plans keeps the lesson.
  expect(closed.html).toContain('href="/login?callbackUrl=%2Flessons%2Fsynthetic-lesson"');
  expect(closed.html).not.toContain("/pricing");
  mocks.ready.mockReturnValue(true);
  const gated = await playback(fields, true);
  expect(gated.html).toContain('data-access-cta="pro-upgrade"');
  expect(gated.html).toContain(
    'href="/pricing?checkout=individual&amp;returnTo=%2Flessons%2Fsynthetic-lesson"',
  );
  expect(gated.html).not.toContain("lesson-video");
  mocks.currentUserFromRequest.mockResolvedValue({ contentAccess: { granted: true } });
  expect((await playback(fields, true)).html).toContain("lesson-video");
});
