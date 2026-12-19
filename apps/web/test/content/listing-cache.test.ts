import { beforeEach, expect, it, vi } from "vitest";
import { cacheLife, cacheTag } from "next/cache";

import { getContentIndex } from "../../src/content/content-index";
import { GET } from "../../src/app/api/instructors/route";
import { instructorUserIdsForName } from "../../src/content/instructors";
import { searchContentPage } from "../../src/content/search";

const execute = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("../../src/content/typesense", () => ({ isEggheadTypesenseSearchConfigured: () => false }));
vi.mock("../../src/db/local-docker", () => ({
  createLocalMysqlConnection: async () => ({
    query: async () => [[{ Field: "slug" }]],
    execute,
    end: async () => undefined,
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  execute.mockReset();
});

it("filters the bounded public aggregate after merging names, without returning user IDs", async () => {
  execute.mockResolvedValue([
    [
      { userId: "a", name: "Fixture One", resourceCount: 5 },
      { userId: "b", name: "Tést Two", resourceCount: 4 },
      { userId: "c", name: "Test Two", resourceCount: 2 },
    ],
  ]);
  const response = await GET(new Request("https://example.test/api/instructors?q=test"));
  expect(await response.json()).toEqual({ instructors: [{ name: "Tést Two", resourceCount: 6 }] });
  expect(cacheLife).toHaveBeenCalledWith({ stale: 60, revalidate: 60, expire: 300 });
  expect(cacheTag).toHaveBeenCalledWith("egghead-content");
  expect(cacheTag).toHaveBeenCalledWith("egghead-search");
  expect(cacheTag).toHaveBeenCalledWith("egghead-instructors");
  expect(execute).toHaveBeenCalledWith(expect.stringContaining("COUNT(DISTINCT resource.id)"));
  expect(await instructorUserIdsForName("test two")).toEqual(["b", "c"]);
});

it("avoids a second scan when the first SQL page already establishes the total", async () => {
  execute.mockResolvedValue([[]]);
  const result = await searchContentPage({ term: "missing" });
  expect(result).toMatchObject({ kind: "page", pagination: { total: 0, nextCursor: null } });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(cacheTag).toHaveBeenCalledWith("egghead-content");
});

it("tags page and shared count alike and keeps the cursor out of the total", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: String(25 - i),
    type: "article",
    fields: { slug: "article-" + i, title: "Article" },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }));
  execute.mockImplementation(async (sql: string) => {
    if (sql.includes("COUNT(*)")) return [[{ total: rows.length }]];
    if (sql.includes("SELECT resource.id"))
      return [sql.includes("resource.createdAt <") ? rows.slice(24) : rows];
    return [[]];
  });
  const query = { term: " Fixture ", contentType: "article" };
  const page = await searchContentPage(query);
  if (page.kind !== "page" || !page.pagination.nextCursor)
    throw new Error("Expected a second page");
  expect(cacheLife).toHaveBeenCalledTimes(2);
  expect(cacheLife).toHaveBeenCalledWith("minutes");
  expect(vi.mocked(cacheTag).mock.calls.filter(([tag]) => tag === "egghead-content")).toHaveLength(
    2,
  );
  expect(vi.mocked(cacheTag).mock.calls.filter(([tag]) => tag === "egghead-search")).toHaveLength(
    2,
  );
  const next = await searchContentPage({ ...query, term: "Fixture" }, page.pagination.nextCursor);
  expect(next).toMatchObject({ kind: "page", pagination: { page: 2, total: 25 } });
  const counts = execute.mock.calls.filter(([sql]) => String(sql).includes("COUNT(*)"));
  expect(counts).toHaveLength(2);
  expect(counts[1]).toEqual(counts[0]);
  expect(counts[0]?.[1]).toEqual(["article", "%fixture%", "%fixture%", "%fixture%"]);
});

it("reads an archive page and total together, keeping its family cache boundary", async () => {
  execute.mockResolvedValue([[{ id: "first", total: "117", fields: { slug: "first" } }]]);
  const archive = await getContentIndex("talk");
  expect(archive.totalCount).toBe(117);
  expect(archive.items.map((item) => item.id)).toEqual(["first"]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledWith(expect.stringContaining("COUNT(*) OVER ()"), ["talk"]);
  expect(execute).toHaveBeenCalledWith(
    expect.stringContaining("/* content-index:getContentIndex /talks */"),
    ["talk"],
  );
  expect(cacheTag).toHaveBeenCalledWith("egghead-content-index:talk");
  expect(cacheTag).toHaveBeenCalledWith("egghead-content");
  expect(cacheLife).toHaveBeenCalledWith("hours");
});
