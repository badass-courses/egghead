import { unsubscribePage } from "../../marketing/page-routes";

export function GET(request: Request) {
  return unsubscribePage(request);
}
