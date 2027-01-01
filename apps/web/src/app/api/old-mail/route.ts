import { getMarketingListDatabase } from "../../../marketing/list-database";
import targets from "../../../old-mail/targets.json";
import { forwardStop } from "../../../coursebuilder/customer-io";
import { oldMail } from "../../../old-mail/handler";
import { oldMailStops } from "../../../old-mail/stops";

const service = {
  ...oldMailStops(getMarketingListDatabase),

  // Only reviewed, exact, public hrefs from the export can go here.
  targets: new Set(targets),
  forward: forwardStop,
};

export function GET(request: Request) {
  return oldMail(request, service);
}

export const HEAD = GET;
export const POST = GET;
