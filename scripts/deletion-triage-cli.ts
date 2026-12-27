// pnpm exec tsx scripts/deletion-triage-cli.ts <facts.json>
// Input is an array of DeletionFacts. Output is a report only.
// Put all open deletion requests in one file per run. Duplicate checks only
// cover that file. Collect, sort, approve and delete within the same 24 hours.
// Write the file with JSON.stringify from a single object per request. Never
// hand-edit it. JSON.parse silently drops earlier values of duplicate keys.
import { readFileSync } from "node:fs";
import { triageDeletions } from "./deletion-triage";

const [file, ...extra] = process.argv.slice(2);
if (file === undefined || extra.length > 0) {
  console.error("Usage: pnpm exec tsx scripts/deletion-triage-cli.ts <facts.json>");
  process.exitCode = 2;
} else {
  try {
    const rows: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(rows)) {
      console.log(JSON.stringify(triageDeletions(rows, Date.now())));
    } else {
      throw new Error("Expected an array");
    }
  } catch {
    // File paths and parser errors can contain addresses or raw input.
    console.error("Could not read a JSON array of deletion requests.");
    process.exitCode = 1;
  }
}
