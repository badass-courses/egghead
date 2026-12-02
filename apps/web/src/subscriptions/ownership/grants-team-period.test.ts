import { describe, expect, it, vi } from "vitest";
import { createTeamPeriodReader } from "../grants/team-period";

const current = Math.floor(Date.UTC(2026, 2, 31, 8) / 1000);
const previous = Math.floor(Date.UTC(2026, 1, 28, 8) / 1000);
function invoice(start = previous, end = current, subscription = "sub_synthetic") {
  return {
    id: "in_previous_synthetic",
    subscription,
    lines: {
      has_more: false,
      data: [{ type: "subscription", subscription, proration: false, period: { start, end } }],
    },
  };
}
function response(data = [invoice()], has_more = false) {
  return Response.json({ data, has_more });
}

describe("provider team period lineage", () => {
  it("uses actual month-end invoice lineage and only GETs the literal provider collection", async () => {
    const request = vi.fn<typeof fetch>(async () => response());
    const read = createTeamPeriodReader("synthetic_read_key", request);
    expect(await read("sub_synthetic", current)).toEqual({
      kind: "proved",
      previousPeriodStart: previous,
    });
    const [input, init] = request.mock.calls[0] ?? [];
    if (typeof input !== "string") throw new Error("Expected a literal provider URL");
    const url = new URL(input);
    expect(url.origin + url.pathname).toBe("https://api.stripe.com/v1/invoices");
    expect(url.searchParams.get("subscription")).toBe("sub_synthetic");
    expect(init).toMatchObject({ method: "GET", redirect: "error", cache: "no-store" });
    expect(init?.body).toBeUndefined();
    await read("sub_synthetic", current);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("paginates lazily to find the actual previous period", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([invoice(current, current + 86400)], true))
      .mockResolvedValueOnce(response());
    const result = await createTeamPeriodReader("synthetic", request)("sub_synthetic", current);
    expect(result).toEqual({ kind: "proved", previousPeriodStart: previous });
    const next = request.mock.calls[1]?.[0];
    if (typeof next !== "string") throw new Error("Expected a literal provider URL");
    expect(new URL(next).searchParams.get("starting_after")).toBe("in_previous_synthetic");
  });
  it("never substitutes a calendar estimate for missing prior billing history", async () => {
    expect(
      await createTeamPeriodReader("synthetic", async () => response([]))("sub_synthetic", current),
    ).toEqual({ kind: "refused", reason: "team_period_lineage_missing" });
  });
  it("does not use proration, mismatched subscription or incomplete lines", async () => {
    const prorated = invoice();
    for (const line of prorated.lines.data) line.proration = true;
    await Promise.all(
      [
        [prorated],
        [invoice(previous, current, "sub_other_synthetic")],
        [{ ...invoice(), lines: { ...invoice().lines, has_more: true } }],
      ].map(async (data) => {
        expect(
          await createTeamPeriodReader("synthetic", async () => response(data))(
            "sub_synthetic",
            current,
          ),
        ).toEqual({ kind: "refused", reason: "team_period_lineage_missing" });
      }),
    );
  });
  it("refuses ambiguous provider periods rather than choosing a longer member window", async () => {
    expect(
      await createTeamPeriodReader("synthetic", async () =>
        response([invoice(), { ...invoice(previous - 86400), id: "in_other_synthetic" }]),
      )("sub_synthetic", current),
    ).toEqual({ kind: "refused", reason: "team_period_lineage_ambiguous" });
  });
  it("HTTP errors, malformed pages and stalled cursors are retryable failures", async () => {
    await Promise.all(
      [
        async () => new Response(null, { status: 500 }),
        async () => Response.json({ data: "invalid" }),
        async () => response([], true),
      ].map(async (request) => {
        await expect(
          createTeamPeriodReader("synthetic", request)("sub_synthetic", current),
        ).rejects.toThrow();
      }),
    );
  });
});
