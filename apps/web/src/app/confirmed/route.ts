import { confirmationPage } from "../../marketing/page-routes";

export async function GET(request: Request) {
  return confirmationPage(request);
}
