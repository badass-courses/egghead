import { openLookup, sealLookup } from "./job-lookup";
import { readPreference } from "../coursebuilder/customer-io";
import { getEggheadDatabase } from "../db/adapter";
import { marketingEnabled } from "./opt-out";
import { reportAlert, reportsEnabled, type Report } from "./report";
import { recordedReport, saveReport } from "./report-save";

// An address can be the only way to find a profile. Neither the job nor its
// step history should expose it. Keep only the fields needed for this check.
const purpose = "marketing-preference-job-v1";
export function sealPreference(report: Report) {
  return sealLookup(purpose, JSON.stringify(report));
}
function openPreference(payload: string): Report {
  return JSON.parse(openLookup(purpose, payload));
}

export async function checkPreference(payload: string, after?: "recheck" | "awaiting-refusal") {
  try {
    if (!reportsEnabled() || !marketingEnabled()) throw new Error();
    const report = openPreference(payload);
    const current = await readPreference(report);
    if (current.status === "missing") {
      reportAlert("identity", report);
      return "missing";
    }
    if (current.status === "unchanged") {
      // An enabled profile can confirm a restart, but it cannot confirm an unsubscribe.
      if (!after && report.kind === "refusal" && !report.direct) return "awaiting-refusal";
      const prior =
        after === "awaiting-refusal"
          ? await recordedReport(getEggheadDatabase(), report.key)
          : undefined;
      if (current.conflict || prior === "conflict") reportAlert("conflict", report);
      else if (after === "awaiting-refusal" && !prior)
        reportAlert("unsubscribe-unconfirmed", report);
      return prior ?? "unchanged";
    }
    const result = await saveReport(getEggheadDatabase(), current.report);
    if (result === "conflict-recheck") {
      reportAlert("conflict", report);
      return "recheck";
    }
    if (result === "conflict" || result === "blocked") reportAlert(result, report);
    return result;
  } catch {
    // HTTP and database errors may contain the address or the full query.
    throw new Error("Preference check failed");
  }
}
