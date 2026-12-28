// Server-only. After a save, the builder tells the web app which content changed,
// so its stored pages are made again. The request is signed like a payment
// request (membership-request.ts), but with a key of its own.
import { hkdfSync } from "node:crypto";
import { z } from "zod";

import { isMembershipKey } from "./membership-request";

/**
 * Derived from the payment key, so there is no second secret to keep. A signature
 * made with one is never valid for the other, and this key doesn't give away the
 * payment key.
 */
export function contentRefreshKey(paymentKey: string | undefined): string | undefined {
  if (!isMembershipKey(paymentKey)) return undefined;
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(paymentKey, "hex"), "", "content-refresh-v1", 32),
  ).toString("hex");
}

/** With both lists full, a request still fits the size a signed request may have. */
export const MAX_REFRESHED = 16;

/**
 * What was saved: resource ids, and every address it has or had. No kind and no
 * tag: the web app decides what to clear.
 */
export const contentRefresh = z
  .strictObject({
    ids: z.array(z.string().regex(/^[\w~.-]{1,64}$/)).max(MAX_REFRESHED),
    slugs: z.array(z.string().regex(/^[\w~.-]{1,160}$/)).max(MAX_REFRESHED),
  })
  .refine(({ ids, slugs }) => ids.length + slugs.length > 0);

export type ContentRefresh = z.infer<typeof contentRefresh>;
