import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAbility } from "../../src/ability";
import {
  contentContributions,
  contentResource,
  contentResourceResource,
  contentResourceTag,
  contentResourceVersion,
} from "../../src/db/schema";
import { POST } from "../../src/app/api/posts/route";
import { generateContentHash, PostSchema } from "../../src/lib/posts";
import {
  addTagToPost,
  createPost,
  removeTagFromPost,
  setPrimaryTagToPost,
  updatePostInstructor,
} from "../../src/lib/posts/write";
import {
  refreshPostInTypeSense,
  updatePostInTypeSense,
  upsertPostToTypeSense,
} from "../../src/lib/typesense/post";
import { EGGHEAD_TYPESENSE_COLLECTION_SCHEMA } from "@egghead/core/typesense-schema";
import { fakeOldIndex } from "./fake-old-index";

const mocks = vi.hoisted(() => ({
  blocked: vi.fn(() => {
    throw new Error("Rails disabled");
  }),
  session: vi.fn(),
  device: vi.fn(),
  send: vi.fn(),
  profile: vi.fn(),
  legacyResource: vi.fn(),
  collections: vi.fn(),
  retrieve: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn(), revalidatePath: vi.fn() }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.device }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));
vi.hoisted(() => {
  if (!process.env.SWITCHB_REHEARSAL)
    vi.doMock("@/db/eggheadPostgres", () => ({
      eggheadPgQuery: mocks.blocked,
      getEggheadPostgresClient: mocks.blocked,
    }));
});
vi.mock("@/lib/egghead", () => ({
  getEggheadUserProfile: mocks.profile,
  getEggheadResource: mocks.legacyResource,
  createEggheadLesson: mocks.blocked,
  createEggheadCourse: mocks.blocked,
  createEggheadLessonVersion: mocks.blocked,
  syncEggheadResourceInstructor: mocks.blocked,
  writeLegacyTaggingsToEgghead: mocks.blocked,
}));
vi.mock("@/lib/posts/read", () => ({ getPost: mocks.blocked, getCoursesForPost: async () => [] }));
vi.mock("@/lib/posts/write-internal", () => ({}));
vi.mock("@/lib/typesense/client", () => ({
  createTypesenseClient: () => ({ collections: mocks.collections }),
  getTypesenseCollectionName: () => "lessons",
}));

// Evaluate the writer's predicates over synthetic rows. Transactions commit
// their own copy only on success, so a failed final insert tests rollback.
type Row = Record<string, unknown>;
type Predicate = (row: Row) => boolean;
type Query = { where: Predicate };
vi.mock("drizzle-orm", async (original) => ({
  ...(await original<typeof import("drizzle-orm")>()),
  eq: (column: { name: string }, value: unknown) => (row: Row) => row[column.name] === value,
  isNull: (column: { name: string }) => (row: Row) => row[column.name] == null,
  and:
    (...parts: Predicate[]) =>
    (row: Row) =>
      parts.every((part) => part(row)),
  inArray: (column: { name: string }, values: unknown[]) => (row: Row) => values.includes(row[column.name]),
}));
vi.mock("@/db", () => ({
  get db() {
    return database;
  },
  courseBuilderAdapter: {},
}));

const now = new Date("2026-12-01T00:00:00Z");
const defaults = {
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  organizationId: null,
  createdByOrganizationMembershipId: null,
  active: true,
};
const users = Object.entries({
  writer: "Test Åuthor",
  next: "Next Author",
  revoked: "Revoked Author",
  imported: "MatÃ\u00adas HernÃ¡ndez",
}).map(([id, name]) => ({
  id,
  name,
  roles: [
    {
      active: id !== "revoked",
      deletedAt: null,
      role: { name: "contributor", active: true, deletedAt: null },
    },
  ],
}));
const tags = ["red", "blue"].map((id) => ({ id, fields: { name: id } }));
const tables = [
  contentResource,
  contentResourceResource,
  contentResourceVersion,
  contentContributions,
  contentResourceTag,
];
type Table = (typeof tables)[number];
type Store = Map<Table, Row[]>;
let store: Store;
let failWrite: Table | undefined;
const rows = (table: Table) => store.get(table) ?? [];
function storage(data: Store) {
  const table = (key: Table) => data.get(key) ?? [];
  const find = (key: Table) => ({ findMany: ({ where }: Query) => table(key).filter(where) });
  const resource = (id: unknown) => table(contentResource).find((row) => row.id === id);
  const pages = ({ where }: Query) =>
    table(contentResource)
      .filter(where)
      .map((row) => ({
        ...row,
        createdBy: users.find((user) => user.id === row.createdById),
        contributions: table(contentContributions)
          .filter((credit) => credit.contentId === row.id && credit.active && !credit.deletedAt)
          .map((credit) => ({
            ...credit,
            contributionType: { slug: credit.contributionTypeId },
            user: users.find((user) => user.id === credit.userId),
          })),
        resources: table(contentResourceResource).filter((link) => link.resourceOfId === row.id),
        tags: table(contentResourceTag)
          .filter((link) => link.contentResourceId === row.id)
          .map((link) => ({ ...link, tag: tags.find((tag) => tag.id === link.tagId) })),
      }));
  return {
    query: {
      users: { findFirst: ({ where }: Query) => users.find(where) },
      contributionTypes: {
        findFirst: ({ where }: Query) => [{ ...defaults, id: "author", slug: "author" }].find(where),
      },
      tag: { findFirst: ({ where }: Query) => tags.find(where) },
      contentResource: { findMany: pages, findFirst: (query: Query) => pages(query)[0] },
      contentResourceResource: {
        findMany: ({ where }: Query) =>
          table(contentResourceResource)
            .filter(where)
            .map((edge) => ({
              ...edge,
              resourceOf: {
                ...resource(edge.resourceOfId),
                resourceOf: table(contentResourceResource)
                  .filter((link) => link.resourceId === edge.resourceOfId)
                  .map((link) => ({ ...link, resourceOf: resource(link.resourceOfId) })),
              },
              resource: resource(edge.resourceId),
            })),
      },
      contentContributions: {
        findMany: ({ where }: Query) =>
          table(contentContributions)
            .filter(where)
            .map((credit) => ({
              ...credit,
              contributionType: { slug: credit.contributionTypeId },
            })),
      },
      contentResourceTag: find(contentResourceTag),
    },
    select: () => ({
      from: (key: Table) => ({
        // Only the old index asks this way, for the length of a lesson's video.
        innerJoin: () => ({ where: async () => [] }),
        where: (where: Predicate) => {
          const found = table(key).filter(where);
          return Object.assign(found, { for: () => found });
        },
      }),
    }),
    insert: (key: Table) => ({
      values: (value: Row) => {
        if (failWrite === key) throw new Error("insert failed");
        table(key).push({ ...defaults, ...value });
      },
    }),
    update: (key: Table) => ({
      set: (values: Row) => ({
        where: (where: Predicate) => {
          if (failWrite === key) throw new Error("update failed");
          table(key)
            .filter(where)
            .forEach((row) => Object.assign(row, values));
        },
      }),
    }),
    delete: (key: Table) => ({
      where: (where: Predicate) =>
        data.set(
          key,
          table(key).filter((row) => !where(row)),
        ),
    }),
  };
}
const database = {
  get query() {
    return storage(store).query;
  },
  get select() {
    return storage(store).select;
  },
  transaction: async (run: (tx: ReturnType<typeof storage>) => Promise<unknown>) => {
    const copy = new Map(tables.map((key) => [key, structuredClone(rows(key))] as const));
    const result = await run(storage(copy));
    store = copy;
    return result;
  },
};
function signIn(id = "writer", name = "contributor") {
  const user = { id, roles: [{ id: name, name, active: true, description: null }] };
  const ability = getAbility({ user });
  mocks.session.mockResolvedValue({ session: { user }, ability });
  mocks.device.mockResolvedValue({ user, ability });
}
const input = { title: "Synthetic lesson", postType: "lesson" } as const;
const api = (body: unknown) =>
  POST(
    new NextRequest("https://builder.test/api/posts", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
const staged = "test_migration";
const documents = new Map<string, Row>();
/** What egghead.io searches today. The new mode keeps it too. */
let old = fakeOldIndex();
const schema = {
  ...EGGHEAD_TYPESENSE_COLLECTION_SCHEMA,
  name: staged,
  // Typesense reserves id and omits it from the returned schema.
  fields: EGGHEAD_TYPESENSE_COLLECTION_SCHEMA.fields.filter((field) => field.name !== "id"),
};
function enableIndex() {
  vi.stubEnv("BUILDER_CB_INDEX", "true");
  vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", staged);
}
function published() {
  const row = {
    ...defaults,
    id: "post_stable",
    type: "post",
    createdById: "writer",
    fields: {
      ...input,
      state: "published",
      visibility: "public",
      slug: "start",
      publishedAt: now.toISOString(),
      eggheadLessonId: 123,
    },
  };
  rows(contentResource).push(row);
  return PostSchema.parse(row);
}

function sectionLesson(sectionFields?: Record<string, string>) {
  const lesson = published();
  const course = {
    ...defaults,
    id: "course",
    type: "post",
    createdById: "writer",
    fields: { ...lesson.fields, slug: "guide", postType: "course" },
  };
  rows(contentResource).push(course, { id: "section", type: "section", fields: sectionFields });
  rows(contentResourceResource).push(
    { resourceOfId: course.id, resourceId: "section", position: 1 },
    { resourceOfId: "section", resourceId: lesson.id, position: 1 },
  );
  return { lesson, course };
}

beforeEach(() => {
  vi.clearAllMocks();
  if (!process.env.SWITCHB_REHEARSAL) vi.stubGlobal("fetch", mocks.blocked);
  vi.stubEnv("BUILDER_CB_POSTS", "true");
  for (const key of [
    "BUILDER_CB_INDEX",
    "BUILDER_POST_CREATION_PAUSED",
    "BUILDER_INDEX_PAUSED",
    "BUILDER_TYPESENSE_STAGED_COLLECTION",
    // The first form of /api/posts. test/switchb/whole-way.test.ts has the other one.
    "BUILDER_HEADLESS_PUBLISHING",
  ])
    vi.stubEnv(key, undefined);
  if (process.env.SWITCHB_REHEARSAL) enableIndex();
  signIn();
  store = new Map(tables.map((key) => [key, []]));
  failWrite = undefined;
  documents.clear();
  mocks.profile.mockImplementation(mocks.blocked);
  mocks.legacyResource.mockImplementation(mocks.blocked);
  mocks.retrieve.mockResolvedValue(schema);
  old = fakeOldIndex();
  mocks.collections.mockImplementation((name: string) =>
    name === "lessons" && process.env["BUILDER_CB_INDEX"] === "true"
      ? old.collection
      : {
          retrieve: mocks.retrieve,
          documents: (id?: string) => ({
            upsert: mocks.upsert,
            search: async () => ({ hits: [] }),
            delete: () => mocks.remove(id),
          }),
        },
  );
  mocks.upsert.mockImplementation((doc: Row) => documents.set(String(doc.id), doc));
  mocks.remove.mockImplementation((id: string) => documents.delete(id));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(mocks.blocked).not.toHaveBeenCalled();
});

describe("Builder creation", () => {
  if (process.env.SWITCHB_REHEARSAL) {
    it("rollback: restores the pre-B profile gate without touching new CB records", async () => {
      const { paymentMatrix, signedCheckout } = await import("../switchb/payments");
      const { switches } = await import("../switchb/modes");
      const { usesCourseBuilderPosts } = await import("@/lib/posts-new-query");
      const [created] = await Promise.all([api(input), signedCheckout()]);
      expect(created.status).toBe(201);
      const draft = PostSchema.parse(await created.json());
      await addTagToPost(draft.id, "red");
      const snapshot = tables.map((table) => structuredClone(rows(table)));
      expect(usesCourseBuilderPosts()).toBe(true);
      for (const flag of switches) vi.stubEnv(flag, undefined);
      expect(usesCourseBuilderPosts()).toBe(false);
      // The classic profile lookup is available again. Never let the old
      // writer touch a CB-only post, even during a rollback.
      mocks.profile.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const [refused] = await Promise.all([
        api(input),
        paymentMatrix(),
        expect(createPost(input)).rejects.toThrow("instructor profile"),
      ]);
      expect(refused.status).toBe(401);
      expect(mocks.profile).toHaveBeenCalledTimes(2);
      expect(tables.map(rows)).toEqual(snapshot);
      for (const flag of switches) vi.stubEnv(flag, "true");
      expect(usesCourseBuilderPosts()).toBe(true);
      await Promise.all([removeTagFromPost(draft.id, "red"), signedCheckout()]);
      expect(rows(contentResourceTag)).toHaveLength(0);
      expect(rows(contentResource)[0]?.id).toBe(draft.id);
    });
  }

  it("keeps the legacy profile gate and numeric index key by default", async () => {
    vi.stubEnv("BUILDER_CB_POSTS", undefined);
    mocks.profile.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(createPost(input)).rejects.toThrow("instructor profile");
    expect((await api(input)).status).toBe(401);
    mocks.legacyResource.mockResolvedValueOnce({ id: 123 });
    mocks.profile.mockResolvedValueOnce({ id: 9, full_name: "Test Author" });
    await upsertPostToTypeSense(published(), "save");
    expect(mocks.collections).toHaveBeenCalledWith("lessons");
    expect(documents.has("123")).toBe(true);
  });

  it.each(["lesson", "podcast", "article", "course"] as const)(
    "creates %s through both paths with one version each",
    async (postType) => {
      rows(contentResource).push({
        ...defaults,
        type: "videoResource",
        id: "video_1",
        createdById: "writer",
      });
      const data = { ...input, postType, videoResourceId: "video_1" };
      const action = await createPost(data);
      const response = await api(data);
      expect(response.status).toBe(201);
      const device = PostSchema.parse(await response.json());
      expect(action.id).not.toBe(device.id);
      for (const post of [action, device]) {
        expect(post).toMatchObject({ createdById: "writer", fields: { state: "draft", postType } });
        expect(post.fields.access).toBe("pro");
        // Every mark. site-access.mysql.test.ts publishes a lesson that has them.
        expect(rows(contentResource).find((row) => row.id === post.id)?.fields).toMatchObject({
          accessState: "pro",
          isProContent: true,
          is_pro_content: true,
          freeAccess: false,
          free_forever: false,
          freeForever: false,
        });
        expect(post.fields.eggheadLessonId).toBeUndefined();
        expect(post.fields.eggheadPlaylistId).toBeUndefined();
        expect(post.currentVersionId).toBe(`version~${generateContentHash(post)}`);
        expect(rows(contentResourceVersion).filter((v) => v.resourceId === post.id)).toMatchObject([
          { id: post.currentVersionId, versionNumber: 1, createdById: "writer" },
        ]);
        expect(rows(contentContributions)).toContainEqual(
          expect.objectContaining({ contentId: post.id, userId: "writer", contributionTypeId: "author" }),
        );
        expect(rows(contentResourceResource)).toContainEqual(
          expect.objectContaining({ resourceOfId: post.id, resourceId: "video_1" }),
        );
      }
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.send).toHaveBeenCalledWith({ name: "post/created", data: { post: action } });
    },
  );

  it.each(["", "    "])("creates a draft on retry with a blank video ID %j", async (videoResourceId) => {
    const post = await createPost({ ...input, videoResourceId });
    expect(post.fields.state).toBe("draft");
    expect(rows(contentResourceResource)).toEqual([]);
    expect(mocks.send).toHaveBeenCalledWith({ name: "post/created", data: { post } });
  });

  it.each([
    ["", 400],
    ["    ", 403],
  ])("refuses a blank video ID %j from a program, and stores nothing", async (videoResourceId, status) => {
    expect((await api({ ...input, videoResourceId })).status).toBe(status);
    for (const table of tables) expect(rows(table)).toEqual([]);
  });

  it("rejects forged identity, foreign video, revoked author and missing permission", async () => {
    rows(contentResource).push({ ...defaults, type: "videoResource", id: "theirs", createdById: "next" });
    const forged = { ...input, createdById: "next" };
    await expect(createPost(forged)).rejects.toThrow();
    expect((await api(forged)).status).toBe(400);
    const foreign = { ...input, videoResourceId: "theirs" };
    await expect(createPost(foreign)).rejects.toThrow("Unauthorized");
    expect((await api(foreign)).status).toBe(403);
    signIn("revoked");
    expect((await api(input)).status).toBe(403);
    await expect(createPost(input)).rejects.toThrow("Ineligible");
    signIn("writer", "learner");
    expect((await api(input)).status).toBe(401);
    await expect(createPost(input)).rejects.toThrow("Unauthorized");
    expect(rows(contentResource)).toHaveLength(1);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rolls back all rows and skips the event on version failure", async () => {
    failWrite = contentResourceVersion;
    await expect(createPost(input)).rejects.toThrow("insert failed");
    expect((await api(input)).status).toBe(500);
    for (const table of tables) expect(rows(table)).toEqual([]);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("blocks a contributor from reassigning their own CB post before opening a transaction", async () => {
    vi.stubEnv("BUILDER_CB_POSTS", "true");
    const post = await createPost(input);
    rows(contentContributions).push({
      ...defaults,
      id: "coauthor",
      userId: "guest",
      contentId: post.id,
      contributionTypeId: "author",
    });
    const resources = structuredClone(rows(contentResource));
    const credits = structuredClone(rows(contentContributions));
    const transaction = vi.spyOn(database, "transaction");
    await expect(updatePostInstructor(post.id, "next")).rejects.toThrow("Unauthorized");
    expect(transaction).not.toHaveBeenCalled();
    expect(rows(contentResource)).toStrictEqual(resources);
    expect(rows(contentContributions)).toStrictEqual(credits);
  });

  it("reassigns only the owner credit and rolls back if the owner update fails", async () => {
    const post = await createPost(input);
    const editor = {
      id: "edit",
      userId: "writer",
      contentId: post.id,
      contributionTypeId: "editor",
      ...defaults,
    };
    const coauthor = { ...editor, id: "co", userId: "guest", contributionTypeId: "author" };
    rows(contentContributions).push(editor, coauthor);
    signIn("staff", "admin");
    await expect(updatePostInstructor(post.id, "revoked")).rejects.toThrow("Ineligible");
    failWrite = contentResource;
    await expect(updatePostInstructor(post.id, "next")).rejects.toThrow("update failed");
    expect(rows(contentContributions)[0]?.userId).toBe("writer");
    failWrite = undefined;
    await updatePostInstructor(post.id, "next");
    expect(rows(contentResource)[0]?.createdById).toBe("next");
    expect(rows(contentContributions)).toEqual([
      expect.objectContaining({ userId: "next" }),
      editor,
      coauthor,
    ]);
  });

  it("hands an imported post's one teacher record over, and refuses several", async () => {
    signIn("staff", "admin");
    const credit = (id: string, userId: string, contributionTypeId = "author") => ({
      ...defaults,
      id,
      userId,
      contentId: "post_stable",
      contributionTypeId,
    });
    const start = (...credits: Row[]) => {
      store = new Map(tables.map((key) => [key, []]));
      published();
      rows(contentContributions).push(...credits);
    };
    const kept = () => rows(contentContributions).map(({ userId }) => userId);
    // "writer" made the row. The record says that somebody else taught it.
    start(credit("a", "guest", "instructor"));
    await updatePostInstructor("post_stable", "next");
    expect(rows(contentContributions)).toEqual([credit("a", "next", "instructor")]);
    // Several, and one of them imported: nobody can tell which one to replace.
    start(credit("a", "guest"), credit("b", "next", "instructor"));
    await expect(updatePostInstructor("post_stable", "next")).rejects.toThrow("several teachers");
    expect(kept()).toEqual(["guest", "next"]);
    expect(rows(contentResource)[0]?.createdById).toBe("writer");
    // Coauthors.
    start(credit("a", "guest"), credit("b", "revoked"));
    await updatePostInstructor("post_stable", "next");
    expect(kept()).toEqual(["guest", "revoked", "next"]);
    // Someone who was a coauthor already takes over from the owner, and has one record.
    start(credit("a", "writer"), credit("b", "next"), credit("c", "guest"));
    await updatePostInstructor("post_stable", "next");
    expect(kept()).toEqual(["next", "guest"]);
    // Chosen again: nothing to hand over.
    await updatePostInstructor("post_stable", "next");
    expect(kept()).toEqual(["next", "guest"]);
    start(credit("a", "guest"), credit("b", "next"));
    await updatePostInstructor("post_stable", "next");
    expect(kept()).toEqual(["guest", "next"]);
    expect(rows(contentResource)[0]?.createdById).toBe("next");
  });

  it("keeps the primary tag attached from the first add to the last removal", async () => {
    const { id } = await createPost(input);
    const primary = () => rows(contentResource)[0]?.fields;
    await addTagToPost(id, "red");
    expect(primary()).toMatchObject({ primaryTagId: "red" });
    await expect(setPrimaryTagToPost(id, "blue")).rejects.toThrow("not attached");
    await addTagToPost(id, "blue");
    await setPrimaryTagToPost(id, "blue");
    await removeTagFromPost(id, "blue");
    expect(primary()).toMatchObject({ primaryTagId: "red" });
    await removeTagFromPost(id, "red");
    expect(primary()).toMatchObject({ primaryTagId: null });
    expect(rows(contentResourceTag)).toEqual([]);
  });
});

describe("staged search writes", () => {
  it("queues an unpublish behind an in-flight publish for the same ID only", async () => {
    enableIndex();
    const post = published();
    const row = rows(contentResource)[0];
    if (!row) throw new Error("Missing fixture");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mocks.upsert.mockImplementationOnce(async (doc: Row) => {
      started.resolve();
      await release.promise;
      documents.set(post.id, doc);
    });
    const publish = upsertPostToTypeSense(post, "publish");
    await started.promise;
    row.fields = { ...post.fields, state: "draft" };
    const unpublish = upsertPostToTypeSense(post, "unpublish");
    await refreshPostInTypeSense("unrelated");
    const deletedEarly = mocks.remove.mock.calls.some(([id]) => id === post.id);
    release.resolve();
    await Promise.all([publish, unpublish]);
    expect(documents.has(post.id)).toBe(false);
    expect(mocks.remove).toHaveBeenCalledWith(post.id);
    expect(deletedEarly).toBe(false);
  });

  it("deletes instead of upserting when visibility changes while reading parents", async () => {
    enableIndex();
    const post = published();
    const row = rows(contentResource)[0];
    if (!row) throw new Error("Missing fixture");
    const query = database.query;
    vi.spyOn(database, "query", "get").mockReturnValue(query);
    vi.spyOn(query.contentResourceResource, "findMany").mockImplementationOnce(() => {
      row.fields = { ...post.fields, visibility: "private" };
      return [];
    });
    await refreshPostInTypeSense(post.id);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.remove).toHaveBeenCalledWith(post.id);
  });

  it("restores a post another worker published before the archive reached search", async () => {
    enableIndex();
    const post = published();
    const row = rows(contentResource)[0];
    if (!row) throw new Error("Missing fixture");
    row.fields = { ...post.fields, state: "archived" };
    mocks.remove.mockImplementationOnce((id: string) => {
      // The other worker publishes and indexes the new text before our delete lands.
      row.fields = { ...post.fields, title: "New title" };
      documents.set(id, { id, title: "New title" });
      documents.delete(id);
    });
    await refreshPostInTypeSense(post.id);
    expect(documents.get(post.id)).toMatchObject({ id: post.id, title: "New title" });
  });

  it("rebuilds a republished post when cleanup follows an upsert", async () => {
    enableIndex();
    const post = published();
    const row = rows(contentResource)[0];
    if (!row) throw new Error("Missing fixture");
    mocks.upsert.mockImplementationOnce((doc: Row) => {
      documents.set(post.id, doc);
      row.fields = { ...post.fields, state: "draft" };
    });
    mocks.remove.mockImplementationOnce((id: string) => {
      row.fields = { ...post.fields, title: "Republished" };
      documents.delete(id);
    });
    await refreshPostInTypeSense(post.id);
    expect(documents.get(post.id)).toMatchObject({ title: "Republished" });
  });

  it("reports another publication change after one retry and allows a later refresh", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enableIndex();
    const post = published();
    const row = rows(contentResource)[0];
    if (!row) throw new Error("Missing fixture");
    row.fields = { ...post.fields, state: "archived" };
    mocks.remove.mockImplementation((id: string) => {
      documents.delete(id);
      row.fields = post.fields;
    });
    mocks.upsert.mockImplementationOnce((doc: Row) => {
      documents.set(post.id, doc);
      row.fields = { ...post.fields, state: "archived" };
    });
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("changed again");
    expect(mocks.remove).toHaveBeenCalledTimes(2);
    await refreshPostInTypeSense(post.id);
    expect(documents.has(post.id)).toBe(true);
  });

  it("removes a stale upsert even when deletion happens in another worker", async () => {
    enableIndex();
    const post = published();
    mocks.upsert.mockImplementationOnce((doc: Row) => {
      rows(contentResource).length = 0;
      documents.delete(post.id);
      documents.set(post.id, doc);
    });
    await refreshPostInTypeSense(post.id);
    expect(mocks.remove).toHaveBeenCalledWith(post.id);
    expect(documents.has(post.id)).toBe(false);
  });

  it("cleans up a timed-out write and still runs the queued refresh", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enableIndex();
    const post = published();
    mocks.upsert.mockImplementationOnce((doc: Row) => {
      rows(contentResource).length = 0;
      documents.set(post.id, doc);
      throw new Error("write timed out");
    });
    const publish = refreshPostInTypeSense(post.id);
    const retry = refreshPostInTypeSense(post.id);
    await expect(publish).rejects.toThrow("write timed out");
    await retry;
    expect(mocks.remove).toHaveBeenCalledTimes(2);
    expect(documents.has(post.id)).toBe(false);
  });

  it.each([
    ["still unknown", false],
    ["confirmed public", true],
  ] as const)("reports a failed check when visibility is %s after removal", async (_, visible) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enableIndex();
    const post = published();
    mocks.upsert.mockImplementationOnce((doc: Row) => {
      documents.set(post.id, doc);
      const lookup = vi.spyOn(database, "query", "get");
      const fail = () => {
        throw new Error("verification failed");
      };
      if (visible) lookup.mockImplementationOnce(fail);
      else lookup.mockImplementation(fail);
    });
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("verification failed");
    expect(mocks.remove).toHaveBeenCalledWith(post.id);
    expect(documents.has(post.id)).toBe(visible);
  });

  it("rebuilds imported lessons from current authors, tags and parents, then removes stale hits", async () => {
    enableIndex();
    const post = published();
    const parent = {
      id: "post_parent",
      type: "post",
      fields: {
        title: "Course",
        slug: "course",
        postType: "course",
        state: "published",
        visibility: "public",
      },
    };
    rows(contentResource).push(parent);
    rows(contentResourceResource).push({ resourceOfId: parent.id, resourceId: post.id, position: 1 });
    await upsertPostToTypeSense(post, "publish");
    expect(mocks.collections).toHaveBeenCalledWith(staged);
    expect(Object.keys(documents.get(post.id) ?? {}).sort()).toEqual(
      EGGHEAD_TYPESENSE_COLLECTION_SCHEMA.fields.map((field) => field.name).sort(),
    );
    expect(documents.get(post.id)).toMatchObject({
      id: post.id,
      path: "/course/start",
      canonicalPath: "/course/start",
      instructorNames: ["Test Åuthor"],
      instructorKeys: ["testauthor"],
      eggheadLessonId: 123,
      published_at_timestamp: now.getTime(),
      parentResources: [{ id: parent.id, path: "/course" }],
    });
    await addTagToPost(post.id, "red");
    expect(documents.get(post.id)).toMatchObject({ _tags: ["red"], primaryTagId: "red" });
    signIn("staff", "admin");
    await updatePostInstructor(post.id, "next");
    expect(documents.get(post.id)?.instructorNames).toEqual(["Next Author"]);
    const currentParent = rows(contentResource).find((row) => row.id === parent.id);
    if (!currentParent) throw new Error("Missing parent fixture");
    currentParent.fields = { ...parent.fields, slug: "new-course" };
    await updatePostInTypeSense("123", { resources: [{ id: parent.id, title: "Old title", slug: "old" }] });
    expect(documents.get(post.id)?.path).toBe("/new-course/start");
    rows(contentResourceResource).length = 0;
    await refreshPostInTypeSense(post.id);
    expect(documents.get(post.id)).toMatchObject({
      path: "/start",
      courseLinked: false,
      parentResources: [],
    });
    expect([...documents.keys()]).toEqual([post.id]);
    const row = rows(contentResource)[0];
    if (!row) throw new Error("Missing fixture");
    row.fields = { ...post.fields, visibility: "private" };
    await upsertPostToTypeSense(post, "save");
    expect(documents.size).toBe(0);
    row.fields = post.fields;
    await refreshPostInTypeSense(post.id);
    expect(documents.has(post.id)).toBe(true);
    rows(contentResource).shift();
    await refreshPostInTypeSense(post.id);
    expect(mocks.remove).toHaveBeenLastCalledWith(post.id);
    expect(documents.size).toBe(0);
  });

  it.each(["private", "draft", "deleted", "archived", "unpublished", "trash", "trashed", "Private"])(
    "excludes sections marked %s from the canonical lesson path",
    async (visibilityState) => {
      enableIndex();
      const { lesson } = sectionLesson({ visibilityState });
      await refreshPostInTypeSense(lesson.id);
      expect(documents.get(lesson.id)).toMatchObject({
        path: "/start",
        canonicalPath: "/start",
        courseLinked: false,
        parentResources: [],
      });
    },
  );

  it("repairs double-encoded imported author names before indexing instructor keys", async () => {
    enableIndex();
    const lesson = published();
    rows(contentContributions).push({
      ...defaults,
      id: "credit",
      userId: "imported",
      contentId: lesson.id,
      contributionTypeId: "author",
    });
    await refreshPostInTypeSense(lesson.id);
    expect(documents.get(lesson.id)).toMatchObject({
      instructorNames: ["Matías Hernández"],
      instructorKeys: ["matiashernandez"],
    });
  });

  it("counts a record as instructor, but none that is switched off", async () => {
    enableIndex();
    const lesson = published();
    const credit = {
      ...defaults,
      id: "credit",
      userId: "next",
      contentId: lesson.id,
      contributionTypeId: "instructor",
    };
    rows(contentContributions).push(credit);
    await refreshPostInTypeSense(lesson.id);
    expect(documents.get(lesson.id)?.instructorNames).toEqual(["Next Author"]);
    rows(contentContributions)[0] = { ...credit, active: false };
    await refreshPostInTypeSense(lesson.id);
    expect(documents.get(lesson.id)?.instructorNames).toEqual(["Test Åuthor"]);
  });

  it("refreshes section lessons and coauthors when a course is hidden", async () => {
    enableIndex();
    const { lesson, course } = sectionLesson();
    rows(contentContributions).push(
      ...["writer", "next"].map((userId) => ({
        ...defaults,
        id: userId,
        userId,
        contentId: lesson.id,
        contributionTypeId: "author",
      })),
    );
    await upsertPostToTypeSense(PostSchema.parse(course), "publish");
    expect(documents.get(lesson.id)).toMatchObject({
      path: "/guide/start",
      instructorNames: ["Test Åuthor", "Next Author"],
    });
    course.fields = { ...course.fields, visibility: "private" };
    await upsertPostToTypeSense(PostSchema.parse(course), "unpublish");
    expect(documents.has(course.id)).toBe(false);
    expect(documents.get(lesson.id)?.path).toBe("/start");
  });

  it.each(["lesson", "podcast", "article", "course"] as const)(
    "indexes and hides a native %s with no numeric key",
    async (postType) => {
      enableIndex();
      const post = await createPost({ ...input, postType });
      const row = rows(contentResource)[0];
      if (!row) throw new Error("Missing fixture");
      row.fields = { ...post.fields, state: "published", podcastShowSlug: "show" };
      await upsertPostToTypeSense(post, "publish");
      const path = postType === "podcast" ? `/show/${post.fields.slug}` : `/${post.fields.slug}`;
      expect(documents.get(post.id)).toMatchObject({ id: post.id, type: postType, path });
      row.fields = { ...post.fields, state: "archived" };
      await upsertPostToTypeSense(post, "archive");
      expect(mocks.remove).toHaveBeenCalledWith(post.id);
      expect(documents.size).toBe(0);
    },
  );

  it.each(schema.fields)("rejects a missing or mistyped $name before touching documents", async (field) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enableIndex();
    const post = published();
    const rest = schema.fields.filter((other) => other.name !== field.name);
    mocks.retrieve
      .mockResolvedValueOnce({ ...schema, fields: rest })
      .mockResolvedValueOnce({ ...schema, fields: [...rest, { ...field, type: "float" }] });
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("Incompatible");
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("Incompatible");
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each([
    ["published_at_timestamp", { optional: false }],
    ["published_at_timestamp", { sort: false }],
    ["updated_at_timestamp", { sort: false }],
    ["instructorKeys", { facet: false }],
    ["title", { optional: true }],
    ["_tags", { index: false }],
    ["id", { type: "int64" }],
  ] as const)("rejects incompatible options for %s (%j)", async (name, options) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enableIndex();
    const fields = EGGHEAD_TYPESENSE_COLLECTION_SCHEMA.fields.map((field) =>
      field.name === name ? { ...field, ...options } : field,
    );
    mocks.retrieve.mockResolvedValueOnce({ ...schema, fields });
    await expect(refreshPostInTypeSense(published().id)).rejects.toThrow("Incompatible");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("refuses legacy, aliased or incompatible collections before writing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const post = published();
    enableIndex();
    for (const target of ["lessons", "content_production"]) {
      vi.stubEnv("BUILDER_TYPESENSE_STAGED_COLLECTION", target);
      await expect(upsertPostToTypeSense(post, "publish")).rejects.toThrow(
        "BUILDER_TYPESENSE_STAGED_COLLECTION",
      );
    }
    expect(mocks.collections).not.toHaveBeenCalledWith("content_production");
    enableIndex();
    mocks.retrieve
      .mockResolvedValueOnce({ ...schema, name: "lessons" })
      .mockResolvedValueOnce({ ...schema, default_sorting_field: "created_at_timestamp" })
      .mockResolvedValueOnce({ ...schema, fields: [] });
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("Incompatible");
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("Incompatible");
    await expect(refreshPostInTypeSense("missing")).rejects.toThrow("Incompatible");
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        event: "builder_index_refresh_failed",
        resourceId: post.id,
        indexes: ["staged"],
      }),
    );
  });

  it("surfaces lookup, upsert and removal failures and permits safe replay", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    enableIndex();
    const post = published();
    mocks.retrieve.mockRejectedValueOnce(new Error("lookup failed"));
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("lookup failed");
    mocks.upsert.mockRejectedValueOnce(new Error("upsert failed"));
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("upsert failed");
    await refreshPostInTypeSense(post.id);
    rows(contentResource).length = 0;
    mocks.remove.mockRejectedValueOnce(new Error("delete failed"));
    await expect(refreshPostInTypeSense(post.id)).rejects.toThrow("delete failed");
    expect(documents.has(post.id)).toBe(true);
    await refreshPostInTypeSense(post.id);
    expect(documents.size).toBe(0);
    mocks.remove.mockRejectedValueOnce({ httpStatus: 404 });
    await refreshPostInTypeSense(post.id);
  });

  it("pauses creation and reassignment independently of indexing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const post = published();
    enableIndex();
    vi.stubEnv("BUILDER_POST_CREATION_PAUSED", "true");
    await expect(createPost(input)).rejects.toThrow("paused");
    expect((await api(input)).status).toBe(503);
    signIn("staff", "admin");
    await expect(updatePostInstructor(post.id, "next")).rejects.toThrow("paused");
    expect(rows(contentResource)).toMatchObject([{ createdById: "writer" }]);
    expect(mocks.send).not.toHaveBeenCalled();
    await refreshPostInTypeSense(post.id);
    expect(documents.has(post.id)).toBe(true);
    vi.stubEnv("BUILDER_POST_CREATION_PAUSED", "false");
    vi.stubEnv("BUILDER_INDEX_PAUSED", "true");
    signIn();
    expect((await api(input)).status).toBe(201);
    await expect(upsertPostToTypeSense(post, "save")).rejects.toThrow("paused");
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(old.upsert).toHaveBeenCalledTimes(1);
  });
});
