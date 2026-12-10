import { isAuthEnabled } from "../../../../coursebuilder/auth-capability";
import { isLoginOnlyCanary } from "../../../../coursebuilder/login-only-canary";
import { admitLoginOnlyRequest } from "../../../../coursebuilder/login-only-response-floor";
import { GET as authGet, POST as authPost } from "../../../../server/auth";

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
  try {
    if (isAuthEnabled()) return await handler(request);
    if (request.method === "GET" && path === "/api/auth/session")
      return Response.json({ user: null }, { headers: { "Cache-Control": "no-store" } });
    return new Response(null, { status: 404 });
  } finally {
    await finish?.();
  }
}

export const GET: typeof authGet = (request) => dispatch(request, authGet);
export const POST: typeof authPost = (request) => dispatch(request, authPost);
