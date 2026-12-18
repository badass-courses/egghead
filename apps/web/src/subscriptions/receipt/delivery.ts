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
const accepted = z.object({ ErrorCode: z.literal(0), MessageID: z.string().min(1) });
const rejected = z.object({ ErrorCode: z.number().int().positive() });

/** Separate permission boundary, like the renewal transport: generic sendEmail never
 * acquires it. Rails' tag and classification header go to Postmark unchanged. */
export async function sendStripeReceipt(input: {
  recipient: RenewalRecipient;
  facts: ReceiptFacts;
  subscriptionCreated: number;
  db: RenewalSql;
  apiKey: string | undefined;
  enabled: boolean;
  now?: () => number;
  fetchEmail?: typeof fetch;
}) {
  // Guard before rendering, a database lookup or the network.
  if (!input.enabled || !receiptSendingEnabled()) return { status: "disabled" } as const;
  // An erased person gets no mail; a lifted erasure covers only later subscriptions.
  const suppressed = renewalSuppression({
    db: input.db,
    key: process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    subscriptionCreated: input.subscriptionCreated,
    now: input.now ?? Date.now,
  });
  if (await suppressed(input.recipient.email)) return { status: "erased" } as const;
  if (!input.apiKey) throw new FixedMessageError("Receipt Postmark key missing");
  const email = receiptEmail(input.recipient.email, input.facts);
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
      Tag: "StripeMailer.stripe_customer_receipt",
      Headers: [{ Name: "X-egghead-classification", Value: "transactional" }],
    }),
  });
  // Authentication, authorization and throttling failures are ours, not the recipient's.
  if ([401, 403, 429].includes(response.status)) return { status: "provider-error" } as const;
  const payload: unknown = await response.json();
  if ([400, 404, 413, 415, 422].includes(response.status) && rejected.safeParse(payload).success)
    return { status: "rejected" } as const;
  if (!response.ok || !accepted.safeParse(payload).success)
    throw new FixedMessageError("Receipt provider acceptance unproved");
  return { status: "sent" } as const;
}
