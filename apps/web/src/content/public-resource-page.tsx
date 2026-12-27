import Image from "next/image";

import { Container } from "@egghead/ui/container";
import { SectionHeader } from "@egghead/ui/structure";

import { isHlsStream } from "./hls-stream";
import { MarkdownContent } from "./markdown-content";
import type { PublicContentResource } from "./public-resource";
import { PublicStreamPlayer } from "./public-stream-player";

export async function PublicContentPage({
  eyebrow,
  resource,
}: {
  eyebrow: string;
  resource: PublicContentResource;
}) {
  "use cache";

  const videoUrl = resource.videoHlsUrl ?? resource.videoDashUrl;
  const poster = resource.thumbnailUrl ?? resource.imageUrl;

  return (
    <Container as="main" size="narrow">
      <SectionHeader description={resource.description} eyebrow={eyebrow} title={resource.title} />
      {videoUrl && isHlsStream(videoUrl) ? (
        <PublicStreamPlayer key={videoUrl} poster={poster} src={videoUrl} title={resource.title} />
      ) : videoUrl ? (
        <video
          aria-label={`${resource.title} video`}
          className="egghead-video breakout"
          controls
          poster={poster ?? undefined}
          preload="metadata"
          src={videoUrl}
        >
          <track kind="captions" />
        </video>
      ) : resource.mediaUrl ? (
        <audio
          aria-label={`${resource.title} audio`}
          className="egghead-audio"
          controls
          preload="metadata"
          src={resource.mediaUrl}
        >
          <track kind="captions" />
        </audio>
      ) : resource.imageUrl ? (
        <Image
          alt=""
          className="egghead-public-image breakout"
          height={675}
          src={resource.imageUrl}
          unoptimized
          width={1200}
        />
      ) : null}
      <MarkdownContent label={`${eyebrow} body`}>{resource.body}</MarkdownContent>
    </Container>
  );
}
