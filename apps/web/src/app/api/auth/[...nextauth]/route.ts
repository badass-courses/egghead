import { NextRequest } from "next/server";

import { isAuthEnabled } from "../../../../coursebuilder/auth-capability";
import { isLoginOnlyCanary } from "../../../../coursebuilder/login-only-canary";
import {
  GITHUB_SIGN_IN_TIMED_OUT,
  GITHUB_SIGN_IN_UNFINISHED_ERROR,
  GithubCallbackTimeout,
  isGithubCallback,
  withGithubCallbackDeadline,
  withoutCurrentSession,
  withReplacedSession,
  withUnfinishedGithubError,
} from "../../../../coursebuilder/github-callback";
import { githubCredentials } from "../../../../coursebuilder/github-provider";
import {
  admitGithubCallback,
  admitLoginOnlyRequest,
} from "../../../../coursebuilder/login-only-response-floor";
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
import { keepUnreadSession } from "../../../../coursebuilder/session-read";
import { GET as authGet, POST as authPost } from "../../../../server/auth";
import { signInHop } from "../../../../signup/signin-hop";

// Statically analyzable deployment contract; queue tests pin the shared budget.
export const maxDuration = 300;

/** The provider a sign-in address names, or undefined for every other address. */
function namedProvider(path: string) {
  return /^\/api\/auth\/+(?:signin|callback)\/+([^/]+)$/.exec(path)?.[1];
}

let offered: ReadonlySet<string> | undefined;

/**
 * Whether Auth.js offers a provider of exactly this name; it compares the raw
 * path segment, case and all. Auth.js is asked once, so there is no second list
 * to keep. Only a real list is remembered: without one, the request goes on to
 * Auth.js as before, and the next request asks again.
 */
async function isOffered(request: Request, name: string) {
  if (!offered) {
    try {
      const url = new URL("/api/auth/providers", request.url);
      const answer = await authGet(new NextRequest(url));
      if (!answer.ok) return true;
      const list: unknown = await answer.json();
      if (typeof list !== "object" || list === null || Array.isArray(list)) return true;
      const names = Object.keys(list);
      if (names.length === 0) return true;
      offered = new Set(names);
    } catch {
      return true;
    }
  }
  return offered.has(name);
}

/** Core's redirect to the login page, for a request Core never sees. */
function loginResponse(request: Request, error?: string) {
  // Mirror next-auth@5.0.0-beta.32 reqWithEnvURL (not publicly exported):
  // select with ?? first, then keep the request origin if it is empty.
  // Core's Verification catch uses this origin, not forwarded headers.
  const authUrl = process.env["AUTH_URL"] ?? process.env["NEXTAUTH_URL"];
  const origin = new URL(authUrl || request.url).origin;
  const location = new URL("/login", origin);
  if (error) location.searchParams.set("error", error);
  // Core's return-redirect mode is header-driven, including on GET.
  if (request.headers.has("X-Auth-Return-Redirect")) return Response.json({ url: location.href });
  return Response.redirect(location, 302);
}

async function dispatch(request: Parameters<typeof authGet>[0], handler: typeof authGet) {
  const canary = isLoginOnlyCanary();
  const { pathname, searchParams } = new URL(request.url);
  const path = pathname.replace(/\/+$/, "");
  // Core toInternalRequest keeps the last occurrence of repeated keys.
  const query = Object.fromEntries(searchParams);
  // An emailed link, on its way to be spent. Answer before admission: this takes no
  // place, no lookup and no floor, and says the same for every link.
  if (
    request.method === "GET" &&
    path === "/api/auth/callback/postmark" &&
    query["token"] &&
    query["email"] &&
    isAuthEnabled()
  ) {
    const hop = signInHop(request, path);
    if (hop) return hop;
  }
  // Bots and old bookmarks ask for providers this site doesn't have. Answer
  // before admission, so they take no place from a member, and before Auth.js,
  // which logs an error for each. Email sign-in always goes on to Auth.js, so
  // an emailed link is never caught here and missing mail settings still show.
  const named = namedProvider(path);
  if (named && named !== "postmark" && isAuthEnabled() && !(await isOffered(request, named)))
    return loginResponse(request);
  // These GETs only return configuration/CSRF state; route tests assert no SQL.
  const identityFree =
    request.method === "GET" && ["/api/auth/csrf", "/api/auth/providers"].includes(path);
  const ask = path === "/api/auth/session" ? keepUnreadSession(handler) : handler;
  // Existing-member mode only. A GitHub callback has its own slots, time limit
  // and session handling; every other request keeps the email sign-in's path.
  const github = canary && isGithubCallback(path);
  const admit = github ? admitGithubCallback : admitLoginOnlyRequest;
  const finish = canary && !identityFree ? admit() : undefined;
  if (github && !finish) return loginResponse(request, GITHUB_SIGN_IN_UNFINISHED_ERROR);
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
    let reason: "request-body" | "auth-handler" | "configuration" = "configuration";
    try {
      if (isAuthEnabled()) {
        // A cut-off email link is a verification failure, not an Auth.js
        // configuration outage. Keep this inside admission/floor handling.
        if (
          request.method === "GET" &&
          path === "/api/auth/callback/postmark" &&
          (!query["token"] || !query["email"])
        )
          return loginResponse(request, "Verification");
        if (!canary || !finish) return await ask(request);
        if (github)
          return await withGithubCallbackDeadline(async () => {
            reason = "request-body";
            const buffered = await readLoginOnlyRequest(request);
            reason = "auth-handler";
            const answer = handler(withoutCurrentSession(buffered));
            const response = withReplacedSession(
              buffered,
              await untilLoginOnlyAbort(answer, request.signal),
            );
            return githubCredentials() ? withUnfinishedGithubError(request, response) : response;
          }, request);
        reason = "request-body";
        const buffered = await readLoginOnlyRequest(request);
        reason = "auth-handler";
        return await untilLoginOnlyAbort(ask(buffered), request.signal);
      }
      if (request.method === "GET" && path === "/api/auth/session")
        return Response.json({ user: null }, { headers: { "Cache-Control": "no-store" } });
      return new Response(null, { status: 404 });
    } catch (error) {
      if (!canary || !finish) throw error;
      // Cancel first: even hostile error accessors cannot leave work active.
      cancelLoginOnlyRequest();
      if (error instanceof GithubCallbackTimeout) {
        console.error(GITHUB_SIGN_IN_TIMED_OUT);
        return loginResponse(request, GITHUB_SIGN_IN_UNFINISHED_ERROR);
      }
      let classification = { class: "unknown", code: "unknown" };
      let status = 400;
      try {
        // Never log message, stack, constructor name or arbitrary codes.
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        classification = {
          class:
            error instanceof LoginOnlyRequestInterrupted
              ? "interrupted"
              : error instanceof TypeError
                ? "TypeError"
                : error instanceof Error
                  ? "Error"
                  : "unknown",
          code: code === "ERR_INVALID_STATE" || code === "ABORT_ERR" ? code : "unclassified",
        };
        if (error instanceof LoginOnlyRequestInterrupted) status = error.status;
      } catch {
        // Classification is best effort, never a new refusal failure.
      }
      console.error("[auth] Login-only request refused", { ...classification, reason });
      return Response.json(
        { error: "Sign-in unavailable" },
        {
          status,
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

/** Auth.js does not set cache policy on every response. Apply it at the final
 * wrapper boundary, including identity-free GETs, redirects and admission
 * errors. Copy headers so even immutable redirect responses are safe; preserve
 * the body stream, status, Location and each Set-Cookie unchanged.
 */
async function uncachedDispatch(request: Parameters<typeof authGet>[0], handler: typeof authGet) {
  const response = await dispatch(request, handler);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const GET: typeof authGet = (request) => uncachedDispatch(request, authGet);
export const POST: typeof authPost = (request) => uncachedDispatch(request, authPost);
