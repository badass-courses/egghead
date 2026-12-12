import { isAuthEnabled } from "../../../../coursebuilder/auth-capability";
import { isLoginOnlyCanary } from "../../../../coursebuilder/login-only-canary";
import { admitLoginOnlyRequest } from "../../../../coursebuilder/login-only-response-floor";
import {
  cancelLoginOnlyRequest,
  captureLoginOnlyCancellation,
  withLoginOnlyDeferredWork,
} from "../../../../coursebuilder/login-only-deferred-work";
import {
  readLoginOnlyRequest,
  untilLoginOnlyAbort,
  LoginOnlyRequestInterrupted,
} from "../../../../coursebuilder/login-only-request-body";
import { GET as authGet, POST as authPost } from "../../../../server/auth";

// Statically analyzable deployment contract; queue tests pin the shared budget.
export const maxDuration = 300;

async function dispatch(request: Parameters<typeof authGet>[0], handler: typeof authGet) {
  const canary = isLoginOnlyCanary();
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  // These GETs only return configuration/CSRF state; route tests assert no SQL.
  const identityFree =
    request.method === "GET" && ["/api/auth/csrf", "/api/auth/providers"].includes(path);
  const finish = canary && !identityFree ? admitLoginOnlyRequest() : undefined;
  if (canary && !identityFree && !finish)
    return Response.json(
      { error: "Sign-in unavailable" },
      {
        status: 429,
        headers: { "Cache-Control": "no-store", "Retry-After": "1" },
      },
    );
  const run = async () => {
    const onAbort = canary && finish ? captureLoginOnlyCancellation() : undefined;
    if (onAbort) request.signal.addEventListener("abort", onAbort);
    try {
      if (isAuthEnabled()) {
        if (!canary || !finish) return await handler(request);
        const buffered = await readLoginOnlyRequest(request);
        return await untilLoginOnlyAbort(handler(buffered), request.signal);
      }
      if (request.method === "GET" && path === "/api/auth/session")
        return Response.json({ user: null }, { headers: { "Cache-Control": "no-store" } });
      return new Response(null, { status: 404 });
    } catch (error) {
      if (!canary || !finish) throw error;
      cancelLoginOnlyRequest();
      return Response.json(
        { error: "Sign-in unavailable" },
        {
          status: error instanceof LoginOnlyRequestInterrupted ? error.status : 400,
          headers: { "Cache-Control": "no-store" },
        },
      );
    } finally {
      await finish?.();
      if (onAbort) request.signal.removeEventListener("abort", onAbort);
    }
  };
  return canary && finish ? withLoginOnlyDeferredWork(run) : run();
}

export const GET: typeof authGet = (request) => dispatch(request, authGet);
export const POST: typeof authPost = (request) => dispatch(request, authPost);
