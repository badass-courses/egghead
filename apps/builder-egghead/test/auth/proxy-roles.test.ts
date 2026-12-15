import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

// The proxy is `auth(handler)`; run the handler directly with the session
// user Auth.js would attach.
vi.mock("@/server/auth", () => ({ auth: (handler: unknown) => handler }));
import { proxy } from "../../src/proxy";

type SessionUser = { id: string; role?: string; roles: { name: string }[] };
const visit = async (user: SessionUser) => {
  const request = Object.assign(new NextRequest("https://builder.test/posts/some-lesson/edit"), {
    auth: { user },
  });
  const response = await Promise.resolve(Reflect.apply(proxy, undefined, [request, {}]));
  if (!(response instanceof Response)) throw new Error("proxy returned no response");
  return response;
};
const sentToLogin = (response: Response) =>
  response.status === 307 && (response.headers.get("location") ?? "").includes("/login");

describe("the proxy gate reads only active role assignments (sec-044)", () => {
  it("ignores the legacy users.role column, so a removed admin is sent to log in", async () => {
    const response = await visit({ id: "u1", role: "admin", roles: [] });
    expect(sentToLogin(response)).toBe(true);
  });

  it("ignores a legacy contributor users.role too", async () => {
    const response = await visit({ id: "u1", role: "contributor", roles: [] });
    expect(sentToLogin(response)).toBe(true);
  });

  it("lets a live contributor or admin assignment through whatever users.role says", async () => {
    expect(sentToLogin(await visit({ id: "u1", role: "user", roles: [{ name: "contributor" }] }))).toBe(false);
    expect(sentToLogin(await visit({ id: "u1", roles: [{ name: "admin" }] }))).toBe(false);
  });
});
