import type { OutboundEmail } from "../../coursebuilder/email-delivery";
import { amountSlot, dateSlot, htmlTemplate, textBeforeWrap } from "./templates";

/** What Rails' StripeMailer.stripe_customer_receipt reads, from a paid Stripe invoice. */
export type ReceiptFacts = {
  /** The amount charged, in cents (Rails: the balance transaction amount). */
  amountPaid: number;
  /** Epoch seconds the invoice was paid (Rails: the balance transaction time). */
  paidAt: number;
  /** The subscription's first invoice. Rails: the account's only transaction. */
  first: boolean;
  /** The Stripe price interval (day, week, month or year), as Rails stored it. */
  interval: string;
};

/** The template's fixed invoice link, exactly as Rails wrote it. */
export const RAILS_INVOICES_URL = "https://egghead.io/invoices";
// Owner ruling (Piston, 2026-12-18, option 3): CourseBuilder has not built /invoices
// yet, so the link goes to /profile, which needs a log in and shows the latest invoice.
// Point it back at RAILS_INVOICES_URL once /invoices is built (route-inventory row).
export const RECEIPT_INVOICES_URL = "https://egghead.io/profile";

/** Rails number_to_currency(cents / 100.0) in en: "$1,234.56". */
export function railsCurrency(cents: number) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error("Expected whole cents");
  const dollars = String(Math.floor(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${dollars}.${String(cents % 100).padStart(2, "0")}`;
}

const chicago = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  year: "numeric",
  month: "long",
  day: "2-digit",
});
/** Rails created_at.strftime("%B %d, %Y") in config.time_zone (Central Time). */
export function railsReceiptDate(epochSeconds: number) {
  if (!Number.isSafeInteger(epochSeconds) || epochSeconds <= 0) throw new Error("Expected time");
  const parts = chicago.formatToParts(new Date(epochSeconds * 1000));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("month")} ${part("day")}, ${part("year")}`;
}

export function receiptSubject(facts: Pick<ReceiptFacts, "first" | "interval">) {
  return facts.first
    ? "Get started leveling up with egghead.io"
    : `A new ${facts.interval} to learn with egghead.io`;
}

// Ruby's String#strip and \s are ASCII whitespace only (plus NUL for strip).
const RUBY_STRIP = new Set(["\u0000", "\t", "\n", "\v", "\f", "\r", " "]);
function rubyStrip(value: string) {
  let start = 0;
  let end = value.length;
  while (start < end && RUBY_STRIP.has(value.charAt(start))) start += 1;
  while (end > start && RUBY_STRIP.has(value.charAt(end - 1))) end -= 1;
  return value.slice(start, end);
}

/** Premailer 1.19.0 HtmlToPlainText#convert_to_text from word_wrap on (65 columns). */
export function premailerFinishText(beforeWrap: string, lineLength = 65) {
  const wrap = new RegExp(`([^\\n]{1,${lineLength}})([ \\t\\r\\n\\f\\v]+|$)`, "gmu");
  let text = beforeWrap
    .split("\n")
    .map((line) =>
      Array.from(line).length > lineLength ? rubyStrip(line.replace(wrap, "$1\n")) : line,
    )
    .join("\n");
  text = text.replace(/\r\n?/g, "\n");
  text = text.replace(/[ \t]*\u00a0+[ \t]*/g, " ");
  text = text.replace(/\n[ \t]+/g, "\n");
  text = text.replace(/[ \t]+\n/g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  // Premailer's own replacement reuses its first capture for the trailing newline.
  text = text.replace(
    /\(([ \n])(http[^)]+)([\n ])\)/g,
    (_match, before: string, url: string, after: string) =>
      `${before === "\n" ? before : ""}( ${url} )${after === "\n" ? before : ""}`,
  );
  return rubyStrip(text);
}

function fill(template: string, facts: ReceiptFacts, invoicesUrl: string) {
  if (template.split(RAILS_INVOICES_URL).length !== 2)
    throw new Error("Receipt template must link to the invoices page once");
  return template
    .replace(amountSlot, () => railsCurrency(facts.amountPaid))
    .replace(dateSlot, () => railsReceiptDate(facts.paidAt))
    .replace(RAILS_INVOICES_URL, () => invoicesUrl);
}

/** The receipt Rails sent, for this invoice and owner. Never the Stripe billing email. */
export function receiptEmail(
  to: string,
  facts: ReceiptFacts,
  invoicesUrl: string = RECEIPT_INVOICES_URL,
): OutboundEmail {
  return {
    from: '"egghead.io" <support@egghead.io>',
    to,
    subject: receiptSubject(facts),
    html: fill(htmlTemplate, facts, invoicesUrl),
    text: premailerFinishText(fill(textBeforeWrap, facts, invoicesUrl)),
  };
}
