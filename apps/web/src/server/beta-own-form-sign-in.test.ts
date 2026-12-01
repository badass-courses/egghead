import { afterEach, beforeEach, expect, it, vi } from "vitest";
const boundary = vi.hoisted(() => ({
  configured: vi.fn(() => true),
  signIn: vi.fn(async () => "ordinary-strict-sign-in"),
  reclaim: vi.fn(() => {
    throw new Error("Reclaim must not run in beta auth");
  }),
  scoped: vi.fn(),
}));
vi.mock("next-auth", () => ({ default: boundary.scoped }));
vi.mock("../coursebuilder/auth-config", () => ({
  authConfig: { secret: "synthetic-auth-secret" },
  isEmailAuthConfigured: boundary.configured,
}));
vi.mock("../coursebuilder/self-service-runtime", () => ({
  getErasureSelfService: boundary.reclaim,
}));
vi.mock("./auth", () => ({ signIn: boundary.signIn }));
import { signInFromOwnForm } from "./self-service-sign-in";

beforeEach(() => {
  vi.clearAllMocks();
  boundary.configured.mockReturnValue(true);
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
});
afterEach(() => vi.unstubAllEnvs());

it("uses ordinary strict beta sign-in without preparing a reclaim allowance or scoped adapter", async () => {
  const form = new FormData();
  form.set("email", "member@example.test");
  await expect(signInFromOwnForm({ email: "member@example.test", form })).resolves.toBe(
    "ordinary-strict-sign-in",
  );
  expect(boundary.signIn).toHaveBeenCalledWith("postmark", form);
  expect(boundary.reclaim).not.toHaveBeenCalled();
  expect(boundary.scoped).not.toHaveBeenCalled();
});
it("requires the HMAC key before handing the own form to Auth.js", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  await expect(
    signInFromOwnForm({ email: "member@example.test", form: new FormData() }),
  ).rejects.toThrow("Beta auth requires the erasure suppression key");
  expect(boundary.signIn).not.toHaveBeenCalled();
  expect(boundary.reclaim).not.toHaveBeenCalled();
});
it("retains the configured-provider refusal when beta auth is off", async () => {
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", undefined);
  boundary.configured.mockReturnValue(false);
  await expect(
    signInFromOwnForm({ email: "member@example.test", form: new FormData() }),
  ).rejects.toThrow("Email sign-in is disabled");
  expect(boundary.signIn).not.toHaveBeenCalled();
  expect(boundary.reclaim).not.toHaveBeenCalled();
});
