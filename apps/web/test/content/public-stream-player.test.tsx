import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const player = vi.hoisted(() => vi.fn());

vi.mock("@mux/mux-player-react", () => ({
  default: (props: Record<string, unknown>) => {
    player(props);
    return "mux-player";
  },
}));
vi.mock("../../src/content/markdown-content", () => ({ MarkdownContent: () => null }));

import type { PublicContentResource } from "../../src/content/public-resource";
import { PublicContentPage } from "../../src/content/public-resource-page";

const talk: PublicContentResource = {
  id: "synthetic-talk",
  family: "talk",
  title: "Synthetic talk",
  slug: "synthetic-talk",
  description: "A synthetic talk",
  body: null,
  canonicalPath: "/synthetic-talk",
  unlisted: false,
  imageUrl: "https://old-host.example/image.png",
  mediaUrl: null,
  videoHlsUrl: null,
  videoDashUrl: null,
  thumbnailUrl: null,
  contentResourceKind: null,
  podcastShowSlug: null,
  sourcePath: "/synthetic-talk",
  sourceDisposition: "synthetic",
};

async function render(resource: Partial<PublicContentResource>) {
  return renderToStaticMarkup(
    await PublicContentPage({ eyebrow: "Talk", resource: { ...talk, ...resource } }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
});

for (const videoHlsUrl of [
  "https://stream.mux.com/synthetic-playback.m3u8",
  "https://old-host.example/talk/hls/talk.m3u8",
]) {
  it(`plays a talk's stream in the Mux player and reports nothing: ${videoHlsUrl}`, async () => {
    const html = await render({ videoHlsUrl });
    expect(html).toContain("mux-player");
    expect(html).not.toContain("<video");
    expect(player).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        "aria-label": "Synthetic talk video",
        disableCookies: true,
        disableTracking: true,
        poster: "https://old-host.example/image.png",
        src: videoHlsUrl,
      }),
    );
  });
}

it("keeps a plain file in a plain video", async () => {
  const html = await render({ videoHlsUrl: "https://old-host.example/talk.mp4" });
  expect(player).not.toHaveBeenCalled();
  expect(html).toContain('<video aria-label="Synthetic talk video"');
  expect(html).toContain('poster="https://old-host.example/image.png"');
  expect(html).toContain('src="https://old-host.example/talk.mp4"');
});

it("shows the image of a talk without a video", async () => {
  const html = await render({});
  expect(player).not.toHaveBeenCalled();
  expect(html).not.toContain("<video");
  expect(html).toContain("egghead-public-image");
});
