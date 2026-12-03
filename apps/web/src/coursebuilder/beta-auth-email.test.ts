import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendEmail, sendSignInEmail } from "./email-delivery";
import { normalizeBetaAuthEmail, parseBetaAuthEmail } from "./beta-auth-email-identity";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";

// Keep the mandatory ledger fence real; only its empty synthetic DB transport
// is replaced. A caller predicate can restrict further, never grant permission.
vi.mock("../db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
  }),
}));

const email = {
  from: "signin@example.test",
  to: "member@example.test",
  subject: "Log in to egghead",
  text: "Synthetic sign-in",
  html: "<p>Synthetic sign-in</p>",
};
beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
  vi.stubEnv("SEND_EMAILS", "true");
});
afterEach(() => vi.unstubAllEnvs());
function delivery(erased = false) {
  return {
    apiKey: "synthetic-postmark",
    fetchEmail: vi.fn<typeof fetch>(async () => new Response(null, { status: 200 })),
    log: vi.fn(),
    isSuppressed: async () => erased,
  };
}

it("permits Postmark sign-in delivery without opening general beta mail", async () => {
  const options = delivery();
  await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "sent" });
  expect(options.fetchEmail).toHaveBeenCalledOnce();
  const generic = delivery();
  await expect(sendEmail(email, generic)).resolves.toEqual({ status: "disabled" });
  expect(generic.fetchEmail).not.toHaveBeenCalled();
  expect(generic.log).not.toHaveBeenCalled();
});
it("refuses erased email delivery", async () => {
  const options = delivery(true);
  await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "erased" });
  expect(options.fetchEmail).not.toHaveBeenCalled();
});
it("fails closed before delivery even with an injected permissive lookup if the key is missing", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const options = delivery();
  await expect(sendSignInEmail(email, options)).rejects.toThrow(
    "Beta auth requires the erasure suppression key",
  );
  expect(options.fetchEmail).not.toHaveBeenCalled();
  expect(options.log).not.toHaveBeenCalled();
});
it("does not log a real link when beta delivery has not been enabled", async () => {
  vi.stubEnv("SEND_EMAILS", "false");
  const options = delivery();
  await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "disabled" });
  expect(options.fetchEmail).not.toHaveBeenCalled();
  expect(options.log).not.toHaveBeenCalled();
});
it("normalizes Greek identities exactly like the Rails HMAC input, not JS contextual lowercase", () => {
  const raw = " ΟΣ@example.test ";
  expect(normalizeBetaAuthEmail(raw)).toBe(normalizeSuppressionEmail(raw));
  expect(normalizeBetaAuthEmail(raw)).not.toBe(raw.trim().toLowerCase());
});

it.each([
  undefined,
  null,
  17,
  "",
  "member@@example.test",
  "member@example.test,other.example",
  "Name <member@example.test>",
  "\u00a0member@example.test",
  "member@exa\u0000mple.test",
])("refuses malformed or non-string identities: %s", (value) => {
  expect(parseBetaAuthEmail(value)).toEqual({ success: false });
});

it("keeps all beta email disabled by default", async () => {
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", undefined);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  const options = delivery();
  await expect(sendSignInEmail(email, options)).resolves.toEqual({ status: "disabled" });
  await expect(sendEmail(email, options)).resolves.toEqual({ status: "disabled" });
  expect(options.fetchEmail).not.toHaveBeenCalled();
});
