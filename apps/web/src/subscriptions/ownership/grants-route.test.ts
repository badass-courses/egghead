import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";

const io = vi.hoisted(() => ({
  connect: vi.fn(async () => {
    throw new Error("Unexpected grant SQL connection");
  }),
  fetch: vi.fn<typeof fetch>(async () => {
    throw new Error("Unexpected grant network read");
  }),
}));
vi.mock("mysql2/promise", () => ({ default: { createConnection: io.connect } }));
vi.mock("../grants/configuration", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../grants/configuration")>();
  return { ...actual, grantEventDependencies: vi.fn(actual.grantEventDependencies) };
});
const keys = [
  "EGGHEAD_GRANT_WRITER_ENABLED",
  "VERCEL_ENV",
  "GRANT_WRITER_DB_APPROVED",
  "GRANT_WRITER_DATABASE_URL",
  "GRANT_WRITER_USERNAME",
  "GRANT_WRITER_DATABASE_NAME",
  "EGGHEAD_RUNTIME",
  "VERCEL_PROJECT_NAME",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "STRIPE_SHADOW_READ_KEY",
  "STRIPE_GRANT_WEBHOOK_SECRET",
  "GRANT_WRITER_PAUSE_WAIVERS",
];
const unapprovedManifest = JSON.stringify({
  version: 1,
  waivers: Array.from({ length: 49 }, (_, i) => ({
    invoiceSha256: i.toString(16).padStart(64, "0"),
    subscriptionSha256: (i + 100).toString(16).padStart(64, "0"),
    periodEnd: 1_900_000_000,
  })),
});
const body = JSON.stringify({
  id: "evt_synthetic",
  type: "customer.subscription.updated",
  created: 1,
  data: { object: { id: "sub_synthetic" } },
});
function request(secret: string) {
  const now = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret).update(`${now}.${body}`).digest("hex");
  return new Request("https://synthetic.invalid/api/stripe/subscription-grants", {
    method: "POST",
    body,
    headers: { "stripe-signature": `t=${now},v1=${digest}` },
  });
}
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  keys.forEach((key) => vi.stubEnv(key, undefined));
  vi.stubGlobal("fetch", io.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("thin signed imported-grant route", () => {
  it("cold-imports with every variable absent and returns 503 without configuration or IO", async () => {
    const config = await import("../grants/configuration");
    const route = await import("../../app/api/stripe/subscription-grants/route");
    expect(route).not.toHaveProperty("runtime");
    expect((await route.POST(request("synthetic"))).status).toBe(503);
    expect(config.grantEventDependencies).not.toHaveBeenCalled();
    expect(io.connect).not.toHaveBeenCalled();
    expect(io.fetch).not.toHaveBeenCalled();
  });
  it("bad signature returns 400 before any configuration", async () => {
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
    vi.stubEnv("STRIPE_GRANT_WEBHOOK_SECRET", "synthetic_grant_secret");
    const config = await import("../grants/configuration");
    const route = await import("../../app/api/stripe/subscription-grants/route");
    expect((await route.POST(request("wrong_synthetic_secret"))).status).toBe(400);
    expect(config.grantEventDependencies).not.toHaveBeenCalled();
    expect(io.connect).not.toHaveBeenCalled();
    expect(io.fetch).not.toHaveBeenCalled();
  });
  it("a verified request still returns 503 if the approved production configuration is absent", async () => {
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
    vi.stubEnv("STRIPE_GRANT_WEBHOOK_SECRET", "synthetic_grant_secret");
    const config = await import("../grants/configuration");
    const route = await import("../../app/api/stripe/subscription-grants/route");
    expect((await route.POST(request("synthetic_grant_secret"))).status).toBe(503);
    expect(config.grantEventDependencies).toHaveBeenCalledOnce();
    expect(io.connect).not.toHaveBeenCalled();
    expect(io.fetch).not.toHaveBeenCalled();
  });
  it.each([undefined, unapprovedManifest])(
    "missing or unapproved manifest returns 503 before any SQL or Stripe IO",
    async (manifest) => {
      const env = {
        EGGHEAD_GRANT_WRITER_ENABLED: "1",
        VERCEL_ENV: "production",
        GRANT_WRITER_DB_APPROVED: "1",
        GRANT_WRITER_DATABASE_URL: "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
        GRANT_WRITER_USERNAME: "writer",
        GRANT_WRITER_DATABASE_NAME: "egghead",
        EGGHEAD_RUNTIME: "production",
        STRIPE_SHADOW_READ_KEY: "synthetic",
        STRIPE_GRANT_WEBHOOK_SECRET: "synthetic_grant_secret",
      };
      Object.entries(env).forEach(([key, value]) => vi.stubEnv(key, value));
      vi.stubEnv("GRANT_WRITER_PAUSE_WAIVERS", manifest);
      const route = await import("../../app/api/stripe/subscription-grants/route");
      expect((await route.POST(request("synthetic_grant_secret"))).status).toBe(503);
      expect(io.connect).not.toHaveBeenCalled();
      expect(io.fetch).not.toHaveBeenCalled();
    },
  );
  it("never borrows the shadow signing secret", async () => {
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
    vi.stubEnv("STRIPE_SHADOW_WEBHOOK_SECRET", "synthetic_shadow_secret");
    const config = await import("../grants/configuration");
    const route = await import("../../app/api/stripe/subscription-grants/route");
    expect((await route.POST(request("synthetic_shadow_secret"))).status).toBe(503);
    expect(config.grantEventDependencies).not.toHaveBeenCalled();
  });
  it("GET is 405, including while disabled", async () => {
    const route = await import("../../app/api/stripe/subscription-grants/route");
    const response = route.GET();
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(io.connect).not.toHaveBeenCalled();
    expect(io.fetch).not.toHaveBeenCalled();
  });
});
