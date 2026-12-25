import { AsyncLocalStorage } from "node:async_hooks";
import { NextRequest } from "next/server";

/** One GitHub request, body included. */
export const GITHUB_CALL_TIMEOUT_MS = 5000;
/** The whole callback: token, profile and email requests plus every read. */
export const GITHUB_CALLBACK_TIMEOUT_MS = 10_000;
/** Fixed line: never an address, GitHub id, code or token. */
export const GITHUB_SIGN_IN_TIMED_OUT = "[auth] GitHub sign-in timed out";
/** `/login` error code, also Auth.js's own for a sign-in cancelled at GitHub. */
export const GITHUB_SIGN_IN_UNFINISHED_ERROR = "OAuthCallbackError";

export class GithubCallbackTimeout extends Error {
  constructor() {
    super("GitHub sign-in timed out");
    this.name = "GithubCallbackTimeout";
  }
}

// The running callback's deadline, so its GitHub requests stop with it.
const deadlines = new AsyncLocalStorage<AbortSignal>();

/**
 * Match the path the way Auth.js does: it drops empty segments, so
 * `/api/auth/callback//github` is also a GitHub callback.
 */
export function isGithubCallback(pathname: string) {
  return pathname.split("/").filter(Boolean).join("/") === "api/auth/callback/github";
}

/**
 * The callback without the browser's current session. Given one, Auth.js
 * attaches the GitHub account to whoever is signed in, or keeps them signed
 * in, instead of signing in the member GitHub proved. An OAuth callback is
 * read from the query, so the body is dropped too.
 */
export function withoutCurrentSession(request: NextRequest) {
  const headers = new Headers(request.headers);
  const kept = (headers.get("cookie") ?? "")
    .split(";")
    // By prefix, like Auth.js, which also reads split `.0`, `.1` cookies.
    .filter((cookie) => !/^\s*(?:__Secure-)?authjs\.session-token/.test(cookie))
    .join(";");
  headers.delete("content-length");
  if (kept.trim()) headers.set("cookie", kept);
  else headers.delete("cookie");
  return new NextRequest(request.url, { method: request.method, headers, signal: request.signal });
}

/**
 * Auth.js answers most failures with `Configuration`, a code email links share.
 * On a GitHub callback it means the sign-in did not finish.
 */
export function withUnfinishedGithubError(request: Request, response: Response) {
  const header = response.headers.get("location");
  const location = header ? new URL(header, request.url) : null;
  if (location?.pathname !== "/login" || location.searchParams.get("error") !== "Configuration")
    return response;
  location.searchParams.set("error", GITHUB_SIGN_IN_UNFINISHED_ERROR);
  const headers = new Headers(response.headers);
  headers.set("location", location.href);
  return new Response(null, { status: response.status, headers });
}

/** Refuse at the deadline and abort the GitHub request still in flight. */
export async function withGithubCallbackDeadline<T>(operation: () => Promise<T>) {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeout = new GithubCallbackTimeout();
      reject(timeout);
      deadline.abort(timeout);
    }, GITHUB_CALLBACK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([deadlines.run(deadline.signal, operation), expired]);
  } finally {
    clearTimeout(timer);
  }
}

const GITHUB_ORIGINS = new Set(["https://github.com", "https://api.github.com"]);

/** `fetch` for GitHub only. The body is read here, so the limit covers it. */
export async function githubFetch(...[input, init]: Parameters<typeof fetch>) {
  const { origin } = new URL(input instanceof Request ? input.url : input);
  if (!GITHUB_ORIGINS.has(origin)) throw new Error("Refusing a request that is not to GitHub");
  const limit = new AbortController();
  const timer = setTimeout(() => {
    console.error(GITHUB_SIGN_IN_TIMED_OUT);
    limit.abort(new GithubCallbackTimeout());
  }, GITHUB_CALL_TIMEOUT_MS);
  const signals = [limit.signal, deadlines.getStore(), init?.signal].filter(
    (signal) => signal instanceof AbortSignal,
  );
  try {
    const response = await fetch(input, { ...init, signal: AbortSignal.any(signals) });
    const body = await response.arrayBuffer();
    return new Response(body.byteLength > 0 ? body : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timer);
  }
}
