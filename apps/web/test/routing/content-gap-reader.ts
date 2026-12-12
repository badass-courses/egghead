import { z } from "zod";

import { createLocalMysqlConnection } from "../../src/db/local-docker";
import { publishedResourceSql, routeableLessonResourceSql } from "../../src/content/publication";
import { contentResourceSlugSql } from "../../src/content/resource-slug";

const resourceSchema = z.object({
  id: z.string(),
  family: z.string(),
  slug: z.string().nullable(),
  canonicalSlug: z.string().nullable(),
  podcastShowSlug: z.string().nullable(),
});
const linkSchema = z.object({ parentId: z.string(), childId: z.string() });

// The caller injects the deployment's DATABASE_URL reader, not a separately
// configured source database. Publication and slug predicates are the app's.
// Only content identity and relationships are read; no body or user rows.
export async function publishedNativeContentPaths() {
  const connection = await createLocalMysqlConnection();
  try {
    const slug = await contentResourceSlugSql(connection, "r");
    const family = `CASE WHEN r.type IN ('course', 'lesson', 'section', 'workshop')
      THEN r.type ELSE COALESCE(JSON_UNQUOTE(JSON_EXTRACT(r.fields, '$.postType')), r.type) END`;
    const [rawResources] = await connection.query(`
      SELECT r.id, ${slug} AS slug, ${family} AS family,
        COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(r.fields, '$.slug')), ''), ${slug}) AS canonicalSlug,
        JSON_UNQUOTE(JSON_EXTRACT(r.fields, '$.podcastShowSlug')) AS podcastShowSlug
      FROM egghead_ContentResource r
      WHERE r.deletedAt IS NULL AND (
        (${family} = 'lesson' ${routeableLessonResourceSql("r")})
        OR (${family} IN ('course', 'article', 'talk', 'podcast', 'case-study',
          'success-story', 'campaign', 'section', 'workshop') ${publishedResourceSql("r")})
      )
    `);
    const resources = z.array(resourceSchema).parse(rawResources);
    // The app's parent-course selector and canonical row preference currently
    // inspect memberships without a link tombstone filter. Keep that same
    // conservative superset here; resource tombstones/publication still apply.
    const [rawLinks] = await connection.query(`
      SELECT resourceOfId AS parentId, resourceId AS childId
      FROM egghead_ContentResourceResource
    `);
    const links = z.array(linkSchema).parse(rawLinks);
    const byId = new Map(resources.map((row) => [row.id, row]));
    const parents = new Map<string, string[]>();
    for (const link of links) {
      parents.set(link.childId, [...(parents.get(link.childId) ?? []), link.parentId]);
    }
    const paths = new Set<string>();
    const aliases = new Map<string, Set<string>>();
    const addAlias = (source: string, destination: string) => {
      if (source === destination) return;
      const destinations = aliases.get(source) ?? new Set<string>();
      destinations.add(destination);
      aliases.set(source, destinations);
    };
    // Root pages prefer courses and public resources over lessons. All parent
    // choices are retained: proving every branch is stronger than guessing the
    // winning duplicate row or membership position in a metadata-only snapshot.
    const rootBeforeLesson = new Set(
      resources
        .filter(
          (row) => row.family !== "lesson" && row.family !== "section" && row.family !== "workshop",
        )
        .map((row) => row.slug),
    );
    for (const row of resources) {
      if (row.family === "workshop") {
        paths.add(`/workshops/${row.id}`);
        continue;
      }
      if (!row.slug || row.family === "section") continue;
      paths.add(`/${row.slug}`);
      const canonicalSlug = row.canonicalSlug ?? row.slug;
      if (row.family === "course") {
        paths.add(`/courses/${row.slug}`);
        addAlias(`/courses/${row.slug}`, `/${canonicalSlug}`);
      }
      if (row.family === "lesson") {
        paths.add(`/lessons/${row.slug}`);
        paths.add(`/lessons/${row.slug}/embed`);
        const direct = parents.get(row.id) ?? [];
        const ancestors = direct.flatMap((id) =>
          byId.get(id)?.family === "section" ? (parents.get(id) ?? []) : [id],
        );
        const canonicalPaths = new Set<string>();
        for (const id of ancestors) {
          const course = byId.get(id);
          if (course?.family === "course" && course.slug) {
            paths.add(`/${course.slug}/${row.slug}`);
            canonicalPaths.add(`/${course.canonicalSlug ?? course.slug}/${canonicalSlug}`);
          }
        }
        if (canonicalPaths.size === 0) canonicalPaths.add(`/${canonicalSlug}`);
        for (const destination of canonicalPaths) {
          addAlias(`/lessons/${row.slug}`, destination);
          if (!rootBeforeLesson.has(row.slug)) addAlias(`/${row.slug}`, destination);
        }
      }
      const prefixes: Readonly<Record<string, string>> = {
        article: "blog",
        talk: "talks",
        podcast: "podcasts",
        "case-study": "case-studies",
        "success-story": "success-stories",
        campaign: "campaigns",
      };
      const prefix = prefixes[row.family];
      if (prefix) paths.add(`/${prefix}/${row.slug}`);
      if (row.family === "article") addAlias(`/blog/${row.slug}`, `/${canonicalSlug}`);
      if (row.family === "podcast") {
        const destination = row.podcastShowSlug
          ? `/${row.podcastShowSlug}/${canonicalSlug}`
          : `/${canonicalSlug}`;
        addAlias(`/podcasts/${row.slug}`, destination);
        addAlias(`/${row.slug}`, destination);
        if (row.podcastShowSlug) paths.add(`/${row.podcastShowSlug}/${row.slug}`);
      }
    }
    return { paths, aliases, resources: resources.length };
  } finally {
    await connection.end();
  }
}
