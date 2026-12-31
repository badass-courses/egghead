import { getEggheadDatabase } from "../../../../db/adapter";
import { addressPage } from "../../../../old-mail/handler";
import { oldMailStops } from "../../../../old-mail/stops";

const service = oldMailStops(getEggheadDatabase);
export function POST(request: Request) {
  return addressPage(request, service);
}
