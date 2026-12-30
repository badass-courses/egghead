import { BLOCKED_VISIBILITY_VALUES } from "@egghead/core/publication";
import { stringField, type JsonFields } from "./fields";

export const LESSON_STATIC_PARAM_LIMIT = 500;

function jsonString(alias: string, key: string) {
  return `JSON_UNQUOTE(JSON_EXTRACT(${alias}.fields, '$.${key}'))`;
}

function blockedVisibilityList() {
  return BLOCKED_VISIBILITY_VALUES.map((value) => `'${value}'`).join(", ");
}

export function publicVisibilitySql(alias: string) {
  return `
    AND LOWER(COALESCE(${jsonString(alias, "visibility")}, 'public')) NOT IN (${blockedVisibilityList()})
    AND LOWER(COALESCE(${jsonString(alias, "visibilityState")}, 'public')) NOT IN (${blockedVisibilityList()})
  `;
}

export function publishedResourceSql(alias: string) {
  return `
    AND LOWER(COALESCE(${jsonString(alias, "state")}, 'published')) = 'published'
    ${publicVisibilitySql(alias)}
  `;
}

export function unlistedSql(alias: string) {
  return `LOWER(COALESCE(${jsonString(alias, "visibility")}, 'public')) = 'unlisted'`;
}

/** An unlisted page opens for whoever has its address, and no list leads to it. */
export function notUnlistedSql(alias: string) {
  return `
    AND NOT (${unlistedSql(alias)})
  `;
}

/** The same rule for a row already read. */
export function isUnlisted(fields: JsonFields) {
  return stringField(fields, "visibility")?.toLowerCase() === "unlisted";
}

/** Asks search engines to leave an unlisted page out. Its links may be followed. */
export function pageRobots(page: { unlisted: boolean } | null) {
  return page?.unlisted ? { index: false, follow: true } : null;
}

/**
 * For lists: indexes, home, search, the sitemap. A page, a redirect or a course's
 * own curriculum uses `publishedResourceSql`, so it still finds what is unlisted.
 * A podcast show keeps an unlisted episode the same way.
 */
export function listedResourceSql(alias: string) {
  return `
    ${publishedResourceSql(alias)}
    ${notUnlistedSql(alias)}
  `;
}

export function routeableLessonResourceSql(alias: string) {
  return `
    AND LOWER(COALESCE(${jsonString(alias, "state")}, 'published')) IN ('published', 'retired')
    ${publicVisibilitySql(alias)}
  `;
}
