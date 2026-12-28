import type { RowDataPacket } from "mysql2";
import type { Metadata } from "next";
import { cacheLife, cacheTag } from "next/cache";

import { createLocalMysqlConnection } from "../db/local-docker";
import { descriptionField, fieldsFromJson, stringField } from "./fields";
import {
  lessonCanonicalPathForRouteContext,
  parentCourseSlugsForLessonIds,
} from "./lesson-route-context";
import { listedResourceSql } from "./publication";
import { canonicalPodcastPath, collectionPath } from "./routes";
import { pathForPublicContentFamily, type PublicContentFamily } from "./public-resource";
import { contentResourceSlugSql } from "./resource-slug";
import { SHARE_PICTURE } from "./share-picture";

export type ContentIndexFamily = "course" | "lesson" | PublicContentFamily;

type ContentIndexConfig = {
  title: string;
  eyebrow: string;
  description: string;
  canonicalPath: string;
  itemLabel: string;
  limit: number;
};

type ContentIndexRow = RowDataPacket & {
  id: string;
  fields: unknown;
};

export type ContentIndexItem = {
  id: string;
  family: ContentIndexFamily;
  title: string;
  slug: string;
  description: string;
  href: string;
};

export type ContentIndex = ContentIndexConfig & {
  family: ContentIndexFamily;
  totalCount: number;
  items: ContentIndexItem[];
};

const CONTENT_INDEX_CONFIG = {
  article: {
    title: "Articles",
    eyebrow: "Articles",
    description: "Field notes, essays, and written tutorials from egghead.",
    canonicalPath: "/blog",
    itemLabel: "Article",
    limit: 96,
  },
  campaign: {
    title: "Campaigns",
    eyebrow: "Campaigns",
    description: "Retained egghead campaign pages and launch archives.",
    canonicalPath: "/campaigns",
    itemLabel: "Campaign",
    limit: 96,
  },
  "case-study": {
    title: "Case Studies",
    eyebrow: "Case studies",
    description: "Stories showing how developers and teams use egghead.",
    canonicalPath: "/case-studies",
    itemLabel: "Case study",
    limit: 96,
  },
  course: {
    title: "Courses",
    eyebrow: "Courses",
    description: "Structured egghead courses and their lessons.",
    canonicalPath: "/courses",
    itemLabel: "Course",
    limit: 96,
  },
  lesson: {
    title: "Lessons",
    eyebrow: "Lessons",
    description: "Standalone lessons and lessons linked to egghead courses.",
    canonicalPath: "/lessons",
    itemLabel: "Lesson",
    limit: 120,
  },
  podcast: {
    title: "Podcasts",
    eyebrow: "Podcasts",
    description: "Conversations with working developers and technical leaders.",
    canonicalPath: "/podcasts",
    itemLabel: "Podcast",
    limit: 96,
  },
  "success-story": {
    title: "Success Stories",
    eyebrow: "Success stories",
    description: "Learner outcomes and customer stories from egghead.",
    canonicalPath: "/success-stories",
    itemLabel: "Success story",
    limit: 96,
  },
  talk: {
    title: "Talks",
    eyebrow: "Talks",
    description: "Conference talks and presentations from the egghead archive.",
    canonicalPath: "/talks",
    itemLabel: "Talk",
    limit: 96,
  },
} satisfies Record<ContentIndexFamily, ContentIndexConfig>;

async function readIndexRows(
  connection: Awaited<ReturnType<typeof createLocalMysqlConnection>>,
  family: ContentIndexFamily,
  limit: number,
) {
  // Only the static route name goes to Insights, never a request URL.
  const tag = `/* content-index:getContentIndex ${CONTENT_INDEX_CONFIG[family].canonicalPath} */`;
  const slug = await contentResourceSlugSql(connection, "resource");
  const base = `FROM egghead_ContentResource resource
    WHERE resource.deletedAt IS NULL AND ${slug} IS NOT NULL AND ${slug} != ''`;
  const postType = "JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.postType'))";
  const published = listedResourceSql("resource");

  if (family === "course" || family === "lesson") {
    // Dense lists can stop early on the creation index. Sorting every match
    // for a window count costs more here than counting separately.
    const from = `${base}
      AND resource.type IN ('${family}', 'post')
      AND (resource.type = '${family}' OR ${postType} = '${family}')
      ${published}`;
    const [[count]] = await connection.execute<(RowDataPacket & { total: number | string })[]>(
      `SELECT ${tag} COUNT(*) AS total ${from}`,
    );
    const [rows] = await connection.execute<ContentIndexRow[]>(
      `SELECT ${tag} resource.id, resource.fields ${from}
       ORDER BY resource.createdAt DESC LIMIT ${limit}`,
    );
    return { rows, totalCount: Number(count?.total ?? 0) };
  }

  // Archives honor postType on *any* raw type. When fewer than limit
  // qualify, a reverse createdAt walk visits the whole catalog a second
  // time. Count and sort narrow rows once, then fetch just the page by ID.
  const [rows] = await connection.execute<(ContentIndexRow & { total: number | string })[]>(
    `
      SELECT ${tag} page.id, page.total, detail.fields
      FROM (
        SELECT /*+ NO_ORDER_INDEX(resource createdAt_idx) */
          resource.id, resource.createdAt, COUNT(*) OVER () AS total
        ${base}
          AND COALESCE(${postType}, resource.type) = ?
          ${published}
        ORDER BY resource.createdAt DESC, resource.id DESC
        LIMIT ${limit}
      ) page
      JOIN egghead_ContentResource detail ON detail.id = page.id
      ORDER BY page.createdAt DESC, page.id DESC
    `,
    [family],
  );
  return { rows, totalCount: Number(rows[0]?.total ?? 0) };
}

function hrefForContentIndexItem(
  family: ContentIndexFamily,
  slug: string,
  parentCourseSlug?: string | null,
  podcastShowSlug?: string | null,
  contentResourceKind?: string | null,
) {
  if (family === "course") return collectionPath(slug);
  if (family === "lesson") return lessonCanonicalPathForRouteContext(slug, parentCourseSlug);
  if (family === "podcast") return canonicalPodcastPath(slug, podcastShowSlug, contentResourceKind);
  return pathForPublicContentFamily(family, slug);
}

function toContentIndexItem(
  row: ContentIndexRow,
  family: ContentIndexFamily,
  parentCourseSlug?: string | null,
): ContentIndexItem | null {
  const fields = fieldsFromJson(row.fields);
  const slug = stringField(fields, "slug");
  const contentResourceKind = stringField(fields, "contentResourceKind");
  const podcastShowSlug = stringField(fields, "podcastShowSlug");

  if (!slug) return null;

  return {
    id: row.id,
    family,
    title: stringField(fields, "title") ?? "Untitled",
    slug,
    description: descriptionField(fields),
    href: hrefForContentIndexItem(
      family,
      slug,
      parentCourseSlug,
      podcastShowSlug,
      contentResourceKind,
    ),
  };
}

export function contentIndexMetadata(family: ContentIndexFamily): Metadata {
  const config = CONTENT_INDEX_CONFIG[family];

  return {
    title: `${config.title} | egghead`,
    description: config.description,
    alternates: {
      canonical: `https://egghead.io${config.canonicalPath}`,
    },
    openGraph: {
      title: config.title,
      description: config.description,
      url: `https://egghead.io${config.canonicalPath}`,
      type: "website",
      images: [SHARE_PICTURE],
    },
  };
}

export async function getContentIndex(family: ContentIndexFamily): Promise<ContentIndex> {
  "use cache";
  cacheLife("hours");
  cacheTag("egghead-content");
  cacheTag(`egghead-content-index:${family}`);

  const config = CONTENT_INDEX_CONFIG[family];
  const connection = await createLocalMysqlConnection();
  const limit = Math.max(1, Math.floor(config.limit));

  try {
    const { rows, totalCount } = await readIndexRows(connection, family, limit);
    const parentCourseSlugs =
      family === "lesson"
        ? await parentCourseSlugsForLessonIds(
            connection,
            rows.map((row) => row.id),
          )
        : new Map<string, string>();

    return {
      ...config,
      family,
      totalCount,
      items: rows
        .map((row) => toContentIndexItem(row, family, parentCourseSlugs.get(row.id)))
        .filter((item): item is ContentIndexItem => item !== null),
    };
  } finally {
    await connection.end();
  }
}
