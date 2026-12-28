export const LESSON_STATIC_PARAM_LIMIT = 500;

const BLOCKED_VISIBILITY_VALUES = [
  "archived",
  "deleted",
  "draft",
  "private",
  "trash",
  "trashed",
  "unpublished",
] as const;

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

/** An unlisted page opens for whoever has its address, and no list leads to it. */
export function notUnlistedSql(alias: string) {
  return `
    AND LOWER(COALESCE(${jsonString(alias, "visibility")}, 'public')) != 'unlisted'
  `;
}

/**
 * For lists: indexes, home, search, the sitemap. A page, a redirect or a course's
 * own curriculum uses `publishedResourceSql`, so it still finds what is unlisted.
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
