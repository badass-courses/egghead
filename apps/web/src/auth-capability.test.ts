import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigProvider, Effect } from "effect";
import {
  authEnabledConfig,
  getAuthMode,
  isAuthEnabled,
  isBetaAuthEnabled,
  requireBetaAuthSuppressionKey,
} from "./coursebuilder/auth-capability";

beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", undefined);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.stubEnv("VERCEL", undefined);
  vi.stubEnv("VERCEL_ENV", undefined);
  vi.stubEnv("VERCEL_PROJECT_NAME", undefined);
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("beta auth capability configuration", () => {
  it.each([undefined, "", "0", "true", " 1 ", "TRUE"])("stays read-only for flag %s", (flag) => {
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", flag);
    expect(getAuthMode()).toBe("read-only");
    expect(isAuthEnabled()).toBe(false);
  });

  it("opens only auth in beta on the exact Config value 1", () => {
    expect(
      Effect.runSync(
        authEnabledConfig.parse(ConfigProvider.fromUnknown({ EGGHEAD_AUTH_ENABLED: "1" })),
      ),
    ).toBe(true);
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    expect(getAuthMode()).toBe("beta-auth");
    expect(isAuthEnabled()).toBe(true);
    expect(isBetaAuthEnabled()).toBe(true);
  });

  it.each(["local", "production"])("preserves normal auth outside beta: %s", (runtime) => {
    vi.stubEnv("EGGHEAD_RUNTIME", runtime);
    expect(getAuthMode()).toBe("standard");
    expect(isAuthEnabled()).toBe(true);
    expect(isBetaAuthEnabled()).toBe(false);
  });

  it("does not turn a Vercel local fixture runtime into a writer", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("EGGHEAD_RUNTIME", "local");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    expect(getAuthMode()).toBe("read-only");
  });

  it("keeps the beta project's production-runtime refusal", () => {
    vi.stubEnv("VERCEL_PROJECT_NAME", "beta-egghead");
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    expect(getAuthMode).toThrow("The beta Vercel project cannot use production runtime");
  });

  it("requires a suppression key only on the opted-in beta capability", () => {
    expect(requireBetaAuthSuppressionKey).not.toThrow();
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
    expect(requireBetaAuthSuppressionKey).toThrow("Beta auth requires the erasure suppression key");
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
    expect(requireBetaAuthSuppressionKey).not.toThrow();
  });
});
