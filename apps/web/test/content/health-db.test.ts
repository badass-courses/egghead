import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));
// Only the driver is a stand-in: which database is refused stays real.
vi.mock("mysql2/promise", () => ({ default: { createConnection: io.connect } }));

import { GET as site } from "../../src/app/.well-known/coursebuilder-app/route";
import { GET as entry } from "../../src/app/api/route";
import { GET } from "../../src/app/api/health/db/route";

const HOST = "db-host.connect.psdb.cloud";
const failure = (message: string, code?: string) =>
  Object.assign(new Error(message), code ? { code } : {});

beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("DATABASE_URL", `mysql://some-user:some-password@${HOST}/some-database`);
  io.query.mockReset().mockResolvedValue([[{ 1: 1 }]]);
  io.end.mockReset().mockResolvedValue(undefined);
  io.destroy.mockReset();
  io.connect.mockReset().mockResolvedValue(io);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function asked() {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const response = await GET();
  return {
    status: response.status,
    body: await response.text(),
    cache: response.headers.get("cache-control"),
    log: log.mock.calls.flat(),
  };
}

it("says that the database answers, and nothing else", async () => {
  expect(await asked()).toEqual({ status: 200, body: '{"ok":true}', cache: "no-store", log: [] });
  expect(io.query.mock.calls).toEqual([["SELECT 1"]]);
  expect(io.end).toHaveBeenCalledOnce();
  expect(io.destroy).not.toHaveBeenCalled();
});

it("counts the answer even when saying goodbye fails", async () => {
  io.end.mockRejectedValue(failure(`lost ${HOST}`));
  expect(await asked()).toMatchObject({ status: 200, log: [] });
});

it("says that it doesn't, with the reason's code in the log only", async () => {
  io.connect.mockRejectedValue(
    failure(`Access denied for user 'some-user'@'${HOST}'`, "ER_ACCESS_DENIED_ERROR"),
  );
  expect(await asked()).toEqual({
    status: 503,
    body: '{"ok":false}',
    cache: "no-store",
    log: ['{"event":"health.db.failed","code":"ER_ACCESS_DENIED_ERROR"}'],
  });
});

it("closes the connection when the question fails", async () => {
  io.query.mockRejectedValue(failure(`lost ${HOST}`));
  expect(await asked()).toMatchObject({
    status: 503,
    body: '{"ok":false}',
    log: ['{"event":"health.db.failed","code":null}'],
  });
  expect(io.destroy).toHaveBeenCalledOnce();
  expect(io.end).not.toHaveBeenCalled();
});

const never = new Promise<never>(() => undefined);
it("stops waiting for a database that goes quiet", async () => {
  vi.useFakeTimers();
  io.query.mockReturnValue(never);
  let answered = false;
  const asking = asked().finally(() => (answered = true));
  await vi.advanceTimersByTimeAsync(11_999);
  expect(answered).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await asking).toEqual({
    status: 503,
    body: '{"ok":false}',
    cache: "no-store",
    log: ['{"event":"health.db.failed","code":"NO_ANSWER_IN_TIME"}'],
  });
  expect(io.destroy).toHaveBeenCalledOnce();
});

it("counts the answer even when the goodbye never ends", async () => {
  vi.useFakeTimers();
  io.end.mockReturnValue(never);
  const asking = asked();
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await asking).toEqual({ status: 200, body: '{"ok":true}', cache: "no-store", log: [] });
  expect(io.destroy).toHaveBeenCalledOnce();
});

it("closes a connection that opens after the answer went out", async () => {
  vi.useFakeTimers();
  io.connect.mockImplementation(
    () => new Promise((resolve) => setTimeout(() => resolve(io), 13_000)),
  );
  const asking = asked();
  await vi.advanceTimersByTimeAsync(12_000);
  expect((await asking).status).toBe(503);
  expect(io.destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(io.destroy).toHaveBeenCalledOnce();
});

it("leaves no clock running after an answer", async () => {
  vi.useFakeTimers();
  await asked();
  expect(vi.getTimerCount()).toBe(0);
  io.query.mockRejectedValue(failure("lost"));
  await asked();
  expect(vi.getTimerCount()).toBe(0);
});

it("doesn't ask a database that isn't meant for this site", async () => {
  vi.stubEnv(
    "DATABASE_URL",
    "mysql://some-user:some-password@elsewhere.example.test/some-database",
  );
  expect(await asked()).toMatchObject({
    status: 503,
    body: '{"ok":false}',
    log: ['{"event":"health.db.failed","code":"DATABASE_URL_REFUSED"}'],
  });
  expect(io.connect).not.toHaveBeenCalled();
});

it("tells which site this is and its address, and nothing else", async () => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.example.test/");
  const response = site(
    new Request("https://elsewhere.example.test/.well-known/coursebuilder-app"),
  );
  expect(await response.json()).toEqual({
    id: "egghead",
    displayName: "egghead",
    baseUrl: "https://egghead.example.test",
  });
});

it("has no list of addresses at /api", async () => {
  const response = entry();
  expect(response.status).toBe(404);
  expect(await response.text()).toBe("");
});
