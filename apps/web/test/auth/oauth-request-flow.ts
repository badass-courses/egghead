import { Auth } from "@auth/core";
import type { NextAuthConfig } from "next-auth";

/** The same CSRF/state/cookie protocol as the account-linking contract. Only
 * the caller's external OAuth HTTP transport is substituted, never Auth.js.
 */
export async function oauthRequestFlow(
  config: NextAuthConfig,
  input: { base: string; provider: string; authorizeOrigin: string },
) {
  config = { ...config, basePath: config.basePath ?? "/api/auth" };
  const jar = new Map<string, string>();
  async function request(path: string, body?: URLSearchParams) {
    const headers = new Headers({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") });
    if (body) headers.set("content-type", "application/x-www-form-urlencoded");
    const response = await Auth(
      new Request(`${input.base}/api/auth${path}`, {
        method: body ? "POST" : "GET",
        headers,
        ...(body ? { body } : {}),
      }),
      config,
    );
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = cookie.split(";");
      const at = pair.indexOf("=");
      if (at < 0) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      const expired = attributes.some((item) => {
        const [key = "", raw = ""] = item.split("=");
        return key.trim().toLowerCase() === "max-age"
          ? Number(raw) <= 0
          : key.trim().toLowerCase() === "expires" && Date.parse(raw) <= Date.now();
      });
      if (expired || !value) jar.delete(name);
      else jar.set(name, value);
    }
    return response;
  }
  const csrf: unknown = await (await request("/csrf")).json();
  const token: unknown =
    csrf && typeof csrf === "object" ? Reflect.get(csrf, "csrfToken") : undefined;
  if (typeof token !== "string") throw new Error("Missing synthetic OAuth CSRF response");
  const start = await request(
    `/signin/${input.provider}`,
    new URLSearchParams({
      csrfToken: token,
      callbackUrl: `${input.base}/profile`,
    }),
  );
  const location = start.headers.get("location");
  if (!location) throw new Error("Missing synthetic OAuth authorization redirect");
  const authorize = new URL(location);
  if (authorize.origin !== input.authorizeOrigin)
    throw new Error("Unexpected OAuth authorization origin");
  const params = new URLSearchParams({ code: "synthetic-oauth-code" });
  const state = authorize.searchParams.get("state");
  if (state) params.set("state", state);
  const callback = await request(`/callback/${input.provider}?${params}`);
  const landed = new URL(callback.headers.get("location") ?? "/", input.base);
  const session: unknown = await (await request("/session")).json();
  const user: unknown =
    session && typeof session === "object" ? Reflect.get(session, "user") : undefined;
  return {
    landed,
    sessionEmail: user && typeof user === "object" ? Reflect.get(user, "email") : undefined,
    sessionUserId: user && typeof user === "object" ? Reflect.get(user, "id") : undefined,
  };
}
