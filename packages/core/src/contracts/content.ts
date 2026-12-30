import { Schema } from "effect";
import { defineContract } from "../capability";

const text = (min: number, max: number) =>
  Schema.String.pipe(Schema.minLength(min), Schema.maxLength(max));
const id = text(1, 200);
// MCP clients see the raw input. A maximum on that string would count the padding.
const postTitle = Schema.Trim.pipe(Schema.minLength(2), Schema.maxLength(90)).annotations({
  jsonSchema: {
    type: "string",
    description: "2 to 90 characters after trimming outer whitespace.",
  },
});
const optionalText = (max: number) => Schema.optionalWith(text(0, max), { exact: true });

export class ContentFailure extends Schema.TaggedError<ContentFailure>()("ContentFailure", {
  code: Schema.Literal(
    "NotFound",
    "Unauthorized",
    "Conflict",
    "UnsupportedPost",
    "UnsupportedCredits",
    "AuthorUnavailable",
    "InvalidTranscript",
    "TranscriptUnavailable",
    "VideoParentConflict",
    "TranscriptSavedIncomplete",
    "UnsupportedCourse",
    "StructurePaused",
    "LessonAccessChange",
    "VersionCollision",
    "SavedIncomplete",
    "StoreUnavailable",
  ),
  message: Schema.String,
  id: Schema.optional(id),
  currentState: Schema.optional(Schema.String),
  failedIds: Schema.optional(Schema.Array(id)),
  warnings: Schema.optional(Schema.Array(Schema.String)),
  changes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id,
        before: Schema.Literal("free", "pro"),
        after: Schema.Literal("free", "pro"),
        next: Schema.String,
      }),
    ),
  ),
  fields: Schema.optional(Schema.Array(Schema.String)),
}) {}

/** Deliberately excludes state, visibility, access, ownership, tags and integration IDs. */
export const DraftFields = Schema.Struct({
  description: optionalText(10000),
  summary: optionalText(10000),
  image: optionalText(2000),
  ogImage: optionalText(2000),
  github: optionalText(2000),
  gitpod: optionalText(2000),
});
export const DraftPost = Schema.Struct({
  id,
  type: Schema.Literal("post"),
  createdById: id,
  fields: Schema.Struct({
    title: Schema.String,
    body: Schema.optionalWith(Schema.NullOr(Schema.String), { exact: true }),
    slug: Schema.String,
    state: Schema.String,
    postType: Schema.String,
    ...DraftFields.fields,
  }),
});
const UpdateFields = Schema.Struct({
  title: Schema.optionalWith(postTitle, { exact: true }),
  body: optionalText(200000),
  access: Schema.optionalWith(Schema.Literal("free", "pro"), { exact: true }),
  visibility: Schema.optionalWith(Schema.Literal("public", "private", "unlisted"), {
    exact: true,
  }),
  ...DraftFields.fields,
});

const ContentTag = Schema.Struct({ id, name: Schema.String, primary: Schema.Boolean });
const ContentVideo = Schema.Struct({ id, state: Schema.String, ready: Schema.Boolean });
const ContentCourse = Schema.Struct({ id, title: Schema.String, slug: Schema.String });

const VersionedDraft = Schema.Struct({ ...DraftPost.fields, version: Schema.optional(id) });
export const ContentPost = Schema.Struct({
  ...VersionedDraft.fields,
  fields: Schema.Struct({
    ...DraftPost.fields.fields.fields,
    access: Schema.optional(Schema.String),
    visibility: Schema.optional(Schema.String),
    firstPublishedAt: Schema.optional(Schema.NullOr(Schema.Union(Schema.String, Schema.Number))),
  }),
  tags: Schema.optional(Schema.Array(ContentTag)),
  video: Schema.optional(Schema.NullOr(ContentVideo)),
  courses: Schema.optional(Schema.Array(ContentCourse)),
  url: Schema.optional(Schema.String),
});
export type ContentPost = typeof ContentPost.Type;
export const ContentPage = Schema.Struct({
  posts: Schema.Array(DraftPost),
  nextCursor: Schema.NullOr(Schema.String),
});
const common = { failure: ContentFailure, needsApproval: false };
const read = { readOnly: true, idempotent: true, destructive: false, openWorld: false };
const write = { ...read, readOnly: false, idempotent: false };
export const listPostsContract = defineContract("list_posts", {
  ...common,
  description: "List accessible posts in bounded ID order.",
  input: Schema.Struct({
    limit: Schema.Number.pipe(Schema.int(), Schema.between(1, 50)),
    cursor: Schema.optional(id),
  }),
  output: ContentPage,
  annotations: read,
});
export const getPostContract = defineContract("get_post", {
  ...common,
  description: "Read a post by ID.",
  input: Schema.Struct({ id }),
  output: DraftPost,
  annotations: read,
});
const draftInput = Schema.Struct({
  title: postTitle,
  body: text(0, 200000),
  postType: Schema.Literal("lesson", "article", "podcast", "course"),
  fields: DraftFields,
});
export const createDraftContract = defineContract("create_draft", {
  ...common,
  description: "Create a native CourseBuilder draft. Does not publish or write to Rails.",
  input: draftInput,
  output: DraftPost,
  annotations: write,
});
export const updateDraftContract = defineContract("update_draft", {
  ...common,
  description: "Edit a draft's title, body and allowed fields. Published posts cannot be edited.",
  input: Schema.Struct({
    id,
    title: Schema.optionalWith(postTitle, { exact: true }),
    body: optionalText(200000),
    fields: Schema.optionalWith(DraftFields, { exact: true }),
  }),
  output: DraftPost,
  annotations: write,
});

export const listVersionedPostsContract = {
  ...listPostsContract,
  output: Schema.Struct({ ...ContentPage.fields, posts: Schema.Array(VersionedDraft) }),
};
export const createVersionedDraftContract = {
  ...createDraftContract,
  description:
    "Create a draft. Reuse the same idempotencyKey on retry. Keys are shared with create_post. When created=false, nothing was written and the response shows the stored text.",
  input: Schema.Struct({ ...draftInput.fields, idempotencyKey: id }),
  output: Schema.Struct({ ...VersionedDraft.fields, created: Schema.Boolean }),
  annotations: { ...write, idempotent: true },
};
export const updateVersionedDraftContract = { ...updateDraftContract, output: VersionedDraft };
const versionScope =
  " Version covers title, body, description and address only. Access, visibility, tags, video and the course lesson list and order can change independently.";
export const readPostContract = defineContract("get_post", {
  ...common,
  description:
    "Read publication details, tags, video readiness, courses and the egghead.io URL." +
    versionScope,
  input: Schema.Struct({ id }),
  output: ContentPost,
  annotations: read,
});
export const createPostContract = defineContract("create_post", {
  ...common,
  description:
    "Create a lesson, article, podcast or course as a draft. A repeated key returns the existing post with created=false.",
  input: Schema.Struct({
    idempotencyKey: id,
    title: postTitle,
    body: optionalText(200000),
    postType: Schema.Literal("lesson", "article", "podcast", "course"),
    fields: Schema.optionalWith(DraftFields, { exact: true }),
    videoResourceId: Schema.optional(id),
  }),
  output: Schema.Struct({ ...ContentPost.fields, created: Schema.Boolean }),
  annotations: { ...write, idempotent: true },
});
const postWithWarnings = Schema.Struct({
  ...ContentPost.fields,
  warnings: Schema.optional(Schema.Array(Schema.String)),
});
export const updatePostContract = defineContract("update_post", {
  ...common,
  description:
    "Update only supplied fields. Optionally check the version read. Course warnings name lessons whose access changed." +
    versionScope,
  input: Schema.Struct({ id, fields: Schema.optional(UpdateFields), version: Schema.optional(id) }),
  output: postWithWarnings,
  annotations: write,
});
const videoInput = { videoResourceId: id };
const timedWords = Schema.Record({ key: Schema.String, value: Schema.Unknown });
const transcript = Schema.Struct({ ...videoInput, transcript: Schema.String, version: id });
export const getTranscriptContract = defineContract("get_transcript", {
  ...common,
  description:
    "Read a video transcript and its version. Set timestamps to true for the editable Deepgram results. If the results have no words, use redo_transcript.",
  input: Schema.Struct({ ...videoInput, timestamps: Schema.optional(Schema.Boolean) }),
  output: Schema.Struct({ ...transcript.fields, deepgramResults: Schema.optional(timedWords) }),
  annotations: read,
});
export const setTranscriptContract = defineContract("set_transcript", {
  ...common,
  description:
    "Save deepgramResults with the version from get_transcript. Correct punctuated_word in words for captions and sentence text in paragraphs for the page. Changing word alone has no visible effect.",
  input: Schema.Struct({ ...videoInput, version: id, deepgramResults: timedWords }),
  output: transcript,
  annotations: write,
});
export const redoTranscriptContract = defineContract("redo_transcript", {
  ...common,
  description:
    "Queue transcription again for a video linked to one post you manage. The new transcript replaces all corrections, including edits saved while it runs. Wait until it finishes before editing.",
  input: Schema.Struct(videoInput),
  output: Schema.Struct({ ...videoInput, queued: Schema.Boolean }),
  annotations: { ...write, openWorld: true },
});
export const setAuthorContract = defineContract("set_author", {
  ...common,
  description:
    "Assign a contributor as the post's author. Admins only. Coauthors keep their credits.",
  input: Schema.Struct({ id, userId: id }),
  output: ContentPost,
  annotations: write,
});
export const attachVideoContract = defineContract("attach_video", {
  ...common,
  description: "Attach or replace one video on a post.",
  input: Schema.Struct({ id, videoResourceId: id }),
  output: ContentPost,
  annotations: write,
});
export const publishPostContract = defineContract("publish_post", {
  ...common,
  description:
    "Publish using the required state and version from get_post. Course warnings name lessons whose access changed." +
    versionScope,
  input: Schema.Struct({
    id,
    version: id,
    lastKnownState: Schema.Literal("draft", "published", "archived", "deleted"),
  }),
  output: Schema.Struct({ post: ContentPost, warnings: Schema.Array(Schema.String) }),
  annotations: write,
});
export const unpublishPostContract = defineContract("unpublish_post", {
  ...common,
  description:
    "Return a published post to draft state. Course warnings name lessons whose access changed.",
  input: Schema.Struct({ id }),
  output: postWithWarnings,
  annotations: write,
});
export const archivePostContract = defineContract("archive_post", {
  ...common,
  description: "Archive a post. Course warnings name lessons whose access changed.",
  input: Schema.Struct({ id }),
  output: postWithWarnings,
  annotations: write,
});

export const listTagsContract = defineContract("list_tags", {
  ...common,
  description: "List available tags by ID and name.",
  input: Schema.Struct({}),
  output: Schema.Struct({ tags: Schema.Array(Schema.Struct({ id, name: Schema.String })) }),
  annotations: read,
});
export const setTagsContract = defineContract("set_tags", {
  ...common,
  description: "Replace all tags in order. Give one primary ID, or null for an empty list.",
  input: Schema.Struct({ id, tagIds: Schema.Array(id), primaryTagId: Schema.NullOr(id) }),
  output: ContentPost,
  annotations: write,
});

const CourseOrder = Schema.Array(
  Schema.Struct({ id, lessonIds: Schema.optional(Schema.Array(id)) }),
);
export type CourseOrder = typeof CourseOrder.Type;
const detail = {
  id,
  title: Schema.String,
  slug: Schema.NullOr(Schema.String),
  state: Schema.String,
  access: Schema.NullOr(Schema.Literal("free", "pro")),
};
const lesson = Schema.Union(
  Schema.Struct({ ...detail, kind: Schema.Literal("lesson") }),
  Schema.Struct({ id, kind: Schema.Literal("lesson") }),
);
const outline = {
  ...detail,
  order: CourseOrder,
  items: Schema.Array(
    Schema.Union(
      lesson,
      Schema.Struct({ ...detail, kind: Schema.Literal("section"), lessons: Schema.Array(lesson) }),
    ),
  ),
};
export const getCourseContract = defineContract("get_course", {
  ...common,
  description:
    "Read the course and its ordered sections and lessons. A linked lesson you cannot read shows only its ID and kind. Keep order for the next change. Use get_post to read the text and version before publishing.",
  input: Schema.Struct({ id }),
  output: Schema.Struct(outline),
  annotations: read,
});
export const setCourseLessonsContract = defineContract("set_course_lessons", {
  ...common,
  description:
    "Replace all course links. Send the order you read as lastKnown and the full new order. Use {id} for a lesson or {id,lessonIds} for an existing section. Omitted lessons leave this course.",
  input: Schema.Struct({ id, lastKnown: CourseOrder, order: CourseOrder }),
  output: Schema.Struct({ ...outline, removedLessonIds: Schema.Array(id) }),
  annotations: { ...write, destructive: true },
});
export const deleteEmptySectionContract = defineContract("delete_empty_section", {
  ...common,
  description:
    "Remove one empty, unshared section. Send the course id, sectionId and the full order from get_course as lastKnown. Move any lessons with set_course_lessons first.",
  input: Schema.Struct({ id, sectionId: id, lastKnown: CourseOrder }),
  output: setCourseLessonsContract.output,
  annotations: { ...write, destructive: true },
});
