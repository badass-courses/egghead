import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RenewalSql } from "../renewal/journal";
import { receiptSendingEnabled, sendStripeReceipt } from "./delivery";

const recipient = {
  userId: "owner",
  legacyUserId: null,
  email: "owner@example.invalid",
  firstName: null,
};
const facts = { amountPaid: 3_600, paidAt: 1_772_956_740, first: false, interval: "month" };
const noTombstones: RenewalSql = { execute: async () => [[], []] };

function enable() {
  vi.stubEnv("EGGHEAD_RECEIPT_SEND_ENABLED", "true");
  vi.stubEnv("SEND_EMAILS", "true");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-suppression-key-0123456789");
}
afterEach(() => {
  vi.unstubAllEnvs();
});
function postmark(status: number, body: unknown) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
}
const send = (fetchEmail: typeof fetch, db: RenewalSql = noTombstones) =>
  sendStripeReceipt({
    recipient,
    facts,
    subscriptionCreated: 1_700_000_000,
    db,
    apiKey: "synthetic-postmark-token",
    enabled: true,
    now: () => 1_800_000_000_000,
    fetchEmail,
  });

describe("receipt transport", () => {
  it("is off unless its flag, SEND_EMAILS and a writable runtime all say so", () => {
    expect(receiptSendingEnabled({})).toBe(false);
    expect(receiptSendingEnabled({ EGGHEAD_RECEIPT_SEND_ENABLED: "true" })).toBe(false);
    expect(
      receiptSendingEnabled({ EGGHEAD_RECEIPT_SEND_ENABLED: "true", SEND_EMAILS: "true" }),
    ).toBe(true);
  });
  it("disabled never reaches the database or the network", async () => {
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    const execute = vi.fn(async () => [[], []]);
    expect(await send(fetchEmail, { execute })).toEqual({ status: "disabled" });
    expect(fetchEmail).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
  it("posts Rails' receipt with its Postmark tag and classification header", async () => {
    enable();
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    expect(await send(fetchEmail)).toEqual({ status: "sent" });
    const [url, init] = fetchEmail.mock.calls[0] ?? [];
    expect(url).toBe("https://api.postmarkapp.com/email");
    const body = z
      .object({
        From: z.string(),
        To: z.string(),
        Subject: z.string(),
        TextBody: z.string(),
        HtmlBody: z.string(),
        MessageStream: z.string(),
        Tag: z.string(),
        Headers: z.array(z.object({ Name: z.string(), Value: z.string() })),
      })
      .parse(JSON.parse(typeof init?.body === "string" ? init.body : ""));
    expect(body).toMatchObject({
      From: '"egghead.io" <support@egghead.io>',
      To: "owner@example.invalid",
      Subject: "A new month to learn with egghead.io",
      MessageStream: "outbound",
      Tag: "StripeMailer.stripe_customer_receipt",
      Headers: [{ Name: "X-egghead-classification", Value: "transactional" }],
    });
    expect(body.HtmlBody).toContain("charged $36.00 on March 08, 2026.");
    expect(body.TextBody).toContain("( https://egghead.io/profile )");
  });
  it("an erased owner gets nothing", async () => {
    enable();
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    const tombstoned = {
      execute: async () => [[{ liftedAt: null, reErasedAt: null }], []],
    };
    expect(await send(fetchEmail, tombstoned)).toEqual({ status: "erased" });
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it.each([
    [401, {}, { status: "provider-error" }],
    [422, { ErrorCode: 300 }, { status: "rejected" }],
  ])("Postmark %i is a known no-send outcome", async (status, payload, expected) => {
    enable();
    expect(await send(postmark(status, payload))).toEqual(expected);
  });
  it("an unproved acceptance throws, which the handler records as ambiguous", async () => {
    enable();
    await expect(send(postmark(200, { ErrorCode: 0 }))).rejects.toThrow(
      "Receipt provider acceptance unproved",
    );
  });
});
