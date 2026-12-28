import { revalidateTag } from "next/cache";
import type { ContentRefresh } from "@egghead/core/content-refresh";

import type { ContentIndexFamily } from "./content-index";
import { STANDALONE_PUBLIC_CONTENT_FAMILIES } from "./routes";

const INDEX_FAMILIES: ContentIndexFamily[] = [
  "course",
  "lesson",
  ...STANDALONE_PUBLIC_CONTENT_FAMILIES,
];

/** `/<slug>` can be a course, a podcast, an article or a lesson, so a slug clears
 * them all. That also covers an address that had nothing before. */
const slugTags = (slug: string) => [
  `egghead-lesson:${slug}`,
  `egghead-course:${slug}`,
  `egghead-public-content:${slug}`,
  `egghead-podcast-show:${slug}`,
  `egghead-podcast-episode:${slug}`,
  `egghead-feed:course:${slug}`,
  `egghead-feed:playlist:${slug}`,
];

const idTags = (id: string) => [`egghead-lesson-id:${id}`, `egghead-transcript:${id}`];

/**
 * Pages that list content. Not `egghead-content`: every lesson, course and podcast
 * carries it too, so one save would have the whole site made again.
 */
const LIST_TAGS = [
  "egghead-home",
  "egghead-search",
  "egghead-sitemap",
  "egghead-instructors",
  "egghead-feed:public",
  "egghead-feed:pro",
  ...INDEX_FAMILIES.map((family) => `egghead-content-index:${family}`),
];

/**
 * The saved content expires at once: with "max", the next visitor would still get
 * the old page, and on a page nobody visits that could be a withdrawn video a day
 * later. Lists are made again behind the next visitor, so a database fault right
 * after a save doesn't take the home page down.
 */
export function refreshContent({ ids, slugs }: ContentRefresh) {
  for (const tag of new Set([...ids.flatMap(idTags), ...slugs.flatMap(slugTags)]))
    revalidateTag(tag, { expire: 0 });
  for (const tag of LIST_TAGS) revalidateTag(tag, "max");
}
