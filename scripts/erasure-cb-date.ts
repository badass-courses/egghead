// On its own so the hold rules can read a date without importing the planner.
import type { Cell } from "./erasure-cb-model";

/** A database or ISO time as UTC milliseconds; null for anything else. */
export function date(value: Cell | undefined): number | null {
  if (typeof value !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(value)) return null;
  const parsed = Date.parse(
    /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value.replace(" ", "T")}Z`,
  );
  return Number.isFinite(parsed) ? parsed : null;
}
