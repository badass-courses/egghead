import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renewalEmail, sendRenewalNotice } from "./delivery";
import { sendEmail } from "../../coursebuilder/email-delivery";

// Storage policy belongs to PR105. This transport contract supplies its mandatory
// all-tombstone predicate for the same synthetic lifted recipient used below.
vi.mock("../../access/erasure-suppression", () => ({
  runtimeSuppressionCheck: () => async (email: string) => email === "owner@example.invalid",
}));

beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("VERCEL", undefined);
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("VERCEL_PROJECT_ID", "prj_T1t8OV2WYbs0KFfbaAPEYKl6OIDC");
  vi.stubEnv("VERCEL_PROJECT_NAME", undefined);
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
  vi.stubEnv("SEND_EMAILS", "true");
  vi.stubEnv("EGGHEAD_RENEWAL_SEND_ENABLED", "true");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-suppression-key-0123456789");
});
afterEach(() => vi.unstubAllEnvs());
function setup() {
  const execute = vi.fn(async () => [
    [
      {
        liftedAt: new Date(100_000),
        railsReturnedAt: null,
        railsReturnedUserId: null,
        reErasedAt: null,
      },
    ],
    [],
  ]);
  const fetchEmail = vi.fn<typeof fetch>(async () =>
    Response.json({ ErrorCode: 0, MessageID: "synthetic-message" }),
  );
  return {
    execute,
    fetchEmail,
    input: {
      recipient: {
        userId: "owner",
        legacyUserId: null,
        firstName: "Owner",
        email: "owner@example.invalid",
      },
      subscriptionCreated: 200,
      db: { execute },
      apiKey: "synthetic-key",
      enabled: true,
      now: () => 500_000,
      fetchEmail,
    },
  };
}
describe("named renewal transport guards", () => {
  it.each([
    ["EGGHEAD_RENEWAL_SEND_ENABLED", undefined],
    ["EGGHEAD_RENEWAL_SEND_ENABLED", "false"],
    ["SEND_EMAILS", undefined],
    ["SEND_EMAILS", "false"],
    ["EGGHEAD_RUNTIME", "beta"],
    ["VERCEL_PROJECT_NAME", "beta-egghead"],
    ["VERCEL_ENV", "preview"],
    ["VERCEL_PROJECT_ID", "prj_other"],
    ["VERCEL_PROJECT_PRODUCTION_URL", "beta.egghead.io"],
  ])("off or read-only %s=%s never queries or sends", async (name, value) => {
    vi.stubEnv(name, value);
    const { input, execute, fetchEmail } = setup();
    expect(await sendRenewalNotice(input)).toEqual({ status: "disabled" });
    expect(execute).not.toHaveBeenCalled();
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it.each([
    ["missing", undefined],
    ["cut", "synthetic-suppression-key-01234"],
    ["padded", "synthetic-suppression-key-0123456789 "],
  ])("a %s suppression key is refused before lookup, render or network", async (_case, key) => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", key);
    const { input, execute, fetchEmail } = setup();
    await expect(sendRenewalNotice(input)).rejects.toThrow("suppression lookup unavailable");
    expect(execute).not.toHaveBeenCalled();
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it.each(["", " \t"])("a blank address %j is refused before lookup or network", async (email) => {
    const { input, execute, fetchEmail } = setup();
    const recipient = { ...input.recipient, email };
    await expect(sendRenewalNotice({ ...input, recipient })).rejects.toThrow(
      "suppression lookup unavailable",
    );
    expect(execute).not.toHaveBeenCalled();
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it.each<[string, () => Promise<unknown>]>([
    [
      "the query fails",
      async () => {
        throw new Error("private database details");
      },
    ],
    ["a row isn't what we expect", async () => [[{ liftedAt: "yesterday" }], []]],
    [
      "the lift for this owner is ahead of our clock",
      async () => [
        [
          {
            liftedAt: new Date(500_001),
            railsReturnedAt: new Date(100_000),
            railsReturnedUserId: "20",
            reErasedAt: null,
          },
        ],
        [],
      ],
    ],
  ])("never sends and never says erased when %s", async (_case, execute) => {
    const { input, fetchEmail } = setup();
    // Not "erased": that is final and silent. A throw is retried, or raises an alert.
    const recipient = { ...input.recipient, legacyUserId: "20" };
    await expect(sendRenewalNotice({ ...input, recipient, db: { execute } })).rejects.toThrow(
      /^Renewal suppression lookup unavailable$/,
    );
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it("a lifted new buyer uses the transactional Postmark stream and exact mail envelope", async () => {
    const { input, fetchEmail } = setup();
    expect(await sendRenewalNotice(input)).toEqual({ status: "sent" });
    const request = fetchEmail.mock.calls[0];
    expect(request?.[0]).toBe("https://api.postmarkapp.com/email");
    expect(request?.[1]?.method).toBe("POST");
    expect(request?.[1]?.redirect).toBe("error");
    expect(request?.[1]?.body).toContain('"MessageStream":"outbound"');
    expect(request?.[1]?.body).toContain('"Tag":"RenewalMailer.reminder"');
    expect(request?.[1]?.body).not.toContain('"Name":"X-PM-Tag"');
    const body = request?.[1]?.body;
    expect(typeof body === "string" ? body.match(/RenewalMailer\.reminder/g) : null).toHaveLength(
      1,
    );
    expect(request?.[1]?.body).toContain(
      '"Name":"X-egghead-classification","Value":"transactional"',
    );
    expect(request?.[1]?.body).toContain('"Subject":"🎉 Your egghead membership renews soon"');
    expect(request?.[1]?.body).toContain(
      JSON.stringify({ From: '"egghead.io" <support@egghead.io>' }).slice(1, -1),
    );
  });
  it("generic mail still refuses the same lifted person that the named renewal permits", async () => {
    const { input, fetchEmail } = setup();
    expect(await sendRenewalNotice(input)).toEqual({ status: "sent" });
    fetchEmail.mockClear();
    expect(
      await sendEmail(renewalEmail(input.recipient), {
        apiKey: input.apiKey,
        fetchEmail,
        log: vi.fn(),
      }),
    ).toEqual({ status: "erased" });
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it("missing provider key never sends", async () => {
    const { input, fetchEmail } = setup();
    await expect(sendRenewalNotice({ ...input, apiKey: undefined })).rejects.toThrow(
      "Postmark key missing",
    );
    expect(fetchEmail).not.toHaveBeenCalled();
  });
  it.each([401, 403, 429])(
    "Postmark %i is our provider error, not a bad recipient",
    async (status) => {
      const { input } = setup();
      expect(
        await sendRenewalNotice({
          ...input,
          fetchEmail: async () => new Response("upstream HTML", { status }),
        }),
      ).toEqual({ status: "provider-error" });
    },
  );
  it("keeps a definite Postmark 422 rejection separate from ambiguity", async () => {
    const { input } = setup();
    expect(
      await sendRenewalNotice({
        ...input,
        fetchEmail: async () =>
          Response.json({ ErrorCode: 300, Message: "synthetic rejection" }, { status: 422 }),
      }),
    ).toEqual({ status: "rejected" });
  });
  it.each([
    { status: 500, body: {} },
    { status: 200, body: { ErrorCode: 300, MessageID: "synthetic" } },
    { status: 200, body: { ErrorCode: 0 } },
  ])("unknown provider acceptance remains an error: %j", async ({ status, body }) => {
    const { input } = setup();
    const fetchEmail = async () => Response.json(body, { status });
    await expect(sendRenewalNotice({ ...input, fetchEmail })).rejects.toThrow(
      "acceptance unproved",
    );
  });
});
