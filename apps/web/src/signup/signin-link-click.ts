import type { NextRequest } from "next/server";
import { withLoginOnlyRequestPhase } from "../coursebuilder/login-only-deferred-work";
import {
  LoginOnlyRequestInterrupted,
  readLoginOnlyRequest,
} from "../coursebuilder/login-only-request-body";
import { admitLoginOnlyRequest } from "../coursebuilder/login-only-response-floor";
import { GET as authGet } from "../server/auth";
import { ConsumedSignupLink, mintLoginOnlyTokenForConsumedLink } from "../server/login-only-token";
import { parseSignInLinkSecret } from "./link-code";
import { signInHop } from "./signin-hop";
import { oldAccountsBack, signInLinkNext, signInLinksAvailable } from "./signin-link";
import { runtimeSignInOrigin } from "./signin-origin";

export const SIGNIN_LINK_FAILURE = "[signup] Sign-in link failed alert=signin-link-failed";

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

/** Burn the link first, whatever becomes of it. */
async function openSignInLink(value: unknown, now: Date) {
  const secret = parseSignInLinkSecret(value);
  const consumed = secret ? await ConsumedSignupLink.consume(secret, now) : null;
  return consumed ? mintLoginOnlyTokenForConsumedLink(consumed, now) : null;
}

async function openOldAccountLink(value: unknown, now: Date) {
  const { openOldAccount } = await import("./old-account");
  return openOldAccount(value, now);
}

/**
 * POST /signin/link/continue: the button on a native-signup sign-in link.
 *
 * The first request only sends the browser back here (signInHop). On the second, the link
 * row is burned first. Its user then gets a login-only token pair,
 * minted in the request phase through the one typed exemption, which refuses
 * the erasure sentinel. The real Auth.js email callback then runs in-process
 * with it and applies the configured eligibility (suppression, user binding),
 * the session strategy and the real cookie. The email and token never reach the
 * browser. Only the login-only canary has this storage (signInLinksAvailable);
 * every other mode goes to the ordinary sign-in page and a cross-site POST is
 * refused. The signup flag is not consulted: a paid buyer's welcome link keeps
 * working while new signups are paused.
 *
 * A link that brings an old free account back has the same page and button. Its account is
 * made first, and only then is the link used up (old-account.ts). So has the one that lifts
 * the block on an address.
 */
export async function handleSignInLinkPost(
  request: NextRequest,
  signInOrigin: () => Promise<string> = runtimeSignInOrigin,
): Promise<Response> {
  // The origin every sign-in link is built on, never the request's own host.
  const origin = await signInOrigin();
  if (!signInLinksAvailable()) return noStore(Response.redirect(new URL("/login", origin), 303));
  if (request.headers.get("origin") !== origin)
    return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
  const hop = signInHop(request, "/signin/link/continue");
  if (hop) return hop;
  const finish = admitLoginOnlyRequest();
  if (!finish)
    return Response.json(
      { error: "Sign-in unavailable" },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "1" } },
    );
  try {
    // PR 172 H8: the slot is held, so read the body through the bounded
    // login-only reader (5 s, 1 MiB) before any work. A stalled or oversized
    // body ends the request and the finally frees the slot.
    const form = await (await readLoginOnlyRequest(request)).formData();
    return await withLoginOnlyRequestPhase(async () => {
      const now = new Date();
      const minted =
        oldAccountsBack() && form.has("a")
          ? await openOldAccountLink(form.get("a"), now)
          : await openSignInLink(form.get("t"), now);
      if (!minted) return verificationFailed(origin);
      const callback = new URL("/api/auth/callback/postmark", origin);
      const next = form.getAll("next");
      callback.searchParams.set(
        "callbackUrl",
        new URL(signInLinkNext(next.length === 1 ? next[0] : null), origin).href,
      );
      callback.searchParams.set("token", minted.token);
      callback.searchParams.set("email", minted.email);
      const { NextRequest: InnerRequest } = await import("next/server");
      const inner = new InnerRequest(callback, {
        headers: { cookie: request.headers.get("cookie") ?? "" },
      });
      return noStore(await authGet(inner));
    });
  } catch (error) {
    if (error instanceof LoginOnlyRequestInterrupted)
      return Response.json(
        { error: "Sign-in unavailable" },
        { status: error.status, headers: { "Cache-Control": "no-store" } },
      );
    // Never log the cause: it can carry SQL, a token or an address.
    console.error(SIGNIN_LINK_FAILURE);
    return verificationFailed(origin);
  } finally {
    await finish();
  }
}
