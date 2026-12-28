import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cacheTag: vi.fn<(...tags: string[]) => void>(),
  revalidateTag: vi.fn<(tag: string, how: unknown) => void>(),
  row: { type: "post", fields: {} },
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  cacheLife: vi.fn(),
  cacheTag: mocks.cacheTag,
  revalidateTag: mocks.revalidateTag,
}));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: async () => [[{ Field: "slug" }]],
    // Like MySQL, it finds the row however the address is spelled.
    execute: async (_sql: string, [asked]: unknown[]) => [
      String(asked).toLowerCase() === "stored~abc12"
        ? [{ id: "post-1", createdAt: new Date(0), updatedAt: new Date(0), ...mocks.row }]
        : [],
    ],
    end: async () => {},
  }),
}));

import { refreshContent } from "../../src/content/content-refresh";
import { getCourseBySlug } from "../../src/content/course";
import { getLessonBySlug } from "../../src/content/lesson";
import { getPodcastEpisodeBySlug, getPodcastShowBySlug } from "../../src/content/podcast";
import { getPublicContentBySlug } from "../../src/content/public-resource";

const SLUG = "stored~abc12";
beforeEach(() => vi.clearAllMocks());

/** `/lessons/STORED~ABC12/embed` answers as well, and is stored on its own. */
it.each([
  ["lesson", getLessonBySlug],
  ["course", getCourseBySlug],
  ["podcast show", getPodcastShowBySlug],
  ["podcast episode", getPodcastEpisodeBySlug],
  ["article", (slug: string) => getPublicContentBySlug(slug, ["article"])],
])("a save also clears a %s that was asked for in capitals", async (kind, read) => {
  mocks.row.fields = { title: "Stored", slug: SLUG, postType: kind, state: "published" };
  expect(await read(SLUG.toUpperCase())).toMatchObject({ id: "post-1", slug: SLUG });
  const has = mocks.cacheTag.mock.calls.flat();
  refreshContent({ ids: ["post-1"], slugs: [SLUG] });
  // At once: a list cleared with "max" would hand out the old page once more.
  const cleared = new Set(
    mocks.revalidateTag.mock.calls.flatMap(([tag, how]) =>
      JSON.stringify(how) === JSON.stringify({ expire: 0 }) ? [tag] : [],
    ),
  );
  expect(has.filter((tag) => cleared.has(tag))).not.toEqual([]);
});
