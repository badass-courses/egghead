/** A post with one of these as its visibility has no page on egghead.io. */
export const BLOCKED_VISIBILITY_VALUES = [
  "archived",
  "deleted",
  "draft",
  "private",
  "trash",
  "trashed",
  "unpublished",
] as const;

type Fields = Record<string, unknown>;

/** What `LOWER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(...)), fallback))` gives in MySQL. */
const lower = (value: unknown, fallback: string) =>
  (typeof value === "string" ? value : (JSON.stringify(value) ?? fallback)).toLowerCase();

const isVisible = (fields: Fields) =>
  [fields["visibility"], fields["visibilityState"]].every(
    (value) => !BLOCKED_VISIBILITY_VALUES.some((blocked) => blocked === lower(value, "public")),
  );

/** Twin of `publishedResourceSql` in web. */
export const isPublishedResource = (fields: Fields) =>
  lower(fields["state"], "published") === "published" && isVisible(fields);

/** Twin of `routeableLessonResourceSql` in web. A retired lesson keeps its page. */
export const isRouteableLesson = (fields: Fields) =>
  ["published", "retired"].includes(lower(fields["state"], "published")) && isVisible(fields);
