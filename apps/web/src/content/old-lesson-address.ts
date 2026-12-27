import type { RowDataPacket } from "mysql2";
import { cacheLife, cacheTag } from "next/cache";

// The same guarded connector content/public-resource.ts uses. "local" is only its old name.
import { createLocalMysqlConnection } from "../db/local-docker";
import { isLookupableSlug } from "../routing/article-alias";
import { courseResourceCondition } from "./course";
import { publishedResourceSql } from "./publication";
import { contentResourceSlugSql } from "./resource-slug";
import {
  canonicalPodcastPath,
  STANDALONE_PUBLIC_CONTENT_FAMILIES,
  standaloneContentPath,
} from "./routes";

type OtherContentRow = RowDataPacket & {
  slug: string;
  family: string;
  showSlug: string | null;
  kind: string | null;
};

/**
 * The old site also answered at /lessons/<slug> for an article, a talk, a podcast
 * or a course, and named that as the page's address. This finds the address it has
 * now, or null when nothing public has that slug.
 *
 * Bots try many slugs, so a miss costs one query on the slug's index. It is kept
 * for minutes, a hit for hours. The tags are shared, so a random slug adds none.
 */
export async function otherContentPath(slug: string): Promise<string | null> {
  return isLookupableSlug(slug) ? findOtherContentPath(slug) : null;
}

async function findOtherContentPath(slug: string): Promise<string | null> {
  "use cache";
  cacheTag("egghead-content", "egghead-public-content");

  const connection = await createLocalMysqlConnection();
  try {
    const slugSql = await contentResourceSlugSql(connection, "resource");
    // The same rows /<slug> shows: a course first, then the other public pages.
    const course = courseResourceCondition("resource");
    const family =
      "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.postType')), resource.type)";
    const [rows] = await connection.execute<OtherContentRow[]>(
      `
        SELECT
          ${slugSql} AS slug,
          CASE WHEN ${course} THEN 'course' ELSE ${family} END AS family,
          JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.podcastShowSlug')) AS showSlug,
          JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.contentResourceKind')) AS kind
        FROM egghead_ContentResource resource
        WHERE resource.deletedAt IS NULL
          ${publishedResourceSql("resource")}
          AND ${slugSql} = ?
          AND (${course} OR ${family} IN (${STANDALONE_PUBLIC_CONTENT_FAMILIES.map(() => "?").join(", ")}))
        ORDER BY ${course} DESC, resource.updatedAt DESC, resource.id ASC
        LIMIT 1
      `,
      [slug, ...STANDALONE_PUBLIC_CONTENT_FAMILIES],
    );
    const found = rows[0];
    if (!found) {
      cacheLife("minutes");
      return null;
    }
    cacheLife("hours");
    return found.family === "podcast"
      ? canonicalPodcastPath(found.slug, found.showSlug, found.kind)
      : standaloneContentPath(found.slug);
  } finally {
    await connection.end();
  }
}
