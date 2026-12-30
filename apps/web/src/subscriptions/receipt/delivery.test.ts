import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { isUsableSuppressionKey } from "../renewal/delivery";
import type { RenewalSql } from "../renewal/journal";
import type { RenewalRecipient } from "../renewal/recipient";
import { prepareStripeReceipt, receiptSendingEnabled } from "./delivery";

const recipient = {
  userId: "owner",
  legacyUserId: null,
  email: "owner@example.invalid",
  firstName: null,
};
const facts = { amountPaid: 3_600, paidAt: 1_772_956_740, first: false, interval: "month" };
const SUPPRESSION_KEY = "synthetic-suppression-key-0123456789";
const noTombstones: RenewalSql = { execute: async () => [[], []] };

function enable() {
  vi.stubEnv("EGGHEAD_RECEIPT_SEND_ENABLED", "true");
  vi.stubEnv("SEND_EMAILS", "true");
}
afterEach(() => {
  vi.unstubAllEnvs();
});
function postmark(status: number, body: unknown) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));
}
const prepare = (
  fetchEmail: typeof fetch,
  db: RenewalSql = noTombstones,
  to: RenewalRecipient = recipient,
  subscriptionCreated = 1_700_000_000,
) =>
  prepareStripeReceipt({
    recipient: to,
    facts,
    subscriptionCreated,
    db,
    apiKey: "synthetic-postmark-token",
    suppressionKey: SUPPRESSION_KEY,
    enabled: true,
    now: () => 1_800_000_000_000,
    fetchEmail,
  });
async function send(fetchEmail: typeof fetch, db: RenewalSql = noTombstones) {
  const prepared = await prepare(fetchEmail, db);
  return prepared.status === "ready" ? { status: await prepared.deliver() } : prepared;
}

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
    expect(body.TextBody).toContain("( https://egghead.io/invoices )");
  });
  it("an erased owner gets nothing", async () => {
    enable();
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    const tombstoned = {
      execute: async () => [
        [{ liftedAt: null, railsReturnedAt: null, railsReturnedUserId: null, reErasedAt: null }],
        [],
      ],
    };
    expect(await send(fetchEmail, tombstoned)).toEqual({ status: "erased" });
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it("an address that can't be hashed throws before any claim, and isn't called erased", async () => {
    enable();
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    await expect(prepare(fetchEmail, noTombstones, { ...recipient, email: " \t" })).rejects.toThrow(
      "Receipt suppression lookup unavailable",
    );
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it("a plan that starts after our clock throws before any claim, and isn't called erased", async () => {
    enable();
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    const at = (created: number) => prepare(fetchEmail, noTombstones, recipient, created);
    await expect(at(1_800_000_001)).rejects.toThrow("Receipt suppression lookup unavailable");
    expect(await at(1_800_000_000)).toMatchObject({ status: "ready" });
  });
  describe("a lifted owner whose plan is older than the lift", () => {
    const lifted = {
      liftedAt: new Date(1_790_000_000_000),
      railsReturnedAt: new Date(1_780_000_000_000),
      railsReturnedUserId: "20",
      reErasedAt: null,
    };
    const ready = async (legacyUserId: string | null, execute: RenewalSql["execute"]) => {
      enable();
      const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
      const prepared = await prepare(fetchEmail, { execute }, { ...recipient, legacyUserId });
      return { prepared, fetchEmail };
    };
    it("gets a receipt for the plan of the account the lift names", async () => {
      const { prepared, fetchEmail } = await ready("20", async () => [[lifted], []]);
      if (prepared.status !== "ready") throw new Error("expected a prepared receipt");
      expect(await prepared.deliver()).toBe("sent");
      expect(fetchEmail).toHaveBeenCalledTimes(1);
    });
    it.each([
      ["another account", "21"],
      ["nobody with a Rails id", null],
    ])("gets nothing for a plan owned by %s", async (_case, legacyUserId) => {
      const { prepared, fetchEmail } = await ready(legacyUserId, async () => [[lifted], []]);
      expect(prepared).toEqual({ status: "erased" });
      expect(fetchEmail).not.toHaveBeenCalled();
    });
    it.each([
      ["the lift", { liftedAt: new Date(1_800_000_001_000) }],
      ["the return", { railsReturnedAt: new Date(1_800_000_001_000) }],
    ])("throws before any claim while %s is ahead of our clock", async (_case, change) => {
      const execute = async () => [[{ ...lifted, ...change }], []];
      await expect(ready("20", execute)).rejects.toThrow("Receipt suppression lookup unavailable");
    });
    it("a new deletion stays erased, wherever the clocks stand", async () => {
      const at = new Date(1_800_000_001_000);
      const { prepared, fetchEmail } = await ready("20", async () => [
        [{ ...lifted, liftedAt: at, reErasedAt: at }],
        [],
      ]);
      expect(prepared).toEqual({ status: "erased" });
      expect(fetchEmail).not.toHaveBeenCalled();
    });
    it.each([
      ["an unreadable return time", { railsReturnedAt: "soon" }],
      ["an unreadable account", { railsReturnedUserId: 20 }],
      ["an unreadable lift time", { liftedAt: new Date(Number.NaN) }],
      ["a missing column", { railsReturnedAt: undefined }],
    ])("a row with %s throws before any claim, so the job retries", async (_case, change) => {
      enable();
      const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
      const db = { execute: async () => [[{ ...lifted, ...change }], []] };
      await expect(prepare(fetchEmail, db, { ...recipient, legacyUserId: "20" })).rejects.toThrow(
        "Receipt suppression lookup unavailable",
      );
      expect(fetchEmail).not.toHaveBeenCalled();
    });
  });
  it.each([
    [401, {}, { status: "refused" }],
    [403, {}, { status: "refused" }],
    [429, { ErrorCode: 429 }, { status: "refused" }],
    [422, { ErrorCode: 300 }, { status: "rejected" }],
  ])("Postmark %i is a known no-send outcome", async (status, payload, expected) => {
    enable();
    expect(await send(postmark(status, payload))).toEqual(expected);
  });
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["short", "too-short-for-a-real-key"],
    ["padded", ` ${SUPPRESSION_KEY}\n`],
  ])(
    "a %s suppression key throws before any lookup, so it never records erased",
    async (_case, key) => {
      enable();
      expect(isUsableSuppressionKey(key)).toBe(false);
      const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
      const execute = vi.fn(async () => [[], []]);
      await expect(
        prepareStripeReceipt({
          recipient,
          facts,
          subscriptionCreated: 1_700_000_000,
          db: { execute },
          apiKey: "synthetic-postmark-token",
          suppressionKey: key,
          enabled: true,
          now: () => 1_800_000_000_000,
          fetchEmail,
        }),
      ).rejects.toThrow("Receipt suppression key missing or invalid");
      expect(execute).not.toHaveBeenCalled();
      expect(fetchEmail).not.toHaveBeenCalled();
    },
  );
  it("the injected key is the one used, never the process environment", async () => {
    enable();
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "process-env-key-that-must-not-be-used-000");
    const execute = vi.fn(async () => [[], []]);
    const prepared = await prepare(postmark(200, { ErrorCode: 0, MessageID: "m" }), { execute });
    expect(prepared.status).toBe("ready");
    const other = vi.fn(async () => [[], []]);
    await prepareStripeReceipt({
      recipient,
      facts,
      subscriptionCreated: 1_700_000_000,
      db: { execute: other },
      apiKey: "synthetic-postmark-token",
      suppressionKey: "process-env-key-that-must-not-be-used-000",
      enabled: true,
      now: () => 1_800_000_000_000,
    });
    // Different keys give different digests: the lookup follows the injected key.
    expect(execute.mock.calls[0]).not.toEqual(other.mock.calls[0]);
  });
  it("prepare looks up suppression and renders but never calls the provider", async () => {
    enable();
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    const prepared = await prepare(fetchEmail);
    expect(prepared.status).toBe("ready");
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it("a suppression lookup error or a missing key throws from prepare, before any claim", async () => {
    enable();
    const fetchEmail = postmark(200, { ErrorCode: 0, MessageID: "m" });
    const broken: RenewalSql = {
      execute: async () => {
        throw new Error("lookup unavailable");
      },
    };
    await expect(prepare(fetchEmail, broken)).rejects.toThrow(
      "Receipt suppression lookup unavailable",
    );
    await expect(
      prepareStripeReceipt({
        recipient,
        facts,
        subscriptionCreated: 1_700_000_000,
        db: noTombstones,
        apiKey: undefined,
        suppressionKey: SUPPRESSION_KEY,
        enabled: true,
        now: () => 1_800_000_000_000,
        fetchEmail,
      }),
    ).rejects.toThrow("Receipt Postmark key missing");
    await expect(prepare(fetchEmail, noTombstones).then(() => undefined)).resolves.toBe(undefined);
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it.each([
    ["a 500", postmark(500, { ErrorCode: 0, MessageID: "m" })],
    [
      "a network failure",
      vi.fn<typeof fetch>(async () => {
        throw new TypeError("fetch failed");
      }),
    ],
  ])(
    "%s after the request throws from deliver, which the handler records as ambiguous",
    async (_case, fetchEmail) => {
      enable();
      const prepared = await prepare(fetchEmail);
      if (prepared.status !== "ready") throw new Error("expected a prepared receipt");
      await expect(prepared.deliver()).rejects.toThrow();
    },
  );
  it("an unproved acceptance throws, which the handler records as ambiguous", async () => {
    enable();
    await expect(send(postmark(200, { ErrorCode: 0 }))).rejects.toThrow(
      "Receipt provider acceptance unproved",
    );
  });
});
