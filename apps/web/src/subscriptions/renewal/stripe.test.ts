import { describe, expect, it } from "vitest";
import { renewalStripeSubscriptions, renewalStripeWindow } from "./stripe";
import { renewalDay } from "./policy";

const repeated: typeof fetch = async () =>
  Response.json({ data: [{ id: "sub_synthetic" }], has_more: true });
const failed: typeof fetch = async () => new Response("sensitive provider body", { status: 400 });

describe("Stripe date-bounded read scope", () => {
  it.each(["2026-02-21", "2026-10-17", "2026-12-20"])(
    "envelope contains the entire Chicago target day for %s",
    (day) => {
      const window = renewalStripeWindow(day);
      const midnightUtc = Date.parse(`${renewalDay(day)}T00:00:00Z`) / 1000;
      expect(window.from).toBe(midnightUtc);
      expect(window.to).toBe(midnightUtc + 30 * 3600);
    },
  );
  it("GET-only, pinned version, fresh pages, bounded date filters and cursor", async () => {
    const calls: { url: URL; init: RequestInit | undefined }[] = [];
    const request: typeof fetch = async (input, init) => {
      if (typeof input !== "string") throw new Error("Expected URL string");
      calls.push({ url: new URL(input), init });
      return Response.json(
        calls.length === 1
          ? { data: [{ id: "sub_synthetic_page1" }], has_more: true }
          : { data: [{ id: "sub_synthetic_page2" }], has_more: false },
      );
    };
    const rows = await renewalStripeSubscriptions("synthetic-key", request)("2026-02-21");
    expect(rows).toHaveLength(2);
    expect(calls.map((call) => call.url.searchParams.get("starting_after"))).toEqual([
      null,
      "sub_synthetic_page1",
    ]);
    const first = calls[0];
    if (!first) throw new Error("Missing request");
    expect(first.url.searchParams.get("current_period_end[gte]")).toBe(
      String(renewalStripeWindow("2026-02-21").from),
    );
    expect(first.url.searchParams.get("current_period_end[lt]")).toBe(
      String(renewalStripeWindow("2026-02-21").to),
    );
    expect(first.init?.method).toBe("GET");
    expect(first.init?.cache).toBe("no-store");
    expect(first.init?.redirect).toBe("error");
    expect(first.init?.headers).toEqual({
      Authorization: "Bearer synthetic-key",
      "Stripe-Version": "2024-06-20",
    });
  });
  it("refuses a repeated cursor or failed provider without logging its body", async () => {
    await expect(
      renewalStripeSubscriptions("synthetic-key", repeated)("2026-02-21"),
    ).rejects.toThrow("no progress");

    await expect(renewalStripeSubscriptions("synthetic-key", failed)("2026-02-21")).rejects.toThrow(
      "list unavailable",
    );
  });
});
