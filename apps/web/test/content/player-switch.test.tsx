// Next can swap one video for another inside the same page, and it hides a page you
// leave instead of removing it. The video you were watching has to stop either way.
//
// React runs for real here. Only the player element is made up, and nothing renders
// a DOM node, so a bare container is enough and no DOM library is needed.
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

type PlayerElement = { source: unknown; pause: ReturnType<typeof vi.fn> };
const h = vi.hoisted(() => ({ elements: Array<PlayerElement>(), playback: vi.fn() }));

vi.mock("@mux/mux-player-react", async () => {
  const { useImperativeHandle, useState } = await import("react");
  return {
    default: function Player(props: {
      playbackId?: string;
      ref: React.Ref<PlayerElement>;
      src?: string;
    }) {
      // One element for as long as React keeps this instance, like the real one.
      const [element] = useState<PlayerElement>(() => {
        const created = { source: props.src ?? props.playbackId, pause: vi.fn() };
        h.elements.push(created);
        return created;
      });
      useImperativeHandle(props.ref, () => element, [element]);
      return null;
    },
  };
});
vi.mock("../../src/progress/lesson-progress-provider", () => ({
  LessonProgressProvider: () => null,
  useLessonProgress: () => ({ completeLesson: vi.fn() }),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "synthetic-user" }),
  getCurrentUserFromRequest: vi.fn(),
}));
vi.mock("../../src/progress/anonymous-lesson-progress", () => ({
  ANONYMOUS_LESSON_LIMIT: 3,
  anonymousLessonAccess: vi.fn(),
}));
vi.mock("../../src/content/lesson-progress-read", () => ({ getLessonProgressSnapshot: vi.fn() }));
vi.mock("../../src/content/lesson-progress-status", () => ({ LessonProgressStatus: () => null }));
vi.mock("../../src/content/lesson-playback", () => ({ getLessonPlayback: h.playback }));
vi.mock("../../src/content/lesson-transcript", () => ({ getLessonVideoTranscript: vi.fn() }));
vi.mock("../../src/content/course-lesson-list", () => ({
  CourseCurriculum: () => null,
  courseDurationLabel: () => null,
}));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: () => null }));
vi.mock("@egghead/ui/container", () => ({
  Container: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@egghead/ui/structure", () => ({ SectionHeader: () => null, Stack: () => null }));

import type { LessonForPage } from "../../src/content/lesson";
import { LessonPlayerExperience } from "../../src/content/lesson-page";
import { PublicContentPage } from "../../src/content/public-resource-page";

function syntheticLesson(id: string): LessonForPage {
  return {
    id,
    title: id,
    slug: id,
    description: "",
    body: null,
    duration: null,
    freeForever: true,
    isProContent: false,
    courseLinked: false,
    parentCourseId: null,
    parentCourseSlug: null,
    parentCourseTitle: null,
    parentCourseLegacyRailsPlaylistId: null,
    canonicalPath: `/${id}`,
    legacyPath: `/lessons/${id}`,
    hasTranscript: false,
    hasSrt: false,
    state: "published",
    visibilityState: null,
    hasVideo: true,
    videoPosterUrl: null,
    videoResourceId: null,
  };
}

function lessonPage(source: { muxPlaybackId: string } | { hlsUrl: string }) {
  h.playback.mockResolvedValue({
    muxPlaybackId: null,
    hlsUrl: null,
    dashUrl: null,
    posterUrl: null,
    ...source,
  });
  return LessonPlayerExperience({ lesson: syntheticLesson(JSON.stringify(source)) });
}

function talkPage(videoHlsUrl: string) {
  return PublicContentPage({
    eyebrow: "Talk",
    resource: {
      id: videoHlsUrl,
      family: "talk",
      title: "Synthetic talk",
      slug: "synthetic-talk",
      description: "",
      body: null,
      canonicalPath: "/synthetic-talk",
      imageUrl: null,
      mediaUrl: null,
      videoHlsUrl,
      videoDashUrl: null,
      thumbnailUrl: null,
      contentResourceKind: null,
      podcastShowSlug: null,
      sourcePath: "/synthetic-talk",
      sourceDisposition: "synthetic",
    },
  });
}

const listen = () => undefined;

/* All React asks of a container that never gets a child. */
const bareContainer = () => ({
  nodeType: 1,
  nodeName: "DIV",
  tagName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: { nodeType: 9, addEventListener: listen, activeElement: null },
  addEventListener: listen,
});

function isElement(value: object): value is Element {
  return "nodeType" in value && value.nodeType === 1;
}

function bareRoot(): Root {
  const container = bareContainer();
  if (!isElement(container)) throw new Error("Expected an element");
  return createRoot(container);
}

const show = (root: Root, page: React.ReactNode, mode: "visible" | "hidden" = "visible") =>
  React.act(async () => root.render(<React.Activity mode={mode}>{page}</React.Activity>));

beforeEach(() => {
  h.elements.length = 0;
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: vi.fn() });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const A = "https://old-host.example/a.m3u8";
const B = "https://old-host.example/b.m3u8";
const kinds = {
  "old lessons": [() => lessonPage({ hlsUrl: A }), () => lessonPage({ hlsUrl: B })],
  "Mux lessons": [
    () => lessonPage({ muxPlaybackId: "playback-a" }),
    () => lessonPage({ muxPlaybackId: "playback-b" }),
  ],
  "a Mux lesson and an old one": [
    () => lessonPage({ muxPlaybackId: "playback-a" }),
    () => lessonPage({ hlsUrl: B }),
  ],
  talks: [() => talkPage(A), () => talkPage(B)],
} as const;

for (const [kind, [first, second]] of Object.entries(kinds)) {
  for (const leave of ["hidden", "removed"] as const) {
    it(`${kind}: after a switch in the same page, leaving stops the second video (${leave})`, async () => {
      const root = bareRoot();
      await show(root, await first());
      const page = await second();
      await show(root, page);

      const [a, b, ...more] = h.elements;
      if (!a || !b) throw new Error("Expected a new player for the second video");
      expect(more).toEqual([]);
      expect(a.source).not.toBe(b.source);
      expect(a.pause).toHaveBeenCalledOnce();
      expect(b.pause).not.toHaveBeenCalled();

      if (leave === "hidden") await show(root, page, "hidden");
      else await React.act(async () => root.unmount());
      expect(b.pause).toHaveBeenCalledOnce();
    });
  }
}

it("keeps the player, and what it plays, when the same video renders again", async () => {
  const root = bareRoot();
  await show(root, await lessonPage({ hlsUrl: A }));
  await show(root, await lessonPage({ hlsUrl: A }));
  expect(h.elements).toHaveLength(1);
  expect(h.elements[0]?.pause).not.toHaveBeenCalled();
});
