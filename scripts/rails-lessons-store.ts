import { isDeepStrictEqual } from "node:util";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { type Lesson, lessonRows, resourceIds } from "./rails-lessons-input";

async function hasReferences(db: Connection, row: Lesson, lock: string) {
  const { id, videoId } = resourceIds(row);
  const checks = [
    ["ContentContribution", "contentId"],
    ["ContentResourceProduct", "resourceId"],
    ["ContentResourceTag", "contentResourceId"],
    ["ContentResourceVersion", "resourceId"],
    ["ResourceProgress", "resourceId"],
  ] as const;
  const matches = await Promise.all(
    checks.map(async ([table, column]) => {
      const [rows] = await db.execute<RowDataPacket[]>(
        `SELECT 1 FROM egghead_${table} WHERE ${column} IN (?, ?) LIMIT 1${lock}`,
        [id, videoId],
      );
      return rows.length > 0;
    }),
  );
  return matches.some(Boolean);
}

async function linksFor(db: Connection, row: Lesson, lock: string) {
  const { id, videoId } = resourceIds(row);
  const [links] = await db.execute<RowDataPacket[]>(
    `SELECT * FROM egghead_ContentResourceResource
     WHERE resourceOfId IN (?, ?) OR resourceId IN (?, ?)${lock}`,
    [id, videoId, id, videoId],
  );
  return links;
}

// Include soft-deleted rows and non-lesson posts. Lock indexed identities again
// in the write transaction. Never take a table-wide write lock for a JSON scan.
export async function decision(db: Connection, row: Lesson, lock = "") {
  const { id, videoId } = resourceIds(row);
  const [taken] = await db.execute<Array<RowDataPacket & { id: string }>>(
    `SELECT id FROM egghead_ContentResource WHERE id IN (?, ?) OR slug = ? ORDER BY id${lock}`,
    [id, videoId, row.slug],
  );
  if (taken.some((entry) => [id, videoId].includes(entry.id.toLowerCase()))) return "existing_id";
  if (taken.length) return "existing_slug";
  const railsId = String(row.railsId);
  const [matches] = await db.execute<Array<RowDataPacket & { legacy: number; playback: number }>>(
    `SELECT MAX(fields->>'$.legacyRailsId' = ?
          OR fields->>'$.legacyRailsLessonId' = ?
          OR (type IN ('lesson','post') AND (fields->>'$.eggheadLessonId' = ?
              OR fields->>'$.legacySourceId' = ?))) AS legacy,
            MAX(BINARY fields->>'$.muxPlaybackId' = ?) AS playback
     FROM egghead_ContentResource`,
    [railsId, railsId, railsId, railsId, row.video.muxPlaybackId],
  );
  if (matches[0]?.legacy) return "existing_legacyRailsId";
  if (matches[0]?.playback) return "existing_playback";
  if ((await linksFor(db, row, lock)).length || (await hasReferences(db, row, lock)))
    return "existing_reference";
  return "insert";
}

type Import = { row: Lesson; createdById: string; planSha256: string };

async function insert(db: Connection, input: Import) {
  const current = await decision(db, input.row, " FOR UPDATE");
  if (current !== "insert") return current;
  const { lesson, video, link } = lessonRows(
    input.row,
    input.createdById,
    input.planSha256,
    new Date(),
  );
  await db.execute(
    `INSERT INTO egghead_ContentResource (id, type, createdById, fields, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
    [lesson, video].flatMap((resource) => [
      resource.id,
      resource.type,
      resource.createdById,
      JSON.stringify(resource.fields),
      resource.createdAt,
      resource.updatedAt,
    ]),
  );
  await db.execute(
    `INSERT INTO egghead_ContentResourceResource (resourceOfId, resourceId, position, metadata, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      link.resourceOfId,
      link.resourceId,
      link.position,
      JSON.stringify(link.metadata),
      link.createdAt,
      link.updatedAt,
    ],
  );
  return "inserted";
}

async function undo(db: Connection, input: Import) {
  const { id, videoId } = resourceIds(input.row);
  const [resources] = await db.execute<
    Array<RowDataPacket & { id: string; createdAt: Date | null }>
  >("SELECT * FROM egghead_ContentResource WHERE id IN (?, ?) FOR UPDATE", [id, videoId]);
  const links = await linksFor(db, input.row, " FOR UPDATE");
  if (resources.length === 0 && links.length === 0) return "absent";
  const lesson = resources.find((resource) => resource.id === id);
  const video = resources.find((resource) => resource.id === videoId);
  if (!lesson?.createdAt || !video || links.length !== 1) return "refused_changed";
  // Compare all columns including stamps, timestamps and JSON. MySQL may
  // reorder object keys. A partial match never authorizes a partial delete.
  const expected = lessonRows(input.row, input.createdById, input.planSha256, lesson.createdAt);
  if (!isDeepStrictEqual({ lesson, video, link: links[0] }, expected)) return "refused_changed";
  if (await hasReferences(db, input.row, " FOR UPDATE")) return "refused_referenced";

  const [linkResult] = await db.execute<ResultSetHeader>(
    "DELETE FROM egghead_ContentResourceResource WHERE resourceOfId = ? AND resourceId = ?",
    [id, videoId],
  );
  const [resourceResult] = await db.execute<ResultSetHeader>(
    "DELETE FROM egghead_ContentResource WHERE id IN (?, ?)",
    [id, videoId],
  );
  if (linkResult.affectedRows !== 1 || resourceResult.affectedRows !== 2) {
    throw new Error("Unexpected lesson undo count");
  }
  return "removed";
}

export async function changeLesson(db: Connection, mode: "apply" | "undo", input: Import) {
  await db.beginTransaction();
  try {
    const outcome = mode === "apply" ? await insert(db, input) : await undo(db, input);
    await db.commit();
    return outcome;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
