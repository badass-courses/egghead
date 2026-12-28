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
      documents: (id?: string) => ({
        upsert: mocks.upsert,
        delete: (query?: { filter_by: string }) => mocks.remove(id ?? query?.filter_by),
      }),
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

/** What is in search: the kind of every entry, by its id. */
const index = new Map<string, string>();
/** Takes out what a filter names, like Typesense does. */
const removeFrom = (filter: string) => {
  const parts = filter.split(" || ").map((part) => {
    const [, ids, kinds] = /^\(id:=\[(`[^\]]+`)\] && type:=\[([a-z, ]+)\]\)$/.exec(part) ?? [];
    if (!ids || !kinds) throw new Error(`can't read ${part}`);
    return { ids: ids.replaceAll("`", "").split(", "), kinds: kinds.split(", ") };
  });
  for (const [id, kind] of index)
    if (parts.some((part) => part.ids.includes(id) && part.kinds.includes(kind))) index.delete(id);
};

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
  index.clear();
  mocks.upsert.mockImplementation(async ({ id, type }: { id: string; type: string }) => {
    index.set(id, type);
  });
  mocks.remove.mockImplementation(async (filter: string) => removeFrom(filter));
  mocks.query.mockImplementation(async (sql: string, [id]: [number]) => {
    const table = /FROM (\w+) WHERE id = \$1$/.exec(sql)?.[1] ?? "";
    const rows = tables[table]?.filter((row) => row.id === id) ?? [];
    return { rows: rows.map((row) => ({ id: row.id, published_at: row.published_at })) };
  });
});
afterEach(() => {
  expect(mocks.fetch).not.toHaveBeenCalled();
  // A failed removal is only logged, so a filter that can't be read has to show here.
  for (const [filter] of mocks.remove.mock.calls) expect(() => removeFrom(filter)).not.toThrow();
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
    [
      "(id:=[`10`, `lesson_10`, `talk_10`] && type:=[lesson, talk]) || (id:=[`1`] && type:=[article, podcast])",
    ],
  ]);
  expect(mocks.upsert).not.toHaveBeenCalled();
});

describe("taking a post out of search", () => {
  const NONE = { eggheadLessonId: undefined, eggheadPlaylistId: undefined };
  const BOTH = { eggheadLessonId: LESSON, eggheadPlaylistId: PLAYLIST };
  /** Not ours: another kind with one of our numbers, or a number that only looks like it. */
  const others = [
    ["podcast_10", "podcast"],
    ["podcast_20", "podcast"],
    ["course_10", "course"],
    ["course_20", "course"],
    ["playlist_10", "playlist"],
    ["lesson_20", "lesson"],
    ["lesson_1", "lesson"],
    ["100", "lesson"],
  ] as const;
  const entries = () => Object.fromEntries(index);
  /** Everything a post with both numbers can have, whatever it is now. */
  const everything = [
    ["lesson_10", "lesson"],
    ["talk_10", "talk"],
    ["playlist_20", "playlist"],
  ] as const;
  const put = (list: readonly (readonly [string, string])[]) => {
    for (const [id, kind] of list) index.set(id, kind);
  };
  beforeEach(() => {
    tables["lessons"] = [{ id: LESSON, published_at, state: "published" }];
    tables["playlists"] = [{ id: PLAYLIST, published_at, state: "published" }];
    put(others);
  });

  const KINDS = [
    ["lesson", { eggheadLessonId: LESSON }, "10", "lesson"],
    ["course", { eggheadPlaylistId: PLAYLIST }, "20", "playlist"],
    ["article", {}, "1", "article"],
  ] as const;

  it.each(KINDS)("finds a %s where it was put, and nobody else's", async (postType, numbers, id, type) => {
    const mine = post({ ...NONE, postType, ...numbers });
    await upsertPostToTypeSense(mine, "publish");
    expect(entries()).toEqual({ ...Object.fromEntries(others), [id]: type });
    await removePostFromTypeSense(mine);
    expect(entries()).toEqual(Object.fromEntries(others));
  });

  // These have the very id, but are of another kind.
  it.each([
    ["lesson", { "10": "podcast", "20": "lesson", "1": "lesson" }],
    ["course", { "10": "playlist", "20": "course", "1": "playlist" }],
    ["article", { "10": "podcast", "20": "talk", "1": "talk" }],
    ["podcast", { "10": "article", "20": "podcast", "1": "lesson" }],
  ])("a %s that goes leaves another kind with its number", async (postType, theirs) => {
    put(Object.entries(theirs));
    await removePostFromTypeSense(post({ postType, ...BOTH }));
    expect(entries()).toMatchObject(theirs);
  });

  it.each(["lesson", "course", "article", "podcast"])(
    "a %s that goes takes all it had, also from when it was another kind",
    async (postType) => {
      for (const own of ["article", "podcast"]) {
        put([...everything, ["10", "lesson"], ["20", "playlist"], ["1", own]]);
        await removePostFromTypeSense(post({ postType, ...BOTH }));
        expect(entries()).toEqual(Object.fromEntries(others));
      }
      put([...everything, ["10", "talk"], ["20", "playlist"], ["1", "article"]]);
      await upsertPostToTypeSense(post({ postType, state: "draft", ...BOTH }), "save");
      expect(entries()).toEqual(Object.fromEntries(others));
    },
  );

  it.each(KINDS)("a saved %s is in search once, whatever it was before", async (postType, _, id, type) => {
    put([...everything, ["10", "lesson"], ["20", "playlist"], ["1", "article"]]);
    const removals: number[] = [];
    mocks.remove.mockImplementation(async (filter: string) => {
      removals.push(mocks.upsert.mock.calls.length);
      removeFrom(filter);
    });
    await upsertPostToTypeSense(post({ postType, ...BOTH }), "save");
    expect(entries()).toEqual({ ...Object.fromEntries(others), [id]: type });
    // Only once its own is in, so that it's never missing.
    expect(removals).toEqual([1]);
  });

  it.each(KINDS)("a %s that didn't get in keeps the old entries", async (postType) => {
    put(everything);
    const before = entries();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upsert.mockRejectedValueOnce(new Error("index offline"));
    await upsertPostToTypeSense(post({ postType, ...BOTH }), "save");
    expect(entries()).toEqual(before);
    log.mockRestore();
  });

  it("a podcast doesn't get in, so its save takes nothing out", async () => {
    put([["10", "lesson"]]);
    const podcast = post({ postType: "podcast" });
    await expect(upsertPostToTypeSense(podcast, "save")).rejects.toThrow("Unsupported post type");
    expect(entries()).toMatchObject({ "10": "lesson" });
  });

  it.each([
    ["lesson", { eggheadLessonId: null, eggheadPlaylistId: null }],
    ["lesson", NONE],
    ["course", NONE],
    ["podcast", NONE],
  ])("asks only for its own id when a %s has no number: %j", async (postType, numbers) => {
    await removePostFromTypeSense(post({ postType, ...numbers }));
    expect(mocks.remove.mock.calls).toEqual([["(id:=[`1`] && type:=[article, podcast])"]]);
  });

  it("lives with an index that is down", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.remove.mockRejectedValueOnce(new Error("index offline"));
    await removePostFromTypeSense(post());
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});
