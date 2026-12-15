import type { NextRequest } from "next/server";
import { isAuthEnabled } from "../coursebuilder/auth-capability";
import { isLoginOnlyCanary } from "../coursebuilder/login-only-canary";
import { withLoginOnlyRequestPhase } from "../coursebuilder/login-only-deferred-work";
import { admitLoginOnlyRequest } from "../coursebuilder/login-only-response-floor";
import { GET as authGet } from "../server/auth";
import { ConsumedSignupLink, mintLoginOnlyTokenForConsumedLink } from "../server/login-only-token";
import { parseSignInLinkSecret, signInLinkNext } from "./signin-link";
import { isNativeSignupEnabled } from "./signup-route";

export const SIGNIN_LINK_FAILURE = "[signup] Sign-in link failed";

/** The same origin Auth.js uses for its own callback URLs. */
function authOrigin(request: Request) {
  const configured = process.env["AUTH_URL"] ?? process.env["NEXTAUTH_URL"];
  return new URL(configured || request.url).origin;
}

const noStore = (response: Response) => {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

function verificationFailed(origin: string) {
  return noStore(Response.redirect(new URL("/login?error=Verification", origin), 303));
}

/**
 * POST /signin/link/continue: the button on a native-signup sign-in link.
 *
 * The link row is burned first. Its user then gets a login-only token pair,
 * minted in the request phase through the one typed exemption, and the real
 * Auth.js email callback runs in-process with it. Auth.js applies the
 * configured eligibility (suppression, erasure sentinel, user binding), the
 * session strategy and the real cookie. The email and token never reach the
 * browser. Only the login-only canary has this storage; every other mode,
 * a cross-site POST and the flag off all go to the ordinary sign-in page.
 */
export async function handleSignInLinkPost(request: NextRequest): Promise<Response> {
  const origin = authOrigin(request);
  if (!isAuthEnabled() || !isLoginOnlyCanary() || !isNativeSignupEnabled(process.env))
    return noStore(Response.redirect(new URL("/login", origin), 303));
  if (request.headers.get("origin") !== origin)
    return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
  const finish = admitLoginOnlyRequest();
  if (!finish)
    return Response.json(
      { error: "Sign-in unavailable" },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "1" } },
    );
  try {
    return await withLoginOnlyRequestPhase(async () => {
      const form = await request.formData();
      const secret = parseSignInLinkSecret(form.get("t"));
      if (!secret) return verificationFailed(origin);
      const now = new Date();
      const consumed = await ConsumedSignupLink.consume(secret, now);
      if (!consumed) return verificationFailed(origin);
      const minted = await mintLoginOnlyTokenForConsumedLink(consumed, now);
      if (!minted) return verificationFailed(origin);
      const callback = new URL("/api/auth/callback/postmark", origin);
      callback.searchParams.set(
        "callbackUrl",
        new URL(signInLinkNext(form.get("next")), origin).href,
      );
      callback.searchParams.set("token", minted.token);
      callback.searchParams.set("email", minted.email);
      const { NextRequest: InnerRequest } = await import("next/server");
      const inner = new InnerRequest(callback, {
        headers: { cookie: request.headers.get("cookie") ?? "" },
      });
      return noStore(await authGet(inner));
    });
  } catch {
    // Never log the cause: it can carry SQL, a token or an address.
    console.error(SIGNIN_LINK_FAILURE);
    return verificationFailed(origin);
  } finally {
    await finish();
  }
}
