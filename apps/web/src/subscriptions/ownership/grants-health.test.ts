import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GrantHealthCountCache } from "../grants/health-count-cache";
import { register } from "../../instrumentation";
import type { GrantParkingHealth } from "../grants/store";
const tally = (unresolved: number, configMissingKey = 0): GrantParkingHealth => ({
  unresolved,
  configMissingKey,
});

const io = vi.hoisted(() => ({ read: vi.fn<() => Promise<GrantParkingHealth>>() }));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("../grants/configuration", () => ({
  grantDependencies: () => ({ store: { parkingHealth: io.read } }),
}));
const request = (key?: string) =>
  new Request("https://synthetic.invalid/api/health/grants", {
    headers: key ? { "x-egghead-grants-health": key } : {},
  });
const health = () => import("../../app/api/health/grants/route");
const releaseNotInitialized = () => {
  throw new Error("Not initialized");
};
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("VERCEL_PROJECT_NAME", undefined);
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
  vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic_support_key");
  vi.stubEnv("EGGHEAD_GRANT_HEALTH_KEY", "synthetic_details_key");
  io.read.mockResolvedValue(tally(3));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("grant startup and private cached health", () => {
  it("startup with no HMAC key logs a fixed alarm and never throws, including edge configuration", () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    vi.stubEnv("NEXT_RUNTIME", "edge");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(register).not.toThrow();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      event: "configuration_alarm",
      name: "subscription.grants.unready",
      reason: "erasure_support_key_missing",
    });
    expect(io.read).not.toHaveBeenCalled();
  });
  it("runtime still throws at startup and cannot hide a simultaneous key alarm", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61_000);
    vi.stubEnv("EGGHEAD_RUNTIME", "invalid");
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(register).toThrow("Unsupported EGGHEAD_RUNTIME");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("erasure_support_key_missing"));
  });
  it("100 public hits disclose only status and share one database read", async () => {
    const { GET } = await health();
    const responses = await Promise.all(Array.from({ length: 100 }, () => GET(request())));
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual(
      Array.from({ length: 100 }, () => ""),
    );
    expect(io.read).toHaveBeenCalledOnce();
  });
  it("only the correct constant-time secret header reveals details; different key lengths do not throw", async () => {
    const { GET } = await health();
    const publicBodies = await Promise.all(
      [undefined, "x", "synthetic_details_key_wrong"].map(async (key) =>
        (await GET(request(key))).text(),
      ),
    );
    expect(publicBodies).toEqual(["", "", ""]);
    const response = await GET(request("synthetic_details_key"));
    expect(await response.json()).toMatchObject({ ready: true, parkedUnresolved: 3 });
    expect(io.read).toHaveBeenCalledOnce();
  });
  it("successful counts cache for 60 seconds, then refresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { GET } = await health();
    expect(await (await GET(request("synthetic_details_key"))).json()).toMatchObject({
      parkedUnresolved: 3,
    });
    io.read.mockResolvedValue(tally(0));
    vi.advanceTimersByTime(59_999);
    expect(await (await GET(request("synthetic_details_key"))).json()).toMatchObject({
      parkedUnresolved: 3,
    });
    vi.advanceTimersByTime(2);
    expect(await (await GET(request("synthetic_details_key"))).json()).toMatchObject({
      parkedUnresolved: 0,
    });
    expect(io.read).toHaveBeenCalledTimes(2);
  });
  it("missing HMAC key yields status-only 503 and no database work", async () => {
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
    const { GET } = await health();
    const publicResponse = await GET(request());
    expect(publicResponse.status).toBe(503);
    expect(await publicResponse.text()).toBe("");
    expect(await (await GET(request("synthetic_details_key"))).json()).toMatchObject({
      ready: false,
      reason: "erasure_support_key_missing",
      parkedUnresolved: null,
    });
    expect(io.read).not.toHaveBeenCalled();
  });
  it("storage failures are cached briefly and never expose underlying errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    io.read.mockRejectedValue(new Error("private@example.invalid"));
    const { GET } = await health();
    const failed = await Promise.all(Array.from({ length: 20 }, () => GET(request())));
    expect(failed.every((response) => response.status === 503)).toBe(true);
    expect(await Promise.all(failed.map((response) => response.text()))).toEqual(
      Array.from({ length: 20 }, () => ""),
    );
    const response = await GET(request("synthetic_details_key"));
    expect(await response.json()).toMatchObject({
      reason: "grant_store_unavailable",
      parkedUnresolved: null,
    });
    expect(io.read).toHaveBeenCalledOnce();
    io.read.mockResolvedValue(tally(0));
    vi.advanceTimersByTime(5001);
    expect((await GET(request())).status).toBe(200);
    expect(io.read).toHaveBeenCalledTimes(2);
  });
  it("restored key does not clear unhealthy status or recurring alarm until configuration parking resolves", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    io.read.mockResolvedValue(tally(1, 1));
    const { GET } = await health();
    expect((await GET(request())).status).toBe(503);
    expect(await (await GET(request("synthetic_details_key"))).json()).toMatchObject({
      reason: "config_missing_key_pending",
      ready: false,
      parkedUnresolved: 1,
    });
    vi.advanceTimersByTime(60_001);
    expect((await GET(request())).status).toBe(503);
    expect(log).toHaveBeenCalledTimes(2);
    io.read.mockResolvedValue(tally(0));
    vi.advanceTimersByTime(60_001);
    expect((await GET(request())).status).toBe(200);
  });
  it("unreadable or mismatched 0002 schema is grant_schema_missing readiness and alarm", async () => {
    const { GrantSchemaMissing } = await import("../grants/schema");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    io.read.mockRejectedValue(new GrantSchemaMissing());
    const { GET } = await health();
    const response = await GET(request("synthetic_details_key"));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ready: false, reason: "grant_schema_missing" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("grant_schema_missing"));
  });
  it("disabled writer is status-only 200 with no database load", async () => {
    vi.stubEnv("EGGHEAD_GRANT_WRITER_ENABLED", "0");
    const { GET } = await health();
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(io.read).not.toHaveBeenCalled();
  });
  it("configuration changes invalidate a cached count", async () => {
    const { GET } = await health();
    await GET(request());
    io.read.mockResolvedValue(tally(9));
    vi.stubEnv("GRANT_WRITER_DATABASE_NAME", "different_synthetic_database");
    expect(await (await GET(request("synthetic_details_key"))).json()).toMatchObject({
      parkedUnresolved: 9,
    });
    expect(io.read).toHaveBeenCalledTimes(2);
  });
});
it("a stale load cannot replace a newer configuration's cached result", async () => {
  let release: (value: number) => void = releaseNotInitialized;
  const deferred = new Promise<GrantParkingHealth>((resolve) => {
    release = (value) => resolve(tally(value));
  });
  const cache = new GrantHealthCountCache();
  const old = cache.read("old", () => deferred);
  expect(await cache.read("new", async () => tally(2))).toEqual({
    kind: "available",
    count: tally(2),
  });
  release(1);
  await old;
  const noRead = vi.fn(async () => tally(3));
  expect(await cache.read("new", noRead)).toEqual({ kind: "available", count: tally(2) });
  expect(noRead).not.toHaveBeenCalled();
});
