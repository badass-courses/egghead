import { getMarketingListDatabase } from "../../../../marketing/list-database";
import { addressPage } from "../../../../old-mail/handler";
import { oldMailStops } from "../../../../old-mail/stops";

const service = oldMailStops(getMarketingListDatabase);
export function POST(request: Request) {
  return addressPage(request, service);
}
