import { z } from "zod";
import { isEmailDeliveryEnabled } from "../../coursebuilder/email-delivery";
import { isReadOnlyBeta } from "../../runtime";
import { FixedMessageError } from "../alerts";
import { renewalSuppression } from "../renewal/delivery";
import type { RenewalSql } from "../renewal/journal";
import type { RenewalRecipient } from "../renewal/recipient";
import { receiptEmail, type ReceiptFacts } from "./email";

export function receiptSendingEnabled(env: Record<string, string | undefined> = process.env) {
  return (
    env["EGGHEAD_RECEIPT_SEND_ENABLED"] === "true" &&
    isEmailDeliveryEnabled(env["SEND_EMAILS"]) &&
    !isReadOnlyBeta()
  );
}
/** A key that cannot be right must stop the send, never turn into a permanent 'erased'
 * row: the renewal check reports a missing key as suppressed. Surrounding whitespace
 * would change every digest, so no tombstone would match. */
export function isUsableSuppressionKey(key: string | undefined): key is string {
  return key !== undefined && key.length >= 32 && key.trim() === key;
}
const accepted = z.object({ ErrorCode: z.literal(0), MessageID: z.string().min(1) });
const rejected = z.object({ ErrorCode: z.number().int().positive() });

export type ReceiptDelivery =
  | "sent"
  | "rejected"
  /** Postmark accepted nothing. */
  | "refused"
  /** The address was erased after prepare: nothing left. */
  | "erased"
  /** The last suppression check couldn't be read: nothing left. */
  | "unchecked";
/** Everything that can fail without mail leaving runs in prepare, before the journal
 * claim, so its errors retry. deliver is the only call that can leave a receipt
 * ambiguous: it throws when acceptance is unproved after the request may have landed. */
export type ReceiptPrepared =
  | { status: "disabled" | "erased" }
  | { status: "ready"; deliver(): Promise<ReceiptDelivery> };

/** Separate permission boundary, like the renewal transport: generic sendEmail never
 * acquires it. Rails' tag and classification header go to Postmark unchanged. */
export async function prepareStripeReceipt(input: {
  recipient: RenewalRecipient;
  facts: ReceiptFacts;
  subscriptionCreated: number;
  db: RenewalSql;
  apiKey: string | undefined;
  suppressionKey: string | undefined;
  enabled: boolean;
  now?: () => number;
  fetchEmail?: typeof fetch;
}): Promise<ReceiptPrepared> {
  // Guard before rendering, a database lookup or the network.
  if (!input.enabled || !receiptSendingEnabled()) return { status: "disabled" };
  const suppressionKey = input.suppressionKey;
  if (!isUsableSuppressionKey(suppressionKey))
    throw new FixedMessageError("Receipt suppression key missing or invalid");
  // An erased person gets no mail. A lifted one gets it for a plan started since, or for
  // the plan of the Rails account the lift names (renewalSuppression).
  // The renewal check fails closed on a lookup error. Here that would record a permanent
  // 'erased' and drop the receipt, so a failed query throws before the claim and retries.
  let lookupFailed = false;
  const db: RenewalSql = {
    async execute(sql, values) {
      try {
        return await input.db.execute(sql, values);
      } catch (error) {
        lookupFailed = true;
        throw error;
      }
    },
  };
  const suppressed = renewalSuppression({
    db,
    key: suppressionKey,
    ownerRailsUserId: input.recipient.legacyUserId,
    subscriptionCreated: input.subscriptionCreated,
    now: input.now ?? Date.now,
  });
  const erased = await suppressed(input.recipient.email);
  if (lookupFailed) throw new FixedMessageError("Receipt suppression lookup unavailable");
  if (erased) return { status: "erased" };
  const apiKey = input.apiKey;
  if (!apiKey) throw new FixedMessageError("Receipt Postmark key missing");
  const email = receiptEmail(input.recipient.email, input.facts);
  const body = JSON.stringify({
    From: email.from,
    To: email.to,
    Subject: email.subject,
    TextBody: email.text,
    HtmlBody: email.html,
    MessageStream: "outbound",
    Tag: "StripeMailer.stripe_customer_receipt",
    Headers: [{ Name: "X-egghead-classification", Value: "transactional" }],
  });
  const fetchEmail = input.fetchEmail ?? fetch;
  return {
    status: "ready",
    async deliver() {
      // Someone can be erased between prepare and the claim. Nothing has left yet, so a
      // failed lookup gives the claim back instead of guessing.
      const erasedSince = await suppressed(input.recipient.email);
      if (lookupFailed) return "unchecked";
      if (erasedSince) return "erased";
      const response = await fetchEmail("https://api.postmarkapp.com/email", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Postmark-Server-Token": apiKey,
        },
        body,
      });
      // Authentication, authorization and throttling: Postmark accepted nothing.
      if ([401, 403, 429].includes(response.status)) return "refused";
      const payload: unknown = await response.json();
      if (
        [400, 404, 413, 415, 422].includes(response.status) &&
        rejected.safeParse(payload).success
      )
        return "rejected";
      if (!response.ok || !accepted.safeParse(payload).success)
        throw new FixedMessageError("Receipt provider acceptance unproved");
      return "sent";
    },
  };
}
