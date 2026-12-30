import type { RowDataPacket } from "mysql2";
import type { MetadataRoute } from "next";
import { cacheLife, cacheTag } from "next/cache";

import { createLocalMysqlConnection } from "../db/local-docker";
import { courseLinksSql, courseResourceCondition, homeCourseOrderSql } from "./home-course";
import { contentResourceSlugSql } from "./resource-slug";
import { contentForward } from "../routing/legacy-redirects";
import { replacedLessonDestination } from "../routing/replaced-lessons";
import { listedResourceSql, notUnlistedSql, routeableLessonResourceSql } from "./publication";
import {
  STANDALONE_PUBLIC_CONTENT_FAMILIES,
  canonicalPodcastPath,
  canonicalPublicContentPath,
  collectionEntryPath,
  collectionPath,
  standaloneContentPath,
  type PublicContentFamily,
} from "./routes";

export const EGGHEAD_SITE_URL = "https://egghead.io";

export const SITEMAP_STATIC_PATHS = [
  "/",
  "/courses",
  "/workshops",
  "/lessons",
  "/blog",
  "/podcasts",
  "/talks",
  "/case-studies",
  "/success-stories",
  "/campaigns",
] as const;

export const SITEMAP_EXCLUDED_LEGACY_PREFIXES = [
  "/courses/",
  "/lessons/",
  "/blog/",
  "/podcasts/",
  "/talks/",
  "/case-studies/",
  "/success-stories/",
  "/campaigns/",
] as const;

type SitemapEntry = MetadataRoute.Sitemap[number];

type SitemapRow = RowDataPacket & {
  path: string | null;
  updatedAt: Date | string | null;
};

function placeholders(values: readonly unknown[]) {
  return values.map(() => "?").join(", ");
}

function jsonString(alias: string, key: string) {
  return `JSON_UNQUOTE(JSON_EXTRACT(${alias}.fields, '$.${key}'))`;
}

function lessonResourceCondition(alias: string) {
  return `
    (
      ${alias}.type = 'lesson'
      OR (
        ${alias}.type = 'post'
        AND ${jsonString(alias, "postType")} = 'lesson'
      )
    )
  `;
}

function timestamp(value: Date | string | null | undefined) {
  if (value instanceof Date) return value;
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function absoluteSitemapUrl(path: string) {
  return `${EGGHEAD_SITE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

function sitemapEntry(
  path: string,
  updatedAt?: Date | string | null,
  priority = 0.7,
): SitemapEntry {
  const lastModified = timestamp(updatedAt);

  return {
    url: absoluteSitemapUrl(path),
    changeFrequency: "weekly",
    priority,
    ...(lastModified ? { lastModified } : {}),
  };
}

function uniqueEntries(entries: SitemapEntry[]) {
  const seen = new Set<string>();
  const result: SitemapEntry[] = [];

  for (const entry of entries) {
    if (seen.has(entry.url)) continue;
    // An address that only leads to another one. The other one is listed itself.
    if (contentForward(new URL(entry.url).pathname)) continue;
    seen.add(entry.url);
    result.push(entry);
  }

  return result;
}

async function courseRows(connection: Awaited<ReturnType<typeof createLocalMysqlConnection>>) {
  const courseSlugSql = await contentResourceSlugSql(connection, "course");
  const [rows] = await connection.execute<SitemapRow[]>(
    `
      SELECT ${courseSlugSql} AS path, course.updatedAt
      FROM egghead_ContentResource course
      WHERE course.deletedAt IS NULL
        ${listedResourceSql("course")}
        AND ${courseSlugSql} IS NOT NULL
        AND ${courseSlugSql} != ''
        AND ${courseResourceCondition("course")}
      ORDER BY course.updatedAt DESC, course.createdAt DESC
    `,
  );

  return rows
    .filter((row) => row.path)
    .map((row) => sitemapEntry(collectionPath(row.path ?? ""), row.updatedAt, 0.9));
}

type LessonRow = RowDataPacket & {
  id: string;
  slug: string;
  updatedAt: Date | string | null;
};

type LessonCourseRow = RowDataPacket & {
  lessonId: string;
  lessonSlug: string | null;
  courseSlug: string | null;
  removed: number;
};

/**
 * Each lesson once: under its home course, or alone if it has no course. An address that
 * only leads to a course isn't listed.
 */
async function lessonEntries(connection: Awaited<ReturnType<typeof createLocalMysqlConnection>>) {
  const lessonSlugSql = await contentResourceSlugSql(connection, "lesson");
  const [links] = await connection.execute<LessonCourseRow[]>(
    `
      SELECT link.lessonId, ${lessonSlugSql} AS lessonSlug, link.courseSlug, link.removed
      FROM (${courseLinksSql("IS NOT NULL")}) link
      JOIN egghead_ContentResource lesson
        ON lesson.id = link.lessonId
       AND lesson.deletedAt IS NULL
       ${routeableLessonResourceSql("lesson")}
      WHERE ${lessonResourceCondition("lesson")}
      ORDER BY link.lessonId ASC, ${homeCourseOrderSql("link")}
    `,
  );
  const homes = new Map<string, LessonCourseRow>();
  // When two lessons share a name, their address opens the one in a course, there.
  const inCourses = new Set<string>();
  for (const link of links) {
    if (link.courseSlug && !homes.has(link.lessonId)) homes.set(link.lessonId, link);
    if (link.lessonSlug) inCourses.add(link.lessonSlug.toLowerCase());
  }

  const [lessons] = await connection.execute<LessonRow[]>(
    `
      SELECT lesson.id, ${lessonSlugSql} AS slug, lesson.updatedAt
      FROM egghead_ContentResource lesson
      WHERE lesson.deletedAt IS NULL
        ${routeableLessonResourceSql("lesson")}
        ${notUnlistedSql("lesson")}
        AND ${lessonSlugSql} IS NOT NULL
        AND ${lessonSlugSql} != ''
        AND ${lessonResourceCondition("lesson")}
      ORDER BY lesson.updatedAt DESC
    `,
  );

  return lessons.flatMap(({ id, slug, updatedAt }) => {
    const home = homes.get(id);
    if (home) {
      // A lesson whose courses all let it go: its own address still leads to one of them.
      if (home.removed || !home.courseSlug) return [];
      return [sitemapEntry(collectionEntryPath(home.courseSlug, slug), updatedAt, 0.7)];
    }
    const path = standaloneContentPath(slug);
    if (inCourses.has(slug.toLowerCase()) || replacedLessonDestination(path)) return [];
    return [sitemapEntry(path, updatedAt, 0.7)];
  });
}

async function publicContentRows(
  connection: Awaited<ReturnType<typeof createLocalMysqlConnection>>,
) {
  const families = [...STANDALONE_PUBLIC_CONTENT_FAMILIES];
  const resourceSlugSql = await contentResourceSlugSql(connection, "resource");
  const familySql = `COALESCE(${jsonString("resource", "postType")}, resource.type)`;
  const [rows] = await connection.execute<
    Array<
      SitemapRow & {
        contentResourceKind: string | null;
        family: PublicContentFamily;
        podcastShowSlug: string | null;
      }
    >
  >(
    `
      SELECT
        ${familySql} AS family,
        ${resourceSlugSql} AS path,
        ${jsonString("resource", "contentResourceKind")} AS contentResourceKind,
        ${jsonString("resource", "podcastShowSlug")} AS podcastShowSlug,
        MAX(resource.updatedAt) AS updatedAt
      FROM egghead_ContentResource resource
      WHERE resource.deletedAt IS NULL
        ${listedResourceSql("resource")}
        AND ${resourceSlugSql} IS NOT NULL
        AND ${resourceSlugSql} != ''
        AND ${familySql} IN (${placeholders(families)})
      GROUP BY ${familySql}, ${resourceSlugSql}, ${jsonString("resource", "contentResourceKind")}, ${jsonString("resource", "podcastShowSlug")}
      ORDER BY MAX(resource.updatedAt) DESC
    `,
    families,
  );

  return rows
    .filter((row) => row.path)
    .map((row) =>
      sitemapEntry(
        row.family === "podcast"
          ? canonicalPodcastPath(row.path ?? "", row.podcastShowSlug, row.contentResourceKind)
          : canonicalPublicContentPath(row.family, row.path ?? ""),
        row.updatedAt,
        row.family === "article" ? 0.8 : 0.7,
      ),
    );
}

export async function getEggheadSitemapEntriesUncached(): Promise<MetadataRoute.Sitemap> {
  const connection = await createLocalMysqlConnection();

  try {
    const courses = await courseRows(connection);
    const lessons = await lessonEntries(connection);
    const publicResources = await publicContentRows(connection);

    const staticEntries = SITEMAP_STATIC_PATHS.map((path) =>
      sitemapEntry(path, null, path === "/" ? 1 : 0.6),
    );

    return uniqueEntries([...staticEntries, ...courses, ...lessons, ...publicResources]);
  } finally {
    await connection.end();
  }
}

export async function getEggheadSitemapEntries(): Promise<MetadataRoute.Sitemap> {
  "use cache";
  cacheLife("hours");
  cacheTag("egghead-sitemap");
  cacheTag("egghead-content");

  return getEggheadSitemapEntriesUncached();
}

export function robotsPolicy(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      // Only the home picture and the pictures below it are public API paths for crawlers.
      allow: ["/", "/api/share$", "/api/share/"],
      disallow: ["/api/", "/check-your-email", "/login", "/logout"],
    },
    sitemap: absoluteSitemapUrl("/sitemap.xml"),
  };
}
