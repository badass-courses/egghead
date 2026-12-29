import "server-only";
import { Either, Schema } from "effect";
import { z } from "zod";
import { createPostContract, updatePostContract } from "@egghead/core/contracts/content";
import { PostActionSchema, PostStateSchema } from "@/lib/posts";
import { publishWarnings } from "@/lib/posts/publish-checklist";
import type { authenticateDevice } from "@/server/device-identity";
import { contentActor } from "./actor";
import {
  changeDevicePost,
  createDevicePost,
  deleteDevicePost,
  publicationError,
  readDevicePost,
} from "./publishing";

const update = z.strictObject({
  id: z.string().min(1).max(200),
  fields: z.unknown().optional(),
  version: z.string().min(1).max(200).optional(),
  videoResourceId: z.string().min(1).max(200).optional(),
  lastKnownState: PostStateSchema.optional(),
});

function operation(method: string) {
  if (method === "GET") return "read";
  if (method === "POST") return "create";
  if (method === "DELETE") return "delete";
  return "save";
}

export async function devicePostRequest(
  request: Request,
  identity: NonNullable<Awaited<ReturnType<typeof authenticateDevice>>>,
  headers: HeadersInit,
) {
  const respond = (body: unknown, status = 200) => Response.json(body, { status, headers });
  const invalid = () => respond({ error: "Invalid post input" }, 400);
  const actor = contentActor(identity, request.headers.get("X-Actor-Label") ?? "device-api");
  if (!actor) return invalid();
  const { userId, tokenId, actorLabel } = actor;
  const audit = { userId, tokenId, actorLabel };
  const { ability } = identity;
  const params = new URL(request.url).searchParams;
  try {
    if (request.method === "GET") {
      const id = params.get("id");
      const slug = params.get("slug");
      if (!id && !slug) return invalid();
      return respond(await readDevicePost(ability, id ? { id } : { slug: slug ?? "" }));
    }
    if (request.method === "DELETE") {
      const id = params.get("id");
      if (!id) return invalid();
      await deleteDevicePost(ability, id, audit);
      return respond({ message: "Post deleted successfully" });
    }
    const body: unknown = await request.json().catch(() => null);
    if (request.method === "POST") {
      const input = z.record(z.string(), z.unknown()).safeParse(body);
      if (!input.success) return invalid();
      const decoded = Schema.decodeUnknownEither(createPostContract.input)(
        { postType: "lesson", ...input.data },
        { onExcessProperty: "error" },
      );
      if (Either.isLeft(decoded)) return invalid();
      const post = await createDevicePost(ability, decoded.right, audit);
      return respond(post, post.created ? 201 : 200);
    }
    const action = PostActionSchema.safeParse(params.get("action") ?? "save");
    const parsed = update.safeParse(body);
    if (!parsed.success || !action.success) return invalid();
    const { id, fields = {}, videoResourceId, lastKnownState, version } = parsed.data;
    if (action.data === "publish" && (!lastKnownState || !version))
      return respond({ error: "lastKnownState and version are required" }, 400);
    const decoded = Schema.decodeUnknownEither(updatePostContract.input)(
      { id, fields, version },
      { onExcessProperty: "error" },
    );
    if (Either.isLeft(decoded)) return invalid();
    const post = await changeDevicePost(
      ability,
      { ...decoded.right, action: action.data, videoResourceId, lastKnownState },
      audit,
    );
    return respond(action.data === "publish" ? { ...post, warnings: publishWarnings } : post);
  } catch (error) {
    const failure = await publicationError(error, operation(request.method));
    const [status, code] = (
      {
        NotFound: [404, "NotFound"],
        Unauthorized: [403, "Unauthorized"],
        Conflict: [409, failure.currentState ? "post_state_conflict" : "Conflict"],
        UnsupportedPost: [422, "unsupported_post"],
        UnsupportedCourse: [422, "unsupported_course"],
        StructurePaused: [503, "structure_paused"],
        LessonAccessChange: [409, "lesson_access_change"],
        VersionCollision: [409, "post_version_collision"],
        StoreUnavailable: [503, "StoreUnavailable"],
        SavedIncomplete: [500, "post_saved_update_incomplete"],
      } as const
    )[failure.code];
    return respond(
      {
        error: failure.message,
        code,
        id: failure.id,
        currentState: failure.currentState,
        changes: failure.changes,
        fields: failure.fields,
      },
      status,
    );
  }
}
