import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What deleting or archiving a post leaves in its legacy course. As in
 * lesson-end-state.test.ts, the real statements run here, in SQLite.
 */
const sqlite = process.getBuiltinModule("node:sqlite");
let playlists = new sqlite.DatabaseSync(":memory:");

const mocks = vi.hoisted(() => ({ getPost: vi.fn(), query: vi.fn(), deleteRows: vi.fn() }));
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
}));
vi.mock("@/db", () => ({
  db: { transaction: mocks.deleteRows },
  courseBuilderAdapter: { getVideoResource: vi.fn() },
}));
vi.mock("@/lib/posts/save-fields", () => ({ savePostFields: vi.fn() }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.query }));

const { createEggheadCourse } = await import("@/lib/egghead/course");
const { deletePostFromDatabase, writePostUpdateToDatabase } =
  await import("@/lib/posts/write-internal");

const COURSE = 1;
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
    title: "A course",
    slug: "a-course~abc",
    body: "Body",
    state: "draft",
    visibility: "public",
    access: "pro",
    postType: "course",
    eggheadPlaylistId: COURSE,
  },
  resources: [],
};

const given = (state: string, published_at: string | null, visibility_state = "hidden") =>
  playlists
    .prepare(
      "INSERT INTO playlists (id, state, published_at, visibility_state) VALUES (?, ?, ?, ?), (2, 'approved', NULL, 'hidden')",
    )
    .run(COURSE, state, published_at, visibility_state);
const row = (id = COURSE) =>
  playlists.prepare("SELECT state, visibility_state FROM playlists WHERE id = ?").get(id);
const state = () => row()?.["state"];

/** One builder action, with the state its form sends. */
const act = (action: "save" | "publish" | "unpublish" | "archive", state: string) =>
  Promise.resolve(
    Reflect.apply(writePostUpdateToDatabase, undefined, [
      {
        postUpdate: { id: post.id, fields: { ...post.fields, state } },
        action,
        updatedById: "owner",
      },
    ]),
  );
const remove = () => deletePostFromDatabase(post.id);
const archive = () => act("archive", "archived");

beforeEach(() => {
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
  vi.stubEnv("BUILDER_PUBLISHING_PAUSED", undefined);
  mocks.getPost.mockResolvedValue(post);
  mocks.deleteRows.mockReset();
  playlists = new sqlite.DatabaseSync(":memory:");
  playlists.function("NOW", () => "2026-02-01");
  playlists.exec(`CREATE TABLE playlists (
    id INTEGER PRIMARY KEY, state TEXT, published_at TEXT, created_at TEXT, updated_at TEXT,
    visibility_state TEXT, access_state TEXT, title TEXT, slug TEXT, guid TEXT, shared_id TEXT,
    summary TEXT, owner_id INTEGER)`);
  mocks.query.mockImplementation(
    async (sql: string, params: (string | number | boolean | Date | null)[]) => {
      const values = params.map((value, i): [string, string | number | null] => [
        `$${i + 1}`,
        value instanceof Date
          ? value.toISOString()
          : typeof value === "boolean"
            ? Number(value)
            : value,
      ]);
      return { rows: playlists.prepare(sql).all(Object.fromEntries(values)) };
    },
  );
});
afterEach(() => vi.unstubAllEnvs());

describe.each([
  ["delete", remove],
  ["archive", archive],
])("%s", (_, end) => {
  it.each(["new", "approved"])("removes a course that never got past %s", async (before) => {
    given(before, null);
    await end();
    expect(state()).toBe("removed");
  });

  it("removes a course the builder has just made", async () => {
    await createEggheadCourse({ title: "A course", guid: "abc", ownerId: 7 });
    // As the form shows it. A save says nothing about it unless somebody chose.
    expect(playlists.prepare("SELECT access_state FROM playlists").all()).toEqual([
      { access_state: "pro" },
    ]);
    await end();
    expect(state()).toBe("removed");
  });

  it.each(["published", "flagged", "bundled", "retired"])(
    "retires a %s course, dated or not, and takes it off the lists",
    async (before) => {
      for (const date of ["2026-01-01", null]) {
        playlists.exec("DELETE FROM playlists");
        given(before, date, "indexed");
        await end();
        expect(row()).toEqual({ state: "retired", visibility_state: "hidden" });
      }
    },
  );

  it("retires an approved course that still has its date", async () => {
    given("approved", "2026-01-01");
    await end();
    expect(state()).toBe("retired");
  });

  it("keeps a removed course removed, even if it has a date", async () => {
    given("removed", "2026-01-01");
    await end();
    expect(state()).toBe("removed");
  });

  it("removes a course that was published and then returned to draft", async () => {
    given("published", "2026-01-01");
    await act("unpublish", "draft");
    expect(state()).toBe("approved");
    await end();
    expect(state()).toBe("removed");
  });

  it.each([
    ["approved", null, "removed"],
    ["published", "2026-01-01", "retired"],
  ])("can safely run again on a course that was %s", async (before, date, after) => {
    given(before, date);
    await end();
    await end();
    expect(state()).toBe(after);
  });

  it("leaves every other course alone", async () => {
    given("published", "2026-01-01");
    await end();
    expect(row(2)).toEqual({ state: "approved", visibility_state: "hidden" });
  });
});

describe("after an archive", () => {
  it.each([
    ["approved", null, "removed"],
    ["published", "2026-01-01", "retired"],
  ])("a course that was %s keeps its state through a save and a delete", async (before, date, ended) => {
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
    expect(state()).toBe("removed");
    await act("unpublish", "draft");
    expect(state()).toBe("approved");
    await archive();
    await act("publish", "published");
    expect(row()).toEqual({ state: "published", visibility_state: "indexed" });
    // Its date is set now, so the next archive retires it.
    await archive();
    expect(state()).toBe("retired");
  });
});

it("keeps the post when the course can't be ended", async () => {
  given("approved", null);
  mocks.query.mockRejectedValue(new Error("no connection"));
  await expect(remove()).rejects.toThrow("no connection");
  expect(mocks.deleteRows).not.toHaveBeenCalled();
});
