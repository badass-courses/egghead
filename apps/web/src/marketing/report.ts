import { isReadOnlyBeta } from "../runtime";
import { eventDigest, validIdentifier } from "./opt-out";

export const reportsEnabled = () =>
  process.env["EGGHEAD_MARKETING_CIO_REPORTS"] === "true" && !isReadOnlyBeta();

export type MarketingReportEvents = {
  "egghead/marketing.preferences": {
    data: { payload: string; reference: string };
  };
};

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function text(value: unknown) {
  return typeof value === "string"
    ? value
    : typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : "";
}

export function reportId(...values: unknown[]) {
  return values.map(text).find((id) => validIdentifier.test(id) && id !== "." && id !== "..") ?? "";
}

export function reportAddress(value: unknown) {
  const email = text(value).trim();
  return email.length <= 254 && /^[^\s@,;]+@[^\s@,;]+$/.test(email) ? email : "";
}

function eventTime(value: unknown) {
  const stamp = text(value);
  const seconds = Number(stamp);
  const now = Math.floor(Date.now() / 1000);
  // Allow a small clock difference without dating a refusal in the future.
  return /^\d+$/.test(stamp) && seconds >= Date.UTC(2015, 0, 1) / 1000 && seconds <= now + 5 * 60
    ? Math.min(seconds, now)
    : null;
}

function kind(metric: unknown) {
  if (metric === "cio_subscription_preferences_changed") return "preferences";
  if (metric == null || metric === "unsubscribed" || (typeof metric === "string" && !metric.trim()))
    return "refusal";
  return "other";
}

export type Report = ReturnType<typeof parseReport>;

// Called only on the authenticated body. The timestamp header describes delivery,
// not when the person made the choice.
export function parseReport(raw: Buffer) {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    value = null;
  }
  const report = fields(value);
  const event = text(report["event_id"]);
  const key = event.trim()
    ? eventDigest("cio-event", event)
    : eventDigest("cio-body", raw.toString("base64"));
  const reference = /^[a-zA-Z0-9_-]{1,100}$/.test(event) ? event : key;
  const data = fields(report["data"]);
  const ids = fields(data["identifiers"]);
  const recipient = reportAddress(data["recipient"]);
  const addresses = [
    ...new Set(
      [recipient, reportAddress(data["email_address"]), reportAddress(ids["email"])].filter(
        Boolean,
      ),
    ),
  ];
  const contact = reportId(ids["id"], data["customer_id"]);
  const profile = reportId(ids["cio_id"], data["cio_id"]);
  return {
    key,
    reference,
    contact,
    profile,
    direct: Boolean(text(data["recipient"]).trim()),
    addresses,
    time: eventTime(report["timestamp"]),
    kind: kind(report["metric"]),
  };
}

export function reportAlert(reason: string, report: Pick<Report, "reference">) {
  console.error(
    "marketing_report count=1 alert=marketing-report-" + reason + " event=" + report.reference,
  );
}
