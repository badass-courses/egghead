import { serve } from "inngest/next";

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
export const PUT = withoutBeta(handlers.PUT);
