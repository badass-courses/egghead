import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The cron handler refreshes Inngest with a self PUT. It used to log the whole
 * fetch Response, so every run printed its set-cookie header (the Auth.js
 * CSRF cookie) to the logs. Only the status may reach the console.
 */

const SECRET = "synthetic-cron-secret";
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));

vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));

const COOKIE =
  "__Host-authjs.csrf-token=synthetic-csrf-value%7Csynthetic-hash; Path=/; HttpOnly; Secure; SameSite=Lax";
const SESSION = "__Secure-authjs.session-token=synthetic-session; Path=/; HttpOnly; Secure";

function refreshResponse(status: number) {
  const headers = new Headers();
  headers.append("set-cookie", COOKIE);
  headers.append("set-cookie", SESSION);
  return new Response(status === 200 ? "synthetic body" : null, { status, headers });
}

function captured(spies: Array<ReturnType<typeof vi.spyOn>>) {
  return spies.flatMap((spy) => spy.mock.calls.flat());
}

function serialize(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Response) return `Response ${JSON.stringify([...value.headers])}`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

describe("GET /api/cron", () => {
  let spies: Array<ReturnType<typeof vi.spyOn>>;

  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", SECRET);
    vi.stubEnv("COURSEBUILDER_URL", "https://builder.test");
    requestHeaders.current = new Headers({ authorization: `Bearer ${SECRET}` });
    spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function run(status: number) {
    const fetchMock = vi.fn(async () => refreshResponse(status));
    vi.stubGlobal("fetch", fetchMock);
    const { GET } = await import("../../src/app/api/cron/route");
    const response = await GET();
    return { response, fetchMock };
  }

  it.each([200, 500])("logs only the refresh status (%i), never the cookies", async (status) => {
    const { response, fetchMock } = await run(status);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://builder.test/api/inngest",
      expect.objectContaining({ method: "PUT" }),
    );

    const args = captured(spies);
    expect(args.some((arg) => arg instanceof Response)).toBe(false);
    const text = args.map(serialize).join("\n");
    expect(text).not.toMatch(/csrf-token|session-token|set-cookie|synthetic/i);
    expect(args).toContainEqual({ status, ok: status === 200 });
  });

  it("refuses without the cron secret and logs nothing", async () => {
    requestHeaders.current = new Headers();
    const { response, fetchMock } = await run(200);

    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(captured(spies)).toEqual([]);
  });
});
