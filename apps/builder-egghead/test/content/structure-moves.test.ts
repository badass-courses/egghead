import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  transaction: vi.fn(),
  edgeWrite: vi.fn(),
  eggheadPgQuery: vi.fn(),
  refresh: vi.fn(),
  refreshPost: vi.fn(),
  getPost: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/require-editor", () => ({
  requireCanManageResource: vi.fn(),
  requireContentEditor: vi.fn(),
}));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.eggheadPgQuery }));
vi.mock("@/db", () => {
  const edgeUpdate = () => ({ set: () => ({ where: mocks.edgeWrite }) });
  return {
    db: {
      query: {
        contentResource: { findMany: mocks.findMany, findFirst: mocks.findFirst },
      },
      transaction: mocks.transaction.mockImplementation(async (fn: (trx: unknown) => unknown) =>
        fn({ update: edgeUpdate }),
      ),
      update: edgeUpdate,
    },
  };
});
vi.mock("@/lib/egghead", () => ({ EGGHEAD_API_V1_BASE_URL: "", getEggheadToken: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({
  updatePostInTypeSense: vi.fn(),
  refreshCourseChildren: mocks.refresh,
  refreshPostInTypeSense: mocks.refreshPost,
}));
vi.mock("@/lib/posts/read", () => ({ getPost: mocks.getPost }));
import {
  updateResourcePosition,
  updateResourcePositions,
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

const row = (id: string, createdById: string, postType = "lesson") => ({
  id,
  type: "post",
  createdById,
  deletedAt: null,
  fields: { title: id, slug: `${id}~x`, state: "draft", postType, eggheadLessonId: 1 },
});
const rows = [
  row("course_a", "alice", "course"),
  row("lesson_a1", "alice"),
  row("lesson_a2", "alice"),
  row("section_a", "alice"),
  row("course_b", "bob", "course"),
  row("lesson_b1", "bob"),
  row("section_b", "bob"),
];
const move = (current: string, parent: string, resource: string, position = 0, children?: unknown[]) => ({
  currentParentResourceId: current,
  parentResourceId: parent,
  resourceId: resource,
  position,
  ...(children ? { children } : {}),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
  vi.stubEnv("BUILDER_STRUCTURE_PAUSED", undefined);
  mocks.findMany.mockImplementation(async () => rows);
  mocks.getPost.mockResolvedValue(null);
});

const expectNoWrites = () => {
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.edgeWrite).not.toHaveBeenCalled();
  expect(mocks.eggheadPgQuery).not.toHaveBeenCalled();
};

describe("updateResourcePositions checks every affected row (sec-20261214-041)", () => {
  it("refuses moving your lesson into someone else's playlist and writes nothing", async () => {
    signIn("alice", "contributor");
    await expect(
      updateResourcePositions([move("course_a", "course_b", "lesson_a1")]),
    ).rejects.toThrow("Unauthorized");
    expectNoWrites();
  });

  it("refuses moving someone else's lesson out of their playlist into yours", async () => {
    signIn("alice", "contributor");
    await expect(
      updateResourcePositions([move("course_b", "course_a", "lesson_b1")]),
    ).rejects.toThrow("Unauthorized");
    expectNoWrites();
  });

  it("refuses the whole batch when one nested child targets someone else's section", async () => {
    signIn("alice", "contributor");
    await expect(
      updateResourcePositions([
        move("course_a", "course_a", "lesson_a1", 0),
        move("course_a", "course_a", "section_a", 1, [move("section_a", "section_b", "lesson_a2")]),
      ]),
    ).rejects.toThrow("Unauthorized");
    expectNoWrites();
  });

  it("refuses a move that names a row that does not exist", async () => {
    signIn("alice", "contributor");
    await expect(
      updateResourcePositions([move("course_a", "course_a", "lesson_missing")]),
    ).rejects.toThrow("Content row not found");
    expectNoWrites();
  });

  it("refuses a signed-out caller", async () => {
    mocks.session.mockResolvedValue({ session: null, ability: getAbility() });
    await expect(
      updateResourcePositions([move("course_a", "course_a", "lesson_a1")]),
    ).rejects.toThrow("Unauthorized");
    expectNoWrites();
  });

  it("lets a contributor reorder their own playlist, children included", async () => {
    signIn("alice", "contributor");
    await updateResourcePositions([
      move("course_a", "course_a", "lesson_a1", 1),
      move("course_a", "course_a", "section_a", 0, [move("section_a", "section_a", "lesson_a2")]),
    ]);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.edgeWrite).toHaveBeenCalledTimes(3);
  });

  it("lets an admin move a lesson between anyone's playlists", async () => {
    signIn("admin-user", "admin");
    await updateResourcePositions([move("course_a", "course_b", "lesson_a1")]);
    expect(mocks.edgeWrite).toHaveBeenCalledTimes(1);
  });
});

describe("updateResourcePosition (single move) uses the same check", () => {
  it("refuses moving into someone else's playlist", async () => {
    signIn("alice", "contributor");
    await expect(
      updateResourcePosition(move("course_a", "course_b", "lesson_a1")),
    ).rejects.toThrow("Unauthorized");
    expect(mocks.edgeWrite).not.toHaveBeenCalled();
  });

  it("lets the owner move within their own playlist", async () => {
    signIn("alice", "contributor");
    await updateResourcePosition(move("course_a", "course_a", "lesson_a1", 2));
    expect(mocks.edgeWrite).toHaveBeenCalledTimes(1);
  });
});


afterEach(() => { vi.unstubAllEnvs(); });

it("still mirrors stored tracklist IDs in default mode", async () => {
  signIn("alice", "contributor");
  mocks.getPost.mockResolvedValue({ fields: { eggheadPlaylistId: 10 } });
  mocks.findFirst.mockResolvedValue({ fields: { eggheadLessonId: 20 } });
  await updateResourcePositions([move("course_a", "course_a", "lesson_a1", 3)]);
  expect(mocks.eggheadPgQuery).toHaveBeenCalledWith(expect.stringContaining("UPDATE tracklists"), [3, 20, 10]);
});

describe("CB-only structure", () => {
  beforeEach(() => {
    vi.stubEnv("BUILDER_CB_POSTS", "true");
    vi.stubEnv("BUILDER_CB_INDEX", "true");
    signIn("alice", "contributor");
  });
  it("refuses a forbidden grandchild before writing even the first valid move", async () => {
    await expect(updateResourcePositions([
      move("course_a", "course_a", "lesson_a1"),
      move("course_a", "course_a", "section_a", 1, [
        move("section_a", "course_a", "lesson_a2", 0, [move("course_a", "section_b", "lesson_a1")]),
      ]),
    ])).rejects.toThrow("Unauthorized");
    expectNoWrites();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("propagates a refresh failure after attempting both parents without a PG fallback", async () => {
    mocks.refresh.mockRejectedValueOnce(new Error("staged index failed"));
    await expect(updateResourcePositions([move("course_a", "section_a", "lesson_a1")]))
      .rejects.toThrow("staged index failed");
    expect(mocks.edgeWrite).toHaveBeenCalledOnce();
    expect(mocks.refreshPost.mock.calls).toEqual([["lesson_a1"]]);
    expect(mocks.refresh.mock.calls).toEqual([["course_a"], ["section_a"]]);
    expect(mocks.eggheadPgQuery).not.toHaveBeenCalled();
    expect(mocks.getPost).not.toHaveBeenCalled();
  });
});
