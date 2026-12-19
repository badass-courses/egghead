import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import { isMembershipApex } from "../membership-host";
import { isMembershipCustomer } from "@egghead/core/membership-offer";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import {
  MEMBER_PATH,
  signMembershipRequest,
  openMembershipReply,
  isMembershipKey,
  type MembershipRequest,
} from "@egghead/core/membership-request";
import { FixedMessageError } from "./alerts";
import { productionWriterRequested, subscriptionWriterOptions } from "./production";

function unavailable(): never {
  throw new FixedMessageError("Membership payments are unavailable");
}

async function submit(input: MembershipRequest): Promise<unknown> {
  const key = process.env["SUBSCRIPTION_BUILDER_HMAC_KEY"];
  if (!productionWriterRequested() || !isMembershipKey(key)) unavailable();
  subscriptionWriterOptions();
  // Bind the expected destination to the signed operation. A staggered rollout
  // must fail closed rather than open a payment on the wrong domain.
  const redirect =
    input.action === "checkout" || input.action === "signup-checkout" || input.action === "portal";
  const body = JSON.stringify(redirect && isMembershipApex() ? { ...input, apex: true } : input);
  const headers = signMembershipRequest(MEMBER_PATH, body, key);
  try {
    const token = await getVercelOidcToken();
    if (!token) unavailable();
    const result = await fetch("https://builder.egghead.io/api/egghead/membership", {
      method: "POST",
      body,
      headers: { ...headers, "x-vercel-trusted-oidc-idp-token": token },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (result.ok && result.headers.get("content-type")?.startsWith("application/json"))
      return openMembershipReply(await result.json(), key, new Headers(headers));
  } catch {
    // Never report a URL, customer or response body to application logs.
  }
  console.warn("Membership payment request unavailable", {
    action: input.action,
    requestId: headers["x-membership-id"],
  });
  return unavailable();
}

type Client = StripePaymentAdapter["stripe"];
const customerReference = z.object({ id: z.string().regex(/^cus_[a-zA-Z0-9]+$/) });
const hostedSession = z.object({
  id: z.string().regex(/^cs_live_[a-zA-Z0-9]+$/),
  url: z
    .url()
    .refine((url) => URL.canParse(url) && new URL(url).origin === "https://checkout.stripe.com"),
  expires_at: z.number().int().positive(),
  livemode: z.literal(true),
});

/** The web app can read the new customer but cannot change an existing one. */
export function builderCustomers(stripe: Client, userId: string) {
  return {
    retrieve: (id: string) => stripe.customers.retrieve(id),
    create: async ({ email }: { email: string }) => {
      const result = customerReference.safeParse(
        await submit({ action: "customer", userId, email }),
      );
      if (!result.success) unavailable();
      const customer = await stripe.customers.retrieve(result.data.id);
      if (
        customer.deleted ||
        !customer.livemode ||
        customer.id !== result.data.id ||
        customer.email !== email ||
        !isMembershipCustomer(customer.metadata, userId)
      )
        unavailable();
      return customer;
    },
    update: async () => unavailable(),
  };
}

export async function builderCheckout(input: Extract<MembershipRequest, { action: "checkout" }>) {
  const session = hostedSession.safeParse(await submit(input));
  if (!session.success) unavailable();
  return session.data;
}

/** Native signup's live session, opened by the builder for a new guest customer. */
export async function builderSignupCheckout(
  input: Extract<MembershipRequest, { action: "signup-checkout" }>,
) {
  const session = hostedSession.safeParse(await submit(input));
  if (!session.success) unavailable();
  return session.data;
}

/** Close one native signup session through the builder (Sol r2 pay p1, p3, p4). */
export async function expireBuilderSignupCheckout(
  input: Extract<MembershipRequest, { action: "signup-expire" }>,
) {
  const result = z
    .object({ status: z.enum(["expired", "complete"]) })
    .safeParse(await submit(input));
  if (!result.success) unavailable();
  return result.data.status;
}

export async function expireBuilderCheckout(
  input: Extract<MembershipRequest, { action: "expire" }>,
) {
  const result = z
    .object({ status: z.enum(["expired", "complete"]) })
    .safeParse(await submit(input));
  if (!result.success) unavailable();
  return result.data.status;
}

export async function builderPortal(input: Extract<MembershipRequest, { action: "portal" }>) {
  const result = z
    .object({
      url: z
        .url()
        .refine((url) => URL.canParse(url) && new URL(url).origin === "https://billing.stripe.com"),
    })
    .safeParse(await submit(input));
  if (!result.success) unavailable();
  return result.data.url;
}
