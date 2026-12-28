import { isDeepStrictEqual } from "node:util";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { fieldsFromJson, stringField } from "../apps/web/src/content/fields";
import {
  lessonExplicitlyProFromFields,
  lessonFreeForeverFromFields,
} from "../apps/web/src/content/lesson-access";
import { sha256, type Video, videoRows, VideoImportError } from "./rails-lesson-videos-input";

const identities = ["legacyRailsId", "legacyRailsLessonId", "legacySourceId", "eggheadLessonId"];
const sources = [
  "muxPlaybackId",
  "currentVideoHlsUrl",
  "currentVideoDashUrl",
  "videoUrl",
  "hlsUrl",
  "url",
];

// JSON identities have no unique index. Scan them without write locks once
// per invocation. Only indexed lookups below may take transaction locks.
export async function conflicts(db: Connection, videos: Video[]) {
  const [rows] = await db.query<RowDataPacket[]>(`
    SELECT id, type, slug, fields->>'$.postType' AS postType, fields->>'$.legacyRailsLessonId' AS lessonId,
           fields->>'$.legacyRailsId' AS railsId, fields->>'$.legacySourceId' AS sourceId,
           fields->>'$.eggheadLessonId' AS eggheadId, fields->>'$.videoResourceId' AS videoId,
           fields->>'$.muxPlaybackId' AS playback, fields->>'$.currentVideoHlsUrl' AS hls,
           fields->>'$.hlsUrl' AS stream, fields->>'$.videoUrl' AS videoUrl, fields->>'$.url' AS url
    FROM egghead_ContentResource
    WHERE type IN ('videoResource','lesson','post')
      OR fields->>'$.videoResourceId' IS NOT NULL
      OR fields->>'$.muxPlaybackId' IS NOT NULL OR fields->>'$.currentVideoHlsUrl' IS NOT NULL`);
  const blocked = new Set<number>();
  for (const row of rows) {
    const ids = new Set([row["lessonId"], row["railsId"], row["sourceId"], row["eggheadId"]]);
    const urls = [row["hls"], row["stream"], row["videoUrl"], row["url"]];
    for (const video of videos) {
      if (row["id"] === video.id) continue; // compared in full under lock
      if (
        (row["type"] === "videoResource" ||
          ((row["type"] === "lesson" || (row["type"] === "post" && row["postType"] === "lesson")) &&
            row["slug"] !== video.slug)) &&
        ids.has(String(video.railsId))
      )
        blocked.add(video.index);
      if (
        row["videoId"] === video.id ||
        urls.includes(video.hls) ||
        (video.playback &&
          (video.playback === row["playback"] ||
            urls.some((url) => typeof url === "string" && url.includes(video.playback ?? ""))))
      )
        blocked.add(video.index);
    }
  }
  return blocked;
}

type Approval = { createdById: string; planSha256: string; parentsSha256: string };
type Resource = RowDataPacket & {
  id: string;
  type: string;
  fields: unknown;
  createdAt: Date | null;
};
type Link = RowDataPacket & { resourceOfId: string };

async function references(db: Connection, id: string, lock: string) {
  const checks = [
    ["ContentContribution", "contentId"],
    ["ContentResourceProduct", "resourceId"],
    ["ContentResourceTag", "contentResourceId"],
    ["ContentResourceVersion", "resourceId"],
    ["ResourceProgress", "resourceId"],
    ["LessonProgress", "lessonId"],
    ["ContentResourceResource", "resourceOfId"],
  ] as const;
  const hits = await Promise.all(
    checks.map(async ([table, column]) => {
      const [rows] = await db.execute<RowDataPacket[]>(
        `SELECT 1 FROM egghead_${table} WHERE ${column} = ? LIMIT 1${lock}`,
        [id],
      );
      return rows.length > 0;
    }),
  );
  return hits.some(Boolean);
}

async function readVideo(db: Connection, id: string, lock: string) {
  const [rows] = await db.execute<Resource[]>(
    `SELECT * FROM egghead_ContentResource WHERE id = ?${lock}`,
    [id],
  );
  const [links] = await db.execute<Link[]>(
    `SELECT * FROM egghead_ContentResourceResource WHERE resourceId = ? ORDER BY resourceOfId${lock}`,
    [id],
  );
  return { video: rows[0], links };
}

function unchanged(state: Awaited<ReturnType<typeof readVideo>>, row: Video, approval: Approval) {
  const parents = state.links.map((link) => link.resourceOfId);
  if (!state.video?.createdAt || sha256(JSON.stringify(parents)) !== approval.parentsSha256)
    return false;
  const expected = videoRows(
    row,
    parents,
    approval.createdById,
    approval.planSha256,
    state.video.createdAt,
  );
  return isDeepStrictEqual(state, expected);
}

function checkLesson(
  lesson: Resource,
  row: Video,
  privateSources: string[],
): "ambiguous_lesson" | "access_mismatch" | "existing_source" | "public_source" | null {
  const fields = fieldsFromJson(lesson.fields);
  if (
    fields["slug"] !== row.slug ||
    lesson["deletedAt"] !== null ||
    identities.some(
      (key) =>
        fields[key] != null && fields[key] !== row.railsId && fields[key] !== String(row.railsId),
    )
  )
    return "ambiguous_lesson";
  if (
    lessonFreeForeverFromFields(fields) === row.pro ||
    (row.pro && !lessonExplicitlyProFromFields(fields)) ||
    ["isProContent", "is_pro_content"].some((key) => fields[key] != null && fields[key] !== row.pro)
  )
    return "access_mismatch";
  if (fields["videoResourceId"] || sources.some((key) => stringField(fields, key)))
    return "existing_source";
  const text = JSON.stringify(lesson);
  if (privateSources.some((source) => text.includes(source))) return "public_source";
  return null;
}

const locked = " FOR UPDATE";

export async function inspectLesson(
  db: Connection,
  row: Video,
  blocked: Set<number>,
  privateSources: string[],
  approval?: Approval,
) {
  const lock = approval ? locked : "";
  const state = await readVideo(db, row.id, lock);
  const exists = state.video || state.links.length > 0;
  if (exists && (!approval || !unchanged(state, row, approval)))
    return { action: approval ? "already_imported_changed" : "existing_video" } as const;
  if (blocked.has(row.index)) return { action: "identity_conflict" } as const;
  if (await references(db, row.id, lock)) return { action: "referenced" } as const;

  // Same lesson family as the page and embed. Include hidden lessons and
  // refuse ambiguous identities instead of choosing just the canonical row.
  const [lessons] = await db.execute<Resource[]>(
    `
    SELECT * FROM egghead_ContentResource WHERE slug = ?
      AND (type = 'lesson' OR (type = 'post' AND fields->>'$.postType' = 'lesson'))
    ORDER BY id${lock}`,
    [row.slug],
  );
  if (!lessons.length) return { action: "missing_lesson" } as const;
  for (const lesson of lessons) {
    const reason = checkLesson(lesson, row, privateSources);
    if (reason) return { action: reason };
  }
  const parents = lessons.map((lesson) => lesson.id);
  const parentsSha256 = sha256(JSON.stringify(parents));
  if (approval && parentsSha256 !== approval.parentsSha256)
    return { action: "lesson_set_changed" } as const;
  const [links] = await db.execute<Array<RowDataPacket & { resourceId: string }>>(
    `
    SELECT link.resourceId FROM egghead_ContentResourceResource link
    LEFT JOIN egghead_ContentResource child ON child.id = link.resourceId
    WHERE link.resourceOfId IN (${parents.map(() => "?").join(",")})
      AND (child.id IS NULL OR child.type IN ('videoResource','video'))${lock}`,
    parents,
  );
  if (links.some((link) => link.resourceId !== row.id)) return { action: "existing_link" } as const;
  if (exists) return { action: "already_imported" } as const;
  return { action: "insert", parents, parentsSha256 } as const;
}

// A direct JSON pointer can outlive a link. Never run a locking JSON scan.
export async function directReferences(db: Connection) {
  const [rows] = await db.query<Array<RowDataPacket & { videoId: string }>>(
    "SELECT fields->>'$.videoResourceId' AS videoId FROM egghead_ContentResource WHERE fields->>'$.videoResourceId' IS NOT NULL",
  );
  return new Set(rows.map((row) => row.videoId));
}

async function undo(db: Connection, row: Video, approval: Approval, pointers: Set<string>) {
  const state = await readVideo(db, row.id, locked);
  if (!state.video && !state.links.length) return "absent";
  if (!unchanged(state, row, approval)) return "refused_changed";
  if (pointers.has(row.id) || (await references(db, row.id, locked))) return "refused_referenced";
  const [links] = await db.execute<ResultSetHeader>(
    "DELETE FROM egghead_ContentResourceResource WHERE resourceId = ?",
    [row.id],
  );
  const [video] = await db.execute<ResultSetHeader>(
    "DELETE FROM egghead_ContentResource WHERE id = ? AND type = 'videoResource'",
    [row.id],
  );
  if (links.affectedRows !== state.links.length || video.affectedRows !== 1)
    throw new VideoImportError("Unexpected undo count");
  return "removed";
}

type Operation =
  | { mode: "undo"; pointers: Set<string> }
  | { mode: "apply"; blocked: Set<number>; privateSources: string[] };

async function write(db: Connection, row: Video, approval: Approval, op: Operation) {
  if (op.mode === "undo") return undo(db, row, approval, op.pointers);
  const decision = await inspectLesson(db, row, op.blocked, op.privateSources, approval);
  if (decision.action !== "insert") return decision.action;
  const { video, links } = videoRows(
    row,
    decision.parents,
    approval.createdById,
    approval.planSha256,
    new Date(),
  );
  await db.execute(
    `INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      video.id,
      video.type,
      video.createdById,
      JSON.stringify(video.fields),
      video.createdAt,
      video.updatedAt,
    ],
  );
  await db.execute(
    `INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position, metadata, createdAt, updatedAt)
     VALUES ${links.map(() => "(?, ?, ?, ?, ?, ?)").join(",")}`,
    links.flatMap((link) => [
      link.resourceOfId,
      link.resourceId,
      link.position,
      JSON.stringify(link.metadata),
      link.createdAt,
      link.updatedAt,
    ]),
  );
  if (!unchanged(await readVideo(db, row.id, locked), row, approval))
    throw new VideoImportError("Video readback failed");
  return "inserted";
}

export async function changeVideo(db: Connection, row: Video, approval: Approval, op: Operation) {
  await db.beginTransaction();
  try {
    const result = await write(db, row, approval, op);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback().catch(() => undefined);
    throw error;
  }
}
