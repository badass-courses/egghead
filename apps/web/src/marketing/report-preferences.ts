import { openLookup, sealLookup } from "./job-lookup";
import { readPreference } from "../coursebuilder/customer-io";
import { getMarketingListDatabase } from "./list-database";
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
    // Either notice can arrive before the profile changes. Count partial
    // choices on the deciding read so the wait doesn't count them twice.
    if (current.status === "unchanged" && !after) return "awaiting-refusal";
    const result =
      current.status === "refused"
        ? await saveReport(getMarketingListDatabase(), current.report)
        : "unchanged";
    if (result === "conflict-recheck") {
      reportAlert("conflict", report);
      return "recheck";
    }
    if (current.partial && result !== "recheck")
      console.info("marketing_report count=1 partial_topics");
    if (current.status === "unchanged") {
      const expected = report.kind === "refusal" && after === "awaiting-refusal";
      const prior = expected
        ? await recordedReport(getMarketingListDatabase(), report.key)
        : undefined;
      if (current.conflict || prior === "conflict") reportAlert("conflict", report);
      else if (expected && !prior) reportAlert("unsubscribe-unconfirmed", report);
      return prior ?? "unchanged";
    }
    if (result === "conflict" || result === "blocked") reportAlert(result, report);
    return result;
  } catch {
    // HTTP and database errors may contain the address or the full query.
    throw new Error("Preference check failed");
  }
}
