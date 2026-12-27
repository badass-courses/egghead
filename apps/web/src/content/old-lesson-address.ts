import type { RowDataPacket } from "mysql2";
import { cacheLife, cacheTag } from "next/cache";

// The same guarded connector content/public-resource.ts uses. "local" is only its old name.
import { createLocalMysqlConnection } from "../db/local-docker";
import { isLookupableSlug } from "../routing/article-alias";
import { courseResourceCondition } from "./course";
import { stringField } from "./fields";
import { getPodcastEpisode, getPodcastShowBySlug } from "./podcast";
import { publishedResourceSql } from "./publication";
import { contentResourceSlugSql } from "./resource-slug";
import { STANDALONE_PUBLIC_CONTENT_FAMILIES, standaloneContentPath } from "./routes";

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
  const found = isLookupableSlug(slug) ? await findOtherContent(slug) : null;
  if (!found?.showSlug) return found && standaloneContentPath(found.slug);

  // An episode opens under its show, so only when that is public and lists it.
  const show = await getPodcastShowBySlug(found.showSlug);
  return (show && getPodcastEpisode(show, found.slug)?.canonicalPath) ?? null;
}

async function findOtherContent(slug: string) {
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
    // MySQL gives a JSON null as the text "null". stringField takes that for missing.
    const inShow = found.family === "podcast" && stringField(found, "kind") !== "podcast-show";
    return { slug: found.slug, showSlug: inShow ? stringField(found, "showSlug") : null };
  } finally {
    await connection.end();
  }
}
