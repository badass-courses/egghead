import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decideAccess } from "../../src/server/access-policy";

/**
 * What builder-egghead exposes once Vercel SSO comes off (builder protection
 * inventory, 2026-12-15): F1 and F4, plus a pin on the Stripe webhook secret.
 */

const anon = { signedIn: false, roles: [], hasBearer: false };
const learner = { signedIn: true, roles: ["user"], hasBearer: false };
const appDir = fileURLToPath(new URL("../../src/app", import.meta.url));

const segments = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => [entry.name, ...segments(`${dir}/${entry.name}`)]);

describe("F1: no anonymous unsubscribe-by-user-id page", () => {
  it("has no unsubscribed route left in the app", () => {
    expect(segments(appDir)).not.toContain("unsubscribed");
  });

  it("no longer lets anyone without an editor role reach /unsubscribed", () => {
    for (const who of [anon, learner]) {
      expect(decideAccess("/unsubscribed", who)).toBe("login");
      expect(decideAccess("/unsubscribed?userId=someone", who)).toBe("login");
      expect(decideAccess("/unsubscribed/", who)).toBe("login");
    }
  });
});

describe("F4: the image optimizer fetches only from our own hosts", () => {
  it("allows exactly Mux, the egghead CloudFront and Cloudinary, with no dev tunnel", () => {
    const config = readFileSync(fileURLToPath(new URL("../../next.config.mjs", import.meta.url)), "utf8");
    const hosts = [...config.matchAll(/hostname:\s*'([^']+)'/g)].map((match) => match[1]);
    expect(hosts.sort()).toEqual(["d2eip9sf3oo6c2.cloudfront.net", "image.mux.com", "res.cloudinary.com"]);
    expect(config).not.toMatch(/ngrok/i);
  });
});

/**
 * Stripe 16.9's constructEvent accepts "" as an HMAC key, which would make the
 * webhook signature forgeable. env.mjs never hands it "": emptyStringAsUndefined
 * deletes empty values before validation, and before skipValidation returns,
 * so an empty secret fails startup or arrives as undefined (createHmac throws).
 */
describe("H1: an empty STRIPE_WEBHOOK_SECRET never reaches Stripe", () => {
  const required: Record<string, string> = {
    COURSEBUILDER_URL: "https://builder.test",
    DATABASE_URL: "mysql://u:p@db.test:3306/builder",
    NODE_ENV: "production",
    NEXTAUTH_SECRET: "synthetic-nextauth-secret",
    NEXTAUTH_URL: "https://builder.test",
    OPENAI_API_KEY: "synthetic",
    INNGEST_EVENT_KEY: "synthetic",
    INNGEST_SIGNING_KEY: "synthetic",
    INNGEST_APP_NAME: "synthetic",
    MUX_SECRET_KEY: "synthetic",
    MUX_ACCESS_TOKEN_ID: "synthetic",
    OPENAI_MODEL_ID: "synthetic",
    UPSTASH_REDIS_REST_URL: "https://redis.test",
    UPSTASH_REDIS_REST_TOKEN: "synthetic",
    DEEPGRAM_API_KEY: "synthetic",
    UPLOADTHING_URL: "https://builder.test",
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_WEBHOOK_SECRET: "synthetic",
    STRIPE_SECRET_TOKEN: "synthetic",
    STRIPE_WEBHOOK_SECRET: "whsec_synthetic",
    NEXT_PUBLIC_APP_NAME: "builder",
    NEXT_PUBLIC_PARTYKIT_ROOM_NAME: "room",
    NEXT_PUBLIC_PARTY_KIT_URL: "https://party.test",
    NEXT_PUBLIC_URL: "https://builder.test",
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "cloud",
    NEXT_PUBLIC_CLOUDINARY_UPLOAD_PRESET: "preset",
    NEXT_PUBLIC_SUPPORT_EMAIL: "support@example.test",
    NEXT_PUBLIC_SUPPORT_PHYSICAL_ADDRESS: "nowhere",
    NEXT_PUBLIC_SITE_TITLE: "builder",
    // Validation on unless a case opts out, whatever the caller's environment.
    SKIP_ENV_VALIDATION: "",
  };
  const loadEnv = async (overrides: Record<string, string>) => {
    vi.resetModules();
    for (const [key, value] of Object.entries({ ...required, ...overrides })) vi.stubEnv(key, value);
    const loaded: unknown = await import("../../src/env.mjs");
    if (typeof loaded !== "object" || loaded === null || !("env" in loaded)) throw new Error("env.mjs has no env export");
    const { env } = loaded;
    if (typeof env !== "object" || env === null) throw new Error("env.mjs env is not an object");
    return env;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("loads with a configured secret", async () => {
    const env = await loadEnv({});
    expect(Reflect.get(env, "STRIPE_WEBHOOK_SECRET")).toBe("whsec_synthetic");
  });

  it("refuses to start in production when the secret is empty", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(loadEnv({ STRIPE_WEBHOOK_SECRET: "" })).rejects.toThrow("Invalid environment variables");
  });

  it("with validation skipped, an empty secret arrives as undefined, never as an empty HMAC key", async () => {
    const env = await loadEnv({ STRIPE_WEBHOOK_SECRET: "", SKIP_ENV_VALIDATION: "1" });
    expect(Reflect.get(env, "STRIPE_WEBHOOK_SECRET")).toBeUndefined();
  });
});
