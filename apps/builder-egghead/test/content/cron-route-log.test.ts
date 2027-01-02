import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The cron handler registers the background jobs of both apps with a PUT. It
 * used to log the whole fetch Response, so every run printed its set-cookie
 * header (the Auth.js CSRF cookie) to the logs. Only the status, and whether
 * Inngest confirmed, may reach the console.
 */

const SECRET = "synthetic-cron-secret";
const KEY = "c0".repeat(32);
const HEADER = "x-egghead-job-sync";
const BYPASS = "synthetic-bypass";
const BUILDER = "https://builder.egghead.io/api/inngest";
const WEBSITE = "https://egghead-web.vercel.app/api/inngest";
const REGISTERED = JSON.stringify({ message: "Successfully registered", modified: true });
const requestHeaders = vi.hoisted(() => ({ current: new Headers() }));

vi.mock("next/headers", () => ({ headers: async () => requestHeaders.current }));

const COOKIE =
  "__Host-authjs.csrf-token=synthetic-csrf-value%7Csynthetic-hash; Path=/; HttpOnly; Secure; SameSite=Lax";
const SESSION = "__Secure-authjs.session-token=synthetic-session; Path=/; HttpOnly; Secure";

function answer(status: number, body: string | null = REGISTERED) {
  const headers = new Headers();
  headers.append("set-cookie", COOKIE);
  headers.append("set-cookie", SESSION);
  return new Response(body, { status, headers });
}

const LEVELS = ["log", "info", "warn", "error", "debug"] as const;
type Line = [(typeof LEVELS)[number], ...unknown[]];

const fine = (app: string): Line => ["log", `[jobs] Registered the ${app}`, { status: 200, registered: true }];
const alarm = (app: string, status: number | null): Line => [
  "error",
  expect.stringMatching(new RegExp(`alert=job-sync-failed-${app}$`)),
  { status, registered: false },
];
const noKey: Line = ["error", expect.stringMatching(/alert=job-sync-key-missing$/)];

describe("GET /api/cron", () => {
  let lines: Line[];

  beforeEach(() => {
    vi.stubEnv("CRON_SECRET", SECRET);
    vi.stubEnv("COURSEBUILDER_URL", "https://elsewhere.example.invalid");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("EGGHEAD_JOB_SYNC_SECRET", KEY);
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", undefined);
    requestHeaders.current = new Headers({ authorization: `Bearer ${SECRET}` });
    lines = [];
    for (const level of LEVELS) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push([level, ...args]);
      });
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** One run, with an answer for each address. Lists what was called, in a fixed order. */
  async function run(answers: Record<string, () => Promise<Response>> = {}) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return (answers[url] ?? (async () => answer(200)))();
    });
    const { GET } = await import("../../src/app/api/cron/route");
    const response = await GET();
    return { response, calls: calls.toSorted((a, b) => a.url.localeCompare(b.url)) };
  }

  const sorted = () => lines.toSorted((a, b) => String(a[0]).localeCompare(String(b[0])));

  it("registers both apps at their one address with our key, and keeps it out of the log", async () => {
    const { response, calls } = await run();

    expect(response.status).toBe(200);
    const put = { method: "PUT", redirect: "manual", headers: { [HEADER]: KEY } };
    expect(calls).toEqual([
      { url: BUILDER, init: expect.objectContaining(put) },
      { url: WEBSITE, init: expect.objectContaining(put) },
    ]);
    const limits = calls.map((call) => call.init?.signal);
    expect(limits.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(new Set(limits).size).toBe(2);
    expect(lines).toEqual(expect.arrayContaining([fine("builder"), fine("website")]));
    expect(lines).toHaveLength(2);
  });

  it("sends Vercel's bypass value to the builder only", async () => {
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", BYPASS);
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "builder.egghead.io");
    const { calls } = await run();

    expect(calls.map((call) => call.init?.headers)).toEqual([
      { [HEADER]: KEY, "x-vercel-protection-bypass": BYPASS },
      { [HEADER]: KEY },
    ]);
  });

  describe.each([
    ["builder", BUILDER, "website"],
    ["website", WEBSITE, "builder"],
  ])("when the %s", (app, address, other) => {
    it.each([
      ["is refused", 403, "no"],
      ["lacks a signature", 401, JSON.stringify({ message: "Unauthorized" })],
      ["is sent elsewhere", 307, null],
      ["answers with a page", 200, "<html>synthetic</html>"],
      ["answers with nothing", 200, "null"],
      ["answers with another message", 200, JSON.stringify({ message: "Failed to register" })],
      ["answers with the right message and an error", 500, REGISTERED],
    ])("%s, the alarm names it and the other still runs", async (_name, status, body) => {
      const { response, calls } = await run({ [address]: async () => answer(status, body) });

      expect(response.status).toBe(200);
      expect(calls).toHaveLength(2);
      expect(sorted()).toEqual([alarm(app, status), fine(other)]);
    });

    it("gives no answer, the alarm names it and doesn't quote the error", async () => {
      const { response } = await run({
        [address]: async () => {
          throw new TypeError(`"${KEY}" is an invalid header value`);
        },
      });

      expect(response.status).toBe(200);
      expect(sorted()).toEqual([alarm(app, null), fine(other)]);
    });

    it("takes its time, the other doesn't wait for it", async () => {
      let late = () => undefined as void;
      const slow = new Promise<void>((resolve) => {
        late = resolve;
      });
      const running = run({
        [address]: async () => {
          await slow;
          return answer(200);
        },
      });
      await vi.waitFor(() => {
        expect(lines).toEqual([fine(other)]);
      });
      late();
      await running;
      expect(lines).toEqual([fine(other), fine(app)]);
    });
  });

  it.each([undefined, "", "too-short", `${KEY}\n${KEY}`])(
    "registers both without a usable key (%j), and raises an alarm",
    async (value) => {
      vi.stubEnv("EGGHEAD_JOB_SYNC_SECRET", value);
      const { response, calls } = await run();

      expect(response.status).toBe(200);
      expect(calls.map((call) => [call.url, call.init?.headers])).toEqual([
        [BUILDER, {}],
        [WEBSITE, {}],
      ]);
      expect(lines[0]).toEqual(noKey);
      expect(lines).toHaveLength(3);
    },
  );

  it.each([undefined, "preview", "development"])(
    "off live (%j) it registers only itself, where it is configured, without our key",
    async (environment) => {
      vi.stubEnv("VERCEL_ENV", environment);
      const { calls } = await run();

      expect(calls.map((call) => [call.url, call.init?.headers])).toEqual([
        ["https://elsewhere.example.invalid/api/inngest", {}],
      ]);
      expect(lines).toEqual([fine("builder")]);
    },
  );

  it.each(["https://builder.egghead.io", "https://egghead-web.vercel.app/", "http://BUILDER.egghead.io"])(
    "off live it calls nothing when it is configured with the live address %s",
    async (configured) => {
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("COURSEBUILDER_URL", configured);
      const { response, calls } = await run();

      expect(response.status).toBe(200);
      expect(calls).toEqual([]);
      expect(lines).toEqual([["error", expect.stringMatching(/alert=job-sync-failed-builder$/)]]);
    },
  );

  it("refuses without the cron secret and logs nothing", async () => {
    requestHeaders.current = new Headers();
    const { response, calls } = await run();

    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
    expect(lines).toEqual([]);
  });
});
