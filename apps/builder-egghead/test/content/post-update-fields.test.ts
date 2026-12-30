import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  getPost: vi.fn(),
  findVideo: vi.fn(),
  updateFields: vi.fn(),
  getVideoResource: vi.fn(),
  updateEggheadLesson: vi.fn(),
  updateEggheadPlaylist: vi.fn(),
  published: vi.fn(),
  cleared: vi.fn(),
  copyVersion: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.session }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: vi.fn() }));
vi.mock("@/db", () => ({
  db: { query: { contentResource: { findFirst: mocks.findVideo } } },
  courseBuilderAdapter: {
    getVideoResource: mocks.getVideoResource,
  },
}));
vi.mock("@/lib/posts/save-fields", () => ({ savePostFields: mocks.updateFields }));
vi.mock("@/lib/egghead", () => ({
  getEggheadUserProfile: async () => ({ id: 77 }),
  syncEggheadResourceInstructor: vi.fn(),
  writeLegacyTaggingsToEgghead: vi.fn(),
  clearLessonPublishedAt: mocks.cleared,
  clearPlaylistPublishedAt: vi.fn(),
  createEggheadLessonVersion: mocks.copyVersion,
  determineEggheadAccess: vi.fn(async (access: string) => access === "pro"),
  determineEggheadLessonState: vi.fn(async () => "approved"),
  determineEggheadVisibilityState: vi.fn(async () => "indexed"),
  setLessonPublishedAt: mocks.published,
  setPlaylistPublishedAt: vi.fn(),
  updateEggheadLesson: mocks.updateEggheadLesson,
  updateEggheadPlaylist: mocks.updateEggheadPlaylist,
}));
vi.mock("@/lib/posts-version-query", () => ({ createNewPostVersion: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({ upsertPostToTypeSense: vi.fn() }));
vi.mock("@coursebuilder/video-processing/mux", () => ({ getMuxAsset: vi.fn(async () => null) }));
vi.mock("@/lib/posts/read", () => ({ getPost: mocks.getPost }));
import { PostUpdateSchema, type PostUpdate } from "../../src/lib/posts";
import { NextRequest } from "next/server";
import { PUT } from "@/app/api/posts/route";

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
  mocks.session.mockResolvedValue({ user, ability: getAbility({ user }) });
};

const STORED_LESSON_ID = 123;
const FOREIGN_LESSON_ID = 999;
const FOREIGN_PLAYLIST_ID = 555;

const ownPost = {
  id: "post_1",
  type: "post",
  createdById: "owner",
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  currentVersionId: null,
  fields: {
    title: "My lesson",
    slug: "my-lesson~abc",
    body: "old body",
    state: "published",
    visibility: "public",
    access: "pro",
    postType: "lesson",
    eggheadLessonId: STORED_LESSON_ID,
  },
  resources: [
    {
      resourceId: "video_own",
      resourceOfId: "post_1",
      position: 0,
      resource: { id: "video_own", type: "videoResource", fields: {} },
    },
  ],
};

const videoRow = (id: string, createdById: string) => ({
  id,
  type: "videoResource",
  createdById,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields: { state: "ready" },
});

async function saveFromClient(body: object, action = "save") {
  const response = await PUT(new NextRequest("https://builder.test/api/posts?action=" + action, {
    method: "PUT",
    body: JSON.stringify(body),
  }));
  if (response.status === 400) throw new Error("Invalid post update");
  expect(response.status).toBe(200);
  return response.json();
}

const edit = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: "post_1",
  fields: { title: "My lesson", body: "new body", ...fields },
  ...extra,
});

const storedFields = () => mocks.updateFields.mock.lastCall?.[1];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("BUILDER_CB_POSTS", undefined);
  vi.stubEnv("BUILDER_PUBLISHING_PAUSED", undefined);
  mocks.getPost.mockResolvedValue(ownPost);
  mocks.updateFields.mockResolvedValue(ownPost);
  mocks.getVideoResource.mockResolvedValue({ muxPlaybackId: "playback" });
  mocks.findVideo.mockResolvedValue(undefined);
  signIn("owner", "contributor");
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("PUT keeps server-owned fields from the stored row (sec-20261214-041)", () => {
  it("ignores a planted eggheadLessonId: it isn't stored, no egghead write targets the foreign lesson", async () => {
    await saveFromClient(edit({ eggheadLessonId: FOREIGN_LESSON_ID }));

    expect(storedFields()).not.toHaveProperty("eggheadLessonId");
    expect(mocks.updateEggheadLesson).toHaveBeenCalledWith(
      expect.objectContaining({ eggheadLessonId: STORED_LESSON_ID }),
    );
    for (const [arg] of mocks.updateEggheadLesson.mock.calls) {
      expect(arg.eggheadLessonId).not.toBe(FOREIGN_LESSON_ID);
    }
  });

  it("ignores a planted eggheadPlaylistId", async () => {
    await saveFromClient(edit({ eggheadPlaylistId: FOREIGN_PLAYLIST_ID }));

    expect(storedFields()).not.toHaveProperty("eggheadPlaylistId");
    expect(mocks.updateEggheadPlaylist).not.toHaveBeenCalled();
  });

  it("ignores a foreign videoResourceId and keeps the attached video for the HLS url", async () => {
    mocks.findVideo.mockResolvedValue(videoRow("video_foreign", "someone-else"));

    await saveFromClient(edit({}, { videoResourceId: "video_foreign" }));

    expect(mocks.getVideoResource).toHaveBeenCalledWith("video_own");
    expect(mocks.getVideoResource).not.toHaveBeenCalledWith("video_foreign");
  });

  it("accepts an unattached video the caller owns", async () => {
    mocks.findVideo.mockResolvedValue(videoRow("video_mine", "owner"));

    await saveFromClient(edit({}, { videoResourceId: "video_mine" }));

    expect(mocks.getVideoResource).toHaveBeenCalledWith("video_mine");
  });

  it("stores the legitimate edits and nothing that wasn't sent", async () => {
    const formEdit: PostUpdate = PostUpdateSchema.parse(
      edit({ title: "Renamed lesson", description: "new description", github: "https://github.com/x/y", access: "free" }),
    );
    await saveFromClient({ ...formEdit, fields: { ...formEdit.fields, state: undefined } });

    // The stored row keeps everything else: these go over it (save-fields.ts).
    expect(storedFields()).toMatchObject({
      title: "Renamed lesson",
      body: "new body",
      description: "new description",
      github: "https://github.com/x/y",
      access: "free",
    });
    expect(storedFields()).not.toHaveProperty("state");
    expect(storedFields()).not.toHaveProperty("summary");
    expect(storedFields()).not.toHaveProperty("eggheadLessonId");
  });
});

it("a save takes the spaces around an old title away, and the page keeps its address", async () => {
  const fields = { ...ownPost.fields, title: "Its title ", slug: "its-first-address" };
  mocks.getPost.mockResolvedValue({ ...ownPost, fields });
  await saveFromClient({ id: "post_1", fields: { title: "Its title ", body: "new body" } });
  expect(storedFields()).toMatchObject({ title: "Its title", slug: "its-first-address", body: "new body" });
  mocks.updateFields.mockClear();
  await expect(saveFromClient({ id: "post_1", fields: { title: "   " } })).rejects.toThrow("Invalid post update");
  expect(mocks.updateFields).not.toHaveBeenCalled();
});

it("leaves the text in Rails alone when none was sent, and empties it when that was", async () => {
  await saveFromClient({ id: "post_1", fields: { title: "Renamed lesson" } });
  expect(mocks.updateEggheadLesson.mock.lastCall?.[0]).toMatchObject({ body: "old body" });
  expect(storedFields()).not.toHaveProperty("body");
  await saveFromClient(edit({ body: null }));
  expect(mocks.updateEggheadLesson.mock.lastCall?.[0]).toMatchObject({ body: "" });
  expect(storedFields()).toMatchObject({ body: null });
});

it("keeps the default Rails publication clock and version mirror", async () => {
  const input = PostUpdateSchema.parse(edit({ state: "published" }));
  await saveFromClient(input, "publish");
  expect(mocks.published).toHaveBeenCalledWith(STORED_LESSON_ID, expect.any(String));
  expect(mocks.copyVersion).toHaveBeenCalledWith({
    eggheadLessonId: STORED_LESSON_ID,
    eggheadUserId: 77,
    versionNote: "Post metadata updated",
  });
  await saveFromClient(input, "unpublish");
  expect(mocks.cleared).toHaveBeenCalledWith(STORED_LESSON_ID);
});
