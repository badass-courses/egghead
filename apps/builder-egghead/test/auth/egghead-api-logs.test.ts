import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NonRetriableError } from "inngest";

/**
 * The Rails API helpers log ids, statuses and field paths, never a person's
 * email, name, profile values or response headers (which can carry cookies).
 */

vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({
  db: {
    query: {
      users: {
        findFirst: async () => ({
          id: "builder-user-1",
          accounts: [{ provider: "egghead", access_token: "tok", expires_at: null }],
        }),
      },
    },
  },
}));

import { createEggheadUser, getEggheadUserByEmail, getEggheadUserProfile } from "../../src/lib/egghead/auth";

const EMAIL = "private.person@example.test";
const NAME = "Private Person";
const COOKIE = "_session_id=secret-cookie-value";

const logged: string[] = [];
const capture = (...args: unknown[]) => {
  logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
};

// Upstream status text is free text the server chose; it isn't logged.
const STATUS_TEXT = "Upstream Said Something About private.person";

const reply = (status: number, body: unknown) =>
  vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        statusText: STATUS_TEXT,
        headers: { "content-type": "application/json", "set-cookie": COOKIE },
      }),
  );

beforeEach(() => {
  vi.stubEnv("EGGHEAD_SUPPORT_BOT_TOKEN", "support-bot-test-token");
  logged.length = 0;
  for (const level of ["log", "info", "debug", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(capture);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const expectNoPii = () => {
  const all = logged.join("\n");
  for (const secret of [EMAIL, "private.person", NAME, COOKIE, "secret-cookie-value", STATUS_TEXT, "Upstream Said"]) {
    expect(all).not.toContain(secret);
  }
};

describe("egghead API logs carry no personal data", () => {
  it("a successful lookup by email returns the user and logs nothing", async () => {
    vi.stubGlobal("fetch", reply(200, { id: 42, email: EMAIL, name: NAME }));
    expect(await getEggheadUserByEmail(EMAIL)).toEqual({ id: 42, email: EMAIL, name: NAME });
    expect(logged).toEqual([]);
  });

  it("a failed lookup by email logs the status, not the headers or email", async () => {
    vi.stubGlobal("fetch", reply(503, { error: EMAIL }));
    const failure = getEggheadUserByEmail(EMAIL);
    await expect(failure).rejects.toThrow("Failed to get egghead user: 503");
    await expect(failure).rejects.not.toThrow("Upstream Said");
    expect(logged.join("\n")).toContain('"status":503');
    expectNoPii();
  });

  it("a failed profile fetch logs the user id and status code only", async () => {
    vi.stubGlobal("fetch", reply(502, {}));
    const failure = getEggheadUserProfile("builder-user-1");
    await expect(failure).rejects.toThrow("egghead profile fetch failed: 502");
    await expect(failure).rejects.toMatchObject({ name: "EggheadApiError", status: 502 });
    await expect(failure).rejects.not.toThrow("Upstream Said");
    expect(logged.join("\n")).toContain('"event":"egghead_profile_fetch_failed","userId":"builder-user-1","status":502}');
    expectNoPii();
  });

  it("a profile that fails the schema logs field paths, not the values", async () => {
    vi.stubGlobal("fetch", reply(200, { id: 42, email: [EMAIL], full_name: [NAME], name: [NAME] }));
    await expect(getEggheadUserProfile("builder-user-1")).rejects.toThrow("Failed to parse egghead profile");
    expect(logged.join("\n")).toContain("egghead_profile_parse_failed");
    expectNoPii();
  });
});

describe("lookup by email uses the scoped support bot", () => {
  it("sends the support bot token and asks only for the minimal view", async () => {
    const fetchMock = reply(200, { id: 42, email: EMAIL });
    vi.stubGlobal("fetch", fetchMock);
    await getEggheadUserByEmail(EMAIL);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("by_email=true&minimal=true");
    expect(url).not.toContain("support=true");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer support-bot-test-token");
  });

  it("fails loudly without calling Rails when the token is unset", async () => {
    vi.stubEnv("EGGHEAD_SUPPORT_BOT_TOKEN", "");
    const fetchMock = reply(200, {});
    vi.stubGlobal("fetch", fetchMock);
    const failure = getEggheadUserByEmail(EMAIL);
    await expect(failure).rejects.toThrow("EGGHEAD_SUPPORT_BOT_TOKEN is not set");
    await expect(failure).rejects.toBeInstanceOf(NonRetriableError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain('"alert":"egghead-support-bot-token-missing"');
    expectNoPii();
  });

  it.each([401, 403])("a %i stops retries and raises the token alert, with no personal data", async (status) => {
    vi.stubGlobal("fetch", reply(status, { error: EMAIL }));
    const failure = getEggheadUserByEmail(EMAIL);
    await expect(failure).rejects.toBeInstanceOf(NonRetriableError);
    await expect(failure).rejects.toThrow(`Failed to get egghead user: ${status}`);
    expect(logged.join("\n")).toContain('"alert":"egghead-support-bot-token-rejected"');
    expectNoPii();
  });

  it("a server error stays retryable and raises no token alert", async () => {
    vi.stubGlobal("fetch", reply(503, {}));
    const failure = getEggheadUserByEmail(EMAIL);
    await expect(failure).rejects.not.toBeInstanceOf(NonRetriableError);
    await expect(failure).rejects.toThrow("Failed to get egghead user: 503");
    expect(logged.join("\n")).not.toContain("egghead-support-bot-token-rejected");
  });
});

describe("creating a Rails user", () => {
  it("a failure names the status only, not the upstream's status text", async () => {
    vi.stubGlobal("fetch", reply(500, { error: EMAIL }));
    const failure = createEggheadUser(EMAIL);
    await expect(failure).rejects.toThrow("Failed to create egghead user: 500");
    await expect(failure).rejects.not.toThrow("Upstream Said");
  });
});
