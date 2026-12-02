import { normalizeSuppressionEmail } from "./erasure-suppression";

/** Reserved synthetic identity; never a real buyer, login or access target. */
export const ERASURE_SENTINEL_USER_ID = "erased";
export const ERASURE_SENTINEL_EMAIL = "erased@users.invalid";
export const ERASURE_PAID_ORDER_PARKED = "erasure_parked_paid_order";
export type ErasureSentinelIdentity =
  | string
  | { id?: string | null; email?: string | null }
  | null
  | undefined;

export function isErasureSentinelUser(identity: ErasureSentinelIdentity): boolean {
  if (identity == null) return false;
  if (typeof identity === "string")
    return (
      identity === ERASURE_SENTINEL_USER_ID ||
      normalizeSuppressionEmail(identity) === ERASURE_SENTINEL_EMAIL
    );
  return (
    identity.id === ERASURE_SENTINEL_USER_ID ||
    (identity.email != null && normalizeSuppressionEmail(identity.email) === ERASURE_SENTINEL_EMAIL)
  );
}

/** Fixed error text. Never attach a raw customer, address, payload or user id. */
export class ErasureSentinelRefusal extends Error {
  readonly code = ERASURE_PAID_ORDER_PARKED;
  readonly reason = "erasure_sentinel_user";
  readonly retryable = false;
  constructor() {
    super(ERASURE_PAID_ORDER_PARKED);
    this.name = "ErasureSentinelRefusal";
  }
}

export type ErasureSentinelSupportFault = {
  event: "support_fault";
  name: typeof ERASURE_PAID_ORDER_PARKED;
  code: typeof ERASURE_PAID_ORDER_PARKED;
  reason: "erasure_sentinel_user";
  customerRef: string | null;
  retryable: false;
};

/** Separate HMAC domain from erased email membership; no unkeyed fallback.
 * Null means checkout was refused before a Stripe customer existed.
 * Web Crypto keeps the core contract safe for Node and Edge imports.
 */
export async function erasureSentinelSupportFault(input: {
  customerId: string | null;
  key: string | undefined;
}): Promise<ErasureSentinelSupportFault> {
  let customerRef: string | null = null;
  if (input.customerId !== null) {
    if (!input.key) throw new Error("erasure_paid_order_configuration_missing");
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(input.key),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signed = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`egghead:erasure-sentinel:customer:v1:${input.customerId}`),
    );
    customerRef = Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 24);
  }
  return {
    event: "support_fault",
    name: ERASURE_PAID_ORDER_PARKED,
    code: ERASURE_PAID_ORDER_PARKED,
    reason: "erasure_sentinel_user",
    customerRef,
    retryable: false,
  };
}
