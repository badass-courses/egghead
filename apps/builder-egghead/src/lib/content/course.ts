import "server-only";
import { subject } from "@casl/ability";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { ContentAudit } from "@egghead/core/content";
import {
  ContentFailure,
  type CourseOrder,
  type deleteEmptySectionContract,
  type setCourseLessonsContract,
} from "@egghead/core/contracts/content";
import type { AppAbility } from "@/ability";
import { db } from "@/db";
import { contentResource, contentResourceResource as links } from "@/db/schema";
import { PostSchema } from "@/lib/posts";
import {
  addLink,
  courseBuilderStructure,
  moveLink,
  removeLink,
  type CourseTransaction,
} from "@/lib/posts/course-links";
import { recordPostWrite } from "@/lib/posts/post-audit";
import { refreshWeb } from "@/lib/posts/refresh-web";
import { siteAccess, trackLessonAccess } from "@/lib/posts/site-access";
import { assertManagedStructureRow, StructureWriteError } from "@/lib/posts/structure-write-policy";
import { invalidatePosts } from "@/lib/posts/write-internal";
import { refreshPostInTypeSense } from "@/lib/typesense/post";

type Row = typeof contentResource.$inferSelect;
type Edge = typeof links.$inferSelect;
type Change = typeof setCourseLessonsContract.input.Type | typeof deleteEmptySectionContract.input.Type;
const missing = (id?: string) =>
  new ContentFailure({ code: "NotFound", id, message: "Course or lesson unavailable." });
const conflict = (message: string) => new ContentFailure({ code: "Conflict", message });
const unsupported = (id?: string) =>
  new ContentFailure({
    code: "UnsupportedCourse",
    id,
    message:
      "This kind of course can't be edited here. Use a course post with lesson posts and existing sections.",
  });
const lesson = (row: Row) =>
  row.type === "lesson" || (row.type === "post" && row.fields?.postType === "lesson");
const section = (row: Row) => row.type === "section";
const live = (row: Row) => !row.deletedAt && row.fields?.state !== "deleted";

function editable(ability: AppAbility, row: Row | undefined) {
  try {
    assertManagedStructureRow(ability, row && { ...row, resources: null });
  } catch (error) {
    if (error instanceof StructureWriteError) throw missing(row?.id);
    throw error;
  }
}
const readable = (ability: AppAbility, row: Row) =>
  live(row) && ability.can("read", subject("Content", { ...row, resources: null }));

// Lock the course before reading its links. A second writer compares against
// the first writer's committed order, including the contents of every section.
async function load(tx: CourseTransaction, ability: AppAbility, id: string, writing: boolean) {
  const byId = tx.select().from(contentResource).where(eq(contentResource.id, id));
  const [course] = await (writing ? byId.for("update") : byId);
  if (!course || course.id !== id || !readable(ability, course)) throw missing();
  if (writing) editable(ability, course);
  if (course.type !== "post" || course.fields?.postType !== "course") throw unsupported();
  if (!PostSchema.safeParse(course).success) throw unsupported();
  const rows = new Map<string, Row>();
  const hidden = new Set<string>();
  const edges: Edge[] = [];
  async function children(parents: string[]) {
    const query = tx
      .select({ edge: links, row: contentResource })
      .from(links)
      .innerJoin(contentResource, eq(contentResource.id, links.resourceId))
      .where(inArray(links.resourceOfId, parents))
      .orderBy(asc(links.position), asc(contentResource.createdAt), asc(contentResource.id));
    const result = await (writing ? query.for("update") : query);
    const byParent = new Map<string, string[]>();
    for (const { edge, row } of result) {
      edges.push(edge);
      if (edge.deletedAt || !live(row)) continue;
      if (section(row) && edge.resourceOfId !== id) throw unsupported(row.id);
      if (!lesson(row) && !section(row)) {
        if (writing) throw unsupported(row.id);
        continue;
      }
      if (!readable(ability, row)) {
        if (!lesson(row)) throw missing(row.id);
        hidden.add(row.id);
      }
      if (rows.has(row.id)) throw unsupported(row.id);
      rows.set(row.id, row);
      const siblings = byParent.get(edge.resourceOfId) ?? [];
      siblings.push(row.id);
      byParent.set(edge.resourceOfId, siblings);
    }
    return byParent;
  }
  const top = (await children([id])).get(id) ?? [];
  const sections = [...rows.values()].filter(section).map((row) => row.id);
  const nested = sections.length ? await children(sections) : new Map<string, string[]>();
  const order = top.map((child) =>
    sections.includes(child) ? { id: child, lessonIds: nested.get(child) ?? [] } : { id: child },
  );
  return { course, order, rows, edges, sections, hidden };
}

type Outline = Awaited<ReturnType<typeof load>>;
function describe(
  { course, rows, hidden }: Outline,
  order: CourseOrder,
  access: Awaited<ReturnType<typeof siteAccess>>,
) {
  function details(row: Row | undefined) {
    if (!row) throw missing();
    const fields = row.fields;
    return {
      id: row.id,
      title: typeof fields?.title === "string" ? fields.title : "Untitled",
      slug: typeof fields?.slug === "string" ? fields.slug : null,
      state: typeof fields?.state === "string" ? fields.state : "draft",
      access: access.get(row.id) ?? null,
    };
  }
  const item = (id: string) =>
    hidden.has(id)
      ? { id, kind: "lesson" as const }
      : { ...details(rows.get(id)), kind: "lesson" as const };
  return {
    ...details(course),
    order,
    items: order.map(({ id, lessonIds }) =>
      lessonIds
        ? { ...details(rows.get(id)), kind: "section" as const, lessons: lessonIds.map(item) }
        : item(id),
    ),
  };
}

export function readCourse(ability: AppAbility, id: string) {
  return db.transaction(async (tx) => {
    const outline = await load(tx, ability, id, false);
    const access = await siteAccess([outline.course, ...outline.rows.values()], tx);
    return describe(outline, outline.order, access);
  });
}

function positions(course: string, order: CourseOrder) {
  const map = new Map<string, { parent: string; position: number }>();
  function add(id: string, parent: string, position: number) {
    if (map.has(id) || id === course) throw conflict("Give each section and lesson once.");
    map.set(id, { parent, position });
  }
  order.forEach(({ id, lessonIds }, position) => {
    add(id, course, position);
    lessonIds?.forEach((child, index) => add(child, id, index));
  });
  return map;
}

// One transaction uses one connection. Keep its statements in order and
// avoid sending a whole course to the search service at the same time.
function inOrder<T>(items: Iterable<T>, work: (item: T) => Promise<void>) {
  return Array.from(items).reduce((done, item) => done.then(() => work(item)), Promise.resolve());
}

async function retireSection(
  tx: CourseTransaction,
  ability: AppAbility,
  outline: Outline,
  sectionId: string,
  audit: ContentAudit,
) {
  const { course, rows } = outline;
  const { id } = course;
  const target = rows.get(sectionId);
  if (!target || !section(target)) throw missing(sectionId);
  editable(ability, target);

  // Even links omitted from the outline can affect lesson access. Lock the
  // links themselves, including those whose other end is no longer visible.
  const parents = await tx
    .select({ id: links.resourceOfId })
    .from(links)
    .where(eq(links.resourceId, sectionId))
    .for("update");
  if (parents.length !== 1 || parents[0]?.id !== id) throw unsupported(sectionId);
  const [child] = await tx
    .select({ id: links.resourceId })
    .from(links)
    .where(eq(links.resourceOfId, sectionId))
    .limit(1)
    .for("update");
  if (child) {
    const entry = outline.order.find((item) => item.id === sectionId);
    if (entry?.lessonIds?.length) throw conflict("The section still has content. Move its lessons first.");
    throw conflict("This section has hidden links. Ask Support to check them.");
  }

  // As with a deleted post, keep the row and its original place for recovery.
  await tx
    .update(contentResource)
    .set({
      deletedAt: new Date(),
      fields: { ...target.fields, state: "deleted", ...recordPostWrite(target.fields, audit) },
    })
    .where(eq(contentResource.id, sectionId));
  const remaining = outline.order.filter((item) => item.id !== sectionId);
  const access = await siteAccess([course, ...rows.values()], tx);
  return {
    result: { ...describe(outline, remaining, access), removedLessonIds: [] },
    refresh: [id],
  };
}

async function saveCourseOrder(
  tx: CourseTransaction,
  ability: AppAbility,
  outline: Outline,
  order: CourseOrder,
) {
  const { course, rows, sections, edges } = outline;
  const { id } = course;
  const before = positions(id, outline.order);
  const after = positions(id, order);
  const requested = order.filter((item) => item.lessonIds).map((item) => item.id);
  if (requested.length !== sections.length || requested.some((key) => !sections.includes(key)))
    throw conflict("Keep every section and its lesson list.");
  if (sections.length) {
    const shared = await tx
      .select({ parent: links.resourceOfId })
      .from(links)
      .where(and(inArray(links.resourceId, sections), isNull(links.deletedAt)))
      .for("update");
    if (shared.some((edge) => edge.parent !== id)) throw unsupported();
  }
  const added = [...after.keys()].filter((key) => !before.has(key));
  if (added.length) {
    const found = await tx
      .select()
      .from(contentResource)
      .where(inArray(contentResource.id, added))
      .for("update");
    for (const row of found) {
      if (!readable(ability, row)) throw missing(row.id);
      if (!lesson(row)) throw unsupported(row.id);
      rows.set(row.id, row);
    }
    for (const key of added) if (!rows.has(key)) throw missing(key);
  }
  const removedLessonIds = [...before.keys()].filter((key) => !after.has(key));
  const parents = new Map(rows).set(id, course);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const previous = before.get(key);
    const next = after.get(key);
    // Shifting a position within the same parent only changes the course order.
    if (previous?.parent === next?.parent) continue;
    editable(ability, rows.get(key));
    if (previous) editable(ability, parents.get(previous.parent));
    if (next) editable(ability, parents.get(next.parent));
  }

  const all = [course, ...rows.values()];
  const compare = await trackLessonAccess(tx, all);
  await inOrder(removedLessonIds, async (key) => {
    const previous = before.get(key);
    if (previous) await removeLink(tx, previous.parent, key);
  });
  await inOrder(after, async ([key, { parent, position }]) => {
    const previous = before.get(key);
    const edge = edges.find((link) => link.resourceOfId === parent && link.resourceId === key);
    if (!previous) await addLink(tx, parent, key, position, !!edge?.deletedAt);
    else if (previous.parent !== parent || edge?.position !== position) {
      if (edge?.deletedAt) await removeLink(tx, parent, key);
      await moveLink(tx, {
        resourceId: key,
        currentParentResourceId: previous.parent,
        parentResourceId: parent,
        position,
      });
    }
  });
  // Course membership can decide access for a lesson without its own choice.
  // Read our proposed links on the same connection and roll back any change.
  const { proposed, changes: affected } = await compare();
  const changes = affected.map(({ row, before, after }) => {
    if (outline.hidden.has(row.id)) throw missing(row.id);
    return {
      id: row.id,
      before,
      after,
      next:
        row.type === "lesson"
          ? "This imported lesson's access cannot be set here. Leave its links unchanged."
          : "Use update_post to set the lesson's access explicitly, then send the order again.",
    };
  });
  if (changes.length)
    throw new ContentFailure({
      code: "LessonAccessChange",
      changes,
      message: "This order would change who can watch. Nothing was saved.",
    });
  // The post index and editor can only update lesson posts.
  for (const row of rows.values()) {
    if (row.type === "lesson" && !isDeepStrictEqual(before.get(row.id), after.get(row.id))) {
      if (outline.hidden.has(row.id)) throw missing(row.id);
      throw new ContentFailure({
        code: "UnsupportedCourse",
        id: row.id,
        message: "This imported lesson cannot be moved here.",
      });
    }
  }
  return {
    result: { ...describe(outline, order, proposed), removedLessonIds },
    // Search has these in the wrong place, so they go first in case the rest is cut off.
    // Nothing leads from the course to a removed lesson any more.
    refresh: [
      ...new Set([
        ...removedLessonIds,
        ...added,
        id,
        ...[...rows.values()].filter((row) => row.type === "post").map((row) => row.id),
      ]),
    ],
  };
}

export async function writeCourseOrder(ability: AppAbility, input: Change, audit: ContentAudit) {
  if (!courseBuilderStructure()) throw conflict("Course editing is disabled.");
  const { result, refresh } = await db.transaction(async (tx) => {
    const outline = await load(tx, ability, input.id, true);
    if (!isDeepStrictEqual(outline.order, input.lastKnown))
      throw conflict("The course order changed. Read the course again.");
    const saved = "sectionId" in input
      ? await retireSection(tx, ability, outline, input.sectionId, audit)
      : await saveCourseOrder(tx, ability, outline, input.order);
    const { course } = outline;
    await tx
      .update(contentResource)
      .set({ fields: { ...course.fields, ...recordPostWrite(course.fields, audit) } })
      .where(eq(contentResource.id, course.id));
    return saved;
  });
  const failed = new Set<string>();
  try {
    invalidatePosts(refresh);
    refreshWeb(refresh);
  } catch {
    for (const id of refresh) failed.add(id);
  }
  await inOrder(refresh, async (id) => {
    try {
      await refreshPostInTypeSense(id);
    } catch {
      failed.add(id);
    }
  });
  if (failed.size) {
    throw new ContentFailure({
      code: "SavedIncomplete",
      id: input.id,
      failedIds: [...failed],
      message:
        "Course saved. Read get_course again. For each ID in failedIds, call update_post with only the id to refresh search and the website. Ask the post owner if needed.",
    });
  }
  return result;
}
