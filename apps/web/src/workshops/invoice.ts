import "server-only";
import type Stripe from "stripe";

import { getEnv } from "../env";
import { NOT_CONFIGURED, reportUnreadable } from "../subscriptions/alerts";
import { isChargeId } from "./invoice-address";
import { createWorkshopInvoiceReader } from "./invoice-reader";

/** What the invoice shows. Nothing else leaves this file. */
export type WorkshopInvoice = {
  id: string;
  productName: string;
  created: number;
  amount: number;
  currency: string;
  status: "Paid" | "Refunded" | "Pending";
  customerName: string | null;
  customerEmail: string | null;
  receiptUrl: string | null;
};

type Reader = ReturnType<typeof createWorkshopInvoiceReader>;

async function findCharge(reader: Reader, id: string) {
  try {
    return await reader.charge(id);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "resource_missing") return null;
    throw error;
  }
}

/**
 * Workshops were sold through payment links, and no other one-time order ever was.
 * Something else sold once that way needs a check of its own here.
 */
const isWorkshopOrder = (order: Stripe.Checkout.Session | undefined) =>
  order?.mode === "payment" && Boolean(order.payment_link);

function statusOf(charge: Stripe.Charge) {
  if (charge.status !== "succeeded") return "Pending";
  return charge.refunded ? "Refunded" : "Paid";
}

async function findInvoice(reader: Reader, id: string): Promise<WorkshopInvoice | null> {
  const charge = await findCharge(reader, id);
  const payment = charge?.payment_intent;
  if (!payment) return null;
  const order = await reader.newestOrder(typeof payment === "string" ? payment : payment.id);
  if (!isWorkshopOrder(order)) return null;
  return {
    id: charge.id,
    productName:
      order?.line_items?.data[0]?.description || charge.description || "egghead Workshop",
    created: charge.created,
    amount: charge.amount,
    currency: charge.currency,
    status: statusOf(charge),
    customerName: charge.billing_details.name,
    customerEmail: charge.billing_details.email,
    receiptUrl: charge.receipt_url,
  };
}

/** Null is "there's no such invoice", whatever the reason. "unread" is "Stripe didn't answer". */
export async function loadWorkshopInvoice(id: string): Promise<WorkshopInvoice | "unread" | null> {
  if (!isChargeId(id)) return null;
  // Live has the first key only. The second is a developer's own, in test mode.
  const key = process.env["SUBSCRIPTION_STRIPE_READ_KEY"] || getEnv("STRIPE_SECRET_TOKEN");
  if (!key) {
    reportUnreadable("workshop-invoice-unreadable", NOT_CONFIGURED);
    return "unread";
  }
  try {
    return await findInvoice(createWorkshopInvoiceReader(key), id);
  } catch (error) {
    // Only the kind of error. Its message can have the ID in it.
    reportUnreadable("workshop-invoice-unreadable", error);
    return "unread";
  }
}
