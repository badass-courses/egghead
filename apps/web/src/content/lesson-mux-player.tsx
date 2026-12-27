"use client";

import MuxPlayer from "@mux/mux-player-react";
import { useRef, type ComponentRef } from "react";

import { useLessonProgress } from "../progress/lesson-progress-provider";
import { useMuxPlayer } from "./mux-player-context";
import { usePauseWhenHidden } from "./use-pause-when-hidden";

export function LessonMuxPlayer({
  lessonResourceId,
  poster,
  source,
  title,
  videoId,
}: {
  lessonResourceId: string;
  poster: string | null;
  // A stream on another host has no playback id. Mux gets no viewing data for it.
  source: { playbackId: string } | { src: string };
  title: string;
  videoId: string;
}) {
  const { completeLesson } = useLessonProgress();
  const localPlayerRef = useRef<ComponentRef<typeof MuxPlayer>>(null);
  // Prefer the shared ref (so the transcript can seek this player); fall
  // back to a local ref on pages rendered without the provider.
  const playerRef = useMuxPlayer()?.muxPlayerRef ?? localPlayerRef;

  usePauseWhenHidden(playerRef);

  return (
    <MuxPlayer
      ref={playerRef}
      // Remount per video: client-side navigation between lessons can
      // reuse this component instance, and mux-player keeps the old
      // stream's audio running when playback-id changes mid-playback.
      key={"src" in source ? source.src : source.playbackId}
      aria-label={`${title} video`}
      className="egghead-video breakout"
      data-video-state="allowed"
      defaultHiddenCaptions
      maxResolution="2160p"
      metadata={{
        video_id: videoId,
        video_title: title,
      }}
      minResolution="540p"
      onEnded={() => {
        completeLesson(lessonResourceId, "lesson_player_ended");
      }}
      {...source}
      playbackRates={[0.75, 1, 1.25, 1.5, 1.75, 2]}
      {...(poster ? { placeholder: poster, poster } : {})}
      preload="metadata"
      streamType="on-demand"
      thumbnailTime={0}
    />
  );
}
