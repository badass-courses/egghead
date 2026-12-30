import { headExcerpt } from "./head-excerpt";
import type { RowDataPacket } from "mysql2";
import { cacheLife, cacheTag } from "next/cache";

import { createLocalMysqlConnection } from "../db/local-docker";
import { type CodeLinks, codeLinksFromFields, NO_CODE } from "./code-links";
import { descriptionField, fieldsFromJson, markdownField, stringField } from "./fields";
import { instructorsForPage, type RecordedInstructor } from "./instructors";
import { isUnlisted, publishedResourceSql } from "./publication";
import { contentResourceSlugSql } from "./resource-slug";
import {
  canonicalPodcastPath,
  canonicalPublicContentPath,
  legacyPublicContentPath,
  type PublicContentFamily,
} from "./routes";

export type { PublicContentFamily } from "./routes";

type PublicContentRow = RowDataPacket & {
  id: string;
  type: string;
  family: PublicContentFamily;
  fields: unknown;
};

/** The kinds of page that name who made it, and what that person is called there. For any other
 * kind nobody has looked yet whether its records say that. */
export const PERSON_TITLES: Partial<Record<PublicContentFamily, string>> = {
  article: "Author",
  talk: "Speaker",
};

export type PublicContentResource = {
  id: string;
  family: PublicContentFamily;
  title: string;
  slug: string;
  description: string;
  headDescription?: string;
  visibilityState?: string | null;
  datePublished?: string | undefined;
  dateModified?: string | undefined;
  body: string | null;
  /** Of an article or a talk. The old site showed none on the other kinds. */
  codeLinks: CodeLinks;
  /** Who is recorded for it. Never who created the entry, and nobody for a kind without a title. */
  people: RecordedInstructor[];
  canonicalPath: string;
  unlisted: boolean;
  imageUrl: string | null;
  mediaUrl: string | null;
  videoHlsUrl: string | null;
  videoDashUrl: string | null;
  thumbnailUrl: string | null;
  contentResourceKind: string | null;
  podcastShowSlug: string | null;
  sourcePath: string;
  sourceDisposition: string;
};

function articleDate(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}(T.*(?:Z|[+-]\d{2}:?\d{2}))?$/.test(value)) return undefined;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
}

export function pathForPublicContentFamily(family: PublicContentFamily, slug: string) {
  return canonicalPublicContentPath(family, slug);
}

export function legacyPathForPublicContentFamily(family: PublicContentFamily, slug: string) {
  return legacyPublicContentPath(family, slug);
}

export async function getPublicContentBySlug(
  slug: string,
  families: PublicContentFamily[],
): Promise<PublicContentResource | null> {
  "use cache";
  cacheLife("hours");
  cacheTag("egghead-public-content");
  cacheTag(`egghead-public-content:${slug}`);

  if (families.length === 0) return null;

  const connection = await createLocalMysqlConnection();
  const placeholders = families.map(() => "?").join(", ");

  try {
    const resourceSlugSql = await contentResourceSlugSql(connection, "resource");
    const [rows] = await connection.execute<PublicContentRow[]>(
      `
        SELECT
          resource.id,
          resource.type,
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.postType')), resource.type) AS family,
          resource.fields
        FROM egghead_ContentResource resource
        WHERE resource.deletedAt IS NULL
          ${publishedResourceSql("resource")}
          AND ${resourceSlugSql} = ?
          AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.postType')), resource.type) IN (${placeholders})
        ORDER BY
          CASE WHEN JSON_EXTRACT(resource.fields, '$.betaBodyFallbackBackfill') IS NULL THEN 0 ELSE 1 END ASC,
          CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.contentManifestSource')) = 'coursebuilder_egghead_mysql' THEN 0 ELSE 1 END ASC,
          CHAR_LENGTH(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.body')), JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.markdown')), '')) DESC,
          resource.updatedAt DESC,
          resource.createdAt DESC,
          resource.id ASC
        LIMIT 1
      `,
      [slug, ...families],
    );
    const resource = rows[0];
    if (!resource) return null;

    const fields = fieldsFromJson(resource.fields);
    const resourceSlug = stringField(fields, "slug") ?? slug;
    // The address as stored, for when it was asked for in capitals.
    cacheTag(`egghead-public-content:${resourceSlug}`);
    const people = PERSON_TITLES[resource.family]
      ? await instructorsForPage(connection, resource.id)
      : [];
    const contentResourceKind = stringField(fields, "contentResourceKind");
    const podcastShowSlug = stringField(fields, "podcastShowSlug");
    const path =
      stringField(fields, "path") ??
      legacyPathForPublicContentFamily(resource.family, resourceSlug);

    return {
      id: resource.id,
      family: resource.family,
      title: stringField(fields, "title") ?? "Untitled",
      slug: resourceSlug,
      description: descriptionField(fields),
      headDescription: headExcerpt(fields),
      visibilityState: stringField(fields, "visibilityState"),
      ...(resource.family === "article"
        ? {
            datePublished: articleDate(
              stringField(fields, "publishedAt") ?? stringField(fields, "published_at"),
            ),
            dateModified: articleDate(
              stringField(fields, "updatedAt") ?? stringField(fields, "updated_at"),
            ),
          }
        : {}),
      body: markdownField(fields),
      codeLinks:
        resource.family === "article" || resource.family === "talk"
          ? codeLinksFromFields(fields)
          : NO_CODE,
      people,
      canonicalPath:
        resource.family === "podcast"
          ? canonicalPodcastPath(resourceSlug, podcastShowSlug, contentResourceKind)
          : pathForPublicContentFamily(resource.family, resourceSlug),
      unlisted: isUnlisted(fields),
      imageUrl:
        stringField(fields, "imageUrl") ??
        stringField(fields, "image") ??
        stringField(fields, "ogImage") ??
        stringField(fields, "thumbnailUrl"),
      mediaUrl: stringField(fields, "mediaUrl") ?? stringField(fields, "audioUrl"),
      videoHlsUrl: stringField(fields, "currentVideoHlsUrl") ?? stringField(fields, "hlsUrl"),
      videoDashUrl: stringField(fields, "currentVideoDashUrl"),
      thumbnailUrl: stringField(fields, "thumbnailUrl") ?? stringField(fields, "thumbUrl"),
      contentResourceKind,
      podcastShowSlug,
      sourcePath: path,
      sourceDisposition:
        stringField(fields, "contentManifestSource") ?? "coursebuilder_public_content",
    };
  } finally {
    await connection.end();
  }
}

export async function getPublicContentStaticParams(families: PublicContentFamily[]) {
  "use cache";
  cacheLife("hours");
  cacheTag("egghead-public-content-static-params");

  if (families.length === 0) return [];

  const connection = await createLocalMysqlConnection();
  const placeholders = families.map(() => "?").join(", ");

  try {
    const resourceSlugSql = await contentResourceSlugSql(connection, "resource");
    const [rows] = await connection.execute<Array<RowDataPacket & { slug: string }>>(
      `
        SELECT resource_slug.slug
        FROM (
          SELECT
            ${resourceSlugSql} AS slug,
            resource.createdAt
          FROM egghead_ContentResource resource
          WHERE resource.deletedAt IS NULL
            ${publishedResourceSql("resource")}
            AND ${resourceSlugSql} IS NOT NULL
            AND ${resourceSlugSql} != ''
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.postType')), resource.type) IN (${placeholders})
        ) resource_slug
        GROUP BY resource_slug.slug
        ORDER BY MAX(resource_slug.createdAt) DESC
      `,
      families,
    );

    return rows.map((row) => ({ slug: row.slug }));
  } finally {
    await connection.end();
  }
}
