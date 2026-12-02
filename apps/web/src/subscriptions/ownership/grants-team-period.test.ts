import { describe, expect, it, vi } from "vitest";
import { createTeamPeriodReader } from "../grants/team-period";

const current = Math.floor(Date.UTC(2026, 2, 31, 8) / 1000);
const previous = Math.floor(Date.UTC(2026, 1, 28, 8) / 1000);
function invoice(start = previous, end = current, subscription = "sub_synthetic") {
  return {
    id: "in_previous_synthetic",
    subscription,
    status: "paid",
    paid: true,
    lines: {
      has_more: false,
      data: [
        {
          id: "il_embedded_synthetic",
          type: "subscription",
          subscription,
          proration: false,
          period: { start, end },
        },
      ],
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
    expect(new Headers(init?.headers).get("Stripe-Version")).toBe("2024-06-20");
    await read("sub_synthetic", current);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("inspects the full bounded invoice history to prove the previous period", async () => {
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
  it("does not use proration or mismatched subscriptions", async () => {
    const prorated = invoice();
    for (const line of prorated.lines.data) line.proration = true;
    await Promise.all(
      [[prorated], [invoice(previous, current, "sub_other_synthetic")]].map(async (data) => {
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
  it("uses only paid history, including an invoice that was open before payment", async () => {
    await Promise.all(
      ["draft", "void", "uncollectible", "open"].map(async (status) => {
        const read = createTeamPeriodReader("synthetic", async () =>
          response([{ ...invoice(), status, paid: false }]),
        );
        expect(await read("sub_synthetic", current)).toEqual({
          kind: "refused",
          reason: "team_period_lineage_missing",
        });
      }),
    );
    expect(
      await createTeamPeriodReader("synthetic", async () => response())("sub_synthetic", current),
    ).toMatchObject({ kind: "proved" });
  });
  it("pages invoice lines before later invoices and checks ambiguity across pages", async () => {
    const incomplete = {
      ...invoice(),
      id: "in_incomplete_synthetic",
      lines: { ...invoice().lines, has_more: true },
    };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([incomplete], true))
      .mockResolvedValueOnce(Response.json({ data: invoice().lines.data, has_more: false }))
      .mockResolvedValueOnce(response());
    expect(
      await createTeamPeriodReader("synthetic", request)("sub_synthetic", current),
    ).toMatchObject({ kind: "proved", previousPeriodStart: previous });
    const lineRequest = request.mock.calls[1]?.[0];
    if (typeof lineRequest !== "string") throw new Error("Expected literal line URL");
    expect(lineRequest).toContain("/v1/invoices/in_incomplete_synthetic/lines?");
    expect(lineRequest).toContain("starting_after=il_embedded_synthetic");
    expect(request).toHaveBeenCalledTimes(3);
    const ambiguous = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([invoice()], true))
      .mockResolvedValueOnce(response([{ ...invoice(previous - 1), id: "in_second_synthetic" }]));
    expect(
      await createTeamPeriodReader("synthetic", ambiguous)("sub_synthetic", current),
    ).toMatchObject({ kind: "refused", reason: "team_period_lineage_ambiguous" });
  });
  it("fails closed at a finite page cap even if an incomplete answer was found", async () => {
    let page = 0;
    const request = vi.fn<typeof fetch>(async () =>
      response([{ ...invoice(), id: `in_page_synthetic_${++page}` }], true),
    );
    expect(
      await createTeamPeriodReader("synthetic", request)("sub_synthetic", current),
    ).toMatchObject({ kind: "refused", reason: "team_period_lineage_limit" });
    expect(request).toHaveBeenCalledTimes(5);
  });
  it("detects ambiguity in overflow invoice lines and caps endless line pages", async () => {
    const embedded = { ...invoice(), lines: { ...invoice().lines, has_more: true } };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([embedded]))
      .mockResolvedValueOnce(
        Response.json({ has_more: false, data: invoice(previous - 1).lines.data }),
      );
    expect(
      await createTeamPeriodReader("synthetic", request)("sub_synthetic", current),
    ).toMatchObject({ kind: "refused", reason: "team_period_lineage_ambiguous" });
    let number = 0;
    const endless = vi.fn<typeof fetch>(async () =>
      number++ === 0
        ? response([embedded])
        : Response.json({
            has_more: true,
            data: invoice().lines.data.map((line) =>
              Object.assign({}, line, { id: `il_more_${number}` }),
            ),
          }),
    );
    expect(
      await createTeamPeriodReader("synthetic", endless)("sub_synthetic", current),
    ).toMatchObject({ kind: "refused", reason: "team_period_lineage_limit" });
    expect(endless).toHaveBeenCalledTimes(5);
  });
  it("does not cache failed or refused lookups", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response());
    const read = createTeamPeriodReader("synthetic", request);
    await expect(read("sub_synthetic", current)).rejects.toThrow();
    expect(await read("sub_synthetic", current)).toMatchObject({ kind: "refused" });
    expect(await read("sub_synthetic", current)).toMatchObject({ kind: "proved" });
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("handles a paid plan switch boundary and refuses an unproved anchor reset", async () => {
    const switched = {
      ...invoice(),
      lines: {
        ...invoice().lines,
        data: invoice().lines.data.map((line) =>
          Object.assign({}, line, { price: { id: "price_previous_plan_synthetic" } }),
        ),
      },
    };
    expect(
      await createTeamPeriodReader("synthetic", async () => response([switched]))(
        "sub_synthetic",
        current,
      ),
    ).toMatchObject({ kind: "proved", previousPeriodStart: previous });
    expect(
      await createTeamPeriodReader("synthetic", async () =>
        response([invoice(previous, current + 86400)]),
      )("sub_synthetic", current),
    ).toMatchObject({ kind: "refused", reason: "team_period_lineage_missing" });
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
