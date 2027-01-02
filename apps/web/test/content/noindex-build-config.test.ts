import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const privateAuthHeaders = [
  ...["/api/auth/:path*", "/login"].map((source) => ({
    source,
    headers: [
      { key: "Cache-Control", value: "no-store" },
      { key: "Pragma", value: "no-cache" },
    ],
  })),
  // Personal pages, and pricing only for a browser with a session cookie, whole or in parts.
  ...[
    "/profile",
    "/profile/progress",
    "/team",
    "/invoices",
    "/thanks/subscription",
    "/signin/link",
  ].map((source) => ({ source, headers: [{ key: "Cache-Control", value: "private, no-store" }] })),
  ...[
    "__Secure-authjs.session-token",
    "__Secure-authjs.session-token.0",
    "authjs.session-token",
    "authjs.session-token.0",
  ].map((key) => ({
    source: "/pricing",
    has: [{ type: "cookie", key }],
    headers: [{ key: "Cache-Control", value: "private, no-store" }],
  })),
  // So do sign-in and continue-to-checkout links, and what their buttons answer.
  ...["/signin/link/:path*", "/signup/checkout"].map((source) => ({
    source,
    headers: [{ key: "Referrer-Policy", value: "strict-origin" }],
  })),
  // The address of a shared profile opens it.
  {
    source: "/profile/share/:path*",
    headers: [
      { key: "Referrer-Policy", value: "strict-origin" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
    ],
  },
  // A workshop's invoice, at each of its three addresses.
  ...["/workshop/invoice/:id", "/workshop/:course(claude-code|cursor)/invoice/:id"].map(
    (source) => ({
      source,
      headers: [
        { key: "Cache-Control", value: "private, no-store" },
        { key: "Referrer-Policy", value: "strict-origin" },
        { key: "X-Robots-Tag", value: "noindex, nofollow" },
      ],
    }),
  ),
  // An invitee's join link sent before has its single-use secret in ?t=.
  {
    source: "/team/invite/:token/join",
    headers: [
      { key: "Referrer-Policy", value: "strict-origin" },
      { key: "Cache-Control", value: "no-store" },
    ],
  },
];

it.each([undefined, ""])(
  "keeps auth/login no-store without noindex when EGGHEAD_NOINDEX is %j",
  async (value) => {
    vi.stubEnv("EGGHEAD_NOINDEX", value);
    vi.resetModules();
    const { default: config } = await import("../../next.config");
    expect(await config.headers?.()).toEqual(privateAuthHeaders);
  },
);

it("adds the robots header to every path and captures the build-time flag", async () => {
  vi.stubEnv("EGGHEAD_NOINDEX", "1");
  vi.resetModules();
  const { default: config } = await import("../../next.config");
  vi.stubEnv("EGGHEAD_NOINDEX", undefined);
  expect(await config.headers?.()).toEqual([
    {
      source: "/:path*",
      headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
    },
    ...privateAuthHeaders,
  ]);
});

it.each(["0", "true", "false", "yes", " 1", "1 ", "\n"])(
  "rejects invalid EGGHEAD_NOINDEX=%j while loading build configuration",
  async (value) => {
    vi.stubEnv("EGGHEAD_NOINDEX", value);
    vi.resetModules();
    await expect(import("../../next.config")).rejects.toThrow("EGGHEAD_NOINDEX must be 1 or empty");
  },
);
