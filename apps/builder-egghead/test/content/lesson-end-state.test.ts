import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What deleting or archiving a post leaves in its legacy lesson. The state is
 * decided in SQL, so the real statements run here, in SQLite: the CASE, IN and
 * IS NULL they use mean the same there as in Postgres.
 */
const sqlite = process.getBuiltinModule("node:sqlite");
let lessons = new sqlite.DatabaseSync(":memory:");

const mocks = vi.hoisted(() => ({ getPost: vi.fn(), query: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/posts/read", () => ({ getPost: mocks.getPost }));
vi.mock("@/lib/posts-version-query", () => ({ createNewPostVersion: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({
  removePostFromTypeSense: vi.fn(),
  upsertPostToTypeSense: vi.fn(),
}));
vi.mock("@coursebuilder/video-processing/mux", () => ({ getMuxAsset: vi.fn() }));
vi.mock("@/lib/egghead/auth", () => ({
  getEggheadToken: vi.fn(),
  getEggheadUserProfile: vi.fn(),
}));
vi.mock("@/lib/egghead", async () => ({
  ...(await import("@/lib/egghead/lesson")),
  ...(await import("@/lib/egghead/course")),
  ...(await import("@/lib/egghead/utils")),
  createEggheadLessonVersion: vi.fn(),
  getEggheadUserProfile: async () => ({ id: 77 }),
  writeLegacyTaggingsToEgghead: vi.fn(),
}));
vi.mock("@/db", () => ({
  db: {
    transaction: async (work: (tx: object) => Promise<void>) =>
      work({ delete: () => ({ where: vi.fn() }) }),
  },
  courseBuilderAdapter: { getVideoResource: vi.fn() },
}));
vi.mock("@/lib/posts/save-fields", () => ({ savePostFields: vi.fn() }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.query }));

const { deletePostFromDatabase, writePostUpdateToDatabase } =
  await import("@/lib/posts/write-internal");

const LESSON = 10;
const post = {
  id: "post_1",
  type: "post",
  createdById: "owner",
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  currentVersionId: null,
  organizationId: null,
  createdByOrganizationMembershipId: null,
  fields: {
    title: "A lesson",
    slug: "a-lesson~abc",
    body: "Body",
    state: "draft",
    visibility: "public",
    access: "pro",
    postType: "lesson",
    eggheadLessonId: LESSON,
  },
  resources: [],
};

const given = (state: string, published_at: string | null) =>
  lessons
    .prepare("INSERT INTO lessons (id, state, published_at) VALUES (?, ?, ?)")
    .run(LESSON, state, published_at);
const state = () => lessons.prepare("SELECT state FROM lessons WHERE id = ?").get(LESSON)?.["state"];

/** One builder action, with the state its form sends. */
const act = (action: "save" | "publish" | "unpublish" | "archive", state: string) =>
  Promise.resolve(
    Reflect.apply(writePostUpdateToDatabase, undefined, [
      { postUpdate: { id: post.id, fields: { ...post.fields, state } }, action, updatedById: "owner" },
    ]),
  );
const remove = () => deletePostFromDatabase(post.id);
const archive = () => act("archive", "archived");

beforeEach(() => {
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
  vi.stubEnv("BUILDER_PUBLISHING_PAUSED", undefined);
  mocks.getPost.mockResolvedValue(post);
  lessons = new sqlite.DatabaseSync(":memory:");
  lessons.function("NOW", () => "2026-02-01");
  lessons.exec(`CREATE TABLE lessons (
    id INTEGER, state TEXT, published_at TEXT, published INTEGER, duration INTEGER, updated_at TEXT,
    visibility_state TEXT, current_video_hls_url TEXT, title TEXT, slug TEXT, guid TEXT, summary TEXT,
    is_pro_content INTEGER, free_forever INTEGER)`);
  mocks.query.mockImplementation(async (sql: string, params: (string | number | boolean | null)[]) => {
    const values = params.map((value, i): [string, string | number | null] => [
      `$${i + 1}`,
      typeof value === "boolean" ? Number(value) : value,
    ]);
    lessons.prepare(sql).run(Object.fromEntries(values));
    return { rows: [] };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe.each([
  ["delete", remove],
  ["archive", archive],
])("%s", (_, end) => {
  it("cancels a draft", async () => {
    given("approved", null);
    await end();
    expect(state()).toBe("cancelled");
  });

  it.each(["published", "flagged", "bundled", "retired"])("retires a %s lesson", async (before) => {
    given(before, "2026-01-01");
    await end();
    expect(state()).toBe("retired");
  });

  it.each(["published", "retired"])("retires a %s lesson that has no date", async (before) => {
    given(before, null);
    await end();
    expect(state()).toBe("retired");
  });

  it.each([
    ["approved", null, "cancelled"],
    ["published", "2026-01-01", "retired"],
  ])("can safely run again on a lesson that was %s", async (before, date, after) => {
    given(before, date);
    await end();
    await end();
    expect(state()).toBe(after);
  });

  it("keeps a cancelled lesson cancelled, even if it has a date", async () => {
    given("cancelled", "2026-01-01");
    await end();
    expect(state()).toBe("cancelled");
  });

  it("retires an approved lesson that still has its date", async () => {
    given("approved", "2026-01-01");
    await end();
    expect(state()).toBe("retired");
  });

  it("cancels a lesson that was published and then returned to draft", async () => {
    given("published", "2026-01-01");
    await act("unpublish", "draft");
    expect(state()).toBe("approved");
    await end();
    expect(state()).toBe("cancelled");
  });

  it.each(["proposed", "accepted", "claimed", "submitted", "updated", "rejected", "cancelled"])(
    "cancels a lesson that never got past %s",
    async (before) => {
      given(before, null);
      await end();
      expect(state()).toBe("cancelled");
    },
  );
});

describe("after an archive", () => {
  it.each([
    ["draft", "approved", null, "cancelled"],
    ["published", "published", "2026-01-01", "retired"],
  ])("a %s lesson keeps its state through a save and a delete", async (_, before, date, ended) => {
    given(before, date);
    await archive();
    await act("save", "archived");
    expect(state()).toBe(ended);
    await remove();
    expect(state()).toBe(ended);
  });

  it("a draft can come back, or be published", async () => {
    given("approved", null);
    await archive();
    expect(state()).toBe("cancelled");
    await act("unpublish", "draft");
    expect(state()).toBe("approved");
    await archive();
    expect(state()).toBe("cancelled");
    await act("publish", "published");
    expect(state()).toBe("published");
    // Its date is set now, so the next archive retires it.
    await archive();
    expect(state()).toBe("retired");
  });
});
