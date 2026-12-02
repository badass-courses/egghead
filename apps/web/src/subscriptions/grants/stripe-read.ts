export class StripeEventExpired extends Error {
  constructor() {
    super("Retained event unavailable; an exact reviewed subject is required");
  }
}
/** Exact authenticated GET shared by scheduled and operator recovery. */
export async function readGrantStripeResource(input: {
  key: string;
  resource: "events" | "subscriptions" | "invoices";
  id: string;
  request?: typeof fetch;
}): Promise<unknown> {
  const response = await (input.request ?? fetch)(
    `https://api.stripe.com/v1/${input.resource}/${encodeURIComponent(input.id)}`,
    {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      headers: { Authorization: `Bearer ${input.key}`, "Stripe-Version": "2024-06-20" },
      signal: AbortSignal.timeout(3000),
    },
  );
  if (input.resource === "events" && response.status === 404) throw new StripeEventExpired();
  if (!response.ok) throw new Error("Reconciliation Stripe read failed");
  return response.json();
}
