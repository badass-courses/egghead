import type { RowDataPacket } from "mysql2";
import { cacheLife, cacheTag } from "next/cache";

// The same guarded connector content/public-resource.ts uses. "local" is only its old name.
import { createLocalMysqlConnection } from "../db/local-docker";
import { isLookupableSlug } from "../routing/article-alias";
import { stringField } from "./fields";
import { getLessonBySlug } from "./lesson";
import { otherContentPath } from "./old-lesson-address";
import { listedResourceSql } from "./publication";
import { contentResourceSlugJsonSql } from "./resource-slug";
import { STANDALONE_PUBLIC_CONTENT_FAMILIES, type PublicContentFamily } from "./routes";

export type PostKind = "course" | "lesson" | PublicContentFamily;

const KINDS: PostKind[] = ["course", "lesson", ...STANDALONE_PUBLIC_CONTENT_FAMILIES];
const ENDING = /~([0-9a-z]{5})$/;

/**
 * A post made in the builder's editor has the address `/some-words~abcde` and the id
 * `post_abcde`. A new title changes the words and keeps the ending, so the ending of an
 * old address still finds the post. Ask only after nothing was found.
 *
 * Null when no post has that id or it is of another kind, and just the same when it is
 * a draft, private, unlisted, archived or deleted.
 */
export async function renamedPost(slug: string, kind?: PostKind) {
  const ending = isLookupableSlug(slug) ? ENDING.exec(slug)?.[1] : undefined;
  const post = ending ? await listedPost(`post_${ending}`) : null;
  if (!post || (kind && post.kind !== kind)) return null;
  // The page's own reader says whether it opens, and where.
  const path =
    post.kind === "lesson"
      ? (await getLessonBySlug(post.slug))?.canonicalPath
      : await otherContentPath(post.slug);
  return path ? { slug: post.slug, path } : null;
}

async function listedPost(id: string) {
  "use cache";
  cacheTag("egghead-content");

  const connection = await createLocalMysqlConnection();
  try {
    const [rows] = await connection.execute<RowDataPacket[]>(
      `
        SELECT
          ${contentResourceSlugJsonSql("resource")} AS slug,
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(resource.fields, '$.postType')), resource.type) AS kind
        FROM egghead_ContentResource resource
        WHERE resource.id = ?
          AND resource.deletedAt IS NULL
          ${listedResourceSql("resource")}
      `,
      [id],
    );
    const slug = rows[0] && stringField(rows[0], "slug");
    const kind = KINDS.find((known) => known === rows[0]?.["kind"]);
    if (!slug || !kind) {
      // Asked again after a minute. No tag of its own, so a made-up ending adds none.
      cacheLife({ stale: 60, revalidate: 60, expire: 300 });
      return null;
    }
    // A save names the post, so its next title counts at once.
    cacheTag(`egghead-lesson-id:${id}`);
    cacheLife("hours");
    return { slug, kind };
  } finally {
    await connection.end();
  }
}
