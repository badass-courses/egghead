import type { RowDataPacket } from "mysql2";
import { collapseCourseCurriculumRows } from "../../content/course-curriculum";
import { courseLinksSql, courseResourceCondition } from "../../content/home-course";
import {
  listedResourceSql,
  publishedResourceSql,
  routeableLessonResourceSql,
} from "../../content/publication";
import { getEggheadMysqlPool } from "../../db/local-docker";
import type { TeamSubscriptionMember } from "../../subscriptions/team";

type Seat = Pick<TeamSubscriptionMember, "userId" | "joinedAt">;
type EventRow = {
  userId: string;
  courseId: string;
  title: string;
  lessonId: string | null;
  ms: number;
};
type Lesson = { courseId: string; id: string; position: number; fields: unknown };
export type CourseRecord = {
  userId: string;
  courseId: string;
  title: string;
  finished: number;
  total: number;
  completed: number | null;
  latest: number;
};

function groupRows<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function courseRecords(
  seats: Seat[],
  events: EventRow[],
  lessons: Lesson[],
  course?: string,
) {
  const since = new Map(seats.map((s) => [s.userId, s.joinedAt.getTime()]));
  const curriculum = new Map<string, Set<string>>();
  for (const [id, group] of groupRows(lessons, (l) => l.courseId)) {
    curriculum.set(id, new Set(collapseCourseCurriculumRows(group).map((l) => l.id)));
  }
  const results: CourseRecord[] = [];
  const counted = new Set<string>();
  for (const [courseId, group] of groupRows(events, (e) => e.courseId)) {
    const ids = curriculum.get(courseId);
    for (const [userId, history] of groupRows(group, (e) => e.userId)) {
      const joined = since.get(userId);
      if (joined === undefined) continue;
      const finished = new Set<string>();
      let completed = null,
        latest = 0;
      for (const event of history) {
        if (!(event.ms >= joined)) continue;
        if (event.lessonId === null) completed = event.ms;
        else if (ids?.has(event.lessonId)) {
          finished.add(event.lessonId);
          if (!course || courseId === course) counted.add(event.lessonId);
        } else continue;
        latest = Math.max(latest, event.ms);
      }
      const first = history[0];
      if (first && latest)
        results.push({
          userId,
          courseId,
          title: first.title || "Untitled course",
          finished: finished.size,
          total: ids?.size ?? 0,
          completed,
          latest,
        });
    }
  }
  return { records: results.toSorted((a, b) => b.latest - a.latest), lessonIds: [...counted] };
}

// Use the owner's current seats only. A lesson may count toward several curricula,
// but only the course's own progress row can substantiate a certificate.
export async function readCourseRecords(seats: Seat[], course?: string) {
  if (!seats.length) return { records: [], lessonIds: [] };
  const db = getEggheadMysqlPool();
  const where = seats.map(() => "(p.userId=? AND p.completedAt>=FROM_UNIXTIME(?))").join(" OR ");
  const [events] = await db.execute<(RowDataPacket & EventRow)[]>(
    `
 WITH activity AS (
 SELECT p.userId,p.resourceId,CAST(UNIX_TIMESTAMP(p.completedAt)*1000 AS UNSIGNED) ms
 FROM egghead_ResourceProgress p WHERE (${where}) AND p.completedAt<=NOW(3)
 )
 SELECT a.userId,c.id courseId,c.fields->>'$.title' title,NULL lessonId,a.ms
 FROM activity a JOIN egghead_ContentResource c ON c.id=a.resourceId
 WHERE c.deletedAt IS NULL AND ${courseResourceCondition("c")} ${listedResourceSql("c")}
 UNION ALL
 SELECT a.userId,l.courseId,l.courseTitle title,l.lessonId,a.ms
 FROM activity a JOIN (${courseLinksSql("IN (SELECT resourceId FROM activity)")}) l ON l.lessonId=a.resourceId
 WHERE NOT l.removed AND NOT l.courseUnlisted
 `,
    seats.flatMap((s) => [s.userId, s.joinedAt.getTime() / 1000]),
  );
  const ids = [...new Set(events.map((e) => e.courseId))];
  if (!ids.length) return { records: [], lessonIds: [] };
  const slots = ids.map(() => "?").join(",");
  const [lessons] = await db.execute<(RowDataPacket & Lesson)[]>(
    `
 WITH links AS (
 SELECT resourceOfId courseId,resourceId,position FROM egghead_ContentResourceResource
 WHERE resourceOfId IN (${slots}) AND deletedAt IS NULL
 UNION ALL
 SELECT parent.resourceOfId,child.resourceId,child.position
 FROM egghead_ContentResourceResource parent
 JOIN egghead_ContentResource s ON s.id=parent.resourceId AND s.type='section'
 AND s.deletedAt IS NULL ${publishedResourceSql("s")}
 JOIN egghead_ContentResourceResource child ON child.resourceOfId=s.id AND child.deletedAt IS NULL
 WHERE parent.resourceOfId IN (${slots}) AND parent.deletedAt IS NULL
 )
 SELECT links.courseId,l.id,links.position,JSON_OBJECT('slug',l.fields->>'$.slug','state',l.fields->>'$.state') fields
 FROM links JOIN egghead_ContentResource l ON l.id=links.resourceId
 WHERE l.deletedAt IS NULL AND (l.type='lesson' OR (l.type='post' AND l.fields->>'$.postType'='lesson'))
 AND NULLIF(l.fields->>'$.slug','') IS NOT NULL ${routeableLessonResourceSql("l")}
 `,
    [...ids, ...ids],
  );
  return courseRecords(seats, events, lessons, course);
}
