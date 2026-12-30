import { mailPost } from "../../../../marketing/page-routes";

export async function POST(request: Request) {
  return mailPost(request, "unsubscribe");
}
