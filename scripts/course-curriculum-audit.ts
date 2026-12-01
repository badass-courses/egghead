import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { RowDataPacket } from "mysql2";

import { readCourseBySlug } from "../apps/web/src/content/course";
import { assessCourseCurriculumLosses } from "../apps/web/src/content/course-curriculum-audit";
import recordedExceptions from "./fixtures/curriculum-deleted-link-exceptions.json";

import {
  createLocalMysqlConnection,
  getDatabaseReadOnlyMode,
} from "../apps/web/src/db/local-docker";
import { publishedResourceSql } from "../apps/web/src/content/publication";
import { contentResourceSlugSql } from "../apps/web/src/content/resource-slug";

const approvedExceptions = z
  .object({
    schema: z.literal("egghead-existing-link-tombstone-exceptions.v1"),
    databaseWrites: z.literal(0),
    rows: z
      .array(
        z.object({
          courseId: z.string().min(1),
          childId: z.string().min(1),
          slug: z.string().min(1),
          linkDeletedAt: z.literal("2026-09-23T14:32:06.149Z"),
          linkUpdatedAt: z.literal("2026-09-23T14:32:06.149Z"),
          childDeletedAt: z.null(),
          state: z.literal("published"),
        }),
      )
      .length(2)
      .refine(
        (rows) =>
          new Set(rows.map((row) => JSON.stringify([row.courseId, row.childId]))).size === 2,
      ),
  })
  .parse(recordedExceptions);

const courseSchema = z.object({
  id: z.string(),
  slug: z.string(),
  lessons: z.array(
    z.object({
      id: z.string(),
      slug: z.string(),
      position: z.number(),
      sectionId: z.string().nullable(),
    }),
  ),
});
const smokeCounts = new Map([
  ["understand-angular-directives-in-depth", 11],
  ["progressive-web-apps-in-react-with-create-react-app", 20],
  ["react-hooks-and-suspense-650307f2", 14],
  ["data-structures-and-algorithms-in-javascript", 14],
  ["understand-javascript-arrays", 11],
  ["salvaging-recordings-with-screenflow-1402a37c", 5],
]);

function repeatedSlugs(slugs: string[]) {
  return [...new Set(slugs)].filter((slug) => slugs.filter((entry) => entry === slug).length > 1);
}

async function audit() {
  if (!getDatabaseReadOnlyMode()) throw new Error("Reader guard required");
  const root = process.cwd();
  const base = "5b838d419377c26688f3067013131fdb7b2cb068";
  const source = execFileSync("git", ["show", `${base}:apps/web/src/content/course.ts`], {
    encoding: "utf8",
  });
  // Add ONLY the agreed uncached seam to the immutable base reader. Its SQL,
  // predicates and curriculum body remain unchanged; do not substitute proof SQL.
  const boundary = "  cacheTag(`egghead-course:${slug}`);\n\n  const connection";
  if (!source.includes(boundary)) throw new Error("Base reader boundary drift");
  const uncached = source.replace(
    boundary,
    "  cacheTag(`egghead-course:${slug}`);\n  return readCourseBySlug(slug);\n}\n\nexport async function readCourseBySlug(slug: string): Promise<CourseForPage | null> {\n  const connection",
  );
  const contentRoot = path.join(root, "apps/web/src/content");
  const requireWeb = createRequire(path.join(root, "apps/web/package.json"));
  const portable = uncached.replace(/from\s+"([^"]+)"/g, (statement: string, specifier: string) => {
    if (specifier.startsWith("."))
      return `from ${JSON.stringify(path.resolve(contentRoot, specifier))}`;
    if (specifier === "next/cache") return `from ${JSON.stringify(requireWeb.resolve(specifier))}`;
    return statement;
  });
  const cacheRoot = path.join(os.homedir(), ".cache/fleet-workers/tmp");
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const baselineFile = path.join(cacheRoot, `egghead-base-course-reader-${process.pid}.ts`);
  fs.writeFileSync(baselineFile, portable, { mode: 0o600, flag: "wx" });
  const baselineModule: unknown = await import(pathToFileURL(baselineFile).href);
  if (
    !baselineModule ||
    typeof baselineModule !== "object" ||
    !("readCourseBySlug" in baselineModule) ||
    typeof baselineModule.readCourseBySlug !== "function"
  )
    throw new Error("Base reader export missing");
  const baselineRead = baselineModule.readCourseBySlug;
  const connection = await createLocalMysqlConnection();
  let slugRows: Array<RowDataPacket & { slug: string }>;
  try {
    const slugSql = await contentResourceSlugSql(connection, "course");
    [slugRows] = await connection.query<Array<RowDataPacket & { slug: string }>>(
      `SELECT ${slugSql} AS slug FROM egghead_ContentResource course WHERE course.deletedAt IS NULL ${publishedResourceSql("course")} AND (course.type = 'course' OR (course.type = 'post' AND JSON_UNQUOTE(JSON_EXTRACT(course.fields, '$.postType')) = 'course')) AND ${slugSql} IS NOT NULL AND ${slugSql} != '' GROUP BY ${slugSql} ORDER BY ${slugSql}`,
    );
  } finally {
    await connection.end();
  }
  async function auditCourse(slug: string) {
    const before = courseSchema.parse(await baselineRead(slug));
    const after = courseSchema.parse(await readCourseBySlug(slug));
    const beforeSlugs = new Set(before.lessons.map((lesson) => lesson.slug));
    const losses = assessCourseCurriculumLosses(
      before.id,
      before.lessons,
      after.lessons,
      approvedExceptions.rows,
    );
    const afterSlugs = new Set(after.lessons.map((lesson) => lesson.slug));
    return {
      courseId: after.id,
      slug,
      sameCourseIdentity: before.id === after.id,
      beforeCount: before.lessons.length,
      afterCount: after.lessons.length,
      beforeRepeatedSlugs: repeatedSlugs(before.lessons.map((lesson) => lesson.slug)),
      afterRepeatedSlugs: repeatedSlugs(after.lessons.map((lesson) => lesson.slug)),
      ...losses,
      addedUniqueSlugs: [...afterSlugs].filter((entry) => !beforeSlugs.has(entry)),
      smokeExpected: smokeCounts.get(slug) ?? null,
      smokeMatches: !smokeCounts.has(slug) || after.lessons.length === smokeCounts.get(slug),
    };
  }
  const courses: Awaited<ReturnType<typeof auditCourse>>[] = [];
  const queue = [...slugRows];
  async function nextCourse(): Promise<void> {
    const row = queue.shift();
    if (!row) return;
    courses.push(await auditCourse(row.slug));
    if (courses.length % 25 === 0)
      console.error(
        JSON.stringify({ completedCourses: courses.length, catalogCourses: slugRows.length }),
      );
    return nextCourse();
  }
  // Four bounded reader lanes, never an unbounded catalog-wide Promise.all.
  await Promise.all(Array.from({ length: 4 }, () => nextCourse()));
  courses.sort((left, right) => left.slug.localeCompare(right.slug));
  const result = {
    schema: "egghead-real-curriculum-audit.v2",
    generatedAt: new Date().toISOString(),
    databaseWrites: 0,
    method: "immutable-base-reader-with-uncached-seam-versus-patched-readCourseBySlug",
    base,
    baseSourceSha256: createHash("sha256").update(source).digest("hex"),
    coursesScanned: courses.length,
    beforeAffectedCourses: courses.filter((course) => course.beforeRepeatedSlugs.length).length,
    beforeRepeatedSlugs: courses.reduce(
      (count, course) => count + course.beforeRepeatedSlugs.length,
      0,
    ),
    afterAffectedCourses: courses.filter((course) => course.afterRepeatedSlugs.length).length,
    afterRepeatedSlugs: courses.reduce(
      (count, course) => count + course.afterRepeatedSlugs.length,
      0,
    ),
    lostUniqueSlugs: courses.reduce((count, course) => count + course.lostUniqueSlugs.length, 0),
    approvedLostMemberships: courses.reduce(
      (count, course) => count + course.approvedLostMemberships.length,
      0,
    ),
    unexpectedLostMemberships: courses.reduce(
      (count, course) => count + course.unexpectedLostMemberships.length,
      0,
    ),
    exceptionSourceSha256: createHash("sha256")
      .update(
        fs.readFileSync(
          path.join(root, "scripts/fixtures/curriculum-deleted-link-exceptions.json"),
        ),
      )
      .digest("hex"),
    ok:
      approvedExceptions.rows.every((exception) =>
        courses.some((course) =>
          course.approvedLostMemberships.some(
            (loss) => loss.courseId === exception.courseId && loss.childId === exception.childId,
          ),
        ),
      ) &&
      courses.length === 437 &&
      courses.every(
        (course) =>
          course.sameCourseIdentity &&
          !course.afterRepeatedSlugs.length &&
          !course.unexpectedLostMemberships.length &&
          !course.addedUniqueSlugs.length &&
          course.smokeMatches,
      ),
    courses,
  };
  const output = process.env["CURRICULUM_AUDIT_OUT"];
  if (!output) throw new Error("CURRICULUM_AUDIT_OUT required");
  fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify({ ...result, courses: undefined }));
  if (!result.ok) process.exitCode = 1;
}

audit().catch(() => {
  console.error(
    JSON.stringify({
      ok: false,
      code: "CURRICULUM_AUDIT_FAILED",
      detail: "Inspect reader setup or source boundary; database details redacted",
    }),
  );
  process.exitCode = 1;
});
