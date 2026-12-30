// Next can swap one video for another inside the same page, and it hides a page you
// leave instead of removing it. The video you were watching has to stop either way.
//
// React runs for real here. Only the player element is made up, and nothing renders
// a DOM node, so a bare container is enough and no DOM library is needed.
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

type PlayerElement = { end: () => void; source: unknown; pause: ReturnType<typeof vi.fn> };
const h = vi.hoisted(() => ({
  elements: Array<PlayerElement>(),
  playback: vi.fn(),
  save: vi.fn(),
}));

vi.mock("@mux/mux-player-react", async () => {
  const { useImperativeHandle, useState } = await import("react");
  return {
    default: function Player(props: {
      onEnded: () => void;
      playbackId?: string;
      ref: React.Ref<PlayerElement>;
      src?: string;
    }) {
      // One element for as long as React keeps this instance, like the real one.
      const [element] = useState<PlayerElement>(() => {
        const created = {
          end: props.onEnded,
          source: props.src ?? props.playbackId,
          pause: vi.fn(),
        };
        h.elements.push(created);
        return created;
      });
      useImperativeHandle(props.ref, () => element, [element]);
      return null;
    },
  };
});
vi.mock("../../src/progress/lesson-progress-action", () => ({
  setLessonCompletion: h.save,
  saveLessonsWatchedSignedOut: vi.fn(),
}));
vi.mock("../../src/progress/course-completion-review", () => ({
  CourseCompletionReview: () => null,
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "synthetic-user" }),
  getCurrentUserFromRequest: vi.fn(),
}));
vi.mock("../../src/content/lesson-progress-read", () => ({ getLessonProgressSnapshot: vi.fn() }));
vi.mock("../../src/content/lesson-progress-status", () => ({ LessonProgressStatus: () => null }));
vi.mock("../../src/content/lesson-playback", () => ({ getLessonPlayback: h.playback }));
vi.mock("../../src/content/lesson-transcript", () => ({ getLessonVideoTranscript: vi.fn() }));
vi.mock("../../src/content/course-lesson-list", () => ({
  CourseCurriculum: () => null,
  courseDurationLabel: () => null,
}));
vi.mock("../../src/content/page-head", async (original) => ({
  ...(await original<typeof import("../../src/content/page-head")>()),
  StructuredData: () => null,
}));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: () => null }));
vi.mock("@egghead/ui/container", () => ({
  Container: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@egghead/ui/structure", () => ({ SectionHeader: () => null, Stack: () => null }));

import {
  CoursePlaybackProvider,
  LessonProgressProvider,
} from "../../src/progress/lesson-progress-provider";
import type { LessonForPage } from "../../src/content/lesson";
import { LessonPlayerExperience } from "../../src/content/lesson-page";
import { PublicContentPage } from "../../src/content/public-resource-page";

function syntheticLesson(id: string): LessonForPage {
  return {
    id,
    title: id,
    slug: id,
    description: "",
    instructors: [],
    body: null,
    codeLinks: { github: null, playground: null },
    duration: null,
    freeForever: true,
    isProContent: false,
    courseLinked: false,
    parentCourseId: null,
    parentCourseSlug: null,
    parentCourseTitle: null,
    parentCourseLegacyRailsPlaylistId: null,
    coursePlaylistIds: [],
    canonicalPath: `/${id}`,
    legacyPath: `/lessons/${id}`,
    hasTranscript: false,
    hasSrt: false,
    state: "published",
    retired: false,
    visibilityState: null,
    unlisted: false,
    hasVideo: true,
    videoPosterUrl: null,
    videoResourceId: null,
  };
}

async function lessonPage(source: { muxPlaybackId: string } | { hlsUrl: string }) {
  h.playback.mockResolvedValue({
    muxPlaybackId: null,
    hlsUrl: null,
    dashUrl: null,
    posterUrl: null,
    ...source,
  });
  return (
    <CoursePlaybackProvider courseSlug="course">
      {await LessonPlayerExperience({ lesson: syntheticLesson(JSON.stringify(source)) })}
    </CoursePlaybackProvider>
  );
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
      codeLinks: { github: null, playground: null },
      people: [],
      canonicalPath: "/synthetic-talk",
      unlisted: false,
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

it.each([true, false])(
  "saves a playback end once when progress arrives first: %s",
  async (progressFirst) => {
    const root = bareRoot();
    const id = "lesson";
    h.save.mockReset().mockResolvedValue({ status: "saved", promptCourseReview: false });
    h.playback.mockResolvedValue({ muxPlaybackId: "video" });
    const player = await LessonPlayerExperience({ lesson: syntheticLesson(id) });
    const page = (ready: boolean) => (
      <CoursePlaybackProvider courseSlug="course">
        {player}
        {ready ? (
          <LessonProgressProvider
            course={{ id: "course", slug: "course", title: "Course", lessonCount: 2 }}
            initialCompletedLessonIds={[]}
            isAuthenticated
            hasLessonsToSave={false}
          >
            {null}
          </LessonProgressProvider>
        ) : null}
      </CoursePlaybackProvider>
    );
    await show(root, page(progressFirst));
    const element = h.elements[0];
    if (!element) throw new Error("Expected playback before progress");
    await React.act(async () => element.end());
    expect(h.save).toHaveBeenCalledOnce();
    await show(root, page(true));
    expect(h.elements).toHaveLength(1);
    expect(element.pause).not.toHaveBeenCalled();
    expect(h.save).toHaveBeenCalledExactlyOnceWith({
      resourceId: id,
      courseSlug: "course",
      completed: true,
      source: "lesson_player_ended",
    });
    await React.act(async () => root.unmount());
  },
);

it("starts the completion write even if the learner leaves before progress loads", async () => {
  const root = bareRoot();
  h.save.mockReset().mockResolvedValue({ status: "saved", promptCourseReview: false });
  await show(root, await lessonPage({ muxPlaybackId: "early" }));
  const player = h.elements[0];
  if (!player) throw new Error("Expected the player");
  await React.act(async () => {
    player.end();
    root.unmount();
  });
  expect(h.save).toHaveBeenCalledExactlyOnceWith({
    resourceId: JSON.stringify({ muxPlaybackId: "early" }),
    courseSlug: "course",
    completed: true,
    source: "lesson_player_ended",
  });
});
