import { describe, expect, it } from "vitest";

import { faqMarkdown } from "../../src/static-pages/faq-content";
import { termsMarkdown } from "../../src/static-pages/terms-content";

// The content owner approved these words on December 27, 2026. A failure here means
// the page no longer says what was approved: ask before changing either side.
const FAQ: Record<string, string> = {
  "payment-methods":
    "We accept credit and debit cards. We don't accept PayPal. Teams of 30 or more can also ask us about paying by invoice.",
  "payment-plans":
    "We don't offer payment plans. You can start with a monthly or quarterly membership. If you'd like to move to annual later, email support@egghead.io and we'll help.",
  "find-invoice":
    'Open [your profile](https://egghead.io/profile) and click "Manage Membership". Your past invoices are on that page. If you don\'t see the button, or you need a company name, address or tax number on an invoice, email support@egghead.io from your egghead address.',
  "renewal-cost":
    "Your membership renews at the price you signed up for, unless you cancel. If you bought with a discount that covers only your first payment or a set time, it renews at the regular price after that. The pricing page shows this before you pay.",
  "cancel-membership": `Yes, at any time. You keep your membership until the end of the time you've paid for, and it won't renew.

1. Open [your profile](https://egghead.io/profile)
2. Click "Manage Membership" to open your billing page on Stripe
3. Cancel your plan there

If your last payment didn't go through, canceling ends your membership right away. If you don't see the button, email support@egghead.io and we'll cancel it for you.`,
  ppp: "Yes, in some countries. If yours has it, the offer shows under the regular price on the pricing page. Pick it there before you subscribe. We go by the location of the network you're on when you buy.",
  "ppp-limatations":
    "Regional pricing is for one person, not for teams, and it can't be combined with another discount. If you already have a membership, you can't switch it to the regional price.",
  discounts:
    "We run sales during the year, and the sale price shows on the pricing page. We also offer regional pricing in some countries. We don't have other discounts.",
  "free-courses":
    'Yes, some lessons are free for everyone. They\'re marked "Free" on the [search page](https://egghead.io/q).',
  "team-plans":
    "Yes. Choose Team Pro on the [pricing page](https://egghead.io/pricing), then enter how many seats you need.",
  "team-plan-features":
    "One person manages the plan and everyone gets their own account. You can swap members in and out as often as you like. To add or remove seats, email support@egghead.io.",
  "team-plan-reqs":
    "A team plan starts at 2 seats, including yours, and you can buy up to 100 on the pricing page. For more, email support@egghead.io. The price per seat goes down as the team grows, and you'll see your total before you pay.",
  "change-team-admin":
    "Yes. Email support@egghead.io from the current administrator's address and tell us who should take over. If they've left, write to us from your company address and we'll check it another way.",
  "add-remove-team-member":
    "Go to [your team page](https://egghead.io/team). You can remove people there, and invite new ones by email or with a link.",
  "log-in":
    "Enter your email on the [Sign In page](https://egghead.io/login) and we'll send you a link.",
  // GitHub sign-in is off at the move. Its "on" text and the extra sentence in
  // "log-in" wait until it is approved.
  "log-in-with-github": "Not right now. Use an email link from the Sign In page.",
  "delete-account":
    "Yes. Email support@egghead.io from your egghead address and ask us to delete your account. If you have a membership, we cancel it first, and your access ends with the account. It can take up to 10 days, and we'll write to you when it's done.",
  "change-email":
    "Yes. Email support@egghead.io from your current address and tell us the new one. If you can't get into the old address, tell us that and we'll check it's you another way.",
};

/** Each answer by the anchor of its question. */
const answers = new Map(
  faqMarkdown
    .split(/^###? /m)
    .map((part) => /\{#([a-z-]+)\}\n\n([^]*)$/.exec(part))
    .flatMap((match) => (match?.[1] && match[2] ? [[match[1], match[2].trim()] as const] : [])),
);

describe("the FAQ", () => {
  it.each(Object.entries(FAQ))("answers %s in the approved words", (anchor, words) => {
    expect(answers.get(anchor)).toBe(words);
  });

  it("changes no other answer, and drops none", () => {
    const others = Array.from(answers.keys()).filter((anchor) => !(anchor in FAQ));
    expect(others).toEqual(["pay-invoice", "refund-recent-charge", "auto-renew", "gifts"]);
    expect(answers.get("refund-recent-charge")).toContain(
      "Our refund policy lasts 30 days. If 30 days have gone by since your purchase or last renewal, unfortunately, we can’t offer you a refund.",
    );
  });

  it("promises nothing about where members watch, and calls it regional pricing", () => {
    expect(faqMarkdown).not.toMatch(/browsing from|parity/i);
  });
});

describe("the terms", () => {
  it("follow the FAQ's refund rule, for sale items too", () => {
    expect(termsMarkdown).toContain(
      "Our refund policy lasts 30 days. If 30 days have gone by since your purchase or last renewal, unfortunately we can’t offer you a refund or exchange.",
    );
    expect(termsMarkdown).toContain(
      "The same rule applies to sale items: 30 days from the purchase or the last renewal.",
    );
    expect(termsMarkdown).not.toMatch(/sale items cannot|regular priced|after delivery/);
    expect(termsMarkdown.match(/30 days/g)).toHaveLength(3);
  });

  it("let a member ask us to update their account", () => {
    expect(termsMarkdown).toContain(
      "You agree to promptly update your account and other information, including your email address and credit card numbers and expiration dates, or ask us at support@egghead.io, so that we can complete your transactions and contact you as needed.",
    );
  });

  it("use one name for the refund policy", () => {
    expect(termsMarkdown).toContain(
      "subject to return or exchange only according to our Refund Policy.",
    );
    expect(termsMarkdown).toContain("For more detail, please review our Refund Policy.");
    expect(termsMarkdown).not.toMatch(/Returns? Policy/);
  });
});
