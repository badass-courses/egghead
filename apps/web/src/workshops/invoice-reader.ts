import "server-only";
import Stripe from "stripe";

/**
 * The two reads behind a workshop's invoice, and nothing else. The key can read more,
 * so the client stays in here. test/content/workshop-invoice.test.tsx fails on a third call.
 */
export function createWorkshopInvoiceReader(key: string) {
  const stripe = new Stripe(key, {
    apiVersion: "2024-06-20",
    timeout: 5000,
    maxNetworkRetries: 1,
  });
  return {
    charge: (id: string) => stripe.charges.retrieve(id),
    newestOrder: async (payment: string) => {
      const { data } = await stripe.checkout.sessions.list({
        payment_intent: payment,
        limit: 1,
        expand: ["data.line_items"],
      });
      return data[0];
    },
  };
}
