import { handleGrantRequest } from "../../../../subscriptions/grants/handler";
import { grantEventDependencies } from "../../../../subscriptions/grants/configuration";

// Cache Components forbids a runtime segment export; use Next's Node.js default.
// Deployment protection may exempt only this exact signed POST, never /api/*.
export async function POST(request: Request) {
  return handleGrantRequest(request, process.env["STRIPE_GRANT_WEBHOOK_SECRET"], () =>
    grantEventDependencies(process.env),
  );
}

export function GET() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
