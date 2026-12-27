import { date } from "./erasure-cb-date";
import type { Row } from "./erasure-cb-model";
import { jsonObject } from "./erasure-cb-preaxiom";

/**
 * A row in `egghead_ResourceProgress` that our own import (`pnpm progress:import`)
 * added and nobody has changed since. Its `createdAt` and `updatedAt` are the
 * import's times, so they say nothing about the person. Its `completedAt` is the
 * person's own and always counts.
 *
 * The import stores the time it writes as `updatedAt` in the row's `fields` as
 * well. Every write a member can cause moves `updatedAt` and replaces the source
 * (`PROGRESS_WRITES`), so equal times mean nobody wrote since. The mark in
 * `source` alone isn't enough. In a row that was there before, the import keeps the
 * earlier state under `prior` and writes the action `update`. Anything missing or
 * of another shape isn't one.
 */
function isUntouchedImport(row: Row): boolean {
  const fields = jsonObject(row["fields"]);
  const stamp = fields?.["railsImport"];
  if (fields?.["source"] !== "rails_progress_import") return false;
  if (typeof stamp !== "object" || stamp === null || Array.isArray(stamp)) return false;
  const at: unknown = Reflect.get(stamp, "at");
  return (
    typeof at === "string" &&
    // Both are UTC with milliseconds and no zone, so the same time is the same text.
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(at) &&
    row["updatedAt"] === at &&
    Reflect.get(stamp, "action") === "insert" &&
    !Object.hasOwn(stamp, "prior")
  );
}

/**
 * The columns of a row whose time is our import's own, so not the person's.
 *
 * The database sets `createdAt` while it runs the import's insert, a moment after
 * the time the import writes itself. So the two never match exactly. One that is
 * more than a minute off isn't the import's and counts.
 */
export function ownImportTimes(row: Row): readonly ("createdAt" | "updatedAt")[] {
  if (!isUntouchedImport(row)) return [];
  const created = date(row["createdAt"]);
  const written = date(row["updatedAt"]);
  return created !== null && written !== null && Math.abs(created - written) <= 60000
    ? ["updatedAt", "createdAt"]
    : ["updatedAt"];
}
