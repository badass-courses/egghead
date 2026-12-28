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
      documents: (id?: string) => ({ upsert: mocks.upsert, delete: () => mocks.remove(id) }),
    }),
  }),
}));

const { upsertPostToTypeSense } = await import("@/lib/typesense/post");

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
  await upsertPostToTypeSense(post({ postType, access, eggheadPlaylistId: PLAYLIST }), "save");
  const [document] = mocks.upsert.mock.lastCall ?? [];
  expect(document?.access_state).toBe(postType === "article" ? undefined : access);
  // egghead.io only marks lessons.
  expect(searchResultFromLegacyDocument(document)?.free).toBe(free);
});

it.each([
  ["draft", "save", "approved"],
  ["archived", "archive", "cancelled"],
] as const)("takes a %s post out of the index", async (state, action, lesson) => {
  tables["lessons"] = [{ id: LESSON, published_at: null, state: lesson }];
  await upsertPostToTypeSense(post({ state }), action);
  expect(mocks.remove).toHaveBeenCalledWith("10");
  expect(mocks.upsert).not.toHaveBeenCalled();
});
