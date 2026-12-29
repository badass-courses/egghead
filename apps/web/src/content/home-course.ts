import { publishedResourceSql, unlistedSql } from "./publication";

export function courseResourceCondition(alias: string) {
  return `
    (
      ${alias}.type = 'course'
      OR (
        ${alias}.type = 'post'
        AND JSON_UNQUOTE(JSON_EXTRACT(${alias}.fields, '$.postType')) = 'course'
      )
    )
  `;
}

const linkColumns = (lessonLink: string, courseLink: string) => `
          ${lessonLink}.resourceId AS lessonId,
          course.id AS courseId,
          JSON_UNQUOTE(JSON_EXTRACT(course.fields, '$.slug')) AS courseSlug,
          JSON_UNQUOTE(JSON_EXTRACT(course.fields, '$.title')) AS courseTitle,
          course.createdAt AS courseCreatedAt,
          ${unlistedSql("course")} AS courseUnlisted,
          ${courseLink}.position AS position,`;

/**
 * Each link from a lesson to a published course, right in it or in one of its sections.
 * A link that was removed is there too, marked `removed`. `lessons` completes
 * `resourceId …`, for example `= ?`. It stands in the statement twice.
 */
export function courseLinksSql(lessons: string) {
  return `
        SELECT ${linkColumns("directLink", "directLink")}
          directLink.deletedAt IS NOT NULL AS removed
        FROM egghead_ContentResourceResource directLink
        JOIN egghead_ContentResource course
          ON course.id = directLink.resourceOfId
         AND course.deletedAt IS NULL
         ${publishedResourceSql("course")}
        WHERE directLink.resourceId ${lessons}
          AND ${courseResourceCondition("course")}

        UNION ALL

        SELECT ${linkColumns("lessonLink", "sectionLink")}
          (lessonLink.deletedAt IS NOT NULL OR sectionLink.deletedAt IS NOT NULL) AS removed
        FROM egghead_ContentResourceResource lessonLink
        JOIN egghead_ContentResource section
          ON section.id = lessonLink.resourceOfId
         AND section.deletedAt IS NULL
         ${publishedResourceSql("section")}
        JOIN egghead_ContentResourceResource sectionLink
          ON sectionLink.resourceId = section.id
        JOIN egghead_ContentResource course
          ON course.id = sectionLink.resourceOfId
         AND course.deletedAt IS NULL
         ${publishedResourceSql("course")}
        WHERE lessonLink.resourceId ${lessons}
          AND section.type = 'section'
          AND ${courseResourceCondition("course")}
  `;
}

/**
 * Which of its courses is a lesson's home: the first one in this order. The lesson's own
 * address leads there, lists link there, and search engines get that page as the original.
 * The builder's search index picks the same one (`parentCourses` in its `typesense/post.ts`).
 *
 * A removed link comes last but still counts, so whether a lesson has a course at all,
 * which is part of whether it needs a plan, doesn't depend on this order. A course without
 * an address is skipped by whoever reads the links.
 */
export function homeCourseOrderSql(link: string) {
  return `${link}.removed ASC, ${link}.courseUnlisted ASC, ${link}.position ASC,
        ${link}.courseCreatedAt DESC, ${link}.courseId ASC`;
}
