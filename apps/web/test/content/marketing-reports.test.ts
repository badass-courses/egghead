import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "../../src/app/api/marketing/cio/route";
import { marketingPreferenceCheck } from "../../src/inngest/marketing-preferences";
import { checkPreference } from "../../src/marketing/report-preferences";
import { parseReport } from "../../src/marketing/report";

const api = vi.hoisted(() => ({
  save: vi.fn(),
  send: vi.fn(),
  db: vi.fn(),
  fetch: vi.fn(),
  alarm: vi.fn(),
}));
vi.mock("../../src/db/adapter", () => ({ getEggheadDatabase: api.db }));
vi.mock("../../src/marketing/report-save", () => ({ saveReport: api.save }));
vi.mock("../../src/inngest/client", () => ({
  inngest: {
    send: api.send,
    createFunction: (_opts: unknown, _trigger: unknown, run: unknown) => run,
  },
}));

const contact = "co_abcdefghijklm";
const address = "Reader@example.invalid";
const profile = "synthetic-profile";
const data = { identifiers: { id: contact, cio_id: profile, email: address } };
const base = { event_id: "test-notice", timestamp: 1650000000, data };
const preferences = { ...base, metric: "cio_subscription_preferences_changed" };
const signingKey = "test-reports";
const origin = "https://egghead.io/api/marketing/cio";
function signed(value: unknown, timestamp = "1600000000", query = "") {
  const body = typeof value === "string" ? value : JSON.stringify(value);
  const digest = createHmac("sha256", signingKey)
    .update("v0:" + timestamp + ":" + body)
    .digest("hex");
  return new Request(origin + query, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-CIO-Signature": digest,
      "X-CIO-Timestamp": timestamp,
    },
  });
}
beforeEach(() => {
  vi.stubEnv("EGGHEAD_MARKETING_CIO_REPORTS", "true");
  vi.stubEnv("EGGHEAD_MARKETING_OPT_OUT", "true");
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("EGGHEAD_MARKETING_HMAC_KEY", "fixture-list");
  vi.stubEnv("CUSTOMERIO_WEBHOOK_SIGNING_KEY", signingKey);
  vi.stubEnv("CUSTOMERIO_APP_API_KEY", "fixture-reader");
  vi.stubGlobal("fetch", api.fetch);
  vi.spyOn(console, "error").mockImplementation(api.alarm);
  api.send.mockResolvedValue({ ids: ["queued"] });
  api.save.mockResolvedValue("saved");
  api.db.mockReturnValue({});
});
afterEach(() => {
  const logs = JSON.stringify(api.alarm.mock.calls);
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(logs).not.toMatch(/@|co_abc|synthetic-profile|private|fixture-|test-reports/);
});
it("is closed by default and on read-only hosts", async () => {
  vi.stubEnv("EGGHEAD_MARKETING_CIO_REPORTS", undefined);
  expect((await POST(signed(base))).status).toBe(404);
  vi.stubEnv("EGGHEAD_MARKETING_CIO_REPORTS", "true");
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  expect((await POST(signed(base))).status).toBe(404);
  expect(api.db).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});
it("verifies original bytes and a numeric timestamp before reading JSON, without a query or bot key", async () => {
  const wrongBody = new Request(origin, {
    method: "POST",
    headers: signed(base).headers,
    body: " " + JSON.stringify(base),
  });
  const noSignature = signed("not json");
  noSignature.headers.delete("X-CIO-Signature");
  const wrongType = signed(base);
  wrongType.headers.set("Content-Type", "text/plain");
  const bot = signed(base);
  bot.headers.set("Authorization", "Bearer private");
  await Promise.all(
    [
      wrongBody,
      noSignature,
      wrongType,
      bot,
      signed(base, "123x"),
      signed(base, "1", "?metric=subscribed"),
      signed(base, "1", "?api_key=old"),
    ].map(async (request) => {
      expect((await POST(request)).status).toBe(401);
    }),
  );
  vi.stubEnv("CUSTOMERIO_WEBHOOK_SIGNING_KEY", undefined);
  expect((await POST(signed(base))).status).toBe(401);
  expect(api.db).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
  expect(JSON.stringify(api.alarm.mock.calls)).toMatch(/marketing-report-signature.*deadline=/);
});
it.each(["unsubscribed", "", " ", undefined, null])(
  "saves even a late refusal with metric %s before acknowledging",
  async (metric) => {
    expect((await POST(signed(JSON.stringify({ ...base, metric }, null, 2)))).status).toBe(200);
    expect(api.save).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ contact, profile, time: base.timestamp }),
      expect.any(AbortSignal),
    );
    expect(api.fetch).not.toHaveBeenCalled();
  },
);
const key = (input: unknown) => parseReport(Buffer.from(JSON.stringify(input))).key;
it("uses the signed event id, otherwise the exact body, for a stable replay key", () => {
  expect(key(base)).toBe(key({ ...base, timestamp: 1 }));
  expect(key(data)).toBe(key(data));
  expect(key(data)).not.toBe(key({ ...data, value: 2 }));
  expect(key(base)).not.toContain(base.event_id);
});
it("unusable identities and unrelated events are acknowledged with a stable alarm reference, never a choice", async () => {
  await Promise.all(
    [
      { ...base, data: {}, metric: "unsubscribed" },
      { ...base, metric: "subscribed" },
      { ...base, metric: "delivered" },
      "{",
      { ...base, event_id: address, data: {} },
    ].map(async (event) => {
      expect((await POST(signed(event))).status).toBe(200);
    }),
  );
  expect(JSON.stringify(api.alarm.mock.calls)).toContain("test-notice");
  expect(api.save).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});
it("retries unsaved refusals but never relies on a job for a committed refusal", async () => {
  api.save.mockRejectedValueOnce(new Error("private"));
  expect((await POST(signed(base))).status).toBe(500);
  api.send.mockRejectedValue(new Error("private"));
  expect((await POST(signed(base))).status).toBe(200);
  expect(api.save).toHaveBeenCalledTimes(2);
});
it("answers inside four seconds when the database stalls", async () => {
  vi.useFakeTimers();
  api.save.mockReturnValue(new Promise(() => {}));
  const answer = POST(signed(base));
  await vi.advanceTimersByTimeAsync(3900);
  expect((await answer).status).toBe(500);
  expect(api.save.mock.calls[0]?.[2].aborted).toBe(true);
});
it("also bounds a stalled upload and a stalled preference handoff", async () => {
  vi.useFakeTimers();
  const request = signed(base);
  Object.defineProperty(request, "body", { value: new ReadableStream<Uint8Array>() });
  api.send.mockReturnValue(new Promise(() => {}));
  const answers = Promise.all([POST(request), POST(signed(preferences))]);
  await vi.advanceTimersByTimeAsync(3900);
  expect((await answers).map((r) => r.status)).toEqual([500, 500]);
  expect(api.save).not.toHaveBeenCalled();
  expect(api.send).toHaveBeenCalledOnce();
});
it("reports a conflict on the first save alone", async () => {
  api.save.mockResolvedValueOnce("conflict").mockResolvedValue("replay");
  expect((await POST(signed(base))).status).toBe(200);
  expect((await POST(signed(base))).status).toBe(200);
  expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("marketing-report-conflict event=test-notice"),
  );
});
it("preference checks need durable acceptance and never put readable identity in the job", async () => {
  api.send.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ ids: [] });
  expect((await POST(signed(preferences))).status).toBe(500);
  expect((await POST(signed(preferences))).status).toBe(500);
  expect((await POST(signed(preferences))).status).toBe(200);
  expect(api.db).not.toHaveBeenCalled();
  expect(api.fetch).not.toHaveBeenCalled();
  expect(api.send.mock.calls[0]?.[0].id).toBe(api.send.mock.calls[2]?.[0].id);
  expect(JSON.stringify(api.send.mock.calls)).not.toMatch(/@|co_abc|synthetic-profile|test-notice/);
});

function attributes(setting: unknown) {
  return Response.json({
    customer: {
      id: contact,
      cio_id: profile,
      attributes: { email: address, cio_subscription_preferences: setting },
    },
  });
}
const off = { channels: { email: false } };
it.each([
  undefined,
  { channels: { email: true } },
  { topics: { one: false } },
  { channels: { email: "true" } },
])("only email off counts, never a topic change (%j)", async (setting) => {
  api.fetch.mockResolvedValueOnce(attributes(setting));
  await POST(signed(preferences));
  await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
  expect(api.save).not.toHaveBeenCalled();
});
it.each([off, JSON.stringify({ channels: { email: "false" } })])(
  "reads by contact then profile and saves a full refusal for email off (%j)",
  async (setting) => {
    api.fetch
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(attributes(setting));
    await POST(signed(preferences));
    await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
    const urls = api.fetch.mock.calls.map((call) => String(call[0]));
    expect(urls[0]).toContain("/" + contact + "/attributes");
    expect(urls[1]).toContain("/" + profile + "/attributes?id_type=cio_id");
    expect(api.fetch.mock.calls[0]?.[1].redirect).toBe("error");
    expect(api.save).toHaveBeenCalledOnce();
  },
);
it("falls back to the address and never invents a profile", async () => {
  api.fetch.mockImplementation(async () => Response.json({ results: [] }));
  await POST(signed({ ...preferences, data: { recipient: address } }));
  await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
  expect(String(api.fetch.mock.calls[0]?.[0])).toContain("?email=Reader%40example.invalid");
  expect(api.save).not.toHaveBeenCalled();
});
it("an address-only notice checks the current profile, and only an off channel adds its IDs", async () => {
  api.fetch
    .mockResolvedValueOnce(Response.json({ results: [{ cio_id: profile }] }))
    .mockResolvedValueOnce(attributes(off));
  await POST(signed({ ...preferences, data: { recipient: address } }));
  await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
  expect(api.save).toHaveBeenCalledWith({}, expect.objectContaining({ contact, profile }));
});
it("a disabled receiver does not make a profile call for a queued notice", async () => {
  await POST(signed(preferences));
  vi.stubEnv("EGGHEAD_MARKETING_CIO_REPORTS", undefined);
  await expect(checkPreference(api.send.mock.calls[0]?.[0].data.payload)).rejects.toThrow();
  expect(api.fetch).not.toHaveBeenCalled();
  expect(api.save).not.toHaveBeenCalled();
});
it("waits after a recent click and reads again, without saving a now enabled channel", async () => {
  api.fetch
    .mockResolvedValueOnce(attributes(off))
    .mockResolvedValueOnce(attributes({ channels: { email: true } }));
  api.save.mockResolvedValueOnce("recent");
  await POST(signed(preferences));
  const step = { run: (_name: string, work: () => unknown) => work(), sleep: vi.fn() };
  const run: unknown = marketingPreferenceCheck;
  if (typeof run !== "function") throw new Error("Missing worker");
  await run({ event: api.send.mock.calls[0]?.[0], step });
  expect(step.sleep).toHaveBeenCalledWith(expect.any(String), "10m");
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(api.save).toHaveBeenCalledOnce();
});
it("retries failed profile reads with a fixed error and rejects changed job data", async () => {
  api.fetch.mockRejectedValue(new Error("private"));
  await POST(signed(preferences));
  const payload = api.send.mock.calls[0]?.[0].data.payload;
  await expect(checkPreference(payload)).rejects.toThrow(/^Preference check failed$/);
  await expect(checkPreference("x" + payload)).rejects.toThrow(/^Preference check failed$/);
  expect(api.fetch).toHaveBeenCalledOnce();
  expect(api.save).not.toHaveBeenCalled();
});
