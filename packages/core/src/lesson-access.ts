type Fields = Record<string, unknown>;

/**
 * Lesson-level free marking, resolved across the field generations that exist
 * in the served CourseBuilder database. Rails anonymous truth is runtime
 * `lessons.is_pro_content`: any viewable lesson with `is_pro_content=false`
 * is free, even when the older `free_forever` mirror is false.
 *
 * 1. `isProContent` / `is_pro_content` (boolean) — Rails runtime gate.
 * 2. `freeAccess` (boolean) — older import mirror, historically sourced from
 *    Rails `free_forever`.
 * 3. `free_forever` (boolean) — defensive snake_case Rails mirror.
 * 4. `access` ('free' | 'pro') — CourseBuilder-native post access field.
 * 5. `freeForever` (boolean) — rehearsal/manifest layer. Known to be inflated
 *    (true on ~1.9K Rails-pro lessons that also carry `freeAccess: false`),
 *    so it only counts when no stronger signal is present.
 *
 * Anything else (including rows with no gating fields at all) is NOT free:
 * course-linked lessons gate by default. Standalone lessons gate only with an
 * explicit pro signal; a resolved lesson-level free marking always wins.
 */
export function lessonFreeForeverFromFields(fields: Fields): boolean {
  const isProContent = booleanOrNull(fields["isProContent"]);
  if (isProContent !== null) return !isProContent;

  const railsIsProContent = booleanOrNull(fields["is_pro_content"]);
  if (railsIsProContent !== null) return !railsIsProContent;

  const freeAccess = booleanOrNull(fields["freeAccess"]);
  if (freeAccess !== null) return freeAccess;

  const railsFreeForever = booleanOrNull(fields["free_forever"]);
  if (railsFreeForever !== null) return railsFreeForever;

  const access = lowerTextOrNull(fields["access"]);
  if (access === "free") return true;
  if (access === "pro") return false;

  return fields["freeForever"] === true;
}

/** Explicit paid intent, including the older Rails freeAccess mirror. */
export function lessonExplicitlyProFromFields(fields: Fields): boolean {
  return (
    fields["isProContent"] === true ||
    fields["is_pro_content"] === true ||
    lowerTextOrNull(fields["access"]) === "pro" ||
    fields["freeAccess"] === false
  );
}

export function lessonHasRailsProContentSignal(fields: Fields): boolean {
  return (
    booleanOrNull(fields["isProContent"]) !== null ||
    booleanOrNull(fields["is_pro_content"]) !== null
  );
}

/**
 * Access law: courses, course-linked lessons and explicitly pro standalone
 * lessons gate. A resolved lesson-level free marking always wins.
 */
export function lessonRequiresAccess(input: {
  courseLinked: boolean;
  freeForever: boolean;
  isProContent: boolean;
}) {
  return (input.courseLinked || input.isProContent) && !input.freeForever;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function lowerTextOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed ? trimmed : null;
}
