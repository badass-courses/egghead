import { createRequire, Module } from "node:module";
import type { Metadata } from "next";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** Next's own files ask for `server-only`, and Node loads them, so `vi.mock` doesn't reach them. */
function loadAsServer() {
  const load = createRequire(createRequire(import.meta.url).resolve("next/package.json"));
  const nothing = new Module(load.resolve("server-only"));
  nothing.loaded = true;
  load.cache[nothing.id] = nothing;
}

/**
 * The tags of a page inside the layout, by name, as Next writes them into the page. Next replaces
 * a nested `openGraph` as a whole and makes the tags for X from it, so the object a page exports
 * doesn't show what comes out.
 */
export async function finishedTags(
  layout: Metadata,
  page: Metadata,
): Promise<Record<string, string>> {
  loadAsServer();
  const { accumulateMetadata, createSelectedMetadata } =
    await import("next/dist/lib/metadata/resolve-metadata");
  const { createMetadataElements } = await import("next/dist/lib/metadata/metadata-elements");
  const files = {
    icon: [],
    apple: [],
    openGraph: undefined,
    twitter: undefined,
    manifest: undefined,
  };
  const all = await accumulateMetadata(
    "/page",
    [
      [layout, files],
      [page, files],
    ],
    Promise.resolve("/page"),
    { trailingSlash: false, isStaticMetadataRouteFile: false },
  );
  const html = renderToStaticMarkup(
    createElement(Fragment, null, ...createMetadataElements(createSelectedMetadata(all))),
  );
  const tags = [
    ...html.matchAll(/<(title)>([^<]*)<\/title>/g),
    ...html.matchAll(/<link rel="([^"]*)" href="([^"]*)"/g),
    ...html.matchAll(/<meta (?:name|property)="([^"]*)" content="([^"]*)"/g),
  ].map(([, name = "", text = ""]): [string, string] => [name, text]);
  const names = tags.map(([name]) => name);
  if (new Set(names).size !== names.length) throw new Error(`twice in one page: ${names.join()}`);
  return Object.fromEntries(tags);
}

const PICTURE =
  "https://res.cloudinary.com/dg3gyk0gu/image/upload/v1632239045/og-image-assets/egghead-og-image.png";

/** egghead's own picture, with the large card for X. */
export const PICTURE_TAGS = {
  "og:site_name": "egghead.io",
  "twitter:site": "@eggheadio",
  "og:image": PICTURE,
  "og:image:width": "1200",
  "og:image:height": "628",
  "og:image:alt": "egghead.io",
  "twitter:card": "summary_large_image",
  "twitter:image": PICTURE,
  "twitter:image:width": "1200",
  "twitter:image:height": "628",
  "twitter:image:alt": "egghead.io",
};

export function cardTags(path: string, title: string) {
  const picture = "https://egghead.io/api/share" + (path === "/" ? "" : path);
  return {
    ...PICTURE_TAGS,
    "og:image": picture,
    "og:image:height": "630",
    "og:image:alt": title,
    "twitter:image": picture,
    "twitter:image:height": "630",
    "twitter:image:alt": title,
  };
}
