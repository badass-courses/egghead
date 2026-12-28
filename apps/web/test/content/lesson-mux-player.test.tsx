import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ completeLesson: vi.fn(), player: vi.fn() }));

vi.mock("@mux/mux-player-react", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.player(props);
    return null;
  },
}));
vi.mock("../../src/progress/lesson-progress-provider", () => ({
  useLessonProgress: () => ({ completeLesson: mocks.completeLesson }),
}));

import { LessonMuxPlayer } from "../../src/content/lesson-mux-player";

const OLD_STREAM = "https://old-host.example/lesson.m3u8";

function playerProps(source: { playbackId: string } | { src: string }) {
  renderToStaticMarkup(
    <LessonMuxPlayer
      lessonResourceId="synthetic-lesson"
      poster="https://old-host.example/poster.png"
      source={source}
      title="Synthetic lesson"
      videoId="synthetic-video"
    />,
  );
  const props: Record<string, unknown> = mocks.player.mock.calls[0]?.[0] ?? {};
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
});

it("plays an old stream by its address and gives Mux no key to report it with", () => {
  const props = playerProps({ src: OLD_STREAM });
  expect(props).toMatchObject({
    "aria-label": "Synthetic lesson video",
    src: OLD_STREAM,
    poster: "https://old-host.example/poster.png",
    metadata: { video_id: "synthetic-video", video_title: "Synthetic lesson" },
  });
  // Without a playback id, a Mux address or one of these, the player reports nothing.
  for (const key of ["playbackId", "envKey", "customDomain", "beaconCollectionDomain"]) {
    expect(props).not.toHaveProperty(key);
  }
});

it("plays a Mux video by its playback id", () => {
  const props = playerProps({ playbackId: "synthetic-playback" });
  expect(props).toMatchObject({ playbackId: "synthetic-playback" });
  expect(props).not.toHaveProperty("src");
});

it("counts the lesson when an old stream ends", () => {
  const { onEnded } = playerProps({ src: OLD_STREAM });
  if (typeof onEnded !== "function") throw new Error("Expected onEnded");
  expect(mocks.completeLesson).not.toHaveBeenCalled();
  Reflect.apply(onEnded, undefined, []);
  expect(mocks.completeLesson).toHaveBeenCalledExactlyOnceWith(
    "synthetic-lesson",
    "lesson_player_ended",
  );
});
