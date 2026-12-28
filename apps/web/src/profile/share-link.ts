// Server-only. A public learning profile opens only at /profile/share, through the link
// its owner shares. The link's token is a mark that only this server can make, a dot,
// and the profile's id.
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

import { isMembershipKey } from "@egghead/core/membership-request";

import { parsePublicProfileId } from "./contracts";

/** 128 bits, in hex. */
const MARK_BYTES = 16;
const TOKEN = /^([a-f0-9]{32})\.([^.]+)$/;

/**
 * Derived from the payment key like the content refresh key (core's content-refresh.ts),
 * with a text of its own, so there is no second secret to keep and neither key gives
 * away the other. A new payment key makes every shared link stop working.
 */
function mark(profileId: string): Buffer | null {
  const paymentKey = process.env["SUBSCRIPTION_BUILDER_HMAC_KEY"];
  if (!isMembershipKey(paymentKey)) return null;
  const key = hkdfSync("sha256", Buffer.from(paymentKey, "hex"), "", "profile-share-v1", 32);
  return createHmac("sha256", Buffer.from(key)).update(profileId).digest().subarray(0, MARK_BYTES);
}

/**
 * Only for the member's own signed-in page: whoever has this path can open the profile.
 * Null without a key. Then nothing is shared, and there is never a link without a mark.
 */
export function sharedProfilePath(profileId: string): string | null {
  const id = parsePublicProfileId(profileId);
  const made = id && mark(id);
  return made ? `/profile/share/${made.toString("hex")}.${id}` : null;
}

/**
 * The profile id a token opens, or null. Reads no database. The mark is about the id as
 * it is stored: MySQL also finds one in other capitals, but the mark is then another.
 */
export function openSharedProfile(token: string): string | null {
  const [, given, candidate] = TOKEN.exec(token) ?? [];
  if (!candidate || !given) return null;
  const id = parsePublicProfileId(candidate);
  const made = id && mark(id);
  return made && timingSafeEqual(made, Buffer.from(given, "hex")) ? id : null;
}
