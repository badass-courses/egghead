import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PostSchema } from "../../src/lib/posts";
import { searchResultFromLegacyDocument } from "../../../web/src/content/search";

/** Indexing a post reads its legacy lesson or playlist from the database, never over HTTP. */
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  fetch: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/db", () => ({ db: {}, courseBuilderAdapter: {} }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.query }));
vi.mock("@/lib/posts/read", () => ({ getPost: vi.fn(), getCoursesForPost: async () => [] }));
vi.mock("@/lib/egghead", async () => ({
  ...(await import("@/lib/egghead/resource")),
  getEggheadUserProfile: async () => ({ id: 9, full_name: "Test Author" }),
}));
vi.mock("@/lib/typesense/client", () => ({
  getTypesenseCollectionName: () => "lessons",
  createTypesenseClient: () => ({
    collections: () => ({
      retrieve: async () => ({}),
      documents: (id?: string) => {
        if (id !== undefined) throw new Error("one entry by its number may be another kind");
        return { upsert: mocks.upsert, delete: mocks.remove };
      },
    }),
  }),
}));

const { removePostFromTypeSense, upsertPostToTypeSense } = await import("@/lib/typesense/post");

const LESSON = 10;
const PLAYLIST = 20;
/** Without this, the driver reads the column as the server's local time. */
const AS_UTC = "published_at AT TIME ZONE 'UTC' AS published_at";
const published_at = new Date("2026-01-02T03:04:05Z");
type Row = { id: number; published_at: Date | null; state: string };
let tables: Record<string, Row[]> = {};

const post = (fields: Record<string, unknown> = {}) =>
  PostSchema.parse({
    id: "post_1",
    type: "post",
    createdById: "owner",
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-01"),
    deletedAt: null,
    currentVersionId: null,
    organizationId: null,
    createdByOrganizationMembershipId: null,
    fields: {
      title: "A lesson",
      slug: "a-lesson~abc",
      body: "Body",
      state: "published",
      visibility: "public",
      access: "pro",
      postType: "lesson",
      eggheadLessonId: LESSON,
      ...fields,
    },
    resources: [],
  });
const course = () =>
  post({ postType: "course", eggheadLessonId: undefined, eggheadPlaylistId: PLAYLIST });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BUILDER_CB_INDEX", undefined);
  vi.stubEnv("BUILDER_INDEX_PAUSED", undefined);
  mocks.fetch.mockRejectedValue(new Error("network blocked"));
  vi.stubGlobal("fetch", mocks.fetch);
  tables = { lessons: [], playlists: [] };
  mocks.query.mockImplementation(async (sql: string, [id]: [number]) => {
    const table = /FROM (\w+) WHERE id = \$1$/.exec(sql)?.[1] ?? "";
    const rows = tables[table]?.filter((row) => row.id === id) ?? [];
    return { rows: rows.map((row) => ({ id: row.id, published_at: row.published_at })) };
  });
});
afterEach(() => {
  expect(mocks.fetch).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("indexing a published post", () => {
  // The two records can disagree for a while, so the lesson's state can't matter here.
  it.each(["published", "approved", "cancelled"])("works while its lesson is %s", async (state) => {
    tables["lessons"] = [{ id: LESSON, published_at, state }];
    await upsertPostToTypeSense(post(), "save");
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: "10", published_at_timestamp: published_at.getTime() }),
    );
    expect(mocks.query.mock.lastCall?.[0]).toContain(AS_UTC);
  });

  it("leaves the date out when the lesson has none", async () => {
    tables["lessons"] = [{ id: LESSON, published_at: null, state: "approved" }];
    await upsertPostToTypeSense(post(), "save");
    expect(mocks.upsert.mock.lastCall?.[0]).toMatchObject({ id: "10" });
    expect(mocks.upsert.mock.lastCall?.[0]).not.toHaveProperty("published_at_timestamp");
  });

  it("reads a course from its playlist", async () => {
    tables["playlists"] = [{ id: PLAYLIST, published_at, state: "approved" }];
    await upsertPostToTypeSense(course(), "save");
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "20",
        type: "playlist",
        published_at_timestamp: published_at.getTime(),
      }),
    );
    expect(mocks.query.mock.lastCall?.[0]).toContain(AS_UTC);
  });

  it.each([
    ["Lesson 10 not found", post],
    ["Playlist 20 not found", course],
  ])("still throws: %s", async (message, make) => {
    await expect(upsertPostToTypeSense(make(), "save")).rejects.toThrow(message);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

it.each([
  ["lesson", "free", true],
  ["lesson", "pro", false],
  ["course", "free", false],
  ["course", "pro", false],
  ["article", "free", false],
] as const)("a %s that is %s says so in search", async (postType, access, free) => {
  tables["lessons"] = [{ id: LESSON, published_at, state: "published" }];
  tables["playlists"] = [{ id: PLAYLIST, published_at, state: "published" }];
  const saved = post({ postType, access, eggheadPlaylistId: PLAYLIST });
  await upsertPostToTypeSense(saved, "save");
  await upsertPostToTypeSense(saved, "publish");
  expect(mocks.upsert).toHaveBeenCalledTimes(2);
  for (const [document] of mocks.upsert.mock.calls) {
    expect(document.access_state).toBe(postType === "article" ? undefined : access);
    // egghead.io only marks lessons.
    expect(searchResultFromLegacyDocument(document)?.free).toBe(free);
  }
});

it.each([
  ["draft", "save", "approved"],
  ["archived", "archive", "cancelled"],
] as const)("takes a %s post out of the index", async (state, action, lesson) => {
  tables["lessons"] = [{ id: LESSON, published_at: null, state: lesson }];
  await upsertPostToTypeSense(post({ state }), action);
  expect(mocks.remove.mock.calls).toEqual([
    [{ filter_by: "id:=[`10`, `lesson_10`, `talk_10`] && type:=[lesson, talk]" }],
  ]);
  expect(mocks.upsert).not.toHaveBeenCalled();
});

describe("taking a post out of search", () => {
  const article = () => post({ postType: "article", eggheadLessonId: undefined });

  // Someone else's entry can have the same number, so the request names the kind.
  it.each([
    ["lesson", post, "10", "id:=[`10`, `lesson_10`, `talk_10`] && type:=[lesson, talk]"],
    ["course", course, "20", "id:=[`20`, `playlist_20`] && type:=[playlist]"],
    ["article", article, "1", "id:=[`1`] && type:=[article]"],
  ])("finds a %s where it was put", async (_, make, id, filter_by) => {
    tables["lessons"] = [{ id: LESSON, published_at, state: "published" }];
    tables["playlists"] = [{ id: PLAYLIST, published_at, state: "published" }];
    await upsertPostToTypeSense(make(), "publish");
    expect(mocks.upsert.mock.lastCall?.[0]).toMatchObject({ id });
    mocks.remove.mockClear();
    await removePostFromTypeSense(make());
    expect(mocks.remove.mock.calls).toEqual([[{ filter_by }]]);
  });

  it.each([
    ["lesson", { eggheadLessonId: null }],
    ["lesson", { eggheadLessonId: undefined, eggheadPlaylistId: PLAYLIST }],
    ["course", { eggheadLessonId: undefined, eggheadPlaylistId: null }],
    ["course", { eggheadLessonId: LESSON }],
  ])("takes nothing out for a %s without a number of its own: %j", async (postType, numbers) => {
    await removePostFromTypeSense(post({ postType, ...numbers }));
    await upsertPostToTypeSense(post({ postType, state: "draft", ...numbers }), "save");
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each([
    ["lesson", post, ["id:=[`lesson_10`, `talk_10`] && type:=[lesson, talk]"]],
    ["course", course, ["id:=[`playlist_20`] && type:=[playlist]"]],
    ["article", article, []],
  ])("a saved %s replaces the old site's entry, once its own is in", async (_, make, filters) => {
    tables["lessons"] = [{ id: LESSON, published_at, state: "published" }];
    tables["playlists"] = [{ id: PLAYLIST, published_at, state: "published" }];
    mocks.remove.mockImplementation(async () => {
      expect(mocks.upsert).toHaveBeenCalledTimes(1);
    });
    await upsertPostToTypeSense(make(), "save");
    expect(mocks.remove.mock.calls).toEqual(filters.map((filter_by) => [{ filter_by }]));
    // The old one is better than none.
    mocks.remove.mockClear();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upsert.mockRejectedValueOnce(new Error("index offline"));
    await upsertPostToTypeSense(make(), "save");
    expect(mocks.remove).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("lives with an index that is down", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.remove.mockRejectedValueOnce(new Error("index offline"));
    await removePostFromTypeSense(post());
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});
