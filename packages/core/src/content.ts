import { Context, Effect } from "effect";
import { implement } from "./capability";
import {
  ContentFailure,
  type ContentPost,
  type ContentPage,
  archivePostContract,
  attachVideoContract,
  createDraftContract,
  createPostContract,
  getPostContract,
  readPostContract,
  listPostsContract,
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
        state: typeof publishPostContract.input.Type.lastKnownState,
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

export const listPosts = implement(listPostsContract, (input) =>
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
  }),
);
const readPost = ({ id }: { id: string }) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    const post = yield* (yield* ContentStore).get(id);
    if (!post || !actor.canRead(post)) return yield* Effect.fail(missing());
    return post;
  });
export const getPost = implement(getPostContract, readPost);
const readDetails = implement(readPostContract, readPost);
export const createDraft = implement(createDraftContract, (input) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canCreate)
      return yield* Effect.fail(
        new ContentFailure({ code: "Unauthorized", message: "Cannot create Content" }),
      );
    return yield* (yield* ContentStore).create(input, auditOf(actor));
  }),
);
export const updateDraft = implement(updateDraftContract, (input) =>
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
  }),
);

export type PostChange =
  | { action: "save"; fields: typeof updatePostContract.input.Type.fields }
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

export const createPost = implement(createPostContract, (input) =>
  Effect.gen(function* () {
    const actor = yield* ContentActor;
    if (!actor.canCreate)
      return yield* Effect.fail(
        new ContentFailure({ code: "Unauthorized", message: "Cannot create Content" }),
      );
    return yield* (yield* publisher).create(input, auditOf(actor));
  }),
);
export const updatePost = implement(updatePostContract, ({ id, fields }) =>
  change(id, { action: "save", fields: fields ?? {} }),
);
export const attachVideo = implement(attachVideoContract, ({ id, videoResourceId }) =>
  change(id, { action: "attach", videoResourceId }),
);
export const publishPost = implement(publishPostContract, ({ id, lastKnownState }) =>
  Effect.gen(function* () {
    const { current, audit, publishing } = yield* managed(id);
    return yield* publishing.publish(current, lastKnownState, audit);
  }),
);
export const unpublishPost = implement(unpublishPostContract, ({ id }) =>
  change(id, { action: "unpublish" }),
);
export const archivePost = implement(archivePostContract, ({ id }) =>
  change(id, { action: "archive" }),
);

export const contentCapabilities = [listPosts, getPost, createDraft, updateDraft] as const;
export const publishingCapabilities = [
  listPosts,
  readDetails,
  createDraft,
  updateDraft,
  createPost,
  updatePost,
  attachVideo,
  publishPost,
  unpublishPost,
  archivePost,
] as const;
export type ContentCapability =
  | (typeof contentCapabilities)[number]
  | (typeof publishingCapabilities)[number];
