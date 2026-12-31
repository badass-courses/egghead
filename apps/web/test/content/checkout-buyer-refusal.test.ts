import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SignupRouteReaders } from "../../src/signup/signup-route";

// Who may start a signed-in checkout in production, and what a refusal logs.
// Routing is the real one; only its reads and the buyer's own rows are made up.
const f = vi.hoisted(() => ({
  account: vi.fn<() => Promise<unknown[]>>(),
  suppressed: vi.fn<() => Promise<boolean>>(),
  /** On the block list, lifted or not. */
  listed: vi.fn<() => Promise<boolean>>(),
  held: vi.fn<() => Promise<boolean>>(),
  current: vi.fn<() => Promise<unknown>>(),
  access: vi.fn<() => Promise<boolean>>(),
  oldSite: vi.fn<() => Promise<boolean>>(),
  readers: vi.fn<() => SignupRouteReaders>(),
}));
vi.mock("../../src/subscriptions/production", () => ({ productionWriterRequested: () => true }));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: f.account }) }) }),
  }),
}));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: vi.fn(),
  getMembershipSqlClient: vi.fn(),
}));
vi.mock("../../src/access/erasure-suppression", () => ({
  runtimeSuppressionCheck: (purpose: string) => (purpose === "send" ? f.listed : f.suppressed),
}));
vi.mock("../../src/signup/native-signup-runtime", () => ({ buyerHasHeldPayment: f.held }));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: f.current,
  hasLibraryAccess: f.access,
}));
vi.mock("../../src/subscriptions/imported-billing", () => ({ paysOnOldSite: f.oldSite }));
vi.mock("../../src/signup/signup-route", async (original) => ({
  ...(await original<object>()),
  mysqlSignupRouteReaders: f.readers,
}));
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";
import { membershipBuyerRefusal } from "../../src/subscriptions/checkout";
import { EndedPlanUnreadError } from "../../src/subscriptions/pilot";

const email = "buyer@example.invalid";
const user = { id: "user-synthetic", email };
const verified = new Date("2026-12-01T00:00:00Z");
/** Made here, by a purchase or a team invite: no Rails id. */
const native = { email, verified, railsUserId: null };
const imported = { ...native, railsUserId: "105" };

type Known = {
  live?: boolean;
  ids?: readonly string[];
  suppressed?: boolean;
  lifted?: boolean;
  /** The account the address belongs to, as routing reads it. */
  account?: boolean;
  heldByOther?: boolean;
  completedAt?: number;
  failing?: boolean;
  /** The index is sealed. Asked about a marked address: does the old plan run? */
  sealed?: () => Promise<boolean>;
};
function readers(known: Known = {}): SignupRouteReaders {
  const { sealed } = known;
  return {
    ...(sealed && {
      seal: {
        run: async () => ({ seq: 1, completedAt: 0, keyFingerprint: "fixture" }),
        hasRunningOldPlan: sealed,
        releasedRailsIds: async () => new Set(),
      },
    }),
    isSuppressed: async () => {
      if (known.failing) throw new Error("lost buyer@example.invalid");
      return known.suppressed ?? false;
    },
    isLifted: async () => known.lifted ?? false,
    cbUserExists: async () => known.account ?? true,
    isFormerAddress: async () => false,
    railsIdHeldByOtherCbUser: async () => known.heldByOther ?? false,
    legacyIndex: {
      newestCompletedRun: async () => ({
        seq: 1,
        completedAt: known.completedAt ?? Date.now() - 60_000,
        keyFingerprint: "fixture",
      }),
      keyFingerprint: async () => "fixture",
      lookup: async () =>
        (known.ids ?? []).map((id) => ({
          railsUserId: parseRailsUserId(id),
          hasLiveRailsSubscription: known.live ?? false,
        })),
    },
  };
}

const warnings = vi.fn();
const errors = vi.fn();
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(warnings);
  vi.spyOn(console, "error").mockImplementation(errors);
  f.account.mockResolvedValue([native]);
  f.suppressed.mockResolvedValue(false);
  f.listed.mockResolvedValue(false);
  f.held.mockResolvedValue(false);
  f.current.mockResolvedValue(null);
  f.access.mockResolvedValue(false);
  f.oldSite.mockResolvedValue(false);
  f.readers.mockReturnValue(readers());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

/** The refusal, its one log line, and nothing about the buyer in any line. */
async function expectRefused(reason: string, cause: string, buyer = user) {
  expect(await membershipBuyerRefusal(buyer)).toEqual({ status: "refused", reason });
  const refusals = warnings.mock.calls.filter(([line]) =>
    String(line).includes("checkout-refused"),
  );
  expect(refusals).toEqual([
    [`[egghead-subscriptions] warning=checkout-refused ${JSON.stringify({ reason, cause })}`],
  ]);
  const logged = JSON.stringify([warnings.mock.calls, errors.mock.calls]);
  for (const value of [email, "buyer", user.id, "105"]) expect(logged).not.toContain(value);
}

it("sells to a confirmed account the old site never had", async () => {
  expect(await membershipBuyerRefusal(user)).toBeNull();
  expect(warnings).not.toHaveBeenCalled();
});
it("sells to one whose address has an old-site account without a running plan", async () => {
  f.readers.mockReturnValue(readers({ ids: ["105"] }));
  expect(await membershipBuyerRefusal(user)).toBeNull();
});
it("sells to one whose suppressed address was lifted, and not when the old site still bills it", async () => {
  const lifted = { suppressed: true, lifted: true };
  f.readers.mockReturnValue(readers(lifted));
  expect(await membershipBuyerRefusal(user)).toBeNull();
  f.readers.mockReturnValue(readers({ ...lifted, ids: ["105"], live: true }));
  await expectRefused("billing-elsewhere", "live_rails_subscription");
});
it("sells to an imported account as before, without asking by address", async () => {
  f.account.mockResolvedValue([imported]);
  f.readers.mockReturnValue(readers({ failing: true }));
  expect(await membershipBuyerRefusal(user)).toBeNull();
  expect(f.readers).not.toHaveBeenCalled();
});

it("asks by address too when the account's address was blocked, because the import left it out", async () => {
  f.account.mockResolvedValue([imported]);
  f.listed.mockResolvedValue(true);
  const lifted = { suppressed: true, lifted: true, ids: ["105"] };
  f.readers.mockReturnValue(readers(lifted));
  expect(await membershipBuyerRefusal(user)).toBeNull();
  f.readers.mockReturnValue(readers({ ...lifted, live: true }));
  await expectRefused("billing-elsewhere", "live_rails_subscription");
});

it.each<[string, Known, string]>([
  ["the old site still bills this address", { ids: ["105"], live: true }, "billing-elsewhere"],
  ["the index is too old to trust", { completedAt: 0 }, "checkout-retry"],
])("refuses an account without a Rails id when %s", async (_name, known, reason) => {
  f.readers.mockReturnValue(readers(known));
  await expectRefused(reason, known.live ? "live_rails_subscription" : "index_unavailable");
});
it.each<[string, Known]>([
  ["ambiguous_index", { ids: ["105", "106"] }],
  ["rails_id_already_linked", { ids: ["105"], heldByOther: true }],
  ["suppressed", { suppressed: true }],
  ["account_not_found", { account: false }],
])("sends an account without a Rails id to Support on %s", async (cause, known) => {
  f.readers.mockReturnValue(readers(known));
  await expectRefused("contact-support", cause);
});
it("asks to try again when the address can't be checked, and never sells", async () => {
  f.readers.mockReturnValue(readers({ failing: true }));
  await expectRefused("checkout-retry", "old-site-unread");
  expect(errors.mock.calls).toEqual([["[billing] Old-site plan was not read", "other"]]);
});

it("a year after the seal, sells on the old index, and asks about a marked address first", async () => {
  const sealed = vi.fn<() => Promise<boolean>>();
  const known = { completedAt: 0, ids: ["105"], live: true, sealed };
  f.readers.mockReturnValue(readers({ ...known, ids: [] }));
  expect(await membershipBuyerRefusal(user)).toBeNull();
  expect(sealed).not.toHaveBeenCalled();
  f.readers.mockReturnValue(readers(known));
  sealed.mockResolvedValueOnce(false);
  expect(await membershipBuyerRefusal(user)).toBeNull();
  sealed.mockResolvedValueOnce(true);
  await expectRefused("billing-elsewhere", "live_rails_subscription");
  warnings.mockClear();
  sealed.mockRejectedValueOnce(new EndedPlanUnreadError("plans", null));
  await expectRefused("checkout-retry", "old-site-unread");
});

// The other rules hold for every account, with a Rails id or without.
for (const [kind, account] of [
  ["imported", imported],
  ["new", native],
] as const) {
  const holds = (name: string, change: () => void, reason: string, cause: string) =>
    it(`refuses an ${kind} account: ${name}`, async () => {
      f.account.mockResolvedValue([account]);
      change();
      await expectRefused(reason, cause);
    });
  holds(
    "address not confirmed",
    () => f.account.mockResolvedValue([{ ...account, verified: null }]),
    "contact-support",
    "unverified",
  );
  holds(
    "the session has another address",
    () => f.account.mockResolvedValue([{ ...account, email: "moved@example.invalid" }]),
    "contact-support",
    "address-changed",
  );
  holds("erased", () => f.suppressed.mockResolvedValue(true), "contact-support", "suppressed");
  holds(
    "a payment is held",
    () => f.held.mockResolvedValue(true),
    "contact-support",
    "held-payment",
  );
  holds(
    "a plan is running here",
    () => f.current.mockResolvedValue({}),
    "existing",
    "current-plan",
  );
  holds(
    "they have access",
    () => f.access.mockResolvedValue(true),
    "already-covered",
    "library-access",
  );
  holds(
    "the old site bills the account",
    () => f.oldSite.mockResolvedValue(true),
    "billing-elsewhere",
    "old-site-plan",
  );
  it(`sends an ${kind} account to Support when Stripe doesn't have the old plan it names`, async () => {
    f.account.mockResolvedValue([account]);
    f.oldSite.mockRejectedValue(
      Object.assign(new Error("No such subscription: 'sub_gone'"), { code: "resource_missing" }),
    );
    // Not "try again": that would never end.
    await expectRefused("contact-support", "old-plan-missing");
    expect(errors.mock.calls).toEqual([["[egghead-subscriptions] alert=old-plan-missing {}"]]);
  });
  holds(
    "the old plan can't be read",
    () => f.oldSite.mockRejectedValue(new Error("lost buyer@example.invalid")),
    "checkout-retry",
    "old-site-unread",
  );
}
it("refuses an account that is gone", async () => {
  f.account.mockResolvedValue([]);
  await expectRefused("contact-support", "unverified");
});
