import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Device-code phishing: someone requests a code and sends an editor the
 * /activate link. The confirm step now shows when the code was requested and
 * when it expires, warns to confirm only a code your own terminal just showed
 * you, and sends a code that can't be confirmed straight to the failure page.
 */

const m = vi.hoisted(() => ({
  session: null as unknown,
  findFirst: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect:${to}`);
  }),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: m.redirect, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/server/auth", () => ({
  getServerAuthSession: async () => ({ session: m.session, ability: { can: () => false } }),
}));
vi.mock("@/db", () => ({ db: { query: { deviceVerifications: { findFirst: m.findFirst } } } }));
vi.mock("@/components/app/layout", () => ({
  Layout: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/trpc/react", () => ({
  api: { deviceVerification: { verify: { useMutation: () => ({ mutate: vi.fn() }) } } },
}));
vi.mock("@coursebuilder/ui", () => ({
  Button: ({ children }: { children: React.ReactNode }) => React.createElement("button", null, children),
}));

import Activate from "../../src/app/(user)/activate/page";
import Verify from "../../src/app/(user)/activate/_components/verifiy";
import { describeDeviceCodeTiming } from "../../src/lib/device-code-timing";

const NOW = new Date("2026-12-15T18:00:00.000Z");
const at = (minutes: number, seconds = 0) => new Date(NOW.getTime() + minutes * 60_000 + seconds * 1000);
const editor = { user: { id: "u1", roles: [{ id: "c", name: "contributor" }] }, expires: "" };
const open = (userCode = "happy-cat-42") => Activate({ searchParams: Promise.resolve({ user_code: userCode }) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  m.session = editor;
});

describe("describeDeviceCodeTiming", () => {
  it.each([
    [at(0, -20), at(9, 40), "just now", "in 10 minutes"],
    [at(-1), at(9), "1 minute ago", "in 9 minutes"],
    [at(-2, -30), at(7, 30), "2 minutes ago", "in 8 minutes"],
    [at(-9, -50), at(0, 10), "9 minutes ago", "in 1 minute"],
    [at(1), at(11), "just now", "in 11 minutes"],
  ])("requested %s, expires %s", (createdAt, expires, requested, expiresText) => {
    expect(describeDeviceCodeTiming({ createdAt, expires }, NOW)).toEqual({
      state: "open",
      requested,
      expires: expiresText,
    });
  });

  it("has no request time for a row without createdAt", () => {
    expect(describeDeviceCodeTiming({ createdAt: null, expires: at(4) }, NOW)).toEqual({
      state: "open",
      requested: null,
      expires: "in 4 minutes",
    });
  });

  it.each([at(0), at(-1)])("is expired at or past %s", (expires) => {
    expect(describeDeviceCodeTiming({ createdAt: at(-10), expires }, NOW)).toEqual({ state: "expired" });
  });
});

describe("/activate confirm step", () => {
  it("passes the code's age and expiry to the confirm card", async () => {
    m.findFirst.mockResolvedValue({ userCode: "happy-cat-42", createdAt: at(-2), expires: at(8), verifiedAt: null });
    const page = await open();
    expect(m.redirect).not.toHaveBeenCalled();
    expect(React.isValidElement(page)).toBe(true);
    const card = React.isValidElement<{ children: React.ReactElement }>(page) ? page.props.children : null;
    expect(card?.type).toBe(Verify);
    expect(card?.props).toEqual({ userCode: "happy-cat-42", requested: "2 minutes ago", expires: "in 8 minutes" });
  });

  it.each([
    ["an unknown code", undefined, "No verification found."],
    ["an already-confirmed code", { createdAt: at(-2), expires: at(8), verifiedAt: at(-1) }, "Device already verified."],
    ["an expired code", { createdAt: at(-11), expires: at(-1), verifiedAt: null }, "Code expired."],
  ])("sends %s to the failure page before any confirm button", async (_label, row, message) => {
    m.findFirst.mockResolvedValue(row);
    await expect(open()).rejects.toThrow(`redirect:/activate/failure?message=${message}`);
  });

  it("still refuses a non-editor before looking the code up", async () => {
    m.session = { user: { id: "u2", roles: [{ id: "u", name: "user" }] }, expires: "" };
    await expect(open()).rejects.toThrow("Only builder editors can activate a device.");
    expect(m.findFirst).not.toHaveBeenCalled();
  });

  it("the card shows the age, the expiry and the warning", () => {
    const html = renderToStaticMarkup(
      React.createElement(Verify, { userCode: "happy-cat-42", requested: "2 minutes ago", expires: "in 8 minutes" }),
    );
    expect(html).toContain("happy-cat-42");
    expect(html).toContain("Requested 2 minutes ago, expires in 8 minutes.");
    expect(html).toContain("Only confirm a code your own terminal just showed you.");
    expect(html).toContain('role="alert"');
  });

  it("without a request time, the card shows the expiry and the warning", () => {
    const html = renderToStaticMarkup(
      React.createElement(Verify, { userCode: "happy-cat-42", requested: null, expires: "in 4 minutes" }),
    );
    expect(html).toContain("Expires in 4 minutes.");
    expect(html).not.toContain("Requested");
    expect(html).toContain("Only confirm a code your own terminal just showed you.");
  });
});
