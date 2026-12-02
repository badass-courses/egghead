import { Auth } from "@auth/core";
import type { NextAuthConfig } from "next-auth";

/** Full CSRF-checked Auth.js request; no token/nonce/cookie is printed. */
export async function requestEmailLink(
  config: NextAuthConfig,
  input: { base: string; provider: string; email: string },
) {
  // Match NextAuth's framework basePath default when invoking Auth core.
  config = { ...config, basePath: config.basePath ?? "/api/auth" };
  const csrf = await Auth(new Request(`${input.base}/api/auth/csrf`), config);
  const data: unknown = await csrf.json();
  const token: unknown =
    data && typeof data === "object" ? Reflect.get(data, "csrfToken") : undefined;
  if (typeof token !== "string") throw new Error("Missing synthetic CSRF response");
  const cookie = csrf.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return Auth(
    new Request(`${input.base}/api/auth/signin/${input.provider}`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        csrfToken: token,
        email: input.email,
        callbackUrl: `${input.base}/profile`,
      }),
    }),
    config,
  );
}

/** Compare public bodies/redirects, never session cookies or delivered tokens. */
export async function verifyRequestResponse(response: Response) {
  return {
    status: response.status,
    location: response.headers.get("location"),
    body: await response.clone().text(),
  };
}

export function linkFromText(text: string) {
  const link = text.match(/https?:\/\/[^\s<>"()]+\/api\/auth\/callback\/[^\s<>"()]+/g)?.[0];
  if (!link) throw new Error("Missing synthetic requested link");
  return link;
}

export async function consumeEmailLink(config: NextAuthConfig, link: string, base: string) {
  config = { ...config, basePath: config.basePath ?? "/api/auth" };
  const response = await Auth(new Request(link), config);
  const cookie = response.headers
    .getSetCookie()
    .find(
      (line) =>
        line.startsWith("authjs.session-token=") ||
        line.startsWith("__Secure-authjs.session-token="),
    )
    ?.split(";")[0];
  if (!cookie) throw new Error("Requested email did not establish a synthetic session");
  const session = await Auth(
    new Request(`${base}/api/auth/session`, { headers: { cookie } }),
    config,
  );
  const data: unknown = await session.json();
  if (!data || typeof data !== "object") throw new Error("Missing synthetic session");
  const user: unknown = Reflect.get(data, "user");
  return user && typeof user === "object" ? Reflect.get(user, "email") : undefined;
}
