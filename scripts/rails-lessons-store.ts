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

type IdentityRow = RowDataPacket & {
  id: string;
  type: string;
  legacyId: string | null;
  lessonId: string | null;
  eggheadId: string | null;
  sourceId: string | null;
  playbackId: string | null;
};

// One unlocked scan per plan or apply. The input has already rejected duplicate
// lesson and playback ids, so inserts within this batch cannot collide here.
// Podcasts and success stories were counted on their own in Rails, so their
// legacySourceId is no lesson's number. Any other post's may be one.
// An earlier media import left video rows that nothing uses. Such a row takes
// neither its lesson number nor its film. A removed link still counts as use.
export async function readCatalog(db: Connection) {
  const [rows] = await db.query<IdentityRow[]>(`
    SELECT id, type,
           fields->>'$.legacyRailsId' AS legacyId,
           fields->>'$.legacyRailsLessonId' AS lessonId,
           CASE WHEN type IN ('lesson','post') THEN fields->>'$.eggheadLessonId' END AS eggheadId,
           CASE WHEN type = 'post' AND fields->>'$.postType' IN ('podcast','success-story') THEN NULL
                WHEN type IN ('lesson','post') THEN fields->>'$.legacySourceId' END AS sourceId,
           fields->>'$.muxPlaybackId' AS playbackId
    FROM egghead_ContentResource`);
  // Each read is short on its own, and comes after the rows, so that a video
  // used in the meantime counts. The database ignores case in these ids.
  const [links] = await db.query<Array<RowDataPacket & { parent: string; child: string }>>(
    "SELECT resourceOfId AS parent, resourceId AS child FROM egghead_ContentResourceResource",
  );
  const [names] = await db.query<Array<RowDataPacket & { video: string }>>(`
    SELECT fields->>'$.videoResourceId' AS video FROM egghead_ContentResource
    WHERE fields->>'$.videoResourceId' IS NOT NULL`);
  const used = new Set(
    [...links.flatMap((link) => [link.parent, link.child]), ...names.map((row) => row.video)].map(
      (id) => id.toLowerCase(),
    ),
  );
  const railsIds = new Set<string>();
  const playbackIds = new Set<string>();
  // Public text may not name any film, not even that of an unused row.
  const allPlaybackIds = new Set<string>();
  for (const row of rows) {
    if (row.playbackId) allPlaybackIds.add(row.playbackId);
    if (row.type === "videoResource" && !used.has(row.id.toLowerCase())) continue;
    for (const id of [row.legacyId, row.lessonId, row.eggheadId, row.sourceId]) {
      if (id) railsIds.add(id);
    }
    if (row.playbackId) playbackIds.add(row.playbackId);
  }
  return { railsIds, playbackIds, allPlaybackIds };
}

type Catalog = Awaited<ReturnType<typeof readCatalog>>;

// Include soft-deleted rows and non-lesson posts. Lock indexed identities again
// in the write transaction. Never take a table-wide write lock for a JSON scan.
export async function decision(
  db: Connection,
  row: Lesson,
  catalog: Catalog,
  approval?: Pick<Import, "createdById" | "planSha256">,
) {
  const lock = approval ? " FOR UPDATE" : "";
  const { id, videoId } = resourceIds(row);
  const [taken] = await db.execute<Array<RowDataPacket & { id: string; plan: string | null }>>(
    `SELECT id, fields->>'$.railsLessonImport.planSha256' AS plan FROM egghead_ContentResource WHERE id IN (?, ?) OR slug = ? ORDER BY id${lock}`,
    [id, videoId, row.slug],
  );
  if (
    approval &&
    taken.length === 2 &&
    [id, videoId].every((key) =>
      taken.some((entry) => entry.id === key && entry.plan === approval.planSha256),
    )
  ) {
    const state = await importedState(db, { ...approval, row });
    return state === "unchanged" ? "already_imported" : "already_imported_changed";
  }
  if (taken.some((entry) => [id, videoId].includes(entry.id.toLowerCase()))) return "existing_id";
  if (taken.length) return "existing_slug";
  if (catalog.railsIds.has(String(row.railsId))) return "existing_legacyRailsId";
  if (catalog.playbackIds.has(row.video.muxPlaybackId)) return "existing_playback";
  if ((await linksFor(db, row, lock)).length || (await hasReferences(db, row, lock)))
    return "existing_reference";
  return "insert";
}

type Import = { row: Lesson; createdById: string; planSha256: string };

async function insert(db: Connection, input: Import, catalog: Catalog) {
  const current = await decision(db, input.row, catalog, input);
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

async function importedState(db: Connection, input: Import) {
  const { id, videoId } = resourceIds(input.row);
  const [resources] = await db.execute<
    Array<RowDataPacket & { id: string; createdAt: Date | null }>
  >("SELECT * FROM egghead_ContentResource WHERE id IN (?, ?) FOR UPDATE", [id, videoId]);
  const links = await linksFor(db, input.row, " FOR UPDATE");
  if (resources.length === 0 && links.length === 0) return "absent";
  const lesson = resources.find((resource) => resource.id === id);
  const video = resources.find((resource) => resource.id === videoId);
  if (!lesson?.createdAt || !video || links.length !== 1) return "changed";
  // Compare all columns including stamps, timestamps and JSON. MySQL may
  // reorder object keys. A partial match never authorizes a partial delete.
  const expected = lessonRows(input.row, input.createdById, input.planSha256, lesson.createdAt);
  return isDeepStrictEqual({ lesson, video, link: links[0] }, expected) ? "unchanged" : "changed";
}

async function undo(db: Connection, input: Import) {
  const state = await importedState(db, input);
  if (state === "absent") return "absent";
  if (state === "changed") return "refused_changed";
  const { id, videoId } = resourceIds(input.row);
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

export async function changeLesson(
  db: Connection,
  operation: { mode: "apply"; catalog: Catalog } | { mode: "undo" },
  input: Import,
) {
  await db.beginTransaction();
  try {
    const outcome =
      operation.mode === "apply"
        ? await insert(db, input, operation.catalog)
        : await undo(db, input);
    await db.commit();
    return outcome;
  } catch (error) {
    // Keep the original failure if the connection also dropped during rollback.
    await db.rollback().catch(() => undefined);
    throw error;
  }
}
