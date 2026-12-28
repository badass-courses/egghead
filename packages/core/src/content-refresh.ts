// Server-only. After a save, the builder tells the web app which content changed,
// so its stored pages are made again. The request is signed like a payment
// request (membership-request.ts), but with a key of its own.
import { hkdfSync } from "node:crypto";
import { z } from "zod";

import { MEMBERSHIP_APEX } from "./membership-offer";
import { CONTENT_REFRESH_PATH, isMembershipKey, signMembershipRequest } from "./membership-request";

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

const refreshedId = z.string().regex(/^[\w~.-]{1,64}$/);
const refreshedSlug = z.string().regex(/^[\w~.-]{1,160}$/);

/**
 * What was saved: resource ids, and every address it has or had. No kind and no
 * tag: the web app decides what to clear.
 */
export const contentRefresh = z
  .strictObject({
    ids: z.array(refreshedId).max(MAX_REFRESHED),
    slugs: z.array(refreshedSlug).max(MAX_REFRESHED),
  })
  .refine(({ ids, slugs }) => ids.length + slugs.length > 0);

export type ContentRefresh = z.infer<typeof contentRefresh>;

/**
 * As many requests as it takes: a course can have more lessons than fit in one.
 * An id or address the web app would refuse is left out, so it can't stop the others.
 */
export function contentRefreshes(ids: Iterable<string>, slugs: Iterable<string>): ContentRefresh[] {
  const goodIds = [...new Set(ids)].filter((id) => refreshedId.safeParse(id).success);
  const goodSlugs = [...new Set(slugs)].filter((slug) => refreshedSlug.safeParse(slug).success);
  const count = Math.ceil(Math.max(goodIds.length, goodSlugs.length) / MAX_REFRESHED);
  return Array.from({ length: count }, (_, i) => ({
    ids: goodIds.slice(i * MAX_REFRESHED, (i + 1) * MAX_REFRESHED),
    slugs: goodSlugs.slice(i * MAX_REFRESHED, (i + 1) * MAX_REFRESHED),
  }));
}

/** The first try, and one more after each of these pauses. */
const PAUSES_MS = [1_000, 4_000];
const TRY_LASTS_MS = 10_000;

/**
 * Tells egghead.io about a save. True when it took the request. Sending the same
 * one twice does no harm, so an answer that never came is tried again. A refusal
 * (4xx) stays one, except when there were too many requests.
 */
export async function sendContentRefresh(
  saved: ContentRefresh,
  key: string,
  pauses: readonly number[] = PAUSES_MS,
): Promise<boolean> {
  const body = JSON.stringify(saved);
  const status = await fetch(MEMBERSHIP_APEX + CONTENT_REFRESH_PATH, {
    method: "POST",
    body,
    // Signed for each try: a signature is good for 30 seconds.
    headers: signMembershipRequest(CONTENT_REFRESH_PATH, body, key),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(TRY_LASTS_MS),
  }).then(
    (response) => response.status,
    () => null,
  );
  if (status === 204) return true;
  const [pause, ...rest] = pauses;
  if (pause === undefined || (status !== null && status !== 429 && status < 500)) return false;
  await new Promise((resolve) => setTimeout(resolve, pause));
  return sendContentRefresh(saved, key, rest);
}
