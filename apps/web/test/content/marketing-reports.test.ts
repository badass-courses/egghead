import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "../../src/app/api/marketing/cio/route";
import { marketingPreferenceCheck } from "../../src/inngest/marketing-preferences";
import { checkPreference } from "../../src/marketing/report-preferences";
import { CUSTOMER_IO_RELAY, readPreference } from "../../src/coursebuilder/customer-io";
import { parseReport } from "../../src/marketing/report";
import { marked, relayCall, relayFailures, relaySettings } from "./marketing-relay";

const api = vi.hoisted(() => ({
  save: vi.fn(),
  recorded: vi.fn(),
  send: vi.fn(),
  db: vi.fn(),
  fetch: vi.fn(),
  alarm: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  after: vi.fn(),
  failure: async (_input: unknown) => {
    throw new Error("Missing failure handler");
  },
}));
vi.mock("next/server", () => ({ after: api.after }));
vi.mock("../../src/marketing/list-database", () => ({ getMarketingListDatabase: api.db }));
vi.mock("../../src/marketing/report-save", () => ({
  saveReport: api.save,
  recordedReport: api.recorded,
}));
vi.mock("../../src/inngest/client", () => ({
  inngest: {
    send: api.send,
    createFunction: (opts: { onFailure: typeof api.failure }, _trigger: unknown, run: unknown) => {
      api.failure = opts.onFailure;
      return run;
    },
  },
}));

const contact = "co_abcdefghijklm";
const address = "Reader@example.invalid";
const profile = "synthetic-profile";
const data = { identifiers: { id: contact, cio_id: profile, email: address } };
const base = { event_id: "test-notice", timestamp: 1650000000, data };
const direct = { ...base, data: { ...data, recipient: address } };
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
  for (const [name, value] of Object.entries(relaySettings)) vi.stubEnv(name, value);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
    marked(await api.fetch(relayCall(url, init))),
  );
  vi.spyOn(console, "info").mockImplementation(api.info);
  vi.spyOn(console, "warn").mockImplementation(api.warn);
  vi.spyOn(console, "error").mockImplementation(api.alarm);
  api.send.mockResolvedValue({ ids: ["queued"] });
  api.save.mockResolvedValue("saved");
  api.db.mockReturnValue({});
});
afterEach(() => {
  const logs = JSON.stringify([api.alarm.mock.calls, api.info.mock.calls, api.warn.mock.calls]);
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
    expect((await POST(signed(JSON.stringify({ ...direct, metric }, null, 2)))).status).toBe(200);
    expect(api.save).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ contact, profile, time: base.timestamp }),
      expect.any(AbortSignal),
      { afterCommit: api.after },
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
it("a direct report with a profile can acknowledge a committed refusal before dispatch", async () => {
  api.save.mockRejectedValueOnce(new Error("private"));
  expect((await POST(signed(direct))).status).toBe(500);
  api.send.mockRejectedValue(new Error("private"));
  expect((await POST(signed(direct))).status).toBe(200);
  expect(api.save).toHaveBeenCalledTimes(2);
});
it("answers inside four seconds when the database stalls", async () => {
  vi.useFakeTimers();
  api.save.mockReturnValue(new Promise(() => {}));
  const answer = POST(signed(direct));
  await vi.advanceTimersByTimeAsync(3900);
  expect((await answer).status).toBe(500);
  expect(api.save.mock.calls[0]?.[2].aborted).toBe(true);
  expect(api.after).toHaveBeenCalledWith(expect.any(Promise));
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
it("a conflict retried after a lost commit acknowledgement still raises the alarm", async () => {
  api.save.mockRejectedValueOnce(new Error("lost acknowledgement")).mockResolvedValue("conflict");
  expect((await POST(signed(direct))).status).toBe(500);
  expect((await POST(signed(direct))).status).toBe(200);
  expect(api.alarm).toHaveBeenCalledWith(
    expect.stringContaining("marketing-report-conflict event=test-notice"),
  );
});
it("alerts for a blocked address in both the request and the worker", async () => {
  api.save.mockResolvedValue("blocked");
  const onlyAddress = { recipient: address };
  expect((await POST(signed({ ...base, data: onlyAddress }))).status).toBe(200);
  api.fetch
    .mockResolvedValueOnce(Response.json({ results: [{ cio_id: profile }] }))
    .mockResolvedValueOnce(
      Response.json({ customer: { attributes: { email: address, unsubscribed: true } } }),
    );
  await POST(signed({ ...preferences, data: onlyAddress }));
  await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
  expect(api.alarm).toHaveBeenCalledTimes(2);
  expect(api.alarm).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining("marketing-report-blocked event=test-notice"),
  );
  expect(api.alarm).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining("marketing-report-blocked event=test-notice"),
  );
});
it("rejects both declared and streamed oversized bodies without an alarm", async () => {
  const size = 256 * 1024;
  const declared = signed(base);
  declared.headers.set("content-length", String(size + 1));
  declared.headers.delete("x-cio-signature");
  const streamed = signed(base);
  Object.defineProperty(streamed, "body", {
    value: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(size));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }),
  });
  expect((await POST(declared)).status).toBe(413);
  expect((await POST(streamed)).status).toBe(413);
  expect(api.alarm).not.toHaveBeenCalled();
  expect(api.save).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
  expect((await POST(signed(JSON.stringify(base).padEnd(size)))).status).toBe(200);
});
it("preference checks need durable acceptance and never put readable identity in the job", async () => {
  api.send.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ ids: [] });
  expect((await POST(signed(preferences))).status).toBe(500);
  expect((await POST(signed(preferences))).status).toBe(500);
  expect((await POST(signed(preferences))).status).toBe(200);
  expect(api.db).not.toHaveBeenCalled();
  expect(api.fetch).not.toHaveBeenCalled();
  expect(api.send.mock.calls[0]?.[0].id).toBe(api.send.mock.calls[2]?.[0].id);
  expect(JSON.stringify(api.send.mock.calls)).not.toMatch(/@|co_abc|synthetic-profile/);
  const event = api.send.mock.calls[2]?.[0];
  expect(event.data.reference).toBe("test-notice");
  await api.failure({ event: { data: { event } }, error: new Error("private") });
  expect(api.alarm).toHaveBeenCalledWith(
    expect.stringContaining("marketing-report-preference event=test-notice"),
  );
});

function attributes(setting: unknown) {
  return Response.json({
    customer: {
      id: contact,
      identifiers: { id: contact, cio_id: profile, email: address },
      unsubscribed: false,
      attributes: { cio_id: profile, email: address, cio_subscription_preferences: setting },
    },
  });
}
const off = { channels: { email: false } };
const on = { channels: { email: true } };
const unsubscribe = { ...base, metric: "unsubscribed" };

async function runJob(sleep: () => void): Promise<unknown> {
  const run: unknown = marketingPreferenceCheck;
  if (typeof run !== "function") throw new Error("Missing worker");
  const event = api.send.mock.calls[0]?.[0];
  return run({ event, step: { run: (_name: string, work: () => unknown) => work(), sleep } });
}

it("waits once for a reported unsubscribe and saves the fresh refusal under the original key", async () => {
  await POST(signed(unsubscribe));
  await POST(signed(unsubscribe));
  expect(api.send.mock.calls.map(([event]) => event.id)).toEqual([
    key(unsubscribe),
    key(unsubscribe),
  ]);
  api.fetch.mockResolvedValueOnce(attributes(on)).mockResolvedValueOnce(attributes(off));
  const sleep = vi.fn(() => {
    expect(api.fetch).toHaveBeenCalledOnce();
    expect(api.save).not.toHaveBeenCalled();
    expect(api.alarm).not.toHaveBeenCalled();
  });
  expect(await runJob(sleep)).toBe("saved");
  expect(sleep).toHaveBeenCalledExactlyOnceWith(expect.any(String), "10m");
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(api.save).toHaveBeenCalledExactlyOnceWith(
    {},
    expect.objectContaining({ key: key(unsubscribe), time: base.timestamp, kind: "preferences" }),
  );
  expect(api.alarm).not.toHaveBeenCalled();
});

it.each([false, true])(
  "alerts once if both reads allow mail, briefly off during the wait %s",
  async (brieflyOff) => {
    const report = { ...unsubscribe, event_id: address };
    await POST(signed(report));
    let setting = on;
    api.fetch.mockImplementation(async () => attributes(setting));
    const sleep = vi.fn(async () => {
      expect(api.alarm).not.toHaveBeenCalled();
      if (brieflyOff) {
        setting = off;
        await Promise.resolve();
        setting = on;
      }
    });
    expect(await runJob(sleep)).toBe("unchanged");
    expect(sleep).toHaveBeenCalledExactlyOnceWith(expect.any(String), "10m");
    expect(api.fetch).toHaveBeenCalledTimes(2);
    expect(api.save).not.toHaveBeenCalled();
    expect(api.recorded).toHaveBeenCalledExactlyOnceWith({}, key(report));
    expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
      "marketing_report count=1 alert=marketing-report-unsubscribe-unconfirmed event=" +
        key(report),
    );
  },
);

it("reports conflicting identities once if both reads still allow mail", async () => {
  await POST(signed(unsubscribe));
  api.fetch.mockImplementation(async () =>
    Response.json({
      customer: { id: "other", cio_id: profile, unsubscribed: false, attributes: {} },
    }),
  );
  expect(await runJob(vi.fn())).toBe("unchanged");
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(api.save).not.toHaveBeenCalled();
  expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
    "marketing_report count=1 alert=marketing-report-conflict event=test-notice",
  );
});

it("does not wait if the profile already confirms the unsubscribe", async () => {
  await POST(signed(unsubscribe));
  api.fetch.mockResolvedValueOnce(attributes(off));
  const sleep = vi.fn();
  expect(await runJob(sleep)).toBe("saved");
  expect(sleep).not.toHaveBeenCalled();
  expect(api.save).toHaveBeenCalledOnce();
  expect(api.alarm).not.toHaveBeenCalled();
});

it("checks the receiver switch again when the wait ends", async () => {
  await POST(signed(unsubscribe));
  api.fetch.mockResolvedValueOnce(attributes(on));
  await expect(
    runJob(() => vi.stubEnv("EGGHEAD_MARKETING_CIO_REPORTS", undefined)),
  ).rejects.toThrow(/^Preference check failed$/);
  expect(api.fetch).toHaveBeenCalledOnce();
  expect(api.save).not.toHaveBeenCalled();
});

it.each([
  undefined,
  { channels: { email: true } },
  { topics: { one: false } },
  { channels: { email: "true" } },
])(
  "an enabled channel without two explicit topic refusals stays unchanged (%j)",
  async (setting) => {
    api.fetch.mockResolvedValueOnce(attributes(setting));
    await POST(signed(preferences));
    await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
    expect(api.save).not.toHaveBeenCalled();
  },
);
it.each([off, JSON.stringify({ channels: { email: "false" } })])(
  "reads by contact then profile and saves a full refusal for email off (%j)",
  async (setting) => {
    api.fetch
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(attributes(setting));
    await POST(signed(preferences));
    await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
    expect(api.fetch.mock.calls).toEqual([
      [{ person: { id: contact, by: "contact" } }],
      [{ person: { id: profile, by: "cio" } }],
    ]);
    expect(api.save).toHaveBeenCalledOnce();
  },
);
it("falls back to the address and never invents a profile", async () => {
  api.fetch.mockImplementation(async () => Response.json({ results: [] }));
  await POST(signed({ ...preferences, data: { recipient: address } }));
  await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
  expect(api.fetch.mock.calls[0]).toEqual([{ find: address }]);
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
  api.save.mockResolvedValueOnce("recheck");
  await POST(signed(preferences));
  const sleep = vi.fn();
  await runJob(sleep);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(expect.any(String), "10m");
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

const alarmFor = (failure: string) =>
  failure === "over the day" ? [["marketing_relay count=1 alert=marketing-relay-day-limit"]] : [];
it.each(Object.keys(relayFailures))(
  "a check without an answer from the provider fails and is tried again: %s",
  async (failure) => {
    vi.stubGlobal("fetch", async () => relayFailures[failure]?.());
    const check = async (fields: unknown) => {
      await POST(signed({ ...preferences, data: fields }));
      const payload = api.send.mock.lastCall?.[0].data.payload;
      await expect(checkPreference(payload)).rejects.toThrow(/^Preference check failed$/);
    };
    await check({ recipient: address });
    expect(api.alarm.mock.calls).toEqual(alarmFor(failure));
    if (!failure.startsWith("a marked")) await check(data);
    expect(api.save).not.toHaveBeenCalled();
  },
);

it("asks one fixed address, and nobody without the site's own identity", async () => {
  expect(new URL(CUSTOMER_IO_RELAY).origin).toBe(CUSTOMER_IO_RELAY);
  expect(CUSTOMER_IO_RELAY).toMatch(/^https:/);
  vi.stubEnv("VERCEL_OIDC_TOKEN", undefined);
  const ask = vi.fn();
  vi.stubGlobal("fetch", ask);
  await POST(signed(preferences));
  const payload = api.send.mock.calls[0]?.[0].data.payload;
  await expect(checkPreference(payload)).rejects.toThrow(/^Preference check failed$/);
  expect(ask).not.toHaveBeenCalled();
  expect(api.warn.mock.calls).toEqual([["marketing_relay failed=token"]]);
});

it("preserves contact case on lookup and distinguishes a missing profile from mail enabled", async () => {
  api.fetch
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockImplementation(async () => Response.json({ results: [] }));
  const mixed = "co_MixedCase";
  await POST(signed({ ...preferences, data: { identifiers: { ...data.identifiers, id: mixed } } }));
  expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("missing");
  expect(api.fetch.mock.calls[0]).toEqual([{ person: { id: mixed, by: "contact" } }]);
  expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("marketing-report-identity event=test-notice"),
  );
  expect(api.save).not.toHaveBeenCalled();
});

it.each([
  { unsubscribed: true, attributes: {} },
  { attributes: { unsubscribed: "true" } },
  {
    attributes: {
      unsubscribed: false,
      cio_subscription_preferences: {
        channels: { email: true },
        topics: { topic_5: false, topic_6: "false" },
      },
    },
  },
])("records a global stop or both explicit topic refusals (%j)", async (customer) => {
  api.fetch.mockResolvedValueOnce(Response.json({ customer: { cio_id: profile, ...customer } }));
  await POST(signed(preferences));
  expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("saved");
  expect(api.save).toHaveBeenCalledOnce();
});

it.each([{ topic_5: false }, { topic_6: "false", topic_5: true }])(
  "counts a single disabled topic without saving (%j)",
  async (topics) => {
    api.fetch.mockImplementation(async () => attributes({ topics }));
    await POST(signed(preferences));
    expect(await runJob(vi.fn())).toBe("unchanged");
    expect(api.fetch).toHaveBeenCalledTimes(2);
    expect(api.info).toHaveBeenCalledExactlyOnceWith("marketing_report count=1 partial_topics");
    expect(api.save).not.toHaveBeenCalled();
  },
);

it.each([1, 300])("checks the profile for a direct refusal %i seconds ahead", async (ahead) => {
  vi.spyOn(Date, "now").mockReturnValue(base.timestamp * 1000 + 900);
  const report = { ...direct, timestamp: base.timestamp + ahead };
  expect((await POST(signed(report))).status).toBe(200);
  expect(api.save).not.toHaveBeenCalled();
  api.fetch.mockResolvedValueOnce(attributes(on)).mockResolvedValueOnce(attributes(off));
  const sleep = vi.fn();
  expect(await runJob(sleep)).toBe("saved");
  expect(sleep).toHaveBeenCalledExactlyOnceWith("Wait for the profile", "10m");
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(api.save).toHaveBeenCalledExactlyOnceWith(
    {},
    expect.objectContaining({ key: key(report), time: null, kind: "preferences" }),
  );
  expect(api.alarm).not.toHaveBeenCalled();
});

it.each([null, "bad", base.timestamp + 301])(
  "checks current preferences for a direct report without a reliable time %s",
  async (timestamp) => {
    vi.spyOn(Date, "now").mockReturnValue(base.timestamp * 1000);
    expect((await POST(signed({ ...direct, timestamp }))).status).toBe(200);
    expect(api.save).not.toHaveBeenCalled();
    expect(api.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "egghead/marketing.preferences" }),
    );
    api.fetch.mockImplementation(async () => attributes({}));
    const sleep = vi.fn();
    expect(await runJob(sleep)).toBe("unchanged");
    expect(sleep).toHaveBeenCalledExactlyOnceWith("Wait for the profile", "10m");
    expect(api.fetch).toHaveBeenCalledTimes(2);
    expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
      "marketing_report count=1 alert=marketing-report-unsubscribe-unconfirmed event=test-notice",
    );
    expect(api.save).not.toHaveBeenCalled();
  },
);

it.each([base.timestamp, 1, null, "bad", Math.floor(Date.now() / 1000) + 60])(
  "an unsubscribe without a recipient always needs a fresh check, even at time %s",
  async (timestamp) => {
    const request = { ...base, metric: "unsubscribed", timestamp };
    api.send.mockResolvedValueOnce({ ids: [] });
    expect((await POST(signed(request))).status).toBe(500);
    expect((await POST(signed(request))).status).toBe(200);
    expect(api.db).not.toHaveBeenCalled();
    expect(api.save).not.toHaveBeenCalled();
    const event = api.send.mock.calls[1]?.[0];
    expect(event.data).not.toHaveProperty("delayed");
    api.fetch.mockResolvedValueOnce(attributes({ channels: { email: true } }));
    expect(await checkPreference(event.data.payload)).toBe("awaiting-refusal");
    expect(api.fetch).toHaveBeenCalledOnce();
    expect(api.save).not.toHaveBeenCalled();
  },
);

it("reads a contact-only echo before deciding whether to wait for a restart", async () => {
  api.fetch.mockResolvedValueOnce(attributes(off)).mockResolvedValueOnce(attributes({}));
  api.save.mockResolvedValueOnce("recheck");
  expect((await POST(signed({ ...base, data: { customer_id: contact } }))).status).toBe(200);
  expect(api.save).not.toHaveBeenCalled();
  const sleep = vi.fn(() => {
    expect(api.fetch).toHaveBeenCalledOnce();
  });
  expect(await runJob(sleep)).toBe("unchanged");
  expect(api.alarm).not.toHaveBeenCalled();
  expect(sleep).toHaveBeenCalledExactlyOnceWith(expect.any(String), "10m");
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(api.save).toHaveBeenCalledExactlyOnceWith(
    {},
    expect.objectContaining({
      profile,
      contact,
      addresses: expect.arrayContaining([address]),
      kind: "preferences",
    }),
  );
});

it.each(["identifiers", "attributes"])(
  "reads the profile number and email from %s",
  async (field) => {
    api.fetch.mockResolvedValueOnce(
      Response.json({
        customer: {
          id: contact,
          attributes: {},
          [field]: { cio_id: profile, email: address },
          unsubscribed: true,
        },
      }),
    );
    await POST(signed({ ...base, data: { customer_id: contact } }));
    expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("saved");
    expect(api.save).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ contact, profile, addresses: expect.arrayContaining([address]) }),
    );
  },
);
it("a matching nested profile number avoids a second lookup", async () => {
  api.fetch.mockResolvedValueOnce(attributes(off));
  await POST(signed(preferences));
  expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("saved");
  expect(api.fetch).toHaveBeenCalledOnce();
});
it("ignores computed topic defaults", async () => {
  api.fetch.mockImplementation(async () =>
    Response.json({
      customer: {
        id: contact,
        identifiers: data.identifiers,
        unsubscribed: false,
        attributes: {
          _cio_subscription_preferences_computed: JSON.stringify({
            topics: { topic_5: false, topic_6: false },
          }),
        },
      },
    }),
  );
  await POST(signed(preferences));
  expect(await runJob(vi.fn())).toBe("unchanged");
  expect(api.info).not.toHaveBeenCalled();
  expect(api.save).not.toHaveBeenCalled();
});
const bothOff = { topic_5: false, topic_6: "false" };
it.each([{ topic_7: true }, { topic_8: "true" }, { topic_9: true }])(
  "counts a partial choice when another topic is on (%j)",
  async (other) => {
    api.fetch.mockImplementation(async () =>
      attributes(JSON.stringify({ topics: { ...bothOff, ...other } })),
    );
    await POST(signed(preferences));
    expect(await runJob(vi.fn())).toBe("unchanged");
    expect(api.fetch).toHaveBeenCalledTimes(2);
    expect(api.info).toHaveBeenCalledExactlyOnceWith("marketing_report count=1 partial_topics");
    expect(api.save).not.toHaveBeenCalled();
  },
);
it.each([{}, { topic_7: false, topic_8: "false", topic_9: false }])(
  "saves both main topics off without another opt-in (%j)",
  async (other) => {
    api.fetch.mockResolvedValueOnce(
      attributes(JSON.stringify({ topics: { ...bothOff, ...other } })),
    );
    await POST(signed(preferences));
    expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("saved");
    expect(api.save).toHaveBeenCalledOnce();
  },
);
it.each([true, false])(
  "a global or channel stop takes precedence over any topic (%s)",
  async (globalStop) => {
    api.fetch.mockResolvedValueOnce(
      Response.json({
        customer: {
          identifiers: data.identifiers,
          unsubscribed: globalStop,
          attributes: {
            cio_subscription_preferences: JSON.stringify({
              topics: { ...bothOff, topic_9: true },
              channels: { email: globalStop },
            }),
          },
        },
      }),
    );
    await POST(signed(preferences));
    expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("saved");
    expect(api.save).toHaveBeenCalledOnce();
  },
);
it("alerts on a split decision and keeps checking the pending restart", async () => {
  api.fetch
    .mockResolvedValueOnce(
      Response.json({
        customer: {
          id: contact,
          identifiers: { cio_id: "other" },
          attributes: { unsubscribed: false },
        },
      }),
    )
    .mockResolvedValueOnce(attributes(off));
  api.save.mockResolvedValueOnce("conflict-recheck");
  await POST(signed(preferences));
  expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("recheck");
  expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("marketing-report-conflict event=test-notice"),
  );
});

it("counts a partial topic once when another profile needs a restart check", async () => {
  const partial = () =>
    Response.json({
      customer: {
        id: contact,
        identifiers: { cio_id: "other" },
        unsubscribed: false,
        attributes: { cio_subscription_preferences: { topics: { topic_5: false } } },
      },
    });
  api.fetch
    .mockResolvedValueOnce(partial())
    .mockResolvedValueOnce(attributes(off))
    .mockResolvedValueOnce(partial())
    .mockResolvedValueOnce(attributes(off));
  api.save.mockResolvedValueOnce("conflict-recheck").mockResolvedValueOnce("conflict");
  await POST(signed(preferences));
  expect(await runJob(vi.fn())).toBe("conflict");
  expect(api.info).toHaveBeenCalledExactlyOnceWith("marketing_report count=1 partial_topics");
});

it("checks the reported profile even when the contact returns a different enabled one", async () => {
  api.fetch
    .mockResolvedValueOnce(
      Response.json({
        customer: {
          id: contact,
          identifiers: { cio_id: "other" },
          attributes: { unsubscribed: false },
        },
      }),
    )
    .mockResolvedValueOnce(attributes(off));
  api.save.mockResolvedValueOnce("conflict");
  await POST(signed(preferences));
  expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("conflict");
  expect(api.fetch.mock.calls[1]).toEqual([{ person: { id: profile, by: "cio" } }]);
  expect(api.save).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ profiles: [profile, "other"] }),
  );
  expect(api.alarm).toHaveBeenCalledWith(
    expect.stringContaining("marketing-report-conflict event=test-notice"),
  );
});

it.each([
  ["no unsubscribe flag", { attributes: {} }],
  [
    "no unsubscribe flag and one topic off",
    { attributes: { cio_subscription_preferences: { topics: { topic_5: false } } } },
  ],
  [
    "choices nobody can read",
    { unsubscribed: false, attributes: { cio_subscription_preferences: "{private" } },
  ],
])("never takes a profile with %s for one that still allows mail", async (_name, customer) => {
  api.fetch.mockImplementation(async () =>
    Response.json({ customer: { id: contact, ...customer } }),
  );
  await POST(signed(preferences));
  const payload = api.send.mock.calls[0]?.[0].data.payload;
  await expect(
    readPreference(parseReport(Buffer.from(JSON.stringify(preferences)))),
  ).rejects.toThrow(/^(Missing unsubscribe flag|Unreadable choices)$/);
  await expect(checkPreference(payload)).rejects.toThrow(/^Preference check failed$/);
  expect(api.save).not.toHaveBeenCalled();
});

it.each([{ channels: { email: false } }, { topics: { topic_5: false, topic_6: false } }])(
  "saves a clear no from a profile without an unsubscribe flag (%j)",
  async (setting) => {
    api.fetch.mockImplementation(async () =>
      Response.json({
        customer: {
          id: contact,
          identifiers: { cio_id: profile },
          attributes: { cio_subscription_preferences: JSON.stringify(setting) },
        },
      }),
    );
    await POST(signed(preferences));
    expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("saved");
    expect(api.save).toHaveBeenCalledOnce();
  },
);

const unflagged = (id: string) => () =>
  Response.json({ customer: { id: contact, identifiers: { cio_id: id }, attributes: {} } });

it("saves one profile's no even if the other has no unsubscribe flag", async () => {
  api.fetch
    .mockImplementationOnce(async () => unflagged("other")())
    .mockResolvedValueOnce(attributes(off));
  api.save.mockResolvedValueOnce("conflict");
  await POST(signed(preferences));
  expect(await checkPreference(api.send.mock.calls[0]?.[0].data.payload)).toBe("conflict");
  expect(api.save).toHaveBeenCalledOnce();
});

it("doesn't take two profiles for a yes if one has no unsubscribe flag", async () => {
  api.fetch
    .mockImplementationOnce(async () => unflagged("other")())
    .mockResolvedValueOnce(attributes({}));
  await POST(signed(preferences));
  await expect(checkPreference(api.send.mock.calls[0]?.[0].data.payload)).rejects.toThrow(
    /^Preference check failed$/,
  );
  expect(api.save).not.toHaveBeenCalled();
});

it("keeps a different contact found through the address alongside the reported IDs", async () => {
  api.fetch
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ results: [{ cio_id: "other" }] }))
    .mockResolvedValueOnce(
      Response.json({
        customer: { id: "different", cio_id: "other", attributes: { unsubscribed: true } },
      }),
    );
  await POST(signed(preferences));
  await checkPreference(api.send.mock.calls[0]?.[0].data.payload);
  expect(api.save).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ contacts: [contact, "different"], profiles: [profile, "other"] }),
  );
});

it.each([preferences, { ...direct, timestamp: null }])(
  "records a refusal that first appears on the second read (%j)",
  async (report) => {
    await POST(signed(report));
    api.fetch.mockResolvedValueOnce(attributes({})).mockResolvedValueOnce(attributes(off));
    const sleep = vi.fn();
    expect(await runJob(sleep)).toBe("saved");
    expect(sleep).toHaveBeenCalledExactlyOnceWith("Wait for the profile", "10m");
    expect(api.fetch).toHaveBeenCalledTimes(2);
    expect(api.save).toHaveBeenCalledExactlyOnceWith(
      {},
      expect.objectContaining({ key: key(report) }),
    );
    expect(api.alarm).not.toHaveBeenCalled();
  },
);

it.each(["", null, {}, { topics: {}, channels: {} }, "{}"])(
  "empty preference choices never change the list (%j)",
  async (setting) => {
    api.fetch.mockImplementation(async () => attributes(setting));
    await POST(signed(preferences));
    const sleep = vi.fn();
    expect(await runJob(sleep)).toBe("unchanged");
    expect(sleep).toHaveBeenCalledExactlyOnceWith("Wait for the profile", "10m");
    expect(api.fetch).toHaveBeenCalledTimes(2);
    expect(api.alarm).not.toHaveBeenCalled();
    expect(api.db).not.toHaveBeenCalled();
    expect(api.info).not.toHaveBeenCalled();
  },
);
it("a disagreement without a refusal alerts without writing", async () => {
  api.fetch.mockImplementation(async () =>
    Response.json({
      customer: { id: "other", cio_id: profile, unsubscribed: false, attributes: {} },
    }),
  );
  await POST(signed(preferences));
  expect(await runJob(vi.fn())).toBe("unchanged");
  expect(api.db).not.toHaveBeenCalled();
  expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("marketing-report-conflict event=test-notice"),
  );
});

it.each([base, preferences])(
  "a restart still pending after the wait retries and then alerts with a reference",
  async (input) => {
    api.fetch.mockImplementation(async () =>
      Response.json({ customer: { cio_id: profile, unsubscribed: true, attributes: {} } }),
    );
    api.save.mockResolvedValue("recheck");
    expect((await POST(signed(input))).status).toBe(200);
    const sleep = vi.fn();
    const event = api.send.mock.calls[0]?.[0];
    const error = await runJob(sleep).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(expect.any(String), "10m");
    expect(api.alarm).not.toHaveBeenCalled();
    await api.failure({ event: { data: { event } }, error });
    expect(api.alarm).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("alert=marketing-restart-unconfirmed event=test-notice"),
    );
  },
);
