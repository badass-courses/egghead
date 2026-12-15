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
}));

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
vi.mock("@/lib/posts-new-query", () => ({ writeNewPostToDatabase: mocks.writeNewPost }));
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
    findMany: async (opts: { where?: unknown }) => store.edges.filter((e) => matches(e, opts.where)),
  };
  return {
    db: {
      query: { contentResource: rowsQuery, contentResourceResource: edgesQuery },
      insert: (t: unknown) => ({
        values: async (values: Row) => {
          if (t === contentResourceResource) store.edges.push(values);
          else if (typeof values.id === "string") store.rows.set(values.id, values);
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
import { attachVideoResourceToPost } from "../../src/lib/video-resource-attachments";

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
  const user = { id, roles: [role(roleName)] };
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
    row("video_a", "videoResource", "alice"),
    row("video_loose_a", "videoResource", "alice"),
    row("video_b", "videoResource", "bob"),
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
