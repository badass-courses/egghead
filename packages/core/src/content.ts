import { Context, Effect } from "effect";
import { implement } from "./capability";
import {
  ContentFailure,
  type ContentPost,
  type ContentPage,
  archivePostContract,
  listVersionedPostsContract,
  createVersionedDraftContract,
  updateVersionedDraftContract,
  attachVideoContract,
  createDraftContract,
  createPostContract,
  getPostContract,
  readPostContract,
  listPostsContract,
  listTagsContract,
  getCourseContract,
  setCourseLessonsContract,
  deleteEmptySectionContract,
  setTagsContract,
  setAuthorContract,
  getTranscriptContract,
  setTranscriptContract,
  redoTranscriptContract,
  publishPostContract,
  unpublishPostContract,
  updateDraftContract,
  updatePostContract,
} from "./contracts/content";

export type ContentAudit = {
  readonly userId: string;
  /** SHA-256 identity of the token row: never the bearer credential itself. */
  readonly tokenId: string;
  readonly actorLabel: string;
};
export class ContentActor extends Context.Tag("egghead/ContentActor")<
  ContentActor,
  ContentAudit & {
    readonly canList: boolean;
    readonly canCreate: boolean;
    readonly canManageAll: boolean;
    readonly canRead: (post: ContentPost) => boolean;
    readonly canManage: (post: ContentPost) => boolean;
  }
>() {}

export class ContentStore extends Context.Tag("egghead/ContentStore")<
  ContentStore,
  {
    readonly get: (id: string) => Effect.Effect<ContentPost | null, ContentFailure>;
    readonly list: (input: {
      limit: number;
      cursor?: string | undefined;
      ownerId?: string | undefined;
    }) => Effect.Effect<typeof ContentPage.Type, ContentFailure>;
    readonly create: (
      input: typeof createDraftContract.input.Type,
      audit: ContentAudit,
    ) => Effect.Effect<ContentPost, ContentFailure>;
    readonly revise: (
      current: ContentPost,
      input: typeof updateDraftContract.input.Type,
      audit: ContentAudit,
    ) => Effect.Effect<ContentPost, ContentFailure>;
    readonly publishing?: {
      getCourse: (
        id: string,
      ) => Effect.Effect<typeof getCourseContract.output.Type, ContentFailure>;
      setCourseLessons: (
        input: typeof setCourseLessonsContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<typeof setCourseLessonsContract.output.Type, ContentFailure>;
      deleteEmptySection: (
        input: typeof deleteEmptySectionContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<typeof deleteEmptySectionContract.output.Type, ContentFailure>;
      listTags: () => Effect.Effect<typeof listTagsContract.output.Type, ContentFailure>;
      getTranscript: (
        input: typeof getTranscriptContract.input.Type,
      ) => Effect.Effect<typeof getTranscriptContract.output.Type, ContentFailure>;
      setTranscript: (
        input: typeof setTranscriptContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<typeof setTranscriptContract.output.Type, ContentFailure>;
      redoTranscript: (
        input: typeof redoTranscriptContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<typeof redoTranscriptContract.output.Type, ContentFailure>;
      setAuthor: (
        input: typeof setAuthorContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<ContentPost, ContentFailure>;
      setTags: (
        post: ContentPost,
        input: typeof setTagsContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<ContentPost, ContentFailure>;
      create: (
        input: typeof createPostContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<typeof createPostContract.output.Type, ContentFailure>;
      change: (
        current: ContentPost,
        change: PostChange,
        audit: ContentAudit,
      ) => Effect.Effect<ContentPost, ContentFailure>;
      publish: (
        current: ContentPost,
        input: typeof publishPostContract.input.Type,
        audit: ContentAudit,
      ) => Effect.Effect<{ post: ContentPost; warnings: string[] }, ContentFailure>;
    };
  }
>() {}

const auditOf = (actor: ContentAudit): ContentAudit => ({
  userId: actor.userId,
  tokenId: actor.tokenId,
  actorLabel: actor.actorLabel,
});
const missing = () => new ContentFailure({ code: "NotFound", message: "Post not found" });

const listPostsHandler = (input: typeof listPostsContract.input.Type) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canList)
      return yield* Effect.fail(
        new ContentFailure({ code: "Unauthorized", message: "Cannot read Content" }),
      );
    const page = yield* (yield* ContentStore).list({
      ...input,
      ownerId: actor.canManageAll ? undefined : actor.userId,
    });
    return { ...page, posts: page.posts.filter(actor.canRead) };
  });
export const listPosts = implement(listPostsContract, listPostsHandler);
const readPost = ({ id }: { id: string }) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    const post = yield* (yield* ContentStore).get(id);
    if (!post || !actor.canRead(post)) return yield* Effect.fail(missing());
    return post;
  });
export const getPost = implement(getPostContract, readPost);
const readDetails = implement(readPostContract, readPost);
const createDraftHandler = (input: typeof createDraftContract.input.Type) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canCreate)
      return yield* Effect.fail(
        new ContentFailure({ code: "Unauthorized", message: "Cannot create Content" }),
      );
    return yield* (yield* ContentStore).create(input, auditOf(actor));
  });
export const createDraft = implement(createDraftContract, createDraftHandler);
const updateDraftHandler = (input: typeof updateDraftContract.input.Type) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    const store = yield* ContentStore;
    const current = yield* store.get(input.id);
    if (!current || !actor.canManage(current)) return yield* Effect.fail(missing());
    if (current.fields.state !== "draft")
      return yield* Effect.fail(
        new ContentFailure({ code: "Conflict", message: "Only drafts can be edited" }),
      );
    return yield* store.revise(current, input, auditOf(actor));
  });
export const updateDraft = implement(updateDraftContract, updateDraftHandler);

export type PostChange =
  | {
      action: "save";
      fields: typeof updatePostContract.input.Type.fields;
      version?: string | undefined;
    }
  | { action: "attach"; videoResourceId: string }
  | { action: "unpublish" | "archive" };

const publisher = Effect.gen(function* () {
  const { publishing } = yield* ContentStore;
  if (!publishing)
    return yield* Effect.fail(
      new ContentFailure({ code: "Conflict", message: "Publishing is disabled" }),
    );
  return publishing;
});

const managed = (id: string) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    const current = yield* (yield* ContentStore).get(id);
    if (!current || !actor.canManage(current)) return yield* Effect.fail(missing());
    return { current, audit: auditOf(actor), publishing: yield* publisher };
  });

const change = (id: string, input: PostChange) =>
  Effect.gen(function* () {
    const { current, audit, publishing } = yield* managed(id);
    return yield* publishing.change(current, input, audit);
  });

const createPostHandler = (input: typeof createPostContract.input.Type) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canCreate)
      return yield* Effect.fail(
        new ContentFailure({ code: "Unauthorized", message: "Cannot create Content" }),
      );
    return yield* (yield* publisher).create(input, auditOf(actor));
  });
export const createPost = implement(createPostContract, createPostHandler);
export const updatePost = implement(updatePostContract, ({ id, fields, version }) =>
  change(id, { action: "save", version, fields: fields ?? {} }),
);
export const attachVideo = implement(attachVideoContract, ({ id, videoResourceId }) =>
  change(id, { action: "attach", videoResourceId }),
);
export const publishPost = implement(publishPostContract, (input) =>
  Effect.gen(function* () {
    const { current, audit, publishing } = yield* managed(input.id);
    return yield* publishing.publish(current, input, audit);
  }),
);
export const unpublishPost = implement(unpublishPostContract, ({ id }) =>
  change(id, { action: "unpublish" }),
);
export const archivePost = implement(archivePostContract, ({ id }) =>
  change(id, { action: "archive" }),
);

export const getTranscript = implement(getTranscriptContract, (input) =>
  Effect.gen(function* () {
    return yield* (yield* publisher).getTranscript(input);
  }),
);
export const setTranscript = implement(setTranscriptContract, (input) =>
  Effect.gen(function* () {
    return yield* (yield* publisher).setTranscript(input, auditOf(yield* ContentActor));
  }),
);
export const redoTranscript = implement(redoTranscriptContract, (input) =>
  Effect.gen(function* () {
    return yield* (yield* publisher).redoTranscript(input, auditOf(yield* ContentActor));
  }),
);

export const setAuthor = implement(setAuthorContract, (input) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canManageAll)
      return yield* Effect.fail(
        new ContentFailure({
          code: "Unauthorized",
          message: "Only an admin can assign an author.",
        }),
      );
    return yield* (yield* publisher).setAuthor(input, auditOf(actor));
  }),
);

export const listTags = implement(listTagsContract, () =>
  Effect.gen(function* () {
    if (!(yield* ContentActor).canList) return yield* Effect.fail(missing());
    return yield* (yield* publisher).listTags();
  }),
);
export const setTags = implement(setTagsContract, (input) =>
  Effect.gen(function* () {
    const { current, publishing, audit } = yield* managed(input.id);
    return yield* publishing.setTags(current, input, audit);
  }),
);

export const getCourse = implement(getCourseContract, ({ id }) =>
  Effect.gen(function* () {
    if (!(yield* ContentActor).canList) return yield* Effect.fail(missing());
    return yield* (yield* publisher).getCourse(id);
  }),
);
export const setCourseLessons = implement(setCourseLessonsContract, (input) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canCreate) return yield* Effect.fail(missing());
    return yield* (yield* publisher).setCourseLessons(input, auditOf(actor));
  }),
);
export const deleteEmptySection = implement(deleteEmptySectionContract, (input) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canCreate) return yield* Effect.fail(missing());
    return yield* (yield* publisher).deleteEmptySection(input, auditOf(actor));
  }),
);

export const contentCapabilities = [listPosts, getPost, createDraft, updateDraft] as const;
export const publishingCapabilities = [
  implement(listVersionedPostsContract, listPostsHandler),
  readDetails,
  implement(createVersionedDraftContract, (input) => createPostHandler(input)),
  implement(updateVersionedDraftContract, updateDraftHandler),
  createPost,
  updatePost,
  attachVideo,
  publishPost,
  unpublishPost,
  archivePost,
  listTags,
  setTags,
  getCourse,
  setCourseLessons,
  deleteEmptySection,
  setAuthor,
  getTranscript,
  setTranscript,
  redoTranscript,
] as const;
export type ContentCapability =
  | (typeof contentCapabilities)[number]
  | (typeof publishingCapabilities)[number];
