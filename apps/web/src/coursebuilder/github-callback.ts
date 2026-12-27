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

type RunningCallback = {
  /** Aborts when the callback ends in any way, so its GitHub requests do. */
  signal: AbortSignal;
  /** The browser's session before it, which Auth.js never sees. */
  replacedSession: string | null;
  /** The one member it may sign in, once `findGithubMember` has chosen. */
  memberId: string | null;
};
const callbacks = new AsyncLocalStorage<RunningCallback>();

/**
 * Match the path the way Auth.js does. After its fixed `/api/auth` base it drops
 * empty segments, so `/api/auth/callback//github` is also a GitHub callback.
 */
export function isGithubCallback(pathname: string) {
  return /^\/api\/auth\/+callback\/+github\/*$/.test(pathname);
}

// By prefix, like Auth.js, which also reads split `.0`, `.1` cookies.
const SESSION_COOKIE = /^(?:__Secure-)?authjs\.session-token/;

/** The session token Auth.js would read: split parts joined in order. */
export function sessionToken(headers: Headers, secure: boolean) {
  const cookies = (headers.get("cookie") ?? "").split(";").map((cookie) => cookie.trim());
  const prefix = secure ? "__Secure-authjs" : "authjs";
  const parts = cookies
    .filter((cookie) => cookie.startsWith(`${prefix}.session-token`))
    .map((cookie) => {
      const [name = "", ...value] = cookie.split("=");
      return { part: Number.parseInt(name.split(".").pop() ?? "") || 0, value: value.join("=") };
    });
  return (
    parts
      .toSorted((left, right) => left.part - right.part)
      .map(({ value }) => value)
      .join("") || null
  );
}

/** The GitHub callback this code runs in, or undefined for any other request. */
export function runningGithubCallback() {
  return callbacks.getStore();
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
    .filter((cookie) => !SESSION_COOKIE.test(cookie.trim()))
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

/**
 * Once the callback starts a new session, expire the old session's cookies it
 * did not overwrite. Auth.js never saw them, and would join a leftover `.0`
 * onto the new token. A sign-in that fails leaves the current session alone.
 */
export function withReplacedSession(request: NextRequest, response: Response) {
  const set = response.headers.getSetCookie().map((cookie) => cookie.split("=")[0] ?? "");
  if (!set.some((name) => SESSION_COOKIE.test(name))) return response;
  const headers = new Headers(response.headers);
  for (const { name } of request.cookies.getAll())
    if (SESSION_COOKIE.test(name) && !set.includes(name))
      headers.append(
        "set-cookie",
        `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${name.startsWith("__Secure-") ? "; Secure" : ""}`,
      );
  return new Response(response.body, { status: response.status, headers });
}

/**
 * Refuse at the deadline. However the callback ends (answered, timed out,
 * failed, or the browser left), its GitHub request in flight is aborted and no
 * later one is sent, so nothing keeps working after its slot is released.
 */
export async function withGithubCallbackDeadline<T>(operation: () => Promise<T>, request: Request) {
  const ended = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new GithubCallbackTimeout());
    }, GITHUB_CALLBACK_TIMEOUT_MS);
  });
  try {
    const signal = AbortSignal.any([ended.signal, request.signal]);
    const secure = new URL(request.url).protocol === "https:";
    const replacedSession = sessionToken(request.headers, secure);
    const callback = { signal, replacedSession, memberId: null };
    return await Promise.race([callbacks.run(callback, operation), expired]);
  } finally {
    clearTimeout(timer);
    ended.abort(new Error("GitHub sign-in has ended"));
  }
}

const GITHUB_ORIGINS = new Set(["https://github.com", "https://api.github.com"]);

/**
 * `fetch` for GitHub only: any other origin is refused, and so is a redirect,
 * which could leave it. The body is read here, so the limit covers it.
 */
export async function githubFetch(...[input, init]: Parameters<typeof fetch>) {
  const { origin } = new URL(input instanceof Request ? input.url : input);
  if (!GITHUB_ORIGINS.has(origin)) throw new Error("Refusing a request that is not to GitHub");
  const callback = callbacks.getStore()?.signal;
  callback?.throwIfAborted();
  const limit = new AbortController();
  const timer = setTimeout(() => {
    console.error(GITHUB_SIGN_IN_TIMED_OUT);
    limit.abort(new GithubCallbackTimeout());
  }, GITHUB_CALL_TIMEOUT_MS);
  const signals = [limit.signal, callback, init?.signal].filter(
    (signal) => signal instanceof AbortSignal,
  );
  try {
    const response = await fetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any(signals),
    });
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
