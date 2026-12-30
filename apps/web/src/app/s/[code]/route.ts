import { oldAddressTarget } from "../../../content/old-address";
import { isStandIn } from "../../../routing/old-address";
import { EGGHEAD_ORIGIN } from "../../../routing/rails-host";

// A short link from the old site. One that nobody noted leads home. The answer names
// this site in full, because app.egghead.io serves it too, and drops the query.
export async function GET(_request: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const target = (await oldAddressTarget(`/s/${code}`)) ?? "/";
  return new Response(null, {
    status: isStandIn(target) ? 307 : 301,
    headers: {
      location: EGGHEAD_ORIGIN + target,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex",
    },
  });
}
