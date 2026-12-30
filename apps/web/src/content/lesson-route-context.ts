import type { RowDataPacket } from "mysql2";

import { createLocalMysqlConnection } from "../db/local-docker";
import { courseLinksSql, homeCourseOrderSql } from "./home-course";
import { collectionEntryPath, collectionPath, standaloneContentPath } from "./routes";

type MysqlConnection = Awaited<ReturnType<typeof createLocalMysqlConnection>>;

type ParentCourseRouteContextRow = RowDataPacket & {
  lessonId: string;
  courseSlug: string | null;
  courseTitle: string | null;
};

export type ParentCourseRouteContext = {
  title: string;
  slug: string;
  href: string;
};

function placeholders(values: readonly unknown[]) {
  return values.map(() => "?").join(", ");
}

export function lessonCanonicalPathForRouteContext(slug: string, parentCourseSlug?: string | null) {
  return parentCourseSlug
    ? collectionEntryPath(parentCourseSlug, slug)
    : standaloneContentPath(slug);
}

export async function parentCourseRouteContextsForLessonIds(
  connection: MysqlConnection,
  lessonIds: readonly string[],
): Promise<Map<string, ParentCourseRouteContext>> {
  const uniqueLessonIds = [...new Set(lessonIds.filter(Boolean))];
  const result = new Map<string, ParentCourseRouteContext>();

  if (uniqueLessonIds.length === 0) return result;

  const [rows] = await connection.execute<ParentCourseRouteContextRow[]>(
    `
      SELECT link.lessonId, link.courseSlug, link.courseTitle
      FROM (${courseLinksSql(`IN (${placeholders(uniqueLessonIds)})`)}) link
      WHERE NOT link.removed
        AND link.courseSlug IS NOT NULL
        AND link.courseSlug != ''
      ORDER BY link.lessonId ASC, ${homeCourseOrderSql("link")}
    `,
    [...uniqueLessonIds, ...uniqueLessonIds],
  );

  for (const row of rows) {
    if (result.has(row.lessonId) || !row.courseSlug) continue;

    const courseTitle = row.courseTitle?.trim();
    result.set(row.lessonId, {
      title: courseTitle && courseTitle.toLowerCase() !== "null" ? courseTitle : "Untitled course",
      slug: row.courseSlug,
      href: collectionPath(row.courseSlug),
    });
  }

  return result;
}

export async function parentCourseSlugsForLessonIds(
  connection: MysqlConnection,
  lessonIds: readonly string[],
): Promise<Map<string, string>> {
  const contexts = await parentCourseRouteContextsForLessonIds(connection, lessonIds);

  return new Map([...contexts].map(([lessonId, course]) => [lessonId, course.slug]));
}
