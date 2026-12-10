import { isAuthEnabled } from "../../../../coursebuilder/auth-capability";
import { isLoginOnlyCanary } from "../../../../coursebuilder/login-only-canary";
import { startLoginOnlyResponseFloor } from "../../../../coursebuilder/login-only-response-floor";
import { GET as authGet, POST as authPost } from "../../../../server/auth";

export const GET: typeof authGet = async (request) => {
  if (isAuthEnabled()) return authGet(request);
  if (new URL(request.url).pathname.replace(/\/+$/, "") === "/api/auth/session") {
    return Response.json({ user: null }, { headers: { "Cache-Control": "no-store" } });
  }
  return new Response(null, { status: 404 });
};

export const POST: typeof authPost = async (request) => {
  const finish =
    isLoginOnlyCanary() &&
    new URL(request.url).pathname.replace(/\/+$/, "") === "/api/auth/signin/postmark"
      ? startLoginOnlyResponseFloor()
      : undefined;
  try {
    return isAuthEnabled() ? await authPost(request) : new Response(null, { status: 404 });
  } finally {
    await finish?.();
  }
};
