import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { storedLiftOpensFor } from "../../access/account-lift";
import { isEmailDeliveryEnabled, type OutboundEmail } from "../../coursebuilder/email-delivery";
import { isReadOnlyBeta } from "../../runtime";
import { WEB_PROJECT } from "../production";
import { FixedMessageError } from "../alerts";
import type { RenewalSql } from "./journal";
import type { RenewalRecipient } from "./recipient";
import { greetingSlot, htmlTemplate, textTemplate } from "./templates";
// Greeting is a text node: match Rails + Nokogiri's as-sent serialization.
const escapeHtml = (value: string) =>
  value.replace(/[&<>]/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      default:
        return "&gt;";
    }
  });
export function renewalEmail(recipient: RenewalRecipient): OutboundEmail {
  // Desk ruling: blank imported names use the fallback; preserve every character otherwise.
  const firstName = recipient.firstName?.trim() ? recipient.firstName : "there";
  return {
    from: '"egghead.io" <support@egghead.io>',
    to: recipient.email,
    subject: "🎉 Your egghead membership renews soon",
    text: textTemplate.replace(greetingSlot, () => firstName),
    html: htmlTemplate.replace(greetingSlot, () => escapeHtml(firstName)),
  };
}
const tombstones = z.tuple([
  z.array(
    z.object({
      liftedAt: z.date().nullable(),
      railsReturnedAt: z.date().nullable(),
      railsReturnedUserId: z.string().nullable(),
      reErasedAt: z.date().nullable(),
    }),
  ),
  z.unknown(),
]);

/** Throws when the address can't be hashed, the query fails, or a row isn't what the
 * schema says. */
async function suppressionRows(db: RenewalSql, email: string, key: string) {
  const hmac = await suppressionHmac(email, key);
  return tombstones.parse(
    await db.execute(
      "SELECT liftedAt, railsReturnedAt, railsReturnedUserId, reErasedAt FROM egghead_ErasureSuppression WHERE hmac = ?",
      [hmac],
    ),
  )[0];
}

type Tombstone = z.infer<typeof tombstones>[0][number];
/** What one row says about this plan. A lift or a return later than our clock is no
 * answer, if the row would be open once the clock gets there: clocks differ by seconds,
 * and "blocked" is for good. Everything else that isn't open is blocked. */
function rowAnswer(
  row: Tombstone,
  plan: { created: number; ownerRailsUserId: string | null },
  now: number,
): "open" | "blocked" | "unanswered" {
  const { liftedAt } = row;
  if (liftedAt === null) return "blocked";
  // Erased again since the lift. This comes before any question about clocks.
  if (row.reErasedAt !== null && row.reErasedAt.getTime() >= liftedAt.getTime()) return "blocked";
  // Erased at some time, with a lift ahead of our clock: which came last can't be proved.
  if (row.reErasedAt !== null && liftedAt.getTime() > now) return "blocked";
  const lift = {
    liftedAt: liftedAt.toISOString(),
    railsReturnedAt: row.railsReturnedAt?.toISOString() ?? null,
    railsReturnedUserId: row.railsReturnedUserId,
    reErasedAt: row.reErasedAt?.toISOString() ?? null,
  };
  const openAt = (time: number) =>
    liftedAt.getTime() <= time &&
    (plan.created * 1000 > liftedAt.getTime() ||
      storedLiftOpensFor(lift, plan.ownerRailsUserId, time));
  if (openAt(now)) return "open";
  return openAt(Number.POSITIVE_INFINITY) ? "unanswered" : "blocked";
}

/** Mail about someone's own plan: its renewal notice and its receipts. A lifted address
 * gets it in two cases only. Either the plan started after the lift, or the lift names
 * the Rails account that owns the plan. The address is the owner's address today. */
export function renewalSuppression(input: {
  db: RenewalSql;
  key: string | undefined;
  /** Who owns the plan on Rails. Null when nobody knows, which opens no older plan. */
  ownerRailsUserId: string | null;
  subscriptionCreated: number;
  now: () => number;
  /** Told when there is no real answer: the address's row couldn't be read, or the plan,
   * or the lift that would open it, is later than our clock. The answer is still
   * "suppressed". */
  onUnreadable?: () => void;
}) {
  const unanswered = () => {
    input.onUnreadable?.();
    return true;
  };
  return async (email: string): Promise<boolean> => {
    try {
      const now = input.now();
      if (
        !input.key ||
        !Number.isSafeInteger(input.subscriptionCreated) ||
        input.subscriptionCreated <= 0 ||
        !Number.isFinite(now) ||
        input.subscriptionCreated * 1000 > now
      )
        return unanswered();
      const rows = await suppressionRows(input.db, email, input.key).catch(() => null);
      if (rows === null) return unanswered();
      const plan = { created: input.subscriptionCreated, ownerRailsUserId: input.ownerRailsUserId };
      const answers = new Set(rows.map((row) => rowAnswer(row, plan, now)));
      if (answers.has("blocked")) return true;
      return answers.has("unanswered") ? unanswered() : false;
    } catch {
      return unanswered();
    }
  };
}
/** A key that cannot be right must stop the send, never turn into a permanent 'erased'
 * row: the renewal check reports a missing key as suppressed. Surrounding whitespace
 * would change every digest, so no tombstone would match. */
export function isUsableSuppressionKey(key: string | undefined): key is string {
  return key !== undefined && key.length >= 32 && key.trim() === key;
}
/** The block list's answer about this address. No answer throws, it never means "blocked":
 * a claim is for good, so the renewal job asks this once before it claims. */
export async function blockListAnswer(
  input: Omit<Parameters<typeof renewalSuppression>[0], "onUnreadable"> & { email: string },
) {
  // Checked here for both lookups: a cut key matches nobody, which would read as "free".
  let unreadable = !isUsableSuppressionKey(input.key);
  const suppressed = renewalSuppression({
    ...input,
    onUnreadable: () => {
      unreadable = true;
    },
  });
  const answer = unreadable || (await suppressed(input.email));
  if (unreadable) throw new FixedMessageError("Renewal suppression lookup unavailable");
  return answer;
}
const acceptedNotice = z.object({ ErrorCode: z.literal(0), MessageID: z.string().min(1) });
const rejectedNotice = z.object({ ErrorCode: z.number().int().positive() });

// The cron and the transport must independently verify the same sender.
export function renewalSendingEnabled(env: Record<string, string | undefined> = process.env) {
  return (
    env["EGGHEAD_RENEWAL_SEND_ENABLED"] === "true" &&
    isEmailDeliveryEnabled(env["SEND_EMAILS"]) &&
    env["EGGHEAD_RUNTIME"] === "production" &&
    env["VERCEL_ENV"] === "production" &&
    env["VERCEL_PROJECT_ID"] === WEB_PROJECT &&
    (env["VERCEL_PROJECT_NAME"] === undefined || env["VERCEL_PROJECT_NAME"] === "egghead-web") &&
    env["VERCEL_PROJECT_PRODUCTION_URL"] !== "beta.egghead.io" &&
    !isReadOnlyBeta(env)
  );
}

/** Separate permission boundary. Generic sendEmail must never acquire this exception.
 * Small provider wiring duplication is deliberate: no override callback can weaken it.
 */
export async function sendRenewalNotice(input: {
  recipient: RenewalRecipient;
  subscriptionCreated: number;
  db: RenewalSql;
  apiKey: string | undefined;
  enabled: boolean;
  now?: () => number;
  fetchEmail?: typeof fetch;
}) {
  // Guard before rendering, DB lookup or network; no disabled recipient previews.
  if (!input.enabled || !renewalSendingEnabled()) return { status: "disabled" } as const;
  // Asked again after the claim: somebody may have been erased since. Without an answer it
  // throws here too. That leaves the row ambiguous, which raises an alert, never erased.
  const erased = await blockListAnswer({
    db: input.db,
    key: process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    ownerRailsUserId: input.recipient.legacyUserId,
    subscriptionCreated: input.subscriptionCreated,
    now: input.now ?? Date.now,
    email: input.recipient.email,
  });
  if (erased) return { status: "erased" } as const;
  if (!input.apiKey) throw new FixedMessageError("Renewal Postmark key missing");
  const email = renewalEmail(input.recipient);
  const response = await (input.fetchEmail ?? fetch)("https://api.postmarkapp.com/email", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Postmark-Server-Token": input.apiKey,
    },
    body: JSON.stringify({
      From: email.from,
      To: email.to,
      Subject: email.subject,
      TextBody: email.text,
      HtmlBody: email.html,
      MessageStream: "outbound",
      Tag: "RenewalMailer.reminder",
      Headers: [{ Name: "X-egghead-classification", Value: "transactional" }],
    }),
  });
  // Authentication/authorization/throttle failures are ours, not bad recipients.
  if ([401, 403, 429].includes(response.status)) return { status: "provider-error" } as const;
  const payload: unknown = await response.json();
  // Only explicit Postmark rejection responses are known not to have accepted mail.
  if (
    [400, 404, 413, 415, 422].includes(response.status) &&
    rejectedNotice.safeParse(payload).success
  )
    return { status: "rejected" } as const;
  if (!response.ok || !acceptedNotice.safeParse(payload).success)
    throw new FixedMessageError("Renewal provider acceptance unproved");
  return { status: "sent" } as const;
}
