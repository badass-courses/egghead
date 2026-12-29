import { expect, it } from "vitest";
import { stripeCustomerSubscriptionUpdated } from "../../inngest/stripe-subscription";
import { subscriptionPaymentReceipt } from "../../inngest/subscription-receipt";
import { membershipTopic } from "../membership-events";
import { BILLING_SIGNAL_EVENT, OLD_PLAN_RECEIPT_EVENT } from "../webhook-contract";
import { oldPlanReceiptSender } from "./old-plans";

const created = Date.UTC(2027, 0, 5, 16) / 1000;
const sender = (from: string | undefined, until?: string) =>
  oldPlanReceiptSender(created, {
    EGGHEAD_RECEIPT_OLD_PLANS_FROM: from,
    EGGHEAD_RECEIPT_OLD_PLANS_UNTIL: until,
  });

// Rails' spec has the same table (spec/services/egghead_mail_handover_spec.rb), so every
// receipt has one sender. Change both or neither.
it.each([
  [undefined, undefined, "rails"],
  ["", "", "rails"],
  ["2027-01-05T16:00:01Z", undefined, "rails"],
  ["2027-01-05T16:00:00Z", undefined, "web"],
  ["2027-01-05T16:00:00Z", "", "web"],
  ["2027-01-05T15:59:59Z", undefined, "web"],
  ["2027-01-05T00:00:00Z", "2027-01-05T16:00:01Z", "web"],
  ["2027-01-05T00:00:00Z", "2027-01-05T16:00:00Z", "rails"],
  ["2027-01-05T00:00:00Z", "2027-01-05T15:59:59Z", "rails"],
  [undefined, "2027-01-06T00:00:00Z", "unreadable"],
  ["", "2027-01-06T00:00:00Z", "unreadable"],
  ["  ", undefined, "unreadable"],
  ["  ", "  ", "unreadable"],
  ["2027-01-05T00:00:00Z", "  ", "unreadable"],
  [" 2027-01-05T00:00:00Z", undefined, "unreadable"],
  ["2027-01-05T00:00:00Z ", undefined, "unreadable"],
  ["2027-01-05T00:00:00Z", " 2027-01-06T00:00:00Z", "unreadable"],
  ["2027-01-01T00:00:00Z\n", undefined, "unreadable"],
  ["2027-01-05T00:00:00Z", "2027-01-05T00:00:00Z", "unreadable"],
  ["2027-01-05T00:00:00Z", "2027-01-04T00:00:00Z", "unreadable"],
  ["2027-01-01T00:00:00Z", "2027-02-30T00:00:00Z", "unreadable"],
  ["2026-02-30T00:00:00Z", undefined, "unreadable"],
  ["2027-01-01T24:00:00Z", undefined, "unreadable"],
  ["2027-01-01T00:00:60Z", undefined, "unreadable"],
  ["2027-01-01T25:00:00Z", undefined, "unreadable"],
  ["2027-01-01T00:00:00-08:00", undefined, "unreadable"],
  ["2027-01-01T00:00:00.000Z", undefined, "unreadable"],
  ["2027-01-01", undefined, "unreadable"],
  ["1798761600", undefined, "unreadable"],
])("from %j until %j: %s sends", (from, until, expected) => {
  expect(sender(from, until)).toBe(expected);
});

const hears = (job: { opts: object }) =>
  [BILLING_SIGNAL_EVENT, OLD_PLAN_RECEIPT_EVENT].map((name) =>
    JSON.stringify(job.opts).includes(`"${membershipTopic(name)}"`),
  );
it("only the receipt job hears about it, so the plan itself stays with Rails", () => {
  expect(hears(subscriptionPaymentReceipt)).toEqual([true, true]);
  expect(hears(stripeCustomerSubscriptionUpdated)).toEqual([true, false]);
});
