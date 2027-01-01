import { createHmac } from "node:crypto";

export const linkTable = "egghead_MarketingDeliveryLink";
export const expiresAt = Date.UTC(2028, 6, 1);
export const contactId = /^co_(?:[0-9a-z]{13}|[0-9a-f]{20})$/;

export function contactHash(key: string, contact: string) {
  return createHmac("sha256", key)
    .update("old-mail-contact-v1:" + contact.toLowerCase())
    .digest("hex");
}
