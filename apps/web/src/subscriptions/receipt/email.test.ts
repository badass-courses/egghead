import { describe, expect, it } from "vitest";
import rails from "./fixtures/rails-rendered.json";
import {
  RAILS_INVOICES_URL,
  RECEIPT_INVOICES_URL,
  premailerFinishText,
  railsCurrency,
  railsReceiptDate,
  receiptEmail,
} from "./email";

const facts = (fixture: (typeof rails.rendered)[number]) => ({
  amountPaid: fixture.cents,
  paidAt: fixture.paid_at,
  // Rails: the account's only transaction is a first receipt.
  first: fixture.count === 1,
  interval: fixture.interval,
});

describe("StripeMailer.stripe_customer_receipt as Rails sent it", () => {
  it("renders with the production Premailer initializer and Central time", () => {
    expect(rails.premailer_config).toEqual({
      preserve_styles: true,
      remove_ids: true,
      generate_text_part: true,
    });
    expect(rails.time_zone).toBe("America/Chicago");
    expect(rails.sources["app/views/stripe_mailer/stripe_customer_receipt.html.erb"]).toHaveLength(
      64,
    );
  });
  it.each(rails.rendered)(
    "matches the complete Rails HTML, text, subject and sender: $cents cents, count $count, $interval",
    (fixture) => {
      const email = receiptEmail("owner@example.invalid", facts(fixture), RAILS_INVOICES_URL);
      expect(email.html).toBe(fixture.html);
      expect(email.text).toBe(fixture.text);
      expect(email.subject).toBe(fixture.subject);
      expect(email.from).toBe(fixture.from);
      expect(fixture.tag).toBe("StripeMailer.stripe_customer_receipt");
      expect(fixture.classification).toBe("transactional");
      expect(fixture.parts).toEqual(["text/plain", "text/html"]);
    },
  );
  it("first and renewal subjects follow Rails", () => {
    const [first, renewal] = rails.rendered;
    expect(first?.subject).toBe("Get started leveling up with egghead.io");
    expect(renewal?.subject).toBe("A new month to learn with egghead.io");
  });
});

describe("receipt formatting", () => {
  it.each([
    [0, "$0.00"],
    [5, "$0.05"],
    [100, "$1.00"],
    [123_456, "$1,234.56"],
    [100_000_000, "$1,000,000.00"],
  ])("number_to_currency(%i cents) is %s", (cents, expected) => {
    expect(railsCurrency(cents)).toBe(expected);
  });
  it.each([
    // 2026-01-01T05:59:59Z is still New Year's Eve in Chicago.
    [1_767_247_199, "December 31, 2025"],
    [1_767_247_200, "January 01, 2026"],
    [1_772_956_740, "March 08, 2026"],
    [1_788_274_800, "September 01, 2026"],
  ])("strftime %%B %%d, %%Y in Central time for %i", (epoch, expected) => {
    expect(railsReceiptDate(epoch)).toBe(expected);
  });
  it("wraps text at 65 columns the way Premailer does", () => {
    const line = `${"word ".repeat(20)}end`;
    const wrapped = premailerFinishText(line);
    expect(wrapped.split("\n").every((row) => row.length <= 65)).toBe(true);
    expect(wrapped.replace(/\n/g, " ")).toBe(line);
  });
});

describe("the invoice link (owner ruling, option 3)", () => {
  it("points at /profile until /invoices is built, and changes nothing else", () => {
    const fixture = rails.rendered[0];
    if (!fixture) throw new Error("Missing Rails fixture");
    const email = receiptEmail("owner@example.invalid", facts(fixture));
    expect(RECEIPT_INVOICES_URL).toBe("https://egghead.io/profile");
    expect(email.html).toBe(fixture.html.replace(RAILS_INVOICES_URL, RECEIPT_INVOICES_URL));
    expect(email.html).not.toContain(RAILS_INVOICES_URL);
    expect(email.text).toContain("Click here. ( https://egghead.io/profile ) (log in required!)");
    expect(email.html).toContain('href="https://egghead.io/user"');
  });
});
