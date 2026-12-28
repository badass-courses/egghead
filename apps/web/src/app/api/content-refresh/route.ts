import { contentRefresh, contentRefreshKey } from "@egghead/core/content-refresh";
import { CONTENT_REFRESH_PATH, verifyMembershipRequest } from "@egghead/core/membership-request";
import { after } from "next/server";

import { refreshContent } from "../../../content/content-refresh";

/**
 * A page that was being made while the content was saved is stored after the first
 * clearing, with the old content, and then counts as new for an hour. So everything
 * is cleared twice more. Ten seconds covers a normal page. A minute covers one held
 * up by the database: when Next makes a stored page, it gives up on a cached read
 * after 54 seconds.
 */
const AGAIN_AFTER_MS = 10_000;
const LAST_AFTER_MS = 60_000;
/** The work after the answer counts too. */
export const maxDuration = 90;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const answer = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

/**
 * The builder calls this after a save. It reads no database and says nothing about
 * the content. Size, time and signature are checked before the body is parsed.
 * A repeated request only clears the same pages again.
 */
export async function POST(request: Request) {
  const key = contentRefreshKey(process.env["SUBSCRIPTION_BUILDER_HMAC_KEY"]);
  if (!key) return answer(404);
  const signed = await verifyMembershipRequest(request, CONTENT_REFRESH_PATH, key).catch(
    () => null,
  );
  if (!signed) return answer(401);
  const saved = contentRefresh.safeParse(signed.input);
  if (!saved.success) return answer(400);

  refreshContent(saved.data);
  after(async () => {
    await pause(AGAIN_AFTER_MS);
    refreshContent(saved.data);
    await pause(LAST_AFTER_MS - AGAIN_AFTER_MS);
    refreshContent(saved.data);
  });
  console.info(
    JSON.stringify({
      event: "content.refresh",
      ids: saved.data.ids.length,
      slugs: saved.data.slugs.length,
    }),
  );
  return answer(204);
}
