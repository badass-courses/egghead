import { expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    execute,
    query: async () => [[{ Field: "slug" }]],
    end: vi.fn(),
  }),
}));

import { getEggheadSitemapEntriesUncached } from "../../src/content/sitemap";
import { REPLACED_LESSONS } from "../../src/routing/replaced-lessons";

it("lists a lesson under its newer name only", async () => {
  const names = [...REPLACED_LESSONS].flatMap(([older, newer]) => [older, newer.slice(1)]);
  // The lessons outside a course are the only ones asked for this way.
  execute.mockImplementation(async (sql: string) =>
    sql.includes("WHERE NOT EXISTS") ? [names.map((path) => ({ path, updatedAt: null }))] : [[]],
  );
  const urls = (await getEggheadSitemapEntriesUncached()).map(({ url }) => url);
  for (const [older, newer] of REPLACED_LESSONS) {
    expect(urls).toContain(`https://egghead.io${newer}`);
    expect(urls).not.toContain(`https://egghead.io/${older}`);
  }
});
