import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compareGrantEnds,
  compareWithStripe,
  prepareComparison,
  readCompareRows,
  readRunningPlans,
  type RunningPlan,
} from "../grants/compare-stripe";
import type { PayerEvidence } from "../grants/payer-evidence";
import * as snapshots from "../grants/read-snapshot";
import { createShadowStripeReader } from "../shadow/stripe-reader";

const NOW = 1_800_000_000;
const HOUR = 3600;
const END = NOW + 300 * 24 * HOUR;

const itemsOf = (product: string | undefined) => ({
  data: [{ price: { id: "price_fixture", product } }],
});
const eggheadProduct = EGGHEAD_STRIPE_CATALOGUE.products[0];
const paid = { status: "paid", billing_reason: "subscription_cycle" };

const plan = (id: string, change: Partial<RunningPlan> = {}): RunningPlan => ({
  id: `sub_${id}`,
  status: "active",
  current_period_end: END,
  latest_invoice: paid,
  metadata: {},
  items: itemsOf(eggheadProduct),
  ...change,
});
const grant = (
  sourceId: string,
  expiresAt: number | null,
  id = `grant-${sourceId}`,
  holder: { user?: string | null; seat?: string; payerEvidence?: PayerEvidence } = {},
) => ({
  id,
  sourceId,
  beneficiary: JSON.stringify([
    holder.user === undefined ? id : holder.user,
    "org",
    holder.seat ?? null,
  ]),
  expiresAt,
  deleted: false,
  payerEvidence: holder.payerEvidence ?? ("not-owner" as const),
});
const noRows = async () => ({
  map: new Map<string, string>(),
  grants: [],
  adoptedSourceIds: new Set<string>(),
  newSitePlanIds: new Set<string>(),
});
/** The reader only sends strings. */
const queryOf = (input: unknown) => {
  if (typeof input !== "string") throw new Error("Expected a string URL");
  return new URL(input).searchParams;
};
const compareOne = (
  running: RunningPlan,
  grants: ReturnType<typeof grant>[],
  adopted: string[] = [],
) =>
  compareGrantEnds({
    running: [running],
    map: new Map([[running.id, "1"]]),
    grants,
    adoptedSourceIds: new Set(adopted),
    newSitePlanIds: new Set(),
    now: NOW,
  }).plans[0];

describe("comparing one mapped plan", () => {
  it.each([
    { name: "the same end", ours: END, group: "upToDate" },
    { name: "a later end", ours: END + HOUR, group: "upToDate" },
    { name: "exactly an hour earlier", ours: END - HOUR, group: "upToDate" },
    { name: "more than an hour earlier", ours: END - HOUR - 1, group: "behind" },
    { name: "a grant without an end", ours: null, group: "upToDate" },
    { name: "a grant that has ended", ours: NOW, group: "behind" },
  ])("$name: $group", ({ ours, group }) => {
    expect(compareOne(plan("a"), [grant("1", ours)])?.group).toBe(group);
  });

  it("a plan without a grant, or with a deleted one, is behind", () => {
    expect(compareOne(plan("a"), [])).toMatchObject({ group: "behind", ourEnd: "none" });
    expect(compareOne(plan("a"), [{ ...grant("1", END), deleted: true }])).toMatchObject({
      group: "behind",
      ourEnd: "none",
    });
    expect(compareOne(plan("a"), [grant("2", END)])).toMatchObject({ group: "behind" });
  });

  it("a grant that has ended counts as none, and is listed beside a right one", () => {
    expect(compareOne(plan("a"), [grant("1", NOW)])).toMatchObject({ ourEnd: "none" });
    expect(compareOne(plan("a"), [grant("1", NOW, "ended"), grant("1", END)])).toMatchObject({
      group: "upToDate",
      earlierGrantIds: ["ended"],
    });
  });

  it.each([
    { name: "still open", ends: NOW + HOUR },
    { name: "already over", ends: NOW - HOUR },
  ])("the owner's own grant is behind although the team's are right: $name", ({ ends }) => {
    const grants = [
      grant("1", END, "team", { user: null }),
      grant("1", ends, "owner", { payerEvidence: "owner" }),
      grant("1", END, "colleague", { payerEvidence: "not-owner" }),
    ];
    expect(compareOne(plan("a"), grants)).toMatchObject({
      group: "behind",
      ownerBehind: "proven",
      ourEnd: END,
      earlierGrantIds: ["owner"],
    });
    expect(compareOne(plan("a", { status: "past_due" }), grants)?.group).toBe("pastDue");
    expect(compareOne(plan("a"), grants, ["1"])?.group).toBe("adoptedTeam");
  });

  it("an owner's old row under another seat is no fault once their latest one is right", () => {
    const owner = { user: "u1", payerEvidence: "owner" } as const;
    const rows = [grant("1", NOW - HOUR, "old", owner), grant("1", END, "new", owner)];
    for (const grants of [rows, rows.toReversed()])
      expect(compareOne(plan("a"), grants)).toMatchObject({
        group: "upToDate",
        ownerBehind: "no",
        earlierGrantIds: [],
      });
    // The proof may be on the old row only: it is still the same person.
    const unproved = [
      grant("1", NOW - HOUR, "old", owner),
      grant("1", NOW + HOUR, "new", { user: "u1", payerEvidence: "unknown" }),
      grant("1", END, "colleague"),
    ];
    for (const grants of [unproved, unproved.toReversed()])
      expect(compareOne(plan("a"), grants)).toMatchObject({
        group: "behind",
        ownerBehind: "proven",
        earlierGrantIds: ["new"],
      });
  });

  it("an owner without a grant of their own is no fault: they may have no seat", () => {
    const member = grant("1", END, "member", { payerEvidence: "not-owner" });
    expect(compareOne(plan("a"), [member])).toMatchObject({
      group: "upToDate",
      ownerBehind: "no",
    });
    // Named as a limit in the README: a deleted grant can be a seat they gave up.
    const deleted = { ...grant("1", END, "owner", { payerEvidence: "owner" }), deleted: true };
    expect(compareOne(plan("a"), [member, deleted])?.group).toBe("upToDate");
  });

  it("somebody who may be the owner is behind, unless another one is the proven owner", () => {
    const maybe = grant("1", NOW + HOUR, "maybe", { payerEvidence: "unknown" });
    const colleague = grant("1", END, "colleague");
    const found = { group: "behind", ownerBehind: "possible", earlierGrantIds: ["maybe"] };
    expect(compareOne(plan("a"), [maybe, colleague])).toMatchObject(found);
    expect(compareOne(plan("a", { status: "past_due" }), [maybe, colleague])?.group).toBe(
      "pastDue",
    );
    const listed = { group: "upToDate", ownerBehind: "no", earlierGrantIds: ["maybe"] };
    const owner = grant("1", END, "owner", { payerEvidence: "owner" });
    expect(compareOne(plan("a"), [maybe, colleague, owner])).toMatchObject(listed);
    // Their other seat can't settle it, in either order.
    const seats = [
      grant("1", NOW - HOUR, "old", { user: "u1", payerEvidence: "unknown" }),
      grant("1", NOW + HOUR, "maybe", { user: "u1" }),
    ];
    for (const rows of [seats, seats.toReversed()])
      expect(compareOne(plan("a"), [...rows, colleague])).toMatchObject(found);
  });

  it("the team's own grant is nobody's, so it can't be the owner's", () => {
    const team = grant("1", NOW + HOUR, "team", { user: null, payerEvidence: "unknown" });
    expect(compareOne(plan("a"), [team, grant("1", END)])).toMatchObject({
      group: "upToDate",
      ownerBehind: "no",
      earlierGrantIds: ["team"],
    });
  });

  it("two memberships without a user are two holders", () => {
    const seat = (id: string, ends: number) =>
      grant("1", ends, id, { user: null, seat: id, payerEvidence: "unknown" });
    expect(compareOne(plan("a"), [seat("s1", END), seat("s2", NOW + HOUR)])).toMatchObject({
      group: "behind",
      ownerBehind: "possible",
      earlierGrantIds: ["s2"],
    });
  });

  it("past due plans, trials, unpaid invoices and adopted teams have their own group", () => {
    const early = [grant("1", NOW + HOUR)];
    expect(compareOne(plan("a", { status: "past_due" }), early)?.group).toBe("pastDue");
    expect(compareOne(plan("a", { status: "trialing" }), early)?.group).toBe("trialing");
    for (const status of ["open", "draft", "void", null])
      expect(
        compareOne(
          plan("a", { latest_invoice: { status, billing_reason: "subscription_update" } }),
          early,
        ),
      ).toMatchObject({ group: "invoiceNotPaid", billingReason: "subscription_update" });
    expect(compareOne(plan("a"), [], ["1"])?.group).toBe("adoptedTeam");
    expect(compareOne(plan("a"), [], ["2"])?.group).toBe("behind");
    expect(compareOne(plan("a", { latest_invoice: null }), early)?.group).toBe("behind");
  });

  it("the latest grant decides, and an earlier one beside it is only listed", () => {
    const grants = [grant("1", NOW + HOUR, "early"), grant("1", END, "right")];
    expect(compareOne(plan("a"), grants)).toMatchObject({
      group: "upToDate",
      ourEnd: END,
      earlierGrantIds: ["early"],
    });
    expect(compareOne(plan("a"), [grant("1", NOW + HOUR), grant("1", null, "x")])).toMatchObject({
      group: "upToDate",
      ourEnd: "no end",
    });
  });
});

it("counts each group, and plans and grants without a map row", () => {
  const { counts, plans, unmappedPlans, unmappedSources } = compareGrantEnds({
    running: [
      plan("right"),
      plan("short"),
      plan("none"),
      plan("retry", { status: "past_due" }),
      plan("closed", { status: "past_due" }),
      plan("owner"),
      plan("maybe"),
      plan("unmapped"),
      plan("unmappedLate", { status: "past_due" }),
      plan("sold"),
      plan("foreign", { items: itemsOf("prod_other") }),
      plan("elsewhere", { metadata: { site: "other.example.test", note: "private" } }),
      plan("unreadable", { items: { data: [{}] } }),
    ],
    map: new Map([
      ["sub_right", "1"],
      ["sub_short", "2"],
      ["sub_none", "3"],
      ["sub_retry", "4"],
      ["sub_ended", "5"],
      ["sub_owner", "6"],
      ["sub_maybe", "7"],
      ["sub_closed", "12"],
    ]),
    grants: [
      grant("1", END),
      grant("2", NOW + HOUR),
      grant("4", NOW + HOUR),
      grant("12", NOW),
      grant("6", END, "colleague"),
      grant("6", NOW, "owner", { payerEvidence: "owner" }),
      grant("7", END, "other"),
      grant("7", NOW, "maybe", { payerEvidence: "unknown" }),
      grant("8", NOW + HOUR, "open"),
      grant("8", NOW, "over"),
      grant("9", NOW),
      grant("10", null),
      { ...grant("11", END), deleted: true },
    ],
    adoptedSourceIds: new Set(),
    newSitePlanIds: new Set(["sub_sold"]),
    now: NOW,
  });
  expect(counts).toEqual({
    mapped: 8,
    running: 7,
    groups: { upToDate: 1, behind: 4, pastDue: 2, trialing: 0, invoiceNotPaid: 0, adoptedTeam: 0 },
    behindWithoutOpenGrant: 1,
    pastDueWithoutOpenGrant: 1,
    behindOwnerOnly: 1,
    behindOwnerUnknown: 1,
    plansWithEarlierGrants: 2,
    plansWithoutMapRow: { newSite: 1, otherProduct: 3, unexplained: 2 },
    sourcesWithoutMapRow: { all: 3, withOpenGrant: 2 },
  });
  expect(plans.map((row) => row.stripeSubscriptionId)).not.toContain("sub_unmapped");
  const price = "price_fixture";
  expect(unmappedPlans.map((row) => [row.stripeSubscriptionId, row.reason, row.soldAs])).toEqual([
    ["sub_unmapped", "unexplained", null],
    ["sub_unmappedLate", "unexplained", null],
    ["sub_sold", "newSite", null],
    ["sub_foreign", "otherProduct", { site: null, items: [{ price, product: "prod_other" }] }],
    [
      "sub_elsewhere",
      "otherProduct",
      { site: "other.example.test", items: [{ price, product: eggheadProduct }] },
    ],
    ["sub_unreadable", "otherProduct", { site: null, items: null }],
  ]);
  expect(unmappedSources).toEqual([
    { sourceId: "8", open: true, grantIds: ["open", "over"] },
    { sourceId: "9", open: false, grantIds: ["grant-9"] },
    { sourceId: "10", open: true, grantIds: ["grant-10"] },
  ]);
});

describe("reading Stripe", () => {
  it("asks for each running status with the invoice, page by page", async () => {
    const asked: string[] = [];
    const request: typeof fetch = async (input) => {
      const query = queryOf(input);
      expect(query.get("expand[]")).toBe("data.latest_invoice");
      const after = query.get("starting_after");
      asked.push(`${query.get("status")}${after ? ` after ${after}` : ""}`);
      const first = query.get("status") === "active" && !after;
      return Response.json({ data: [plan(first ? "a" : `${asked.length}`)], has_more: first });
    };
    const running = await readRunningPlans(createShadowStripeReader("synthetic", request));
    expect(asked).toEqual(["past_due", "trialing", "active", "active after sub_a", "past_due"]);
    expect(running).toHaveLength(5);
  });

  it("a plan that changes between two lists counts once, as last seen", async () => {
    let pastDueReads = 0;
    const running = await readRunningPlans({
      subscriptions: async (_customer, filter) => {
        if (filter?.status === "active") return [plan("a")];
        if (filter?.status !== "past_due") return [];
        pastDueReads += 1;
        return pastDueReads === 2 ? [plan("a", { status: "past_due" })] : [];
      },
    });
    expect(running).toEqual([plan("a", { status: "past_due" })]);
  });

  it.each([
    ["the request fails", async () => Promise.reject(new Error("sub_private 500"))],
    ["an invoice isn't expanded", async () => [{ ...plan("a"), latest_invoice: "in_1" }]],
    ["the period is missing", async () => [{ ...plan("a"), current_period_end: null }]],
  ])("not compared when %s", async (_name, subscriptions) => {
    const rows = vi.fn();
    await expect(compareWithStripe({ stripe: { subscriptions }, rows })).rejects.toMatchObject({
      name: "NotCompared",
      stage: "stripe",
      message: "Grants were not compared with Stripe: stripe",
    });
    expect(rows).not.toHaveBeenCalled();
  });

  it("not compared when the last page fails", async () => {
    const request: typeof fetch = async (input) =>
      queryOf(input).has("starting_after")
        ? new Response("sub_private", { status: 400 })
        : Response.json({ data: [plan("a")], has_more: true });
    await expect(
      compareWithStripe({
        stripe: createShadowStripeReader("synthetic", request),
        rows: vi.fn(),
      }),
    ).rejects.toMatchObject({ stage: "stripe" });
  });

  it("not compared when no mapped plan runs, or our rows can't be read", async () => {
    const stripe = { subscriptions: async () => [plan("a")] };
    await expect(compareWithStripe({ stripe, rows: noRows })).rejects.toMatchObject({
      stage: "no_running_plans",
    });
    await expect(
      compareWithStripe({ stripe, rows: async () => Promise.reject(new Error("private")) }),
    ).rejects.toMatchObject({ stage: "database" });
  });
});

describe("the command", () => {
  const reader = "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead";
  const env = { STRIPE_SHADOW_READ_KEY: "synthetic", GRANT_REPLAY_CB_READER_URL: reader };
  let directory = "";
  let stripePlans: RunningPlan[] = [];
  let marked: unknown[] = [];
  let sold: unknown[] = [];
  const sql: string[] = [];
  beforeEach(async () => {
    directory = await mkdtemp(
      join(process.env["TMPDIR"] || join(homedir(), ".cache"), "grant-compare-"),
    );
    stripePlans = [plan("a"), plan("b")];
    marked = [];
    sold = [];
    sql.length = 0;
    vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
    vi.stubGlobal("fetch", async (input: string) =>
      Response.json({
        data: stripePlans.filter((row) => row.status === new URL(input).searchParams.get("status")),
        has_more: false,
      }),
    );
    const connection = {
      query: async (text: string) => {
        sql.push(text);
        if (text.includes("egghead_MerchantSubscription")) return [sold, []];
        return [
          text.includes("GrantSubscriptionMap")
            ? [
                { stripeSubscriptionId: "sub_a", sourceId: "1" },
                { stripeSubscriptionId: "sub_b", sourceId: "2" },
              ]
            : marked,
          [],
        ];
      },
      end: vi.fn(async () => undefined),
    };
    vi.spyOn(mysql, "createConnection").mockResolvedValue(
      Object.assign(Object.create(null), connection),
    );
    vi.spyOn(snapshots, "readImportedGrants").mockResolvedValue([
      {
        ...grant("1", END),
        beneficiary: JSON.stringify(["user", "org", "seat"]),
        organizationGrant: false,
        teamBilling: false,
      },
    ]);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });
  const run = async (name: string) => {
    const out = join(directory, name);
    const code = await (await prepareComparison(env, out)).run();
    return { code, out, printed: vi.mocked(console.info).mock.calls.flat().join("\n") };
  };

  it("exits 2 for a plan that is behind, prints counts only and saves the ids privately", async () => {
    const { code, out, printed } = await run("behind.json");
    expect(code).toBe(2);
    expect(JSON.parse(printed)).toMatchObject({
      name: "subscription.grants.compared",
      running: 2,
      groups: { upToDate: 1, behind: 1 },
    });
    expect(printed).not.toContain("sub_");
    const saved: unknown = JSON.parse(await readFile(out, "utf8"));
    expect(saved).toMatchObject({
      plans: [
        {
          stripeSubscriptionId: "sub_b",
          sourceId: "2",
          ourEnd: "none",
          stripeEnd: new Date(END * 1000).toISOString(),
        },
      ],
    });
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect(sql.every((text) => text.startsWith("SELECT "))).toBe(true);
  });

  it("exits 0 when only known reasons are left, and still lists them", async () => {
    stripePlans = [plan("a"), plan("b", { status: "past_due" })];
    const { code, out } = await run("fine.json");
    expect(code).toBe(0);
    expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
      counts: { groups: { pastDue: 1 } },
      plans: [{ stripeSubscriptionId: "sub_b", group: "pastDue" }],
    });
  });

  it("exits 2 for a running plan without a map row, unless the new site sold it", async () => {
    stripePlans = [plan("a"), plan("unmapped")];
    const { code, out, printed } = await run("unmapped.json");
    expect(code).toBe(2);
    expect(printed).toContain('"behind":0');
    expect(printed).toContain('"unexplained":1');
    expect(printed).not.toContain("sub_");
    expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({
      plansWithoutMapRow: [
        {
          stripeSubscriptionId: "sub_unmapped",
          reason: "unexplained",
          stripeEnd: new Date(END * 1000).toISOString(),
        },
      ],
      sourcesWithoutMapRow: [],
    });
    sold = [{ identifier: "sub_unmapped", fields: { ownerId: "user", seats: 1 } }];
    expect((await run("sold.json")).code).toBe(0);
  });

  it("a team handed back to Rails isn't the new site's plan any more", async () => {
    const record = {
      state: "adopted",
      source: "rails_account_subscription",
      sourceId: "2",
      organizationId: "org",
      adoptedAt: 1,
      releasedAt: null,
      closedGrants: [{ id: "team-grant", userId: null }],
      clearedMemberships: [],
    };
    const soldWith = async (fields: unknown) => {
      sold = [{ identifier: "sub_team", fields }];
      return [...(await readCompareRows(reader)).newSitePlanIds];
    };
    const released = { handover: { ...record, state: "released", releasedAt: 2 } };
    expect(await soldWith({ handover: record })).toEqual(["sub_team"]);
    expect(await soldWith(null)).toEqual(["sub_team"]);
    expect(await soldWith(released)).toEqual([]);
    expect(await soldWith(JSON.stringify(released))).toEqual([]);
    expect(await soldWith({ handover: { state: "adopted" } })).toEqual([]);
  });

  it("reads an adopted team by its marker, and a broken marker means not compared", async () => {
    const handover = { state: "adopted", sourceId: "2", organizationId: "org" };
    marked = [{ organizationId: "org", fields: JSON.stringify({ handover }) }];
    expect((await readCompareRows(reader)).adoptedSourceIds).toEqual(new Set(["2"]));
    expect((await run("adopted.json")).code).toBe(0);
    marked = [{ organizationId: "other", fields: { handover } }];
    expect((await run("broken.json")).code).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({ name: "subscription.grants.not_compared", stage: "database" }),
    );
  });

  it("exits 1 when Stripe refuses, and prints none of its answer", async () => {
    vi.stubGlobal("fetch", async () => new Response("sub_private", { status: 401 }));
    const { code, printed } = await run("refused.json");
    expect(code).toBe(1);
    expect(printed).toBe("");
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [JSON.stringify({ name: "subscription.grants.not_compared", stage: "stripe" })],
    ]);
  });

  it("refuses a missing setting or an existing file before it reads anything", async () => {
    await run("once.json");
    const before = await readFile(join(directory, "once.json"), "utf8");
    vi.mocked(mysql.createConnection).mockClear();
    const refused = { name: "NotCompared", stage: "configuration" };
    await expect(prepareComparison(env, join(directory, "once.json"))).rejects.toMatchObject(
      refused,
    );
    await expect(prepareComparison(env, undefined)).rejects.toMatchObject(refused);
    await expect(
      prepareComparison({ ...env, STRIPE_SHADOW_READ_KEY: undefined }, join(directory, "new.json")),
    ).rejects.toMatchObject(refused);
    expect(await readFile(join(directory, "once.json"), "utf8")).toBe(before);
    expect(mysql.createConnection).not.toHaveBeenCalled();
  });
});
