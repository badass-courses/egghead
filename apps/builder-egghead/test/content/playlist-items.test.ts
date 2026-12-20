import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  findMany: vi.fn(),
  getPost: vi.fn(),
  edgeDelete: vi.fn(),
  edgeInsert: vi.fn(),
  patchIndex: vi.fn(),
  getEggheadToken: vi.fn(),
  fetch: vi.fn(),
  requireCanManageResource: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/require-editor", () => ({
  requireCanManageResource: mocks.requireCanManageResource,
  requireContentEditor: vi.fn(),
}));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: vi.fn() }));
vi.mock("@/db", () => ({
  db: {
    query: {
      contentResource: { findMany: mocks.findMany, findFirst: () => ({ ...stored[0], resources: [] }) },
      contentResourceResource: { findFirst: () => ({ resourceOfId: "course_a", resourceId: "lesson_a" }) },
    },
    insert: () => ({ values: mocks.edgeInsert }),
    delete: () => ({ where: mocks.edgeDelete }),
  },
}));
vi.mock("@/lib/egghead", () => ({ EGGHEAD_API_V1_BASE_URL: "", getEggheadToken: mocks.getEggheadToken }));
vi.mock("@/lib/typesense/post", () => ({ updatePostInTypeSense: mocks.patchIndex }));
vi.mock("@/lib/posts/read", () => ({ getPost: mocks.getPost }));
import {
  addEggheadLessonToPlaylist,
  addResourceToResource,
  removeEggheadLessonFromPlaylist,
  removePostFromCoursePost,
} from "../../src/lib/posts/playlists";

const role = (name: string) => ({
  id: name,
  name,
  description: null,
  active: true,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
});
const signIn = (id: string, roleName: string) => {
  const user = { id, roles: [role(roleName)] };
  mocks.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) });
};

const row = (id: string, createdById: string, fields: Record<string, unknown>) => ({
  id,
  type: "post",
  createdById,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields: { title: id, slug: `${id}~x`, state: "draft", ...fields },
});
const stored = [
  row("course_a", "alice", { postType: "course", eggheadPlaylistId: 10 }),
  row("lesson_a", "alice", { postType: "lesson", eggheadLessonId: 100 }),
  row("course_b", "bob", { postType: "course", eggheadPlaylistId: 20 }),
  row("lesson_b", "bob", { postType: "lesson", eggheadLessonId: 200 }),
];
const byId = new Map(stored.map((r) => [r.id, r]));

const fromClient = (fn: (input: never) => unknown, input: unknown) =>
  Promise.resolve(Reflect.apply(fn, undefined, [input]));

const egghead = () =>
  mocks.fetch.mock.calls.map(([url, init]) => ({
    url: String(url),
    body: JSON.parse(String(init?.body ?? "{}")),
  }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
  vi.stubEnv("BUILDER_STRUCTURE_PAUSED", undefined);
  // The real where-clause is opaque here; return every stored row, which is
  // the worst case for the check (it must pick the right ones by id).
  mocks.findMany.mockImplementation(async () => stored);
  mocks.getPost.mockImplementation(async (id: string) => byId.get(id) ?? null);
  mocks.getEggheadToken.mockResolvedValue("token");
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  vi.stubGlobal("fetch", mocks.fetch);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("the single editor action still mirrors a default-mode add exactly once", async () => {
  signIn("alice", "contributor");
  await addResourceToResource({ parentResourceId: "course_a", resource: { id: "lesson_a" } });
  expect(mocks.edgeInsert).toHaveBeenCalledTimes(1);
  expect(mocks.patchIndex).toHaveBeenCalledWith("100", expect.objectContaining({ belongs_to_resource: 10 }));
  expect(egghead()).toEqual([expect.objectContaining({ url: expect.stringContaining("/playlists/10/items/add") })]);
});

it("the Rails helpers cannot load a token or fetch in CB mode", async () => {
  vi.stubEnv("BUILDER_CB_POSTS", "true");
  vi.stubEnv("BUILDER_CB_INDEX", "true");
  signIn("alice", "contributor");
  const item = { parentResourceId: "course_a", resourceId: "lesson_a" };
  await addEggheadLessonToPlaylist(item);
  await removeEggheadLessonFromPlaylist(item);
  expect(mocks.getEggheadToken).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

describe("addEggheadLessonToPlaylist checks both stored rows (sec-20261214-041)", () => {
  it("refuses adding your lesson to someone else's playlist, with no egghead call", async () => {
    signIn("alice", "contributor");
    await expect(
      fromClient(addEggheadLessonToPlaylist, { parentResourceId: "course_b", resourceId: "lesson_a" }),
    ).rejects.toThrow("Unauthorized");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refuses adding someone else's lesson to your playlist", async () => {
    signIn("alice", "contributor");
    await expect(
      fromClient(addEggheadLessonToPlaylist, { parentResourceId: "course_a", resourceId: "lesson_b" }),
    ).rejects.toThrow("Unauthorized");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refuses raw egghead ids from the client (the old input shape)", async () => {
    signIn("alice", "contributor");
    await expect(
      fromClient(addEggheadLessonToPlaylist, { eggheadPlaylistId: "20", eggheadLessonId: "100" }),
    ).rejects.toThrow("Invalid playlist item");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("adds your own lesson to your own playlist using the stored egghead ids", async () => {
    signIn("alice", "contributor");
    await fromClient(addEggheadLessonToPlaylist, { parentResourceId: "course_a", resourceId: "lesson_a" });
    expect(egghead()).toEqual([
      expect.objectContaining({
        url: expect.stringContaining("/playlists/10/items/add"),
        body: expect.objectContaining({
          tracklistable: expect.objectContaining({ tracklistable_id: 100 }),
        }),
      }),
    ]);
  });

  it("lets an admin add anyone's lesson to anyone's playlist", async () => {
    signIn("admin-user", "admin");
    await fromClient(addEggheadLessonToPlaylist, { parentResourceId: "course_b", resourceId: "lesson_a" });
    expect(egghead()[0]?.url).toContain("/playlists/20/items/add");
  });
});

describe("removing a lesson from a playlist checks both stored rows", () => {
  it("refuses removing your lesson from someone else's playlist, with no egghead call", async () => {
    signIn("alice", "contributor");
    await expect(
      fromClient(removeEggheadLessonFromPlaylist, { parentResourceId: "course_b", resourceId: "lesson_a" }),
    ).rejects.toThrow("Unauthorized");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("removePostFromCoursePost refuses someone else's lesson in your course before deleting the edge", async () => {
    signIn("alice", "contributor");
    await expect(
      removePostFromCoursePost({ postId: "lesson_b", resourceOfId: "course_a" }),
    ).rejects.toThrow("Unauthorized");
    expect(mocks.edgeDelete).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("removes your own lesson from your own course and its egghead playlist", async () => {
    signIn("alice", "contributor");
    await removePostFromCoursePost({ postId: "lesson_a", resourceOfId: "course_a" });
    expect(mocks.edgeDelete).toHaveBeenCalledTimes(1);
    expect(egghead()).toEqual([
      expect.objectContaining({ url: expect.stringContaining("/playlists/10/items/remove") }),
    ]);
  });
});
