import { handleMembershipWebhook } from "../../../../subscriptions/membership-webhook";

export async function POST(request: Request) {
  const response = await handleMembershipWebhook(request);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
