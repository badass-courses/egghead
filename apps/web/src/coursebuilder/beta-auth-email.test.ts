import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendEmail } from "./email-delivery";
import { createPostmarkEmailProvider } from "./email-provider";
import { normalizeBetaAuthEmail, parseBetaAuthEmail } from "./beta-auth-email-identity";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";

// Provider policy unit tests. The SQL-backed sender/SDK integration lives in
// generic-mail-erasure and auth-database; this unit has no sender override API.
const state = vi.hoisted(() => ({ erased: false }));
vi.mock("../access/erasure-suppression", () => ({
  runtimeSuppressionCheck: () => async () => state.erased,
}));
vi.mock("../server/beta-auth-storage", () => ({
  getBetaAuthStorage: () => ({
    getUserByEmail: async () => ({ id: "synthetic", email: "member@example.test" }),
  }),
}));
const email = {
  from: "signin@example.test",
  to: "member@example.test",
  subject: "Synthetic",
  text: "Synthetic",
  html: "<p>Synthetic</p>",
};
const network = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
  vi.stubEnv("SEND_EMAILS", "true");
  vi.stubGlobal("fetch", network);
  network.mockClear();
  state.erased = false;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
async function requestedLink() {
  const raw = createPostmarkEmailProvider({ apiKey: "synthetic-postmark", from: email.from });
  const provider = { ...raw, ...raw.options };
  return provider.sendVerificationRequest({
    identifier: email.to,
    url: "https://fixture.example.test/api/auth/callback/postmark?token=synthetic",
    provider,
    token: "synthetic",
    expires: new Date(),
    request: new Request("https://fixture.example.test"),
    theme: {},
  });
}
it("permits only the fixed-template Postmark sign-in without opening general beta mail", async () => {
  await requestedLink();
  expect(network).toHaveBeenCalledOnce();
  const requestBody = network.mock.calls[0]?.[1]?.body;
  if (typeof requestBody !== "string") throw new Error("Expected synthetic provider JSON body");
  expect(JSON.parse(requestBody)).toMatchObject({
    Subject: "Log in to egghead",
    To: email.to,
  });
  await expect(sendEmail(email, { apiKey: "synthetic", fetchEmail: network })).resolves.toEqual({
    status: "disabled",
  });
  expect(network).toHaveBeenCalledOnce();
});
it("refuses erased requested-link delivery", async () => {
  state.erased = true;
  await requestedLink();
  expect(network).not.toHaveBeenCalled();
});
it("fails closed before delivery if the key is missing", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  await expect(requestedLink()).rejects.toThrow("Beta auth requires the erasure suppression key");
  expect(network).not.toHaveBeenCalled();
});
it("does not send a link when beta delivery is disabled", async () => {
  vi.stubEnv("SEND_EMAILS", "false");
  await requestedLink();
  expect(network).not.toHaveBeenCalled();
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
  await requestedLink();
  await expect(sendEmail(email, { apiKey: "synthetic", fetchEmail: network })).resolves.toEqual({
    status: "disabled",
  });
  expect(network).not.toHaveBeenCalled();
});
