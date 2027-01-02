import { isLiveDeployment, jobAddress } from "@egghead/core/job-registration";
import { serve } from "inngest/next";
import { NextRequest } from "next/server";

import { inngestConfig } from "../../../inngest/config";
import { isReadOnlyBeta } from "../../../runtime";

// Each Inngest step is one request here. The daily team session check is
// sized to end within about 50 seconds; this states the ceiling instead of
// leaving it to the project default.
export const maxDuration = 300;

const handlers = serve(inngestConfig);

function withoutBeta<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  return async (...args: Args) =>
    isReadOnlyBeta() ? new Response(null, { status: 404 }) : handler(...args);
}

export const GET = withoutBeta(handlers.GET);
export const POST = withoutBeta(handlers.POST);
// The SDK registers the jobs at the address of the request it gets. On live that is
// a new one for our one address, with nothing from the incoming request. Elsewhere
// it gets the incoming one untouched: Next hands over a Proxy, which can't be copied
// into a new request.
export const PUT = withoutBeta((request: NextRequest, context: unknown) =>
  handlers.PUT(
    isLiveDeployment() ? new NextRequest(jobAddress("web"), { method: "PUT" }) : request,
    context,
  ),
);
