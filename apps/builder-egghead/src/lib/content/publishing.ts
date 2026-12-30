import "server-only";
import { createHash } from "node:crypto";
import { subject } from "@casl/ability";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { isPublishedResource } from "@egghead/core/publication";
import type { ContentAudit } from "@egghead/core/content";
import {
  ContentFailure,
  ContentPost,
  type createPostContract,
  type updatePostContract,
} from "@egghead/core/contracts/content";
import type { AppAbility } from "@/ability";
import { db } from "@/db";
import {
  contentResource,
  contentResourceResource,
  contentResourceTag,
  tag as tagTable,
} from "@/db/schema";
import {
  PostSchema,
  PostStateSchema,
  postVersion,
  type Post,
  type PostAction,
  type PostState,
} from "@/lib/posts";
import { PostWriteRefusal, writeNewPostToDatabase } from "@/lib/posts-new-query";
import { isDuplicatePostKey, PostVersionCollisionError } from "@/lib/posts-version-query";
import {
  deletePostFromDatabase,
  replaceCourseBuilderTags,
  UnknownTag,
  linkedCourses,
  PostOwnerConflict,
  PostVersionConflict,
  PostStateConflict,
  PostUpdateIncomplete,
  writePostUpdateToDatabase,
} from "@/lib/posts/write-internal";
import { readTranscript, restartTranscript, saveTranscript } from "@/lib/transcript-query";
import { writePostInstructor } from "@/lib/posts/write-instructor";
import { UnsupportedCredits } from "@/lib/posts/credits";
import { siteAccess, type LessonAccessChange } from "@/lib/posts/site-access";
import { StructurePaused } from "@/lib/posts/course-links";
import { LessonVideoRequired, videoStatus } from "@/lib/posts/post-video";
import { canAttachVideo } from "@/server/video-parent-access";
import { publishWarnings } from "@/lib/posts/publish-checklist";
import { readCourse, writeCourseOrder } from "./course";
import { headlessPublishingEnabled } from "./headless";
import type { PublishingStore } from "./store";

const missing = () => new ContentFailure({ code: "NotFound", message: "Post not found" });
const conflict = (message: string) => new ContentFailure({ code: "Conflict", message });
async function savedIncomplete({ id, operation, warnings }: PostUpdateIncomplete) {
  // Another editor may have changed the post since this request committed.
  let currentState: PostState | undefined;
  try {
    const row = await db.query.contentResource.findFirst({
      where: eq(contentResource.id, id),
      columns: { deletedAt: true, fields: true },
    });
    currentState = row?.deletedAt ? "deleted" : PostStateSchema.safeParse(row?.fields?.state).data;
  } catch {
    // The caller still needs the saved id even if we cannot confirm the state.
  }
  const deleted = currentState === "deleted";
  let next =
    "Read the post again. Call update_post with only the id to refresh search and the website.";
  if (operation === "delete") {
    next = deleted
      ? "Retry DELETE with the same id to finish search cleanup."
      : "Read the post before deciding whether to delete it again.";
  } else if (deleted) {
    next = "The post has been deleted since. Nothing to do.";
  }
  return new ContentFailure({
    code: "SavedIncomplete",
    warnings,
    id,
    currentState,
    message: "The post was saved, but the request did not finish. " + next,
  });
}

const unavailable = {
  transcript: "Check get_transcript before deciding whether to save the correction again.",
  restart: "We couldn't prepare the transcription request. Try again.",
  read: "We couldn't read the requested content. Try again.",
  create: "We couldn't tell whether the post was created. Repeat the same call with the same idempotencyKey.",
  delete:
    "We couldn't tell whether the post was deleted. If it's still there, read it again and decide whether to delete it. Only retry DELETE for cleanup if the post is still deleted.",
  order:
    "We couldn't tell whether the order was saved. Check get_course first. If the change is there, call update_post with only the id for the course and each removed lesson to refresh search and the website.",
  save: "We couldn't tell whether it was saved. Read the post first. If the change is there, call update_post with only the id to refresh search and the website.",
};
type Operation = keyof typeof unavailable;

export async function publicationError(error: unknown, operation: Operation) {
  if (error instanceof ContentFailure) return error;
  if (error instanceof StructurePaused)
    return new ContentFailure({ code: "StructurePaused", message: "Course editing is paused." });
  if (error instanceof UnknownTag)
    return new ContentFailure({
      code: "Conflict",
      id: error.id,
      message: "Unknown tag: " + error.id,
    });
  if (error instanceof PostVersionConflict) return conflict(error.message);
  if (error instanceof PostOwnerConflict)
    return conflict("The post owner changed. Nothing was saved. Read the post again.");
  if (error instanceof PostStateConflict)
    return new ContentFailure({
      code: "Conflict",
      message: error.message,
      currentState: error.currentState,
    });
  if (error instanceof PostVersionCollisionError)
    return new ContentFailure({ code: "VersionCollision", message: error.message });
  if (error instanceof PostUpdateIncomplete) return savedIncomplete(error);
  if (error instanceof PostWriteRefusal)
    return new ContentFailure({
      code: error.status === 403 ? "Unauthorized" : "StoreUnavailable",
      message: error.message,
    });
  if (error instanceof LessonVideoRequired) return conflict(error.message);
  return new ContentFailure({ code: "StoreUnavailable", message: unavailable[operation] });
}
const run = <A>(operation: Operation, work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (error) => error }).pipe(
    Effect.catchAll((error) =>
      Effect.promise(() => publicationError(error, operation)).pipe(Effect.flatMap(Effect.fail)),
    ),
  );

async function load(
  ability: AppAbility,
  key: { id: string } | { slug: string },
  permission: "read" | "manage" | "delete",
  retryOwner?: string,
) {
  const row = await db.query.contentResource.findFirst({
    where: and(
      eq(contentResource.type, "post"),
      permission === "delete" || retryOwner ? undefined : isNull(contentResource.deletedAt),
      "id" in key
        ? eq(contentResource.id, key.id)
        : sql`JSON_UNQUOTE(JSON_EXTRACT(${contentResource.fields}, '$.slug')) = ${key.slug}`,
    ),
    with: {
      tags: { with: { tag: true }, orderBy: asc(contentResourceTag.position) },
      resources: {
        where: isNull(contentResourceResource.deletedAt),
        with: { resource: true },
        orderBy: asc(contentResourceResource.position),
      },
    },
  });
  if (!row || ability.cannot(permission, subject("Content", { ...row, resources: null })))
    throw missing();
  if (retryOwner) {
    if (row.createdById !== retryOwner) throw missing();
    if (row.deletedAt || row.fields?.state === "deleted")
      throw conflict("This post was deleted. Use a new key to create another post.");
  }
  const parsed = PostSchema.safeParse(row);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map(({ path }) => path.join(".") || "post"))];
    throw new ContentFailure({
      code: "UnsupportedPost",
      fields,
      message: "This kind of post can't be edited here. Check " + fields.join(", ") + ".",
    });
  }
  return { post: parsed.data, row };
}

export async function readDevicePost(
  ability: AppAbility,
  key: { id: string } | { slug: string },
  retryOwner?: string,
) {
  const { post, row } = await load(ability, key, "read", retryOwner);
  const access = (await siteAccess([row])).get(row.id);
  if (access) post.fields.access = access;
  const video = row.resources.find(
    ({ resource }) => resource?.type === "videoResource" && !resource.deletedAt,
  )?.resource;
  const tags = row.tags.flatMap(({ tag }) =>
    tag && !tag.deletedAt && typeof tag.fields?.name === "string"
      ? [{ id: tag.id, name: tag.fields.name, primary: tag.id === post.fields.primaryTagId }]
      : [],
  );
  const firstPublishedAt =
    post.fields.firstPublishedAt ?? row.fields?.publishedAt ?? row.fields?.published_at;
  const courses = [...(await linkedCourses(post.id)).values()].flatMap(({ id, fields }) =>
    typeof fields?.title === "string" && typeof fields.slug === "string"
      ? [{ id, title: fields.title, slug: fields.slug }]
      : [],
  );
  const show = row.fields?.podcastShowSlug;
  // The lesson address still resolves when its parent courses change.
  const prefix = {
    lesson: courses.length ? "lessons/" : "",
    course: "",
    article: "",
    podcast: typeof show === "string" && show ? encodeURIComponent(show) + "/" : "",
  }[post.fields.postType];
  const fields = Object.fromEntries(
    Object.entries(post.fields).filter(([, value]) => value != null),
  );
  return Schema.decodeUnknownSync(ContentPost)({
    id: post.id,
    version: postVersion(post),
    type: "post",
    createdById: post.createdById,
    fields: {
      ...fields,
      firstPublishedAt:
        typeof firstPublishedAt === "string" || typeof firstPublishedAt === "number"
          ? firstPublishedAt
          : null,
    },
    tags,
    video: video ? videoStatus(video.id, video.fields) : null,
    courses,
    url: `https://egghead.io/${prefix}${encodeURIComponent(post.fields.slug)}`,
  });
}

async function readSavedPost(ability: AppAbility, id: string) {
  try {
    return await readDevicePost(ability, { id });
  } catch (error) {
    throw new PostUpdateIncomplete(error, id);
  }
}

function requireLocal() {
  if (!headlessPublishingEnabled()) throw conflict("Headless publishing is disabled");
}
async function checkVideo(ability: AppAbility, id: string | undefined) {
  if (id && !(await canAttachVideo(ability, id, { requireLive: true })))
    throw new ContentFailure({ code: "Unauthorized", message: "You cannot attach this video" });
}

export async function createDevicePost(
  ability: AppAbility,
  input: typeof createPostContract.input.Type,
  audit: ContentAudit,
) {
  requireLocal();
  if (ability.cannot("create", "Content"))
    throw new ContentFailure({ code: "Unauthorized", message: "Cannot create Content" });
  // The primary key decides concurrent attempts. Leave room for the prefix in a page refresh.
  const id =
    "post_" +
      createHash("sha256")
        .update(JSON.stringify([audit.userId, input.idempotencyKey]))
        .digest("hex")
        .slice(0, 48);
  await checkVideo(ability, input.videoResourceId);
  let created: Post;
  try {
    created = await writeNewPostToDatabase({
      createdById: audit.userId,
      postId: id,
      title: input.title,
      postType: input.postType,
      fields: { ...input.fields, body: input.body },
      videoResourceId: input.videoResourceId,
      contentMcpAudit: audit,
    });
  } catch (error) {
    if (!isDuplicatePostKey(error, id, "ContentResource")) throw error;
    const existing = await readDevicePost(ability, { id }, audit.userId);
    return { ...existing, created: false };
  }
  return { ...(await readSavedPost(ability, created.id)), created: true };
}

async function withWarnings<T extends object>(
  ability: AppAbility,
  action: PostAction | "delete",
  course: boolean,
  write: (reportAccess?: (changes: LessonAccessChange[]) => void) => Promise<T>,
) {
  const warnings = action === "publish" ? [...publishWarnings] : [];
  function report(changes: LessonAccessChange[]) {
    for (const { row, before, after } of changes) {
      const readable = ability.can("read", subject("Content", { ...row, resources: null }));
      if (!readable) {
        warnings.push(`Lesson ${row.id}: you can't read it. Tell its owner that this course changed.`);
        continue;
      }
      const fields = row.fields ?? {};
      const state = typeof fields.state === "string" ? fields.state : "published";
      const label = isPublishedResource(fields)
        ? ""
        : state === "published"
          ? " (published, hidden)"
          : ` (${state})`;
      warnings.push(`Lesson ${row.id}${label}: ${before} to ${after}`);
    }
  }
  try {
    const result = await write(course ? report : undefined);
    return { ...result, ...((course || action === "publish") && { warnings }) };
  } catch (error) {
    if (error instanceof PostUpdateIncomplete && warnings.length) error.warnings = warnings;
    throw error;
  }
}

export async function deleteDevicePost(ability: AppAbility, id: string, audit: ContentAudit) {
  requireLocal();
  const { post, row } = await load(ability, { id }, "delete");
  return withWarnings(ability, "delete", post.fields.postType === "course", async (reportAccess) => {
    await deletePostFromDatabase(post.id, {
      audit,
      post,
      reportAccess,
      wasDeleted: !!row.deletedAt || post.fields.state === "deleted",
    });
    return { message: "Post deleted successfully" };
  });
}

type Change = {
  id: string;
  action: PostAction;
  fields?: typeof updatePostContract.input.Type.fields;
  videoResourceId?: string;
  draftOnly?: boolean;
  lastKnownState?: PostState;
  version?: string;
};
export async function changeDevicePost(ability: AppAbility, input: Change, audit: ContentAudit) {
  requireLocal();
  const { post } = await load(ability, { id: input.id }, "manage");
  if (input.action === "publish" && (!input.lastKnownState || !input.version))
    throw conflict("Read the post and supply lastKnownState and version before publishing.");
  await checkVideo(ability, input.videoResourceId);
  const fields = input.fields ?? {};
  return withWarnings(ability, input.action, post.fields.postType === "course", async (reportAccess) => {
    const saved = await writePostUpdateToDatabase({
      currentPost: post,
      action: input.action,
      updatedById: audit.userId,
      postUpdate: { id: post.id, fields: { title: post.fields.title, ...fields } },
      chosenAccess: fields.access,
      lastKnownState: input.lastKnownState,
      device: {
        audit,
        titleSupplied: fields.title !== undefined,
        reportAccess,
        version: input.version,
        draftOnly: input.draftOnly,
        videoResourceId: input.videoResourceId,
      },
    });
    return readSavedPost(ability, saved.id);
  });
}

export function publishingStore(ability: AppAbility): PublishingStore {
  return {
    get: (id) => run("read", () => readDevicePost(ability, { id })),
    revise: ({ id }, { fields, title, body }, audit) =>
      run("save", () =>
        changeDevicePost(
          ability,
          {
            id,
            action: "save",
            draftOnly: true,
            fields: {
              ...fields,
              ...(title !== undefined && { title }),
              ...(body !== undefined && { body }),
            },
          },
          audit,
        ),
      ),
    publishing: {
      getCourse: (id) =>
        run("read", () => {
          requireLocal();
          return readCourse(ability, id);
        }),
      setCourseLessons: ({ id, lastKnown, order }, audit) =>
        run("order", () => {
          requireLocal();
          return writeCourseOrder(ability, { id, lastKnown, order }, audit);
        }),
      deleteEmptySection: ({ id, lastKnown, sectionId }, audit) =>
        run("order", () => {
          requireLocal();
          return writeCourseOrder(ability, { id, lastKnown, sectionId }, audit);
        }),
      listTags: () =>
        run("read", async () => {
          requireLocal();
          const rows = await db.query.tag.findMany({
            where: isNull(tagTable.deletedAt),
            orderBy: asc(tagTable.id),
            columns: { id: true, fields: true },
          });
          return {
            tags: rows.flatMap(({ id, fields }) =>
              typeof fields?.name === "string" ? [{ id, name: fields.name }] : [],
            ),
          };
        }),
      getTranscript: ({ videoResourceId, timestamps }) =>
        run("read", () => readTranscript(ability, videoResourceId, timestamps)),
      setTranscript: ({ videoResourceId, version, deepgramResults }, audit) =>
        run("transcript", () => saveTranscript(ability, videoResourceId, { deepgramResults }, { version, audit })),
      redoTranscript: ({ videoResourceId }, audit) =>
        run("restart", () => restartTranscript(ability, videoResourceId, audit.userId, audit)),
      setAuthor: ({ id, userId }, audit) =>
        run("save", async () => {
          requireLocal();
          try {
            await writePostInstructor(id, userId, audit);
          } catch (error) {
            if (error instanceof UnsupportedCredits)
              throw new ContentFailure({ code: "UnsupportedCredits", id, message: error.message });
            if (error instanceof PostWriteRefusal && error.status === 403)
              throw new ContentFailure({ code: "AuthorUnavailable", id: userId, message: "Choose an active contributor with a display name." });
            throw error;
          }
          return readSavedPost(ability, id);
        }),
      setTags: (post, { tagIds, primaryTagId }, audit) =>
        run("save", async () => {
          requireLocal();
          if (new Set(tagIds).size !== tagIds.length) throw conflict("Give each tag once.");
          if (primaryTagId === null ? tagIds.length : !tagIds.includes(primaryTagId))
            throw conflict("Choose a primary tag from the list.");
          await replaceCourseBuilderTags(post.id, [...tagIds], {
            ownerId: post.createdById,
            primaryTagId,
            audit,
          });
          return readSavedPost(ability, post.id);
        }),
      create: (input, audit) => run("create", () => createDevicePost(ability, input, audit)),
      change: ({ id }, change, audit) =>
        run("save", () =>
          changeDevicePost(
            ability,
            change.action === "attach"
              ? { id, action: "save", videoResourceId: change.videoResourceId }
              : { id, ...change },
            audit,
          ),
        ),
      publish: ({ id }, { lastKnownState, version }, audit) =>
        run("save", async () => {
          const { warnings = [], ...post } = await changeDevicePost(
            ability,
            { id, action: "publish", lastKnownState, version },
            audit,
          );
          return { post, warnings };
        }),
    },
  };
}
