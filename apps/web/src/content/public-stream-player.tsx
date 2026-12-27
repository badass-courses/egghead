"use client";

import MuxPlayer from "@mux/mux-player-react";
import { useRef, type ComponentRef } from "react";

import { usePauseWhenHidden } from "./use-pause-when-hidden";

/* A stream on a public page, such as a talk. Nobody's viewing is measured here,
   so the player's own reporting to Mux stays off. Give it a key per video, like
   LessonMuxPlayer. */
export function PublicStreamPlayer({
  poster,
  src,
  title,
}: {
  poster: string | null;
  src: string;
  title: string;
}) {
  const playerRef = useRef<ComponentRef<typeof MuxPlayer>>(null);

  usePauseWhenHidden(playerRef);

  return (
    <MuxPlayer
      ref={playerRef}
      aria-label={`${title} video`}
      className="egghead-video breakout"
      defaultHiddenCaptions
      disableCookies
      disableTracking
      playbackRates={[0.75, 1, 1.25, 1.5, 1.75, 2]}
      {...(poster ? { placeholder: poster, poster } : {})}
      preload="metadata"
      src={src}
      streamType="on-demand"
    />
  );
}
