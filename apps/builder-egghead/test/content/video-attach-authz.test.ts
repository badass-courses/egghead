import { NextRequest } from "next/server";
import { getTableColumns } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

/**
 * sec-20261214-041: a video's transcript is editable through the posts it sits
 * under, so attaching a video must be checked too, or a contributor could pull
 * another author's video under their own post and then edit its transcript.
 *
 * The fake storage below evaluates the real drizzle `where` predicates (eq,
 * and, inArray over the real schema columns), so a refused attach really
 * leaves no link, and the transcript check reads whatever links exist.
 */

type Row = Record<string, unknown>;
const store = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  edges: [] as Array<Record<string, unknown>>,
}));
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  requestIdentity: vi.fn(),
  writeNewPost: vi.fn(),
  updateFields: vi.fn(),
  send: vi.fn(),
  refreshWeb: vi.fn(),
  insertLink: vi.fn(),
}));
vi.mock("@/lib/posts/refresh-web", () => ({ refreshWeb: mocks.refreshWeb }));

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("drizzle-orm")>();
  return {
    ...actual,
    eq: (col: unknown, value: unknown) => ({ op: "eq", col, value }),
    inArray: (col: unknown, values: unknown) => ({ op: "in", col, values }),
    and: (...parts: unknown[]) => ({ op: "and", parts }),
  };
});
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.requestIdentity }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: vi.fn() }));
vi.mock("@/lib/typesense/post", () => ({ updatePostInTypeSense: vi.fn() }));
vi.mock("@/lib/posts/read", () => ({ getPost: vi.fn(), getAllPostsForUser: vi.fn() }));
vi.mock("@/lib/posts/write-internal", () => ({
  deletePostFromDatabase: vi.fn(),
  writePostUpdateToDatabase: vi.fn(),
}));
vi.mock("@/lib/egghead", () => ({
  EGGHEAD_API_V1_BASE_URL: "",
  getEggheadToken: vi.fn(),
  getEggheadUserProfile: async () => ({ id: 7, instructor: { id: 70 } }),
  syncEggheadResourceInstructor: vi.fn(),
  writeLegacyTaggingsToEgghead: vi.fn(),
}));
vi.mock("@/lib/posts-new-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/posts-new-query")>()),
  writeNewPostToDatabase: mocks.writeNewPost,
}));
vi.mock("@/lib/video-resource-read", () => ({
  getPaginatedVideoResources: vi.fn(),
}));
vi.mock("@coursebuilder/core/providers/deepgram", () => ({
  srtFromTranscriptResult: () => "srt",
  wordLevelSrtFromTranscriptResult: () => "word-srt",
  transcriptAsParagraphsWithTimestamps: () => "transcript",
}));
vi.mock("@/db", () => {
  const table = (t: unknown) => (t === contentResourceResource ? store.edges : [...store.rows.values()]);
  const withResources = (row: Row | undefined, opts: { with?: { resources?: boolean } }) =>
    row && opts.with?.resources
      ? { ...row, resources: store.edges.filter((e) => e.resourceOfId === row.id) }
      : row;
  const rowsQuery = {
    findFirst: async (opts: { where?: unknown; with?: { resources?: boolean } }) =>
      withResources([...store.rows.values()].find((r) => matches(r, opts.where)), opts),
    findMany: async (opts: { where?: unknown }) => [...store.rows.values()].filter((r) => matches(r, opts.where)),
  };
  const edgesQuery = {
    findFirst: async (opts: { where?: unknown }) => store.edges.find((e) => matches(e, opts.where)),
    findMany: async (opts: { where?: unknown }) => store.edges.filter((e) => matches(e, opts.where)).map((edge) => ({ ...edge, resource: store.rows.get(String(edge.resourceId)) })),
  };
  return {
    db: {
      async transaction(work: (tx: unknown) => Promise<unknown>) {
        const previous = [...store.edges];
        try {
          return await work(this);
        } catch (error) {
          store.edges.splice(0, store.edges.length, ...previous);
          throw error;
        }
      },
      query: { contentResource: rowsQuery, contentResourceResource: edgesQuery },
      insert: (t: unknown) => ({
        values: async (values: Row) => {
          if (t === contentResourceResource) {
            mocks.insertLink();
            store.edges.push(values);
          } else if (typeof values.id === "string") store.rows.set(values.id, values);
          return {};
        },
      }),
      delete: (t: unknown) => ({
        where: async (where: unknown) => {
          const keep = table(t).filter((e) => !matches(e, where));
          store.edges.splice(0, store.edges.length, ...keep);
          return {};
        },
      }),
    },
    courseBuilderAdapter: { updateContentResourceFields: mocks.updateFields },
  };
});

import { contentResource, contentResourceResource } from "../../src/db/schema";
import { POST as createPostApi } from "../../src/app/api/posts/route";
import { addResourceToResource } from "../../src/lib/posts/playlists";
import { createPost } from "../../src/lib/posts/write";
import { updateTranscript } from "../../src/lib/transcript-actions";
import type { DeepgramResponse } from "../../src/lib/transcript-deepgram-response";
import {
  attachVideoResourceToPost,
  detachVideoResourceFromPost,
} from "../../src/lib/video-resource-attachments";
import { POST as uploadNew } from "../../src/app/api/uploads/new/route";
import { videoResourceRouter } from "../../src/trpc/api/routers/videoResource";
import { createCallerFactory, createTRPCContext } from "../../src/trpc/api/trpc";
import { ourFileRouter } from "../../src/uploadthing/core";
import { VIDEO_UPLOADED_EVENT } from "@coursebuilder/core/events/video";
import { videoUploaded } from "@coursebuilder/video-processing/functions/video-uploaded";

const columnKeys = new Map<unknown, string>([
  ...Object.entries(getTableColumns(contentResource)).map(([key, col]): [unknown, string] => [col, key]),
  ...Object.entries(getTableColumns(contentResourceResource)).map(([key, col]): [unknown, string] => [col, key]),
]);
const isRecord = (v: unknown): v is Row => typeof v === "object" && v !== null;
/** Evaluates an eq/and/inArray predicate over the schema columns; a raw sql expression isn't modelled. */
function matches(row: Row, where: unknown): boolean {
  if (!isRecord(where)) return true;
  if (where.op === "and" && Array.isArray(where.parts)) return where.parts.every((p) => matches(row, p));
  const key = columnKeys.get(where.col);
  if (key === undefined) return true;
  if (where.op === "eq") return row[key] === where.value;
  if (where.op === "in" && Array.isArray(where.values)) return where.values.includes(row[key]);
  return true;
}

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
  const user = { id, email: `${id}@example.test`, name: `Person ${id}`, roles: [role(roleName)] };
  const ability = getAbility({ user });
  mocks.session.mockResolvedValue({ session: { user }, ability });
  mocks.requestIdentity.mockResolvedValue({ user, ability });
};
const row = (id: string, type: string, createdById: string, fields: Row = {}) => ({
  id,
  type,
  createdById,
  organizationId: null,
  createdByOrganizationMembershipId: null,
  currentVersionId: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields: { title: id, slug: `${id}~x`, state: "draft", visibility: "unlisted", ...fields },
});
const link = (resourceOfId: string, resourceId: string) => store.edges.push({ resourceOfId, resourceId, position: 0 });

const word = { word: "hi", start: 0, end: 1, confidence: 1, punctuated_word: "Hi" };
const transcript: DeepgramResponse = {
  deepgramResults: {
    channels: [{ alternatives: [{ transcript: "Hi", words: [word] }] }],
    utterances: [
      { id: "u1", start: 0, end: 1, confidence: 1, channel: 0, transcript: "Hi", words: [word] },
    ],
  },
};

const linksTo = (videoId: string) => store.edges.filter((e) => e.resourceId === videoId).map((e) => e.resourceOfId);

beforeEach(() => {
  vi.clearAllMocks();
  store.rows.clear();
  store.edges.length = 0;
  for (const r of [
    row("post_a", "post", "alice", { postType: "lesson" }),
    row("post_b", "post", "bob", { postType: "lesson" }),
    row("section_a", "section", "alice"),
    // Stored videos already have a Mux asset, so the upload handler's
    // duplicate fallback never calls Mux in these tests.
    row("video_a", "videoResource", "alice", { muxAssetId: "mux_a" }),
    row("video_loose_a", "videoResource", "alice", { muxAssetId: "mux_la" }),
    row("video_b", "videoResource", "bob", { muxAssetId: "mux_b" }),
  ]) {
    store.rows.set(r.id, r);
  }
  link("post_a", "video_a");
  link("post_b", "video_b");
  // createPost's writer: the new post row and, like the real one, a link to
  // the video it was given.
  mocks.writeNewPost.mockImplementation(async (input: { createdById: string; videoResourceId?: string }) => {
    const post = row(`post_new_${store.rows.size}`, "post", input.createdById, { postType: "lesson" });
    store.rows.set(post.id, post);
    if (input.videoResourceId) link(post.id, input.videoResourceId);
    return post;
  });
  mocks.send.mockResolvedValue({ ids: [] });
});

describe("attaching someone else's video is refused, so its transcript stays theirs", () => {
  it("addResourceToResource: bob's video can't go under alice's post, and alice still can't save its transcript", async () => {
    signIn("alice", "contributor");
    await expect(
      Promise.resolve(Reflect.apply(addResourceToResource, undefined, [{ resource: { id: "video_b" }, parentResourceId: "post_a" }])),
    ).rejects.toThrow("Unauthorized");
    expect(linksTo("video_b")).toEqual(["post_b"]);
    await expect(updateTranscript("video_b", transcript)).rejects.toThrow("Unauthorized");
    expect(mocks.updateFields).not.toHaveBeenCalled();
  });

  it("addResourceToResource trusts only the ids, not the caller's object", async () => {
    signIn("alice", "contributor");
    const forged = { id: "video_b", type: "post", createdById: "alice", fields: { postType: "lesson" } };
    await expect(
      Promise.resolve(Reflect.apply(addResourceToResource, undefined, [{ resource: forged, parentResourceId: "post_a" }])),
    ).rejects.toThrow("Unauthorized");
    expect(linksTo("video_b")).toEqual(["post_b"]);
  });

  it("addResourceToResource finds the parent by exact id, not a fuzzy match", async () => {
    signIn("alice", "contributor");
    await expect(
      Promise.resolve(Reflect.apply(addResourceToResource, undefined, [{ resource: { id: "video_loose_a" }, parentResourceId: "a" }])),
    ).rejects.toThrow("Unauthorized");
    expect(linksTo("video_loose_a")).toEqual([]);
  });

  it("createPost: a post can't be created with bob's video, and alice can't save its transcript", async () => {
    signIn("alice", "contributor");
    await expect(createPost({ title: "Mine now", postType: "lesson", videoResourceId: "video_b" })).rejects.toThrow(
      "Unauthorized",
    );
    expect(mocks.writeNewPost).not.toHaveBeenCalled();
    expect(linksTo("video_b")).toEqual(["post_b"]);
    await expect(updateTranscript("video_b", transcript)).rejects.toThrow("Unauthorized");
  });

  it("POST /api/posts (device tokens) refuses bob's video with 403 and creates nothing", async () => {
    signIn("alice", "contributor");
    const response = await createPostApi(
      new NextRequest("https://builder.test/api/posts", {
        method: "POST",
        body: JSON.stringify({ title: "Mine now", postType: "lesson", videoResourceId: "video_b" }),
      }),
    );
    expect(response.status).toBe(403);
    expect(mocks.writeNewPost).not.toHaveBeenCalled();
  });

  it("keeps the previous video and sends no events if the replacement cannot be saved", async () => {
    signIn("alice", "contributor");
    mocks.insertLink.mockImplementationOnce(() => {
      throw new Error("Insert failed");
    });
    expect(await attachVideoResourceToPost("post_a", "video_loose_a")).toBe(false);
    expect(linksTo("video_a")).toEqual(["post_a"]);
    expect(linksTo("video_loose_a")).toEqual([]);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.refreshWeb.mock.calls).toEqual([[["post_a"]]]);
  });

  it("tells egghead.io once about a replaced or removed video, and nothing about a refused one", async () => {
    signIn("alice", "contributor");
    expect(await attachVideoResourceToPost("post_a", "video_loose_a")).toBe(true);
    expect(mocks.refreshWeb.mock.calls).toEqual([[["post_a"]]]);
    mocks.refreshWeb.mockClear();
    expect(await detachVideoResourceFromPost("post_a", "video_loose_a")).toBe(true);
    expect(mocks.refreshWeb.mock.calls).toEqual([[["post_a"]]]);
    mocks.refreshWeb.mockClear();
    await expect(attachVideoResourceToPost("post_a", "video_b")).rejects.toThrow("Unauthorized");
    await expect(detachVideoResourceFromPost("post_b", "video_b")).rejects.toThrow("Unauthorized");
    expect(mocks.refreshWeb).not.toHaveBeenCalled();
  });

  it("attachVideoResourceToPost refuses bob's video under alice's post", async () => {
    signIn("alice", "contributor");
    await expect(attachVideoResourceToPost("post_a", "video_b")).rejects.toThrow("Unauthorized");
    expect(linksTo("video_b")).toEqual(["post_b"]);
    expect(linksTo("video_a")).toEqual(["post_a"]);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("refuses your own video when it already sits under a post you can't update (legacy link)", async () => {
    signIn("alice", "contributor");
    link("post_b", "video_loose_a");
    await expect(
      Promise.resolve(Reflect.apply(addResourceToResource, undefined, [{ resource: { id: "video_loose_a" }, parentResourceId: "post_a" }])),
    ).rejects.toThrow("Unauthorized");
    await expect(createPost({ title: "Mine", postType: "lesson", videoResourceId: "video_loose_a" })).rejects.toThrow(
      "Unauthorized",
    );
    expect(linksTo("video_loose_a")).toEqual(["post_b"]);
  });
});

describe("owners and admins still attach", () => {
  it("alice attaches her own video through each path and can then save its transcript", async () => {
    signIn("alice", "contributor");
    await Reflect.apply(addResourceToResource, undefined, [{ resource: { id: "video_loose_a" }, parentResourceId: "post_a" }]);
    expect(linksTo("video_loose_a")).toEqual(["post_a"]);
    await updateTranscript("video_loose_a", transcript);
    expect(mocks.updateFields).toHaveBeenCalledTimes(2);

    store.edges.splice(0, store.edges.length);
    await createPost({ title: "Mine", postType: "lesson", videoResourceId: "video_loose_a" });
    expect(mocks.writeNewPost).toHaveBeenCalledWith(expect.objectContaining({ videoResourceId: "video_loose_a" }));

    store.edges.splice(0, store.edges.length);
    expect(await attachVideoResourceToPost("post_a", "video_loose_a")).toBe(true);
    expect(linksTo("video_loose_a")).toEqual(["post_a"]);
  });

  it("an admin attaches bob's video under alice's post", async () => {
    signIn("admin-user", "admin");
    await Reflect.apply(addResourceToResource, undefined, [{ resource: { id: "video_b" }, parentResourceId: "post_a" }]);
    expect(linksTo("video_b").sort()).toEqual(["post_a", "post_b"]);
    await createPost({ title: "Admin's", postType: "lesson", videoResourceId: "video_b" });
    expect(mocks.writeNewPost).toHaveBeenCalledTimes(1);
  });
});

describe("transcript saves count only stored parent posts, and need every one (Sol r1)", () => {
  it("refuses a video under a non-post resource you own plus someone else's post", async () => {
    signIn("alice", "contributor");
    link("section_a", "video_b");
    await expect(updateTranscript("video_b", transcript)).rejects.toThrow("Unauthorized");
    expect(mocks.updateFields).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("refuses a video whose only parent is a non-post resource you own", async () => {
    signIn("alice", "contributor");
    link("section_a", "video_loose_a");
    await expect(updateTranscript("video_loose_a", transcript)).rejects.toThrow("Unauthorized");
    expect(mocks.updateFields).not.toHaveBeenCalled();
  });

  it("a legacy video under both your post and another instructor's post fails closed; an admin can still save", async () => {
    link("post_a", "video_b");
    signIn("alice", "contributor");
    await expect(updateTranscript("video_b", transcript)).rejects.toThrow("Unauthorized");
    signIn("bob", "contributor");
    await expect(updateTranscript("video_b", transcript)).rejects.toThrow("Unauthorized");
    expect(mocks.updateFields).not.toHaveBeenCalled();
    signIn("admin-user", "admin");
    await updateTranscript("video_b", transcript);
    expect(mocks.updateFields).toHaveBeenCalledTimes(2);
  });

  it("the post owner still saves their video's transcript", async () => {
    signIn("alice", "contributor");
    await updateTranscript("video_a", transcript);
    expect(mocks.updateFields).toHaveBeenCalledTimes(2);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });
});

// The real `@coursebuilder/video-processing` video-uploaded handler, run on the
// fake storage through an adapter shaped like the drizzle one it calls.
const uploadAdapter = {
  createContentResource: async (input: { id: string; type: string; createdById: string; fields: Row }) => {
    if (store.rows.has(input.id)) {
      throw new Error(`Duplicate entry '${input.id}' for key 'ContentResource.PRIMARY'`);
    }
    // A Mux asset id keeps the handler from calling Mux.
    const created = row(input.id, input.type, input.createdById, { ...input.fields, muxAssetId: "mux_new" });
    store.rows.set(created.id, created);
    return created;
  },
  getVideoResource: async (id: string) => {
    const found = store.rows.get(id);
    return found?.type === "videoResource" ? found : null;
  },
  getContentResource: async (id: string) => {
    const found = store.rows.get(id);
    if (!found) return null;
    const resources = store.edges
      .filter((e) => e.resourceOfId === id)
      .map((e) => ({ ...e, resource: store.rows.get(String(e.resourceId)) }));
    return { ...found, resources };
  },
  removeResourceFromResource: async (input: { childResourceId: string; parentResourceId: string }) => {
    const keep = store.edges.filter(
      (e) => !(e.resourceId === input.childResourceId && e.resourceOfId === input.parentResourceId),
    );
    store.edges.splice(0, store.edges.length, ...keep);
  },
  addResourceToResource: async (input: { childResourceId: string; parentResourceId: string }) =>
    link(input.parentResourceId, input.childResourceId),
  updateContentResourceFields: async () => ({}),
};
const runUploadHandler = async (event: unknown) =>
  Promise.resolve(
    Reflect.apply(videoUploaded.handler, undefined, [
      {
        event,
        step: { run: async (_name: string, fn: () => unknown) => fn(), sendEvent: async () => ({}) },
        db: uploadAdapter,
        partyProvider: { broadcastMessage: async () => ({}) },
      },
    ]),
  );
const sentUploadEvents = () =>
  mocks.send.mock.calls.map(([event]) => event).filter((event) => isRecord(event) && event.name === VIDEO_UPLOADED_EVENT);
const uploadedId = (event: unknown) => {
  const data = isRecord(event) && isRecord(event.data) ? event.data : {};
  // The handler takes the id from resourceId. Without one it makes up another id
  // than the upload was told.
  expect(data).toMatchObject({ resourceId: expect.any(String), fileName: data.resourceId });
  return String(data.resourceId);
};

const uploadThroughRoute = (parentResourceId: string, name: string, idempotencyKey?: string, url = "https://files.test/upload.mp4") =>
  uploadNew(
    new NextRequest("https://builder.test/api/uploads/new", {
      method: "POST",
      body: JSON.stringify({ file: { url, name }, metadata: { parentResourceId }, idempotencyKey }),
    }),
  );
const uploadthing = ourFileRouter.videoUploader;
const uploadthingMiddleware = (parentResourceId: string) =>
  Promise.resolve(
    Reflect.apply(uploadthing.middleware, undefined, [
      { req: new Request("https://builder.test/api/uploadthing"), input: { parentResourceId }, files: [] },
    ]),
  );
const uploadthingComplete = (metadata: unknown, name: string) =>
  Promise.resolve(
    Reflect.apply(uploadthing.onUploadComplete, undefined, [
      { metadata, file: { url: "https://files.test/ut.mp4", name, key: "ut-key", size: 1 } },
    ]),
  );
const trpcCaller = async () =>
  createCallerFactory(videoResourceRouter)(await createTRPCContext({ headers: new Headers() }));

describe("fresh uploads belong to the uploader, and uploads check their parent (sec-20261214-041)", () => {
  it("/api/uploads/new: a contributor's upload is stamped with their id, then attaches through every path", async () => {
    signIn("alice", "contributor");
    expect((await uploadThroughRoute("post_a", "intro.mp4")).status).toBe(200);
    const [event] = sentUploadEvents();
    const user = isRecord(event) ? event.user : undefined;
    await runUploadHandler(event);
    const id = uploadedId(event);
    expect(store.rows.get(id)).toMatchObject({ type: "videoResource", createdById: "alice" });
    // Only the id the handler reads: no email or name in the event.
    expect(user).toEqual({ id: "alice" });
    expect(linksTo(id)).toEqual(["post_a"]);

    expect(await attachVideoResourceToPost("post_a", id)).toBe(true);
    expect(await (await trpcCaller()).attachToPost({ postId: "post_a", videoResourceId: id })).toBe(true);
    await createPost({ title: "Mine", postType: "lesson", videoResourceId: id });
    expect(mocks.writeNewPost).toHaveBeenCalledWith(expect.objectContaining({ videoResourceId: id }));
    await updateTranscript(id, transcript);
    expect(mocks.updateFields).toHaveBeenCalledWith(expect.objectContaining({ id }));
  });

  it("uses a repeatable ID only for a keyed publishing upload by the same person to the same post", async () => {
    signIn("alice", "contributor");
    const upload = async (parent = "post_a", key = "same", url?: string) =>
      (await uploadThroughRoute(parent, "intro.mp4", key, url)).json();
    try {
      vi.stubEnv("BUILDER_HEADLESS_PUBLISHING", "false");
      expect(await upload()).toEqual({ success: true });
      for (const setting of [
        "BUILDER_HEADLESS_PUBLISHING", "BUILDER_CB_POSTS", "BUILDER_CB_INDEX",
        "EGGHEAD_BUILDER_NATIVE_STAFF_LOGIN",
      ]) vi.stubEnv(setting, "true");
      expect(await (await uploadThroughRoute("post_a", "intro.mp4")).json()).toEqual({ success: true });
      expect((await uploadThroughRoute("post_a", "intro.mp4", "")).status).toBe(400);
      const first = await upload();
      expect(first.videoResourceId).toEqual(expect.any(String));
      expect(await upload()).toEqual(first);
      expect(sentUploadEvents().slice(-2).map(uploadedId)).toEqual([first.videoResourceId, first.videoResourceId]);
      expect((await uploadThroughRoute("post_b", "intro.mp4", "same")).status).toBe(403);
      const otherKey = await upload("post_a", "another");
      const otherFile = await upload("post_a", "same", "https://files.test/next.mp4");
      signIn("admin-user", "admin");
      const otherUser = await upload();
      const otherParent = await upload("post_b");
      expect(new Set([first, otherKey, otherFile, otherUser, otherParent].map((reply) => reply.videoResourceId)).size).toBe(5);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uploadthing: a contributor's upload is stamped with their id and attaches", async () => {
    signIn("alice", "contributor");
    const metadata = await uploadthingMiddleware("post_a");
    await uploadthingComplete(metadata, "intro.mp4");
    const [event] = sentUploadEvents();
    // Only the id the handler reads: no email or name in the event.
    expect(isRecord(event) ? event.user : undefined).toEqual({ id: "alice" });
    await runUploadHandler(event);
    const id = uploadedId(event);
    expect(store.rows.get(id)).toMatchObject({ type: "videoResource", createdById: "alice" });
    expect(linksTo(id)).toEqual(["post_a"]);
    expect(await attachVideoResourceToPost("post_a", id)).toBe(true);
    await createPost({ title: "Mine", postType: "lesson", videoResourceId: id });
    expect(mocks.writeNewPost).toHaveBeenCalledTimes(1);
  });

  it("refuses an upload into bob's post on both routes, before any upload event", async () => {
    signIn("alice", "contributor");
    expect((await uploadThroughRoute("post_b", "intro.mp4")).status).toBe(403);
    await expect(uploadthingMiddleware("post_b")).rejects.toThrow("Unauthorized");
    expect(sentUploadEvents()).toEqual([]);
    expect(linksTo("video_b")).toEqual(["post_b"]);
  });

  it("a forged file name can't link bob's video on either route: the server mints the id", async () => {
    signIn("alice", "contributor");
    await uploadThroughRoute("post_a", "video_b");
    const metadata = await uploadthingMiddleware("post_a");
    await uploadthingComplete(metadata, "video_b");
    const events = sentUploadEvents();
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(uploadedId(event)).not.toBe("video_b");
      await runUploadHandler(event);
    }
    expect(linksTo("video_b")).toEqual(["post_b"]);
    expect(store.rows.get("video_b")).toMatchObject({ createdById: "bob" });
  });
});

describe("owner and admin attach through the device-token route and the real tRPC procedure (Sol r2)", () => {
  const createThroughApi = (videoResourceId: string) =>
    createPostApi(
      new NextRequest("https://builder.test/api/posts", {
        method: "POST",
        body: JSON.stringify({ title: "Through the API", postType: "lesson", videoResourceId }),
      }),
    );

  it("POST /api/posts: the owner creates a post with their video, and the link is stored", async () => {
    signIn("alice", "contributor");
    const response = await createThroughApi("video_loose_a");
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(linksTo("video_loose_a")).toEqual([created.id]);
  });

  it("POST /api/posts: an admin creates a post with bob's video", async () => {
    signIn("admin-user", "admin");
    const response = await createThroughApi("video_b");
    expect(response.status).toBe(201);
    expect(linksTo("video_b")).toContain((await response.json()).id);
  });

  it("tRPC attachToPost: the owner attaches, a contributor can't take bob's video, an admin can", async () => {
    signIn("alice", "contributor");
    expect(await (await trpcCaller()).attachToPost({ postId: "post_a", videoResourceId: "video_loose_a" })).toBe(true);
    expect(linksTo("video_loose_a")).toEqual(["post_a"]);
    await expect(
      (await trpcCaller()).attachToPost({ postId: "post_a", videoResourceId: "video_b" }),
    ).rejects.toThrow("Unauthorized");
    expect(linksTo("video_b")).toEqual(["post_b"]);

    signIn("admin-user", "admin");
    expect(await (await trpcCaller()).attachToPost({ postId: "post_a", videoResourceId: "video_b" })).toBe(true);
    expect(linksTo("video_b").sort()).toEqual(["post_a", "post_b"]);
  });
});
