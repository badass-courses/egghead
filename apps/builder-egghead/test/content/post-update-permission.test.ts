import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  getPost: vi.fn(),
  write: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/require-editor", () => ({ requireCanManageResource: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/egghead", () => ({
  getEggheadUserProfile: vi.fn(),
  syncEggheadResourceInstructor: vi.fn(),
  writeLegacyTaggingsToEgghead: vi.fn(),
}));
vi.mock("@/lib/posts-new-query", () => ({
  usesCourseBuilderPosts: () => false,
  writeNewPostToDatabase: vi.fn(),
}));
vi.mock("@/lib/posts/read", () => ({ getPost: mocks.getPost }));
vi.mock("@/lib/posts/write-internal", () => ({
  deletePostFromDatabase: vi.fn(),
  writePostUpdateToDatabase: mocks.write,
}));
import { PostUpdateSchema, type PostUpdate } from "../../src/lib/posts";
import { updatePost, updatePostInstructor } from "../../src/lib/posts/write";

// The action arrives over the wire from the client, so a hostile caller can
// send any string; Reflect.apply calls the action with untyped arguments.
const updatePostFromClient = (input: PostUpdate, action: string): Promise<unknown> =>
  Promise.resolve(Reflect.apply(updatePost, undefined, [input, action]));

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

const ownersLesson = {
  id: "post_1",
  type: "post",
  createdById: "owner",
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields: {
    title: "Paid lesson",
    slug: "paid-lesson~abc",
    state: "published",
    visibility: "public",
    access: "pro",
    eggheadLessonId: 123,
  },
};
const flipToFree = PostUpdateSchema.parse({
  id: "post_1",
  fields: { title: "Paid lesson", state: "published", visibility: "public", access: "free" },
});

describe("updatePost parses the action and checks update on the row (sec-20261214-041)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPost.mockResolvedValue(ownersLesson);
    mocks.write.mockResolvedValue(ownersLesson);
  });

  it("refuses a contributor sending 'create' for someone else's post, and writes nothing", async () => {
    signIn("other-contributor", "contributor");
    await expect(updatePostFromClient(flipToFree, "create")).rejects.toThrow("Unauthorized");
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("refuses a contributor sending 'update' or 'save' for someone else's post", async () => {
    signIn("other-contributor", "contributor");
    await expect(updatePostFromClient(flipToFree, "update")).rejects.toThrow("Unauthorized");
    await expect(updatePost(flipToFree, "save")).rejects.toThrow("Unauthorized");
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("refuses an action outside PostActionSchema even from the owner", async () => {
    signIn("owner", "contributor");
    await expect(updatePostFromClient(flipToFree, "create")).rejects.toThrow("Unauthorized");
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("refuses owner reassignment before reading or writing the post", async () => {
    signIn("owner", "contributor");
    await expect(updatePostInstructor("post_1", "other")).rejects.toThrow("Unauthorized");
    expect(mocks.getPost).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("lets the owner save and publish their own post", async () => {
    signIn("owner", "contributor");
    await updatePost(flipToFree, "save");
    await updatePost(flipToFree, "publish");
    expect(mocks.write).toHaveBeenCalledTimes(2);
    expect(mocks.write).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "publish", updatedById: "owner" }),
    );
  });

  it("lets an admin save anyone's post", async () => {
    signIn("admin-user", "admin");
    await updatePost(flipToFree, "save");
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });
});
