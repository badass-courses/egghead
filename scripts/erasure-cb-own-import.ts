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
export function isUntouchedImport(row: Row): boolean {
  const fields = jsonObject(row["fields"]);
  const stamp = fields?.["railsImport"];
  if (fields?.["source"] !== "rails_progress_import") return false;
  if (typeof stamp !== "object" || stamp === null || Array.isArray(stamp)) return false;
  const at: unknown = Reflect.get(stamp, "at");
  return (
    typeof at === "string" &&
    // Both are UTC with milliseconds and no zone, so the same time is the same text.
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(at) &&
    date(at) !== null &&
    row["updatedAt"] === at &&
    Reflect.get(stamp, "action") === "insert" &&
    !Object.hasOwn(stamp, "prior")
  );
}
