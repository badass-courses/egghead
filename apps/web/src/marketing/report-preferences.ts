import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readPreference } from "../coursebuilder/customer-io";
import { getEggheadDatabase } from "../db/adapter";
import { eventDigest, marketingEnabled } from "./opt-out";
import { reportAlert, reportsEnabled, type Report } from "./report";
import { recordedReport, saveReport } from "./report-save";

// An address can be the only way to find a profile. Neither the job nor its
// step history should expose it. Keep only the fields needed for this check.
const jobKey = () => Buffer.from(eventDigest("marketing-preference-job-v1"), "hex");

export function sealPreference(report: Report) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", jobKey(), iv);
  const bytes = cipher.update(JSON.stringify(report), "utf8");
  return Buffer.concat([iv, bytes, cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

function openPreference(payload: string): Report {
  const bytes = Buffer.from(payload, "base64url");
  const reader = createDecipheriv("aes-256-gcm", jobKey(), bytes.subarray(0, 12));
  reader.setAuthTag(bytes.subarray(-16));
  return JSON.parse(
    Buffer.concat([reader.update(bytes.subarray(12, -16)), reader.final()]).toString("utf8"),
  );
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
