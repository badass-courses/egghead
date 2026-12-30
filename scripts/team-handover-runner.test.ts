// A whole S5 runner run over a fake world: preconditions, the write gates, the
// sweep, eligibility, the gates over receipts, the move, its receipt and desk
// case, and the value-free pass over everything it printed, alerted and wrote
// (s5-runner-scoping.svx §2–§5).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { strictPaidThroughRule } from "../apps/web/src/subscriptions/ownership/access-rule";
import { suggestedOwnershipPolicy } from "../apps/web/src/subscriptions/ownership/machine";
import { readOwnerMarker } from "@egghead/core/owner-timeline";
import type { Candidate } from "./team-handover-facts";
import {
  acquireRunLock,
  acquireRunnerLock,
  fileRunStore,
  listRunRecords,
  type ReleaseFacts,
  type RunRecord,
  RootCorruptError,
} from "./team-handover-loop";
import {
  buildDeskClearedReceipt,
  clearedByDesk,
  buildReceiptFailedReceipt,
  buildRunReceipt,
  fileKey,
  loadReceipts,
  outcomeReasons,
  ReceiptExistsError,
  parseReceipt,
  recordReceipt,
} from "./team-handover-receipts";
import {
  EXIT,
  parseRunnerArgs,
  parseTeamList,
  duringNotices,
  closingAfter,
  readerProblems,
  runRunner,
  type RunnerArgs,
  type RunnerDeps,
  type StoreAdopt,
  type StorePreview,
  type StoreRelease,
} from "./team-handover-runner";
import { valueShapes } from "./team-handover-value-free";

const T0 = 1_800_000_000;
const DAY = 24 * 60 * 60;
const emptyList = { list: async () => ({ data: [], has_more: false }) };
const failedIds = {
  role: "canary-0",
  customerId: "cus_alpha",
  subscriptionId: "sub_B",
  batchId: "batch-1",
  writtenAt: T0,
  outcome: "adopted",
} as const;

type Person = {
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly sourceId: string;
  readonly interval: "month" | "year";
  readonly holders: number;
  /** Rails' member user ids; the imported roster carries the same (M1). */
  readonly holderIds: readonly string[];
  readonly ownerHolders: number;
};
const ALPHA: Person = {
  customerId: "cus_alpha",
  subscriptionId: "sub_B",
  sourceId: "9001",
  interval: "month",
  holders: 1,
  holderIds: ["1"],
  ownerHolders: 1,
};
/** A two-member monthly team: canary 1's kind, and canary 0's if nobody is alone on theirs. */
const GAMMA: Person = {
  customerId: "cus_gamma",
  subscriptionId: "sub_C",
  sourceId: "9003",
  interval: "month",
  holders: 2,
  holderIds: ["1", "2"],
  ownerHolders: 1,
};
const BETA: Person = {
  customerId: "cus_beta",
  subscriptionId: "sub_A",
  sourceId: "9002",
  interval: "year",
  holders: 1,
  holderIds: ["1"],
  ownerHolders: 1,
};

const handback = (customerId = "cus_alpha") => ({ kind: "handback", customerId }) as const;
/** Who came and went here since a move; `who` tells two such answers apart. */
const since = (added: number, takenOff: number, who = "a") => ({
  added,
  takenOff,
  sha256: createHash("sha256")
    .update(JSON.stringify([added, takenOff, who]))
    .digest("hex"),
});

const READER_USER = "reader@%";
const READER_PIN = createHash("sha256").update(READER_USER).digest("hex");

/** A world of customers, a virtual clock, and every line the run emits. */
async function world(
  setup: {
    people?: readonly Person[];
    /** A Rails user who isn't here any more, though Rails lists them. */
    deletedHere?: string;
    /** Epoch seconds (default: 2 AM in Chicago). */
    startAt?: number;
    /** The team list's text (default: everybody in this world). */
    teamList?: string;
    /** What an operator changed on a team, as the preview says (default: nothing). */
    changedHere?: { readonly addedHere: number; readonly takenOffHere: number };
    /** Who came and went here since the move, by read (default: nobody). */
    peopleSince?: (call: number) => Awaited<ReturnType<RunnerDeps["peopleSinceMove"]>> | "throws";
    /** Teams Stripe answers nothing for, so they never become candidates. */
    unreadableTeams?: number;
    /** The seats Stripe says a team has (default 3). */
    seatsOf?: (person: Person) => number | undefined;
    preconditions?: "ok" | "refused";
    writes?: { membership: boolean; team: boolean };
    sweepFails?: boolean;
    adopt?: (person: Person) => StoreAdopt | null;
    railsSourceFor?: (person: Person) => string;
    /** The source the store's map names, when it differs from the candidate list's. */
    previewSourceFor?: (person: Person) => string;
    /** The store answers `held` with no reasons. */
    previewHeldEmpty?: boolean;
    /** The store holds this person's preview for these reasons, read at each preview. */
    previewHolds?: (person: Person) => Extract<StorePreview, { status: "held" }>["holds"] | null;
    /** The organization id the preview names (default `org_<source>`). */
    organizationFor?: (person: Person) => string;
    /** The store's release answer (default: released once Rails owns the customer). */
    release?: (person: Person) => StoreRelease | null;
    /** The release read-back (default all true). */
    releaseFacts?: ReleaseFacts;
    /** Map rows for a customer's subscriptions, by count call (default: one per person named). */
    mapRows?: (call: number, ids: readonly string[], clock: number) => number | "throws";
    /** The reader check (default: a pinned reader, and another writer). */
    readerCheck?: RunnerDeps["readerCheck"];
    users?: { readonly reader: string; readonly writer: string } | "throws";
    /** The adoption read-back's mismatches, by call (default none). */
    readBackAt?: (call: number) => readonly string[];
    /** Rewrite every live marker read (a read with no Stripe time, say). */
    liveOverride?: (
      live: { marker: ReturnType<typeof readOwnerMarker>; landedAt: number | null },
      customerId: string,
    ) => { marker: ReturnType<typeof readOwnerMarker>; landedAt: number | null };
  } = {},
) {
  const people = setup.people ?? [ALPHA, BETA];
  const out = await mkdtemp(path.join(os.tmpdir(), "handover-runner-"));
  let clock = setup.startAt ?? T0;
  const metadata = new Map<string, Record<string, string>>();
  const events = new Map<string, number>();
  const log: string[] = [];
  const printed: string[] = [];
  const alerts: string[] = [];
  const writes: string[] = [];
  const byCustomer = (id: string) => {
    const person = people.find((entry) => entry.customerId === id);
    if (!person) throw new Error("unknown customer");
    return person;
  };
  /** Which subscriptions each candidate read asked for. */
  const asked: string[][] = [];
  const adopted = new Set<string>();
  /** The store's adoption stamps, ms, by customer. */
  const stamps = new Map<string, number>();
  const listText =
    setup.teamList ??
    JSON.stringify({ version: 1, teams: people.map((person) => person.subscriptionId) });
  let peopleReads = 0;
  let mapRowCalls = 0;
  let readBacks = 0;
  let readerReads = 0;
  const releaseExpected: {
    stripeSubscriptionId: string;
    expected: { grantIds: readonly string[]; membershipIds: readonly string[] } | null;
  }[] = [];
  /** Chunk 4c's reads: paid invoices Stripe has, and the row's period end. */
  const renewal: {
    invoices: unknown[];
    rowPeriodEnd: number | null;
    /** Stripe's `current_period_end` for every subscription. */
    stripePeriodEnd: number;
    fail: boolean;
  } = {
    invoices: [],
    rowPeriodEnd: T0 + 14 * DAY,
    stripePeriodEnd: T0 + 14 * DAY,
    fail: false,
  };
  const deps: RunnerDeps = {
    now: () => clock,
    sleepUntil: async (at) => {
      if (at > clock) clock = at;
    },
    policy: (accessReadSide) =>
      suggestedOwnershipPolicy({
        cbAccessRule: strictPaidThroughRule,
        accessReadSide,
        cbMembershipWritesAllowed: true,
      }),
    writesAllowed: () => setup.writes ?? { membership: true, team: true },
    preconditions: async () => {
      log.push("preconditions");
      return setup.preconditions === "refused"
        ? { ok: false, refusals: ["alert-drain-unproven"] }
        : {
            ok: true,
            selfTest: {
              ok: true,
              withheld: { teams: 1, entitlementOps: 0, membershipOps: 0, organizationOps: 0 },
            },
            receipt: { ok: true, generatedAt: "2027-01-01T00:00:00Z", mode: "dry-run" },
          };
    },
    sweep: async () => {
      log.push("sweep");
      if (setup.sweepFails) throw new Error("db down");
      return { overCapacity: ["sub_row_over"] };
    },
    teamList: async (file) => {
      assert.equal(file, "/teams.json");
      return listText;
    },
    candidates: async (ids) => {
      asked.push([...ids]);
      return {
        candidates: people
          .filter((person) => ids.includes(person.subscriptionId))
          .map(
            (person): Candidate => ({
              customerId: person.customerId,
              stripeSubscriptionId: person.subscriptionId,
              railsSourceId: person.sourceId,
              productId: "pro",
            }),
          ),
        unreadable: setup.unreadableTeams ?? 0,
        unmapped: ids.filter((id) => !people.some((person) => person.subscriptionId === id)),
      };
    },
    facts: {
      now: () => clock,
      stripe: {
        readLive: async (customerId) => {
          log.push(`read:${customerId}`);
          const live = { marker: readOwnerMarker(metadata.get(customerId) ?? {}), landedAt: clock };
          return setup.liveOverride ? setup.liveOverride(live, customerId) : live;
        },
        // Recognizable fake values a careless receipt would copy.
        customer: async (customerId) => ({
          id: customerId,
          email: "ada@example.com",
          name: "Ada Lovelace",
          discount: null,
          balance: "19.99",
        }),
        subscriptions: async (customerId) => {
          const person = byCustomer(customerId);
          return [
            {
              id: person.subscriptionId,
              status: "active",
              customer: customerId,
              current_period_end: renewal.stripePeriodEnd,
              latest_invoice: "in_last",
              customer_email: "ada@example.com",
              default_payment_method: { card: { number: "4242 4242 4242 4242" } },
              items: {
                data: [
                  {
                    quantity: setup.seatsOf ? setup.seatsOf(person) : 3,
                    price: {
                      id: "price_m",
                      unit_amount: 1999,
                      recurring: { interval: person.interval },
                    },
                  },
                ],
              },
            },
          ];
        },
        lastEventAt: async (customerId) => events.get(customerId) ?? T0 - DAY,
        invoiceStatus: async () => "paid",
        defaultPortalPrices: async () => new Set(["price_m"]),
        billing: {
          invoices: emptyList,
          invoiceItems: emptyList,
          subscriptionSchedules: emptyList,
          charges: emptyList,
          disputes: emptyList,
          refunds: emptyList,
        },
      },
      rails: async (ids) =>
        new Map(
          people
            .filter((person) => ids.includes(person.subscriptionId))
            .map((person) => [
              person.subscriptionId,
              {
                sourceId: setup.railsSourceFor?.(person) ?? person.sourceId,
                stripeSubscriptionId: person.subscriptionId,
                railsEnabled: true,
                holders: person.holders,
                holderIds: person.holderIds,
                ownerHolders: person.ownerHolders,
              },
            ]),
        ),
      // The import projected each team's Rails members, person for person.
      roster: async (sourceId) => ({
        rosterIds: (people.find((person) => person.sourceId === sourceId)?.holderIds ?? []).filter(
          (railsId) => railsId !== setup.deletedHere,
        ),
        changedIds: [],
        changed: 0,
        people: 0,
        ownerIsMember: false,
      }),
      withoutAccount: async (railsUserIds) => railsUserIds.length,
    },
    writeMarker: async (effect) => {
      writes.push(`${effect.customerId}:${effect.generation}`);
      metadata.set(effect.customerId, { ...metadata.get(effect.customerId), ...effect.metadata });
      events.set(effect.customerId, clock);
      return {
        status: "ok",
        marker: readOwnerMarker(metadata.get(effect.customerId) ?? {}),
        landedAt: clock,
      };
    },
    store: {
      previewHandover: async (input): Promise<StorePreview> => {
        const person = byCustomer(input.stripeCustomerId);
        if (adopted.has(person.customerId))
          return { status: "already-adopted", subscriptionId: "handover_sub_x" };
        if (setup.previewHeldEmpty === true) return { status: "held", holds: [] };
        const holds = setup.previewHolds?.(person) ?? null;
        if (holds !== null) return { status: "held", holds };
        return {
          status: "would-adopt",
          railsSourceId: setup.previewSourceFor?.(person) ?? person.sourceId,
          organizationId: setup.organizationFor?.(person) ?? `org_${person.sourceId}`,
          grantsWritten: person.holders,
          grantsClosed: person.holders + 1,
          membershipsCleared: person.holders,
          ...(setup.changedHere ?? { addedHere: 0, takenOffHere: 0 }),
        };
      },
      adoptHandedOver: async (input) => {
        const person = people.find((entry) => entry.subscriptionId === input.stripeSubscriptionId);
        if (!person) throw new Error("unknown subscription");
        const ownership = await input.readOwnership();
        if (ownership.owner !== "cb") return { status: "not-owner" };
        const scripted = setup.adopt?.(person);
        if (scripted) return scripted;
        // A retry finds the adoption committed: the store's stamp, never the retry's time.
        const stamp = stamps.get(person.customerId);
        if (adopted.has(person.customerId) && stamp !== undefined)
          return { status: "already-adopted", subscriptionId: "handover_sub_x", adoptedAt: stamp };
        adopted.add(person.customerId);
        stamps.set(person.customerId, clock * 1000);
        // Unlike the preview's prediction, so a receipt shows which it recorded.
        return {
          status: "adopted",
          subscriptionId: "handover_sub_x",
          adoptedAt: clock * 1000,
          counts: {
            grantsWritten: person.holders + 1,
            grantsClosed: person.holders,
            membershipsCleared: 0,
          },
        };
      },
      releaseHandedOver: async (input) => {
        const person = people.find((entry) => entry.subscriptionId === input.stripeSubscriptionId);
        if (!person) throw new Error("unknown subscription");
        log.push(`release:${person.customerId}:${input.currentPeriodEnd ?? "null"}`);
        const ownership = await input.readOwnership();
        if (ownership.owner !== "rails") return { status: "not-owner" };
        const scripted = setup.release?.(person);
        if (scripted) return scripted;
        if (!adopted.delete(person.customerId)) return { status: "already-released" };
        return {
          status: "released",
          subscriptionId: "handover_sub_x",
          addedInCourseBuilder: 0,
          removedInCourseBuilder: 0,
        };
      },
    },
    readBack: async () => setup.readBackAt?.(readBacks++) ?? [],
    renewal: {
      paidInvoicesSince: async () => {
        log.push("renewal:invoices");
        return renewal.invoices;
      },
      rowPeriodEnd: async () => {
        if (renewal.fail) throw new Error("db down");
        return renewal.rowPeriodEnd;
      },
    },
    peopleSinceMove: async () => {
      const read = setup.peopleSince ? setup.peopleSince(peopleReads++) : since(0, 0);
      if (read === "throws") throw new Error("db down");
      return read;
    },
    restorationSet: async (stripeSubscriptionId) => {
      log.push(`restore:${stripeSubscriptionId}`);
      return { grantIds: [`grant_${stripeSubscriptionId}`], membershipIds: [] };
    },
    mapRowsFor: async (ids) => {
      const call = mapRowCalls++;
      const scripted = setup.mapRows?.(call, ids, clock);
      if (scripted === "throws") throw new Error("db down");
      return scripted ?? people.filter((person) => ids.includes(person.subscriptionId)).length;
    },
    readBackRelease: async (stripeSubscriptionId, expected) => {
      releaseExpected.push({ stripeSubscriptionId, expected });
      return (
        setup.releaseFacts ?? {
          rowReleased: true,
          importedGrantsReopened: true,
          memberFlagsRestored: true,
        }
      );
    },
    runStore: (customerId) => fileRunStore(out, customerId),
    lock: (customerId) => acquireRunLock(out, customerId),
    runnerLock: () => acquireRunnerLock(out),
    runRecords: () => listRunRecords(out),
    readerCheck: setup.readerCheck ?? { pin: READER_PIN },
    connectionUsers: async () => {
      readerReads += 1;
      const users = setup.users ?? { reader: READER_USER, writer: "writer@%" };
      if (users === "throws") throw new Error("db down");
      return users;
    },
    alert: (code, detail) => {
      alerts.push(`alert=${code} ${JSON.stringify(detail)}`);
    },
    print: (line) => {
      printed.push(line);
    },
  };
  const args = (overrides: Partial<RunnerArgs> = {}): RunnerArgs => ({
    ask: { kind: "canary", index: 0 },
    listOnly: false,
    batchId: "batch-1",
    out,
    state: out,
    accessDeltaReceipt: "/receipts/delta.json",
    alertDrainProven: "/receipts/drain.json",
    accessReadSide: "cb",
    teams: "/teams.json",
    teamsSha256: createHash("sha256").update(listText).digest("hex"),
    ...overrides,
  });
  /** Every file the run left in its folder. */
  const files = async () => {
    const names = await readdir(out);
    return Promise.all(
      names.map(async (name) => ({ name, text: await readFile(path.join(out, name), "utf8") })),
    );
  };
  return {
    deps,
    args,
    out,
    log,
    printed,
    alerts,
    writes,
    files,
    renewal,
    releaseExpected,
    asked,
    readerReads: () => readerReads,
    advance: (to: number) => {
      clock = to;
    },
    clock: () => clock,
  };
}

const teams = ["--teams", "/teams.json", "--teams-sha256", "a".repeat(64)];

/** Nothing the run printed, alerted or wrote holds a value. */
async function assertValueFree(w: Awaited<ReturnType<typeof world>>) {
  const texts = [
    ...w.printed.map((text) => ({ where: "printed", text })),
    ...w.alerts.map((text) => ({ where: "alert", text })),
    ...(await w.files()).map(({ name, text }) => ({ where: name, text })),
  ];
  assert.ok(texts.length > 0);
  for (const { where, text } of texts) assert.deepEqual(valueShapes(text), [], `${where}: ${text}`);
}

// ---------------------------------------------------------------------------

await test("args: exactly one ask, a batch id, an --out folder and the access read side", () => {
  const ok = parseRunnerArgs(
    ["--canary", "0", ...teams, "--batch", "b-1", "--out", "/o", "--access-read-side", "cb"],
    "/o",
  );
  assert.ok(!("error" in ok));
  assert.deepEqual(ok.ask, { kind: "canary", index: 0 });
  assert.equal(ok.state, "/o/state");
  assert.equal(ok.teams, "/teams.json");
  assert.equal(ok.teamsSha256, "a".repeat(64));
  // Looking needs no review: it's where the sha256 comes from.
  const look = parseRunnerArgs(
    ["--next", "--teams", "/t", "--list", "--batch", "b", "--access-read-side", "cb"],
    "/o",
  );
  assert.ok(!("error" in look));
  assert.equal(look.teamsSha256, undefined);
  for (const bad of [
    ["--next", "--teams", "/t", "--batch", "b", "--access-read-side", "cb"],
    ["--next", ...teams.slice(0, 3), "abc", "--batch", "b", "--access-read-side", "cb"],
    ["--handback", "cus_a", ...teams.slice(2), "--batch", "b", "--access-read-side", "cb"],
    ["--batch", "b", ...teams, "--out", "/o", "--access-read-side", "cb"],
    ["--canary", "0", "--next", ...teams, "--batch", "b", "--access-read-side", "cb"],
    ["--canary", "2", ...teams, "--batch", "b", "--out", "/o", "--access-read-side", "cb"],
    ["--next", ...teams, "--batch", "b c", "--out", "/o", "--access-read-side", "cb"],
    ["--next", ...teams, "--batch", "b", "--out", "/o"],
    ["--next", ...teams, "--batch", "b", "--access-read-side", "cb", "--force"],
    // Whatever picks a team needs the list of teams, and nothing else takes one.
    ["--canary", "0", "--batch", "b", "--access-read-side", "cb"],
    ["--next", "--list", "--batch", "b", "--access-read-side", "cb"],
    ["--next", "--teams", "", "--batch", "b", "--access-read-side", "cb"],
    ["--handback", "cus_alpha", "--teams", "/t", "--batch", "b", "--access-read-side", "cb"],
  ])
    assert.ok("error" in parseRunnerArgs(bad, "/o"), bad.join(" "));
});

await test("teams: exactly a list of Stripe subscriptions, each once", () => {
  const text = JSON.stringify({ version: 1, teams: ["sub_A", "sub_B"] });
  assert.deepEqual(parseTeamList(text), {
    ids: ["sub_A", "sub_B"],
    sha256: createHash("sha256").update(text).digest("hex"),
  });
  for (const bad of [
    "",
    "sub_A",
    JSON.stringify(["sub_A"]),
    JSON.stringify({ version: 1, teams: [] }),
    JSON.stringify({ version: 1, teams: ["sub_A", "sub_A"] }),
    JSON.stringify({ version: 1, teams: ["cus_A"] }),
    JSON.stringify({ version: 2, teams: ["sub_A"] }),
    JSON.stringify({ version: 1, teams: ["sub_A"], note: "x" }),
  ])
    assert.equal(parseTeamList(bad), null, bad);
});

await test("run: only a named team is read or moved, and a file nobody can read refuses", async () => {
  // BETA alone, though ALPHA would come first.
  const w = await world({ teamList: JSON.stringify({ version: 1, teams: ["sub_A", "sub_gone"] }) });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.deepEqual(w.writes, ["cus_beta:1"]);
  assert.deepEqual(w.asked, [["sub_A", "sub_gone"]]);
  assert.ok(w.printed.some((line) => /^teams 2 sha256=[0-9a-f]{64}$/.test(line)));
  assert.ok(w.printed.includes("  not in the map subscription=sub_gone"));
  assert.equal(
    w.log.some((line) => line.includes("cus_alpha")),
    false,
    "nobody else's team is even read",
  );
  await assertValueFree(w);
  // The list as it was reviewed, and no other. Looking at another one is fine.
  const edited = await world();
  const other = { teamsSha256: "0".repeat(64) };
  assert.equal(await runRunner(edited.args(other), edited.deps), EXIT.refused);
  assert.ok(edited.printed.includes("refused teams-not-reviewed"));
  assert.deepEqual([edited.asked, edited.writes, await loadReceipts(edited.out)], [[], [], []]);
  const unsaid = edited.args({ teamsSha256: undefined });
  assert.equal(await runRunner(unsaid, edited.deps), EXIT.refused);
  const looking = { ...unsaid, listOnly: true };
  assert.equal(await runRunner(looking, edited.deps), EXIT.moved);
  assert.equal(await runRunner({ ...looking, ...other }, edited.deps), EXIT.refused);
  const broken = await world({ teamList: "{}" });
  assert.equal(await runRunner(broken.args(), broken.deps), EXIT.refused);
  assert.ok(broken.printed.includes("refused teams-unreadable"));
  assert.deepEqual(broken.asked, []);
});

await test("run: a handback and a resumed run read their own team, whatever the list says", async () => {
  const w = await world();
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  w.asked.length = 0;
  const back = w.args({
    ask: { kind: "handback", customerId: "cus_alpha" },
    batchId: "batch-2",
    teams: undefined,
  });
  assert.equal(await runRunner(back, w.deps), EXIT.moved);
  assert.deepEqual(w.asked, [["sub_B"]]);
  // The receipt names the list the team was picked from; a handback is picked from none.
  const lists = (await loadReceipts(w.out)).flatMap((receipt) =>
    receipt.kind === "run" ? [receipt.teamsSha256] : [],
  );
  assert.deepEqual(lists, [w.args().teamsSha256]);

  // A run that goes on keeps its own list, whichever its command names by then.
  const v = await world({ people: [ALPHA] });
  assert.equal(await runRunner(v.args(), v.deps), EXIT.moved);
  const store = fileRunStore(v.out, "cus_alpha");
  const done = await store.load();
  assert.ok(done);
  await unlink(path.join(v.out, "receipt-run-cus__alpha-batch-1.json"));
  await store.save({ ...done, step: "adopting", outcome: null, history: [] });
  const again = v.args({ teamsSha256: "0".repeat(64) });
  assert.equal(await runRunner(again, v.deps), EXIT.moved, v.printed.join("\n"));
  const [receipt] = await loadReceipts(v.out);
  assert.ok(receipt?.kind === "run");
  assert.equal(receipt.teamsSha256, v.args().teamsSha256);
});

const epoch = (iso: string) => Date.parse(iso) / 1000;

await test("the notices' half hour is Chicago's, in summer and winter", () => {
  // Central time is six hours behind in January, five in July.
  for (const [iso, during] of [
    ["2027-01-15T05:59:59Z", false],
    ["2027-01-15T06:00:00Z", true],
    ["2027-01-15T06:29:59Z", true],
    ["2027-01-15T06:30:00Z", false],
    ["2027-01-15T18:10:00Z", false],
    ["2027-07-15T05:00:00Z", true],
    ["2027-07-15T06:10:00Z", false],
  ] as const)
    assert.equal(duringNotices(epoch(iso)), during, iso);
});

await test("run: nothing starts while the renewal notices go out, or would take effect then", async () => {
  const midnight = Date.parse("2027-01-15T06:00:00Z") / 1000;
  const refusal = "refused renewal-notices-now";
  const started = async (startAt: number) => {
    const w = await world({ startAt });
    const exit = await runRunner(w.args(), w.deps);
    return { w, exit };
  };
  const during = await started(midnight + 10 * 60);
  assert.equal(during.exit, EXIT.refused);
  assert.ok(during.w.printed.includes(refusal));
  assert.deepEqual([during.w.writes, during.w.asked], [[], []]);
  // It takes effect 15 minutes after it's asked for, and may first wait for Stripe. If it
  // can't be finished then, giving the team back takes as long again, that wait included.
  const early = await Promise.all(
    [1, 14, 16, 30, 31, 45, 46, 60].map((minutes) => started(midnight - minutes * 60)),
  );
  assert.deepEqual(
    early.map(({ w, exit }) => [exit, w.writes.length]),
    early.map(() => [EXIT.refused, 0]),
  );
  const inTime = await started(midnight - 61 * 60);
  assert.equal(inTime.exit, EXIT.moved);
  assert.ok(inTime.w.clock() < midnight, "and it's done before they go out");
  assert.equal((await started(midnight + 30 * 60)).exit, EXIT.moved);
  // Only looking is fine at any time.
  const look = await world({ startAt: midnight });
  assert.equal(await runRunner(look.args({ listOnly: true }), look.deps), EXIT.moved);
});

await test("run: a planned handback waits for the notices, too", async () => {
  const w = await world();
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const back = w.args({
    ask: { kind: "handback", customerId: "cus_alpha" },
    batchId: "batch-2",
    teams: undefined,
  });
  w.advance(Date.parse("2027-01-16T06:05:00Z") / 1000);
  assert.equal(await runRunner(back, w.deps), EXIT.refused);
  assert.ok(w.printed.includes("refused renewal-notices-now"));
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  // It has nothing to give back itself, so three quarters of an hour ahead is enough.
  w.advance(Date.parse("2027-01-16T05:15:00Z") / 1000);
  assert.equal(await runRunner(back, w.deps), EXIT.refused);
  assert.equal((await fileRunStore(w.out, "cus_alpha").load())?.batchId, "batch-1", "unsaved");
  w.advance(Date.parse("2027-01-16T06:30:00Z") / 1000);
  assert.equal(await runRunner(back, w.deps), EXIT.moved);
});

await test("run: a move leaves room to give the team back before the notices", async () => {
  // The marker goes out ten minutes after it's asked for: here in the last minute that allows
  // it. Then its adoption fails, and Stripe has to settle.
  const midnight = epoch("2027-01-15T06:00:00Z");
  const w = await world({
    people: [ALPHA],
    startAt: midnight - 61 * 60,
    mapRows: (call, ids) => {
      if (call === 0) w.advance(midnight - 56 * 60);
      return ids.length;
    },
    adopt: () => ({ status: "held", holds: ["roster_drift"] }),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt?.kind === "run" && receipt.outcome.kind === "handed-back");
  assert.ok(receipt.outcome.window.to < midnight, "Rails has it again before they go out");
  // Held up on its way, it doesn't send the marker any more: the return wouldn't fit.
  const late = await world({
    people: [ALPHA],
    startAt: midnight - 61 * 60,
    mapRows: (call, ids) => {
      if (call === 0) late.advance(midnight - 45 * 60);
      return ids.length;
    },
  });
  assert.equal(await runRunner(late.args(), late.deps), EXIT.notMoved);
  assert.deepEqual(late.writes, []);
});

/** Cut a finished handback back to an earlier moment of itself, as a crash leaves it. */
async function cutBack(
  w: Awaited<ReturnType<typeof world>>,
  at: (run: RunRecord) => boolean,
  startAt: number,
) {
  const runStore = w.deps.runStore;
  let cut = false;
  const deps: RunnerDeps = {
    ...w.deps,
    runStore: (customerId) => {
      const store = runStore(customerId);
      return {
        load: store.load,
        save: async (run) => {
          await store.save(run);
          if (cut || run.purpose !== "planned-handback" || !at(run)) return;
          cut = true;
          throw new Error("cut off");
        },
      };
    },
  };
  const ask = w.args({ ask: handback(), batchId: "batch-2" });
  w.advance(startAt);
  await assert.rejects(runRunner(ask, deps), /cut off/);
  return ask;
}

await test("run: a handback cut off before its marker waits for the notices like a new one", async () => {
  const midnight = epoch("2027-01-16T06:00:00Z");
  const before = [
    (run: RunRecord) => run.step === "handing-back",
    (run: RunRecord) => run.ownership.state === "handback_pending",
  ];
  await mapInOrder(before, async (at) => {
    const w = await world({ people: [ALPHA] });
    assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
    const ask = await cutBack(w, at, midnight - 46 * 60);
    w.advance(midnight - 10 * 60);
    assert.equal(await runRunner(ask, w.deps), EXIT.refused);
    assert.equal(w.printed.at(-1), "refused renewal-notices-now");
    assert.deepEqual(w.writes, ["cus_alpha:1"], "Stripe was asked for nothing");
  });
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const ask = await cutBack(w, (run) => run.step === "handing-back", midnight - 46 * 60);
  w.advance(midnight + 30 * 60);
  assert.equal(await runRunner(ask, w.deps), EXIT.moved, w.printed.join("\n"));
});

await test("run: once its marker is out, neither the notices nor changed people hold a handback", async () => {
  const midnight = epoch("2027-01-16T06:00:00Z");
  const after = [(run: RunRecord) => run.writeLeft, (run: RunRecord) => run.step === "releasing"];
  await mapInOrder(after, async (at) => {
    // Somebody new comes to the team while it's cut off.
    let came = false;
    const w = await world({
      people: [ALPHA],
      peopleSince: () => (came ? since(1, 0, "b") : since(0, 0)),
    });
    assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
    const ask = await cutBack(w, at, midnight - 46 * 60);
    came = true;
    w.advance(midnight - 10 * 60);
    assert.equal(await runRunner(ask, w.deps), EXIT.moved, w.printed.join("\n"));
    assert.deepEqual(w.writes, ["cus_alpha:1", "cus_alpha:2"]);
    // It says so, and leaves the desk a case.
    assert.ok(w.printed.includes("desk case customer=cus_alpha reasons=people-changed-meanwhile"));
    assert.ok(w.alerts.some((line) => line.startsWith("alert=handover-people-changed-meanwhile")));
    const receipts = await loadReceipts(w.out);
    const planned = receipts.find((receipt) => receipt.kind === "handed-back-planned");
    assert.ok(planned?.kind === "handed-back-planned");
    assert.deepEqual(planned.people, { added: 1, takenOff: 0 });
    // It did go back, so canary 0 can take it over again.
    assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.refused);
    w.advance(midnight + 30 * 60);
    assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.moved);
    await assertValueFree(w);
  });
});

await test("run: a move cut off after its marker finishes during the notices", async () => {
  const midnight = epoch("2027-01-15T06:00:00Z");
  const w = await world({ people: [ALPHA], startAt: midnight - 61 * 60 });
  const { runStore } = w.deps;
  let cut = false;
  const deps: RunnerDeps = {
    ...w.deps,
    runStore: (customerId) => {
      const store = runStore(customerId);
      return {
        load: store.load,
        save: async (run) => {
          await store.save(run);
          if (cut || !run.writeLeft) return;
          cut = true;
          throw new Error("cut off");
        },
      };
    },
  };
  await assert.rejects(runRunner(w.args(), deps), /cut off/);
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  w.advance(midnight - 10 * 60);
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.clock() < midnight);
});

await test("run: a handback undoes who came or went here, so it needs their exact sha256", async () => {
  const people = since(2, 1);
  const refused = "refused people-changed-since-move";
  const w = await world({ people: [ALPHA], peopleSince: () => people });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const back = (named?: string) =>
    w.args({
      ask: { kind: "handback", customerId: "cus_alpha", people: named },
      batchId: "batch-2",
    });
  const before = (await w.files()).map(({ name }) => name);
  // The last: as many came and went, but they're others.
  const wrong = [
    undefined,
    since(0, 0).sha256,
    since(2, 0).sha256,
    since(1, 2).sha256,
    since(2, 1, "b").sha256,
  ];
  await mapInOrder(wrong, async (named) => {
    assert.equal(await runRunner(back(named), w.deps), EXIT.refused);
    assert.equal(w.printed.at(-1), refused);
    assert.match(
      w.printed.at(-2) ?? "",
      /^people changed here since the move customer=cus_alpha added=2 taken-off=1 people-sha256=[0-9a-f]{64}: /,
    );
    assert.ok(w.printed.at(-2)?.includes(`people-sha256=${people.sha256}: `));
  });
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  assert.deepEqual(
    (await w.files()).map(({ name }) => name),
    before,
    "nothing was saved",
  );
  const named = back(people.sha256);
  assert.equal(await runRunner(named, w.deps), EXIT.moved, w.printed.join("\n"));
  const planned = (await loadReceipts(w.out)).find((r) => r.kind === "handed-back-planned");
  assert.ok(planned?.kind === "handed-back-planned");
  assert.deepEqual(planned.people, { added: 2, takenOff: 1 });
  assert.ok(!w.printed.some((line) => line.startsWith("desk case")));
  await assertValueFree(w);

  // One who came is enough to ask, and so is one who went.
  await mapInOrder([since(1, 0), since(0, 1)], async (one) => {
    const v = await world({ people: [ALPHA], peopleSince: () => one });
    assert.equal(await runRunner(v.args(), v.deps), EXIT.moved);
    const ask = v.args({ ask: handback(), batchId: "batch-2" });
    assert.equal(await runRunner(ask, v.deps), EXIT.refused);
    assert.equal(v.printed.at(-1), refused);
    assert.deepEqual(v.writes, ["cus_alpha:1"]);
  });

  // Naming people when nobody came or went is no better, and unreadable is no "nobody".
  const others = [
    [() => since(0, 0), refused],
    [() => null, "refused people-since-move-unreadable"],
    [() => "throws" as const, "refused people-since-move-unreadable"],
  ] as const;
  await mapInOrder(others, async ([peopleSince, reason]) => {
    const v = await world({ people: [ALPHA], peopleSince });
    assert.equal(await runRunner(v.args(), v.deps), EXIT.moved);
    assert.equal(
      await runRunner(v.args({ ask: named.ask, batchId: "batch-2" }), v.deps),
      EXIT.refused,
    );
    assert.equal(v.printed.at(-1), reason);
    assert.deepEqual(v.writes, ["cus_alpha:1"]);
  });
});

await test("run: somebody who comes while a handback waits for Stripe stops it before its marker", async () => {
  // The first read is the runner's own; the next is right before it asks.
  const w = await world({
    people: [ALPHA],
    peopleSince: (call) => (call === 0 ? since(0, 0) : since(1, 0)),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const ask = w.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  assert.ok(w.printed.includes("desk case customer=cus_alpha reasons=people-changed-since-move"));
  // It's still ours, so its renewal can still be confirmed: it says what's missing, no more.
  const confirm = w.args({
    ask: { kind: "confirm-renewal", customerId: "cus_alpha" },
    batchId: "renewal-1",
  });
  assert.equal(await runRunner(confirm, w.deps), EXIT.notMoved);
  assert.ok(w.printed.at(-1)?.startsWith("renewal not confirmed customer=cus_alpha"));
  // Nothing moved: with the right people, another batch goes.
  const people = since(1, 0).sha256;
  const next = w.args({ ask: { ...handback(), people }, batchId: "batch-3" });
  assert.equal(await runRunner(next, w.deps), EXIT.moved, w.printed.join("\n"));
});

await test("run: one person in another's place while a handback waits stops it, too", async () => {
  // The operator said yes to who came by then. As many came and went, but it's somebody else.
  const ann = since(1, 0, "ann");
  const bob = since(1, 0, "bob");
  const w = await world({ people: [ALPHA], peopleSince: (call) => (call === 0 ? ann : bob) });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const saidYes = { ...handback(), people: ann.sha256 };
  const ask = w.args({ ask: saidYes, batchId: "batch-2" });
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  assert.ok(w.printed.includes("desk case customer=cus_alpha reasons=people-changed-since-move"));
  assert.ok(w.printed.some((line) => line.includes(`people-sha256=${bob.sha256}: `)));
});

await test("run: a handback held up until the notices stops before its marker", async () => {
  // It starts in time. What it would ask for now is released here while they go out.
  const midnight = epoch("2027-01-16T06:00:00Z");
  const heldUntil = async (minutes: number) => {
    const w = await world({
      people: [ALPHA],
      peopleSince: (call) => {
        if (call === 1) w.advance(midnight - minutes * 60);
        return since(0, 0);
      },
    });
    assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
    w.advance(midnight - 46 * 60);
    const exit = await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps);
    return { w, exit };
  };
  const late = await Promise.all([5, 15, 16, 30].map(heldUntil));
  for (const { w, exit } of late) {
    assert.equal(exit, EXIT.notMoved);
    assert.deepEqual(w.writes, ["cus_alpha:1"]);
    assert.ok(w.printed.includes("desk case customer=cus_alpha reasons=renewal-notices-now"));
  }
  // The last minute that allows it is early enough for the release, too.
  const inTime = await heldUntil(31);
  assert.equal(inTime.exit, EXIT.moved, inTime.w.printed.join("\n"));
  assert.ok(inTime.w.clock() < midnight);
});

await test("run: no renewal is confirmed while a handback is unfinished, or after one the desk has to see", async () => {
  const confirm = {
    ask: { kind: "confirm-renewal", customerId: "cus_alpha" },
    batchId: "renewal-1",
  } as const;
  const cut = await world({ people: [ALPHA] });
  assert.equal(await runRunner(cut.args(), cut.deps), EXIT.moved);
  await cutBack(cut, (run) => run.step === "handing-back", cut.clock());
  const refused = await world({ people: [ALPHA] });
  assert.equal(await runRunner(refused.args(), refused.deps), EXIT.moved);
  // Too close to its renewal: the handback is refused, and the team is still ours.
  refused.renewal.stripePeriodEnd = refused.clock() + 60 * 60;
  const ask = refused.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(ask, refused.deps), EXIT.notMoved);
  assert.deepEqual(refused.writes, ["cus_alpha:1"]);
  await mapInOrder([cut, refused], async (w) => {
    assert.equal(await runRunner(w.args(confirm), w.deps), EXIT.refused);
    assert.equal(w.printed.at(-1), "refused not-cb-owned-since-adoption");
  });
});

await test("receipts: people nobody could count, or who changed, open a desk case beside any mismatch", () => {
  const facts = { rowReleased: true, importedGrantsReopened: true, memberFlagsRestored: true };
  const reasonsOf = (
    check: "as-asked" | "changed" | "unread",
    kind: "released" | "release-mismatch" = "released",
  ) =>
    outcomeReasons({
      kind,
      generation: 2,
      flipAt: T0,
      facts: kind === "released" ? facts : { ...facts, importedGrantsReopened: false },
      people: { added: 0, takenOff: 0, check },
    });
  assert.deepEqual(reasonsOf("as-asked"), []);
  assert.deepEqual(reasonsOf("changed"), ["people-changed-meanwhile"]);
  assert.deepEqual(reasonsOf("unread"), ["people-since-move-unreadable"]);
  assert.deepEqual(reasonsOf("changed", "release-mismatch"), [
    "imported-grants-closed",
    "people-changed-meanwhile",
  ]);
});

await test("run: a released team whose people changed on the way settles only with its run receipt", async () => {
  const w = await world({
    people: [ALPHA],
    // The runner's own read, one before each of its two requests, and one after the release.
    peopleSince: (call) => (call < 3 ? since(0, 0) : since(1, 0)),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const ask = w.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(ask, w.deps), EXIT.moved);
  await unlink(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"));
  await unlink(path.join(w.out, "receipt-run-cus__alpha-batch-2.json"));
  // Its receipts are lost: the fallback, then the desk has both rebuilt.
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
  });
  assert.equal(await runRunner(clear, w.deps), EXIT.moved, w.printed.join("\n"));
  const rebuilt = (await loadReceipts(w.out)).filter(
    (receipt) => "batchId" in receipt && receipt.batchId === "batch-2",
  );
  assert.deepEqual(rebuilt.map((receipt) => receipt.kind).toSorted(), [
    "handed-back-planned",
    "receipt-failed",
    "run",
  ]);
});

await test("run: a run that reaches the notices before its marker went out stops, and nothing moved", async () => {
  // It starts in time, and then something holds it up until midnight.
  const midnight = Date.parse("2027-01-15T06:00:00Z") / 1000;
  const w = await world({
    startAt: midnight - 61 * 60,
    people: [ALPHA],
    mapRows: (call, ids) => {
      if (call === 0) w.advance(midnight);
      return ids.length;
    },
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  assert.deepEqual(w.writes, []);
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt?.kind === "run");
  assert.deepEqual(receipt.outcome, {
    kind: "held-before-marker",
    stage: "preview",
    reasons: ["renewal-notices-now"],
  });
});

const saidDeleted = (printed: readonly string[]) =>
  printed.filter((line) => line.includes("listed-without-account-here"));

await test("run: the list says when the old site still has somebody who was deleted here", async () => {
  const w = await world({ people: [ALPHA, GAMMA], deletedHere: "2" });
  assert.equal(await runRunner(w.args({ listOnly: true }), w.deps), EXIT.moved);
  const [held, why] = saidDeleted(w.printed);
  assert.ok(held?.startsWith("  customer=cus_gamma reasons="), held);
  assert.match(why ?? "", /most likely deleted here since.*docs\/runbooks\/team-handover\.md/);
  assert.equal(saidDeleted(w.printed).length, 2);
  await assertValueFree(w);
  const everybody = await world({ people: [ALPHA, GAMMA] });
  await runRunner(everybody.args({ listOnly: true }), everybody.deps);
  assert.deepEqual(saidDeleted(everybody.printed), []);
});

await test("run: the list says where an operator changed a team here", async () => {
  const w = await world({ changedHere: { addedHere: 1, takenOffHere: 2 } });
  assert.equal(await runRunner(w.args({ listOnly: true }), w.deps), EXIT.moved);
  assert.ok(
    w.printed.includes(
      "  1. customer=cus_alpha subscription=sub_B people=changed-here added=1 taken-off=2",
    ),
    w.printed.join("\n"),
  );
});

await test("run: canary 0 moves the first customer by rule, then writes a value-free receipt", async () => {
  const w = await world();
  assert.equal(await w.deps.preconditions(w.args()).then(() => "ok"), "ok");
  w.log.length = 0;
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  // Preconditions, then the sweep, before any customer is read.
  assert.deepEqual(w.log.slice(0, 2), ["preconditions", "sweep"]);
  // Monthly first: ALPHA, though BETA's subscription id is lower.
  assert.ok(w.printed.includes("picked customer=cus_alpha subscription=sub_B"));
  assert.deepEqual(w.writes, ["cus_alpha:1"], "one marker write, for the picked customer only");
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt && receipt.kind === "run");
  assert.equal(receipt.role, "canary-0");
  // Piston 3n4u2x2uh7j5m: the operator's stated read side is on the record.
  assert.equal(receipt.accessReadSide, "cb");
  assert.deepEqual(receipt.outcome, { kind: "adopted", subscriptionId: "handover_sub_x" });
  // What adoption wrote, not the preview's 1/2/1 (chunk 3 r1 item 18).
  assert.deepEqual(receipt.adoption, { grantsWritten: 2, grantsClosed: 1, membershipsCleared: 0 });
  assert.deepEqual(receipt.readBack, { ok: true, mismatches: [] });
  assert.equal(receipt.organizationId, "org_9001");
  assert.equal(receipt.railsSourceId, "9001");
  assert.deepEqual(receipt.before, null);
  assert.deepEqual(receipt.after, { state: "cb_owned", generation: 1 });
  assert.ok(
    receipt.adoptedAt !== null && receipt.flipAt !== null && receipt.adoptedAt >= receipt.flipAt,
  );
  assert.equal(
    (await w.files()).some(({ name }) => name.startsWith("desk-case-")),
    false,
  );
  await assertValueFree(w);
});

await test("run: --list prints the ordered list and writes nothing, not even preconditions", async () => {
  const w = await world();
  assert.equal(await runRunner(w.args({ listOnly: true }), w.deps), EXIT.moved);
  assert.deepEqual(w.writes, []);
  assert.equal(w.log.includes("preconditions"), false);
  assert.deepEqual(await w.files(), []);
  assert.deepEqual(w.printed.slice(1, 4), [
    "eligible 2",
    "  1. customer=cus_alpha subscription=sub_B",
    "  2. customer=cus_beta subscription=sub_A",
  ]);
});

await test("run: refusals stop before any customer is read, each naming why", async () => {
  const refused = await world({ preconditions: "refused" });
  assert.equal(await runRunner(refused.args(), refused.deps), EXIT.refused);
  assert.ok(refused.printed.includes("refused alert-drain-unproven"));
  const writesOff = await world({ writes: { membership: true, team: false } });
  assert.equal(await runRunner(writesOff.args(), writesOff.deps), EXIT.refused);
  assert.ok(
    writesOff.alerts.includes('alert=handover-runner-refused {"reasons":"team-writes-off"}'),
  );
  const sweepFailed = await world({ sweepFails: true });
  assert.equal(await runRunner(sweepFailed.args(), sweepFailed.deps), EXIT.refused);
  assert.ok(
    sweepFailed.alerts.includes(
      'alert=handover-runner-refused {"reasons":"over-capacity-sweep-failed"}',
    ),
  );
  const early = await world();
  assert.equal(
    await runRunner(early.args({ ask: { kind: "canary", index: 1 } }), early.deps),
    EXIT.refused,
  );
  assert.ok(
    early.alerts.includes('alert=handover-runner-refused {"reasons":"canary-0-adoption-missing"}'),
  );
  const all = [refused, writesOff, sweepFailed, early];
  for (const w of all) {
    assert.deepEqual(w.writes, []);
    assert.equal(
      w.log.some((line) => line.startsWith("read:")),
      w === early,
      "only a gate refusal reads customers (to rank them)",
    );
  }
  await Promise.all(all.map(assertValueFree));
});

await test("run: a hold after the marker hands back, and opens a desk case with the replay window", async () => {
  const w = await world({
    people: [ALPHA],
    adopt: () => ({ status: "held", holds: ["roster_unmapped"] }),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt && receipt.kind === "run" && receipt.outcome.kind === "handed-back");
  const deskFile = (await w.files()).find(({ name }) => name.startsWith("desk-case-"));
  assert.ok(deskFile);
  const deskCase: unknown = JSON.parse(deskFile.text);
  assert.ok(typeof deskCase === "object" && deskCase !== null);
  assert.deepEqual(Reflect.get(deskCase, "reasons"), ["roster_unmapped"]);
  assert.deepEqual(Reflect.get(deskCase, "replay"), {
    receipt: "no-local-subscription",
    stripeSubscriptionId: "sub_B",
    from: receipt.outcome.window.from,
    to: receipt.outcome.window.to,
  });
  assert.ok(w.alerts.some((line) => line.startsWith("alert=handover-adoption-held")));
  assert.deepEqual(w.writes, ["cus_alpha:1", "cus_alpha:2"], "the handover, then the handback");
  await assertValueFree(w);
});

await test("run: a Rails row that isn't the map's source is ineligible, never moved", async () => {
  const w = await world({ people: [ALPHA], railsSourceFor: () => "7777" });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused, w.printed.join("\n"));
  assert.ok(
    w.printed.includes("  customer=cus_alpha reason=rails-source-mismatch"),
    w.printed.join("\n"),
  );
  assert.deepEqual(w.writes, []);
});

await test("run: canary 0 runs once; a second ask refuses until its planned handback is in", async () => {
  const w = await world();
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.ok(
    w.alerts.includes('alert=handover-runner-refused {"reasons":"canary-0-handback-missing"}'),
  );
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
});

await test("run: a store map naming another Rails source than the candidate list holds the customer", async () => {
  const w = await world({ people: [ALPHA], previewSourceFor: () => "8888" });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.ok(
    w.printed.some(
      (line) =>
        line.startsWith("  customer=cus_alpha reasons=") && line.includes("rails-source-mismatch"),
    ),
    w.printed.join("\n"),
  );
  assert.deepEqual(w.writes, []);
});

await test("run: a preview held with no reasons holds the customer (ruling E)", async () => {
  const w = await world({ people: [ALPHA], previewHeldEmpty: true });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused, w.printed.join("\n"));
  assert.ok(
    w.printed.some((line) => line === "  customer=cus_alpha reasons=held"),
    w.printed.join("\n"),
  );
  assert.deepEqual(w.writes, []);
});

await test("run: a customer whose lock is held refuses, and the lock is never taken over (ruling J)", async () => {
  const w = await world({ people: [ALPHA] });
  const lockFile = path.join(w.out, "handover-run-cus_alpha.lock");
  // A crash, or another run, left the lock.
  await writeFile(lockFile, "{}\n");
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused, w.printed.join("\n"));
  assert.ok(w.printed.includes("locked customer=cus_alpha"), w.printed.join("\n"));
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"customer-locked"}'));
  assert.deepEqual(w.writes, []);
  assert.equal(await readFile(lockFile, "utf8"), "{}\n", "the lock was left for the desk");
  // Cleared by the desk, the run moves the customer and gives the lock back.
  await unlink(lockFile);
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(!(await readdir(w.out)).includes("handover-run-cus_alpha.lock"));
});

await test("args: --desk-clear names one customer and who clears it, with nothing else to pick", () => {
  const base = ["--batch", "b-1", "--out", "/o", "--access-read-side", "cb"];
  const ok = parseRunnerArgs(
    ["--desk-clear", "cus_alpha", "--cleared-by", "egghead-desk", ...base],
    "/o",
  );
  assert.ok(!("error" in ok));
  assert.deepEqual(ok.ask, {
    kind: "desk-clear",
    customerId: "cus_alpha",
    clearedBy: "egghead-desk",
  });
  // Lockjaw's desk runs the production commands (Piston, r3).
  for (const desk of ["rails-off-boss", "secret-desk"]) {
    const named = parseRunnerArgs(
      ["--desk-clear", "cus_alpha", "--cleared-by", desk, ...base],
      "/o",
    );
    assert.ok(!("error" in named) && named.ask.kind === "desk-clear", desk);
    assert.equal(named.ask.clearedBy, desk);
  }
  for (const bad of [
    ["--desk-clear", "cus_alpha", ...base],
    ["--cleared-by", "egghead-desk", "--next", ...base],
    ["--desk-clear", "cus_alpha", "--cleared-by", "egghead-desk", "--next", ...base],
    ["--desk-clear", "cus_alpha", "--cleared-by", "egghead-desk", "--list", ...base],
    ["--desk-clear", "ada@example.com", "--cleared-by", "egghead-desk", ...base],
    ["--desk-clear", "cus_alpha", "--cleared-by", "Ada Lovelace", ...base],
    // A person's name, or a desk off the allowlist (chunk 3 r2 item 16).
    ["--desk-clear", "cus_alpha", "--cleared-by", "jane.doe", ...base],
    ["--desk-clear", "cus_alpha", "--cleared-by", "egghead/desk", ...base],
    ["--desk-clear", "cus_alpha", "--cleared-by", "some-other-desk", ...base],
    ["--desk-clear", "cus_alpha", "--cleared-by", "egghead-desk", "--batch", "b", "--out", "/o"],
  ])
    assert.ok("error" in parseRunnerArgs(bad, "/o"), bad.join(" "));
});

await test("run: --desk-clear clears one customer's desk stop with a value-free receipt, once", async () => {
  const w = await world({
    people: [ALPHA],
    adopt: () => ({ status: "held", holds: ["roster_unmapped"] }),
  });
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
  });
  // Nothing has stopped yet: nothing to clear, nothing written.
  assert.equal(await runRunner(clear, w.deps), EXIT.refused);
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"nothing-to-clear"}'));
  assert.deepEqual(await loadReceipts(w.out), []);
  // A hold after the marker hands back: a desk stop.
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  w.log.length = 0;
  const writes = w.writes.length;
  assert.equal(await runRunner(clear, w.deps), EXIT.moved);
  assert.deepEqual(w.log, [], "no preconditions, sweep or customer read");
  assert.equal(w.writes.length, writes, "nothing sent to Stripe");
  const cleared = (await loadReceipts(w.out)).filter((receipt) => receipt.kind === "desk-cleared");
  assert.equal(cleared.length, 1);
  assert.deepEqual(
    { ...cleared[0], writtenAt: 0 },
    {
      format: "egghead-handover-receipt/v1",
      kind: "desk-cleared",
      customerId: "cus_alpha",
      clearedBatchId: "batch-1",
      clearedGeneration: 2,
      clearedOutcome: "handed-back",
      cleared: "desk-stop",
      clearedBy: "egghead-desk",
      writtenAt: 0,
    },
  );
  assert.ok(
    w.printed.includes(
      "desk-cleared customer=cus_alpha batch=batch-1 outcome=handed-back cleared=desk-stop",
    ),
  );
  // Clearing again writes nothing new.
  assert.equal(await runRunner(clear, w.deps), EXIT.moved);
  assert.equal(
    (await loadReceipts(w.out)).filter((receipt) => receipt.kind === "desk-cleared").length,
    1,
  );
  assert.ok(w.printed.includes("already cleared customer=cus_alpha batch=batch-1"));
  // A clean adoption is no desk stop: nothing to clear.
  const clean = await world({ people: [ALPHA] });
  assert.equal(await runRunner(clean.args(), clean.deps), EXIT.moved);
  assert.equal(await runRunner(clean.args({ ask: clear.ask }), clean.deps), EXIT.refused);
  assert.equal(
    (await loadReceipts(clean.out)).some((receipt) => receipt.kind === "desk-cleared"),
    false,
  );
  // Under the customer's lock, like any run.
  await writeFile(path.join(w.out, "handover-run-cus_alpha.lock"), "{}\n");
  assert.equal(await runRunner(clear, w.deps), EXIT.refused);
  await assertValueFree(w);
});

// ---------------------------------------------------------------------------
// Chunk 4: the planned handback

await test("args: --handback names one Stripe customer, with nothing else to pick", () => {
  const base = ["--batch", "b-1", "--out", "/o", "--access-read-side", "cb"];
  const ok = parseRunnerArgs(["--handback", "cus_alpha", ...base], "/o");
  assert.ok(!("error" in ok));
  assert.deepEqual(ok.ask, { kind: "handback", customerId: "cus_alpha", people: undefined });
  for (const bad of [
    ["--handback", "ada@example.com", ...base],
    ["--handback", "cus_alpha", "--next", ...base],
    ["--handback", "cus_alpha", "--list", ...base],
    ["--handback", "cus_alpha", "--batch", "b", "--out", "/o"],
    // A whole sha256, and only for a handback.
    ["--handback", "cus_alpha", "--people-sha256", "1", ...base],
    ["--handback", "cus_alpha", "--people-sha256", "", ...base],
    ["--handback", "cus_alpha", "--people-sha256", since(1, 0).sha256.slice(1), ...base],
    ["--next", ...teams, "--people-sha256", since(1, 0).sha256, ...base],
    ["--confirm-renewal", "cus_alpha", "--people-sha256", since(1, 0).sha256, ...base],
  ])
    assert.ok("error" in parseRunnerArgs(bad, "/o"), bad.join(" "));
  const who = since(2, 0).sha256;
  const named = parseRunnerArgs(["--handback", "cus_alpha", "--people-sha256", who, ...base], "/o");
  assert.ok(!("error" in named));
  assert.deepEqual(named.ask, {
    kind: "handback",
    customerId: "cus_alpha",
    people: who,
  });
});

await test("run: --handback releases canary 0 at flipAt, proves it, and canary 0 completes", async () => {
  const w = await world();
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  w.log.length = 0;
  const ask = w.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(ask, w.deps), EXIT.moved);
  // Preconditions and the write gates ran; the over-capacity sweep is for moves only.
  assert.equal(w.log[0], "preconditions");
  assert.ok(!w.log.includes("sweep"));
  // The store got Stripe's period end read now.
  assert.ok(w.log.includes(`release:cus_alpha:${T0 + 14 * DAY}`), w.log.join("\n"));
  assert.deepEqual(w.writes, ["cus_alpha:1", "cus_alpha:2"]);
  assert.ok(!w.log.some((line) => line.startsWith("read:cus_beta")), "only the named customer");
  const receipts = await loadReceipts(w.out);
  const planned = receipts.filter((receipt) => receipt.kind === "handed-back-planned");
  assert.equal(planned.length, 1);
  assert.deepEqual(
    { ...planned[0], writtenAt: 0, flipAt: 0 },
    {
      format: "egghead-handover-receipt/v1",
      kind: "handed-back-planned",
      role: "canary-0",
      customerId: "cus_alpha",
      subscriptionId: "sub_B",
      batchId: "batch-2",
      writtenAt: 0,
      generation: 2,
      flipAt: 0,
      rowReleased: true,
      importedGrantsReopened: true,
      memberFlagsRestored: true,
      people: { added: 0, takenOff: 0 },
    },
  );
  // A proven release writes no run receipt and opens no desk case.
  assert.equal(receipts.filter((receipt) => receipt.kind === "run").length, 1);
  assert.ok(
    w.printed.includes("handed back customer=cus_alpha subscription=sub_B outcome=released"),
  );
  // Canary 0's second handover is next, on the same customer; then canary 0 is proven,
  // and canary 1's gate opens (this world has no canary 1 customer to pick).
  assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: { kind: "canary", index: 1 }, batchId: "batch-4" }), w.deps),
    EXIT.refused,
  );
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"none-eligible"}');
  await assertValueFree(w);
});

await test("run: a team of two goes first if no other is left, over, back and over again", async () => {
  const line = "no team on the list has only its owner: a team of two may go first";
  const both = await world({ people: [ALPHA, GAMMA] });
  assert.equal(await runRunner(both.args(), both.deps), EXIT.moved);
  assert.deepEqual(both.writes, ["cus_alpha:1"]);
  assert.ok(!both.printed.includes(line));

  // A team that wasn't read could be one with only its owner. So could one without a seat count.
  const unsure = "not every team on the list was read: a team of two can't go first";
  const missing = JSON.stringify({ version: 1, teams: ["sub_C", "sub_gone"] });
  const partly: readonly (Parameters<typeof world>[0] & { gone?: string })[] = [
    { teamList: missing },
    { unreadableTeams: 1 },
    { people: [ALPHA, GAMMA], gone: "cus_alpha" },
  ];
  await mapInOrder(partly, async ({ gone, ...setup }) => {
    const v = await world({ people: [GAMMA], ...setup });
    const { stripe } = v.deps.facts;
    const deps: RunnerDeps = {
      ...v.deps,
      facts: {
        ...v.deps.facts,
        stripe: {
          ...stripe,
          subscriptions: async (customerId) => {
            if (customerId === gone) throw new Error("stripe down");
            return stripe.subscriptions(customerId);
          },
        },
      },
    };
    assert.equal(await runRunner(v.args(), deps), EXIT.refused);
    assert.ok(v.printed.includes(unsure), v.printed.join("\n"));
    assert.ok(!v.printed.includes(line));
    assert.ok(v.printed.includes("  customer=cus_gamma reasons=not-owner-only"));
    assert.deepEqual(v.writes, []);
  });

  const w = await world({ people: [GAMMA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.ok(w.printed.includes(line), w.printed.join("\n"));
  const back = { kind: "handback", customerId: "cus_gamma" } as const;
  assert.equal(await runRunner(w.args({ ask: back, batchId: "batch-2" }), w.deps), EXIT.moved);
  assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.moved);
  assert.deepEqual(w.writes, ["cus_gamma:1", "cus_gamma:2", "cus_gamma:3"]);
  // Proven: it runs once, and canary 1's gate is open.
  assert.equal(await runRunner(w.args({ batchId: "batch-4" }), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"canary-0-complete"}');
  const one = w.args({ ask: { kind: "canary", index: 1 }, batchId: "batch-5" });
  assert.equal(await runRunner(one, w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"none-eligible"}');
  await assertValueFree(w);
});

await test("run: --handback refuses a customer this runner never adopted, and runs after preconditions", async () => {
  const w = await world({ people: [ALPHA] });
  const ask = w.args({ ask: handback() });
  assert.equal(await runRunner(ask, w.deps), EXIT.refused);
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"not-adopted-by-runner"}'));
  assert.deepEqual(w.writes, []);

  const refused = await world({ people: [ALPHA], preconditions: "refused" });
  assert.equal(await runRunner(refused.args({ ask: handback() }), refused.deps), EXIT.refused);
  assert.ok(refused.printed.includes("refused alert-drain-unproven"), refused.printed.join("\n"));
  assert.deepEqual(refused.writes, []);
  const off = await world({ people: [ALPHA], writes: { membership: true, team: false } });
  assert.equal(await runRunner(off.args({ ask: handback() }), off.deps), EXIT.refused);
  assert.deepEqual(off.alerts, ['alert=handover-runner-refused {"reasons":"team-writes-off"}']);
  assert.deepEqual(off.writes, []);
});

await test("run: a release read-back with a false fact is on the record and opens a desk case", async () => {
  const w = await world({
    people: [ALPHA],
    releaseFacts: { rowReleased: true, importedGrantsReopened: false, memberFlagsRestored: true },
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.notMoved,
  );
  const receipts = await loadReceipts(w.out);
  const planned = receipts.find((receipt) => receipt.kind === "handed-back-planned");
  assert.ok(planned?.kind === "handed-back-planned");
  assert.equal(planned.importedGrantsReopened, false);
  assert.ok(
    w.printed.includes("desk case customer=cus_alpha reasons=imported-grants-closed"),
    w.printed.join("\n"),
  );
  // Canary 0 is not proven: its second handover still refuses.
  assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.refused);
  assert.ok(
    w.alerts.includes('alert=handover-runner-refused {"reasons":"canary-0-handback-missing"}'),
  );
  // The desk stop holds the customer until the desk clears it: a refusal that
  // moved nothing, so no run receipt (chunk 3 r2 item 15).
  const writes = w.writes.length;
  const files = (await w.files()).map((file) => file.name);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-3" }), w.deps),
    EXIT.refused,
  );
  assert.ok(w.alerts.some((line) => line.startsWith("alert=handover-desk-hold")));
  assert.ok(w.printed.includes("refused desk-hold,batch-2,release-mismatch"), w.printed.join("\n"));
  assert.equal(w.writes.length, writes);
  assert.deepEqual(
    (await w.files()).map((file) => file.name),
    files,
    "no receipt, record or desk case",
  );
  await assertValueFree(w);
});

// ---------------------------------------------------------------------------
// Chunk 3 r1: one canonical root, the runner's lock, and a gate that trusts only settled runs

await test("args: the root comes from HANDOVER_RUNNER_ROOT; --out and --state may only repeat it", () => {
  const base = ["--canary", "0", ...teams, "--batch", "b-1", "--access-read-side", "cb"];
  const ok = parseRunnerArgs(base, "/srv/handover");
  assert.ok(!("error" in ok));
  assert.equal(ok.out, "/srv/handover");
  assert.equal(ok.state, "/srv/handover/state");
  const same = parseRunnerArgs(
    [...base, "--out", "/srv/handover/", "--state", "/srv/handover/state"],
    "/srv/handover",
  );
  assert.ok(!("error" in same));
  // Two operators pointing at two folders would hold two locks and two canary histories.
  for (const [argv, root] of [
    [[...base, "--out", "/srv/other"], "/srv/handover"],
    [[...base, "--state", "/srv/handover/other"], "/srv/handover"],
    [[...base, "--out", "/srv/handover"], undefined],
    [base, "relative/root"],
  ] as const)
    assert.ok("error" in parseRunnerArgs(argv, root), `${argv.join(" ")} root=${root ?? "-"}`);
});

await test("run: a second run while the runner's lock is held refuses, writing nothing; --list still reads", async () => {
  const w = await world();
  const held = await acquireRunnerLock(w.out);
  assert.ok(held);
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"runner-locked"}'));
  assert.deepEqual(w.log, [], "no preconditions, sweep or customer read");
  assert.deepEqual(w.writes, []);
  const desk = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
  });
  assert.equal(await runRunner(desk, w.deps), EXIT.refused, "desk commands take it too");
  assert.equal(await runRunner(w.args({ listOnly: true }), w.deps), EXIT.moved);
  await held.release();
  // Released after every run, refused or not.
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.ok(await acquireRunnerLock(w.out).then((lock) => lock?.release().then(() => true)));
});

await test("run: the gate refuses while a run is unfinished or a finished run has no receipt", async () => {
  const w = await world();
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const store = fileRunStore(w.out, "cus_alpha");
  const done = await store.load();
  assert.ok(done?.step === "done");

  // A crash between the outcome and the receipt: the record is done, no receipt.
  const names = await readdir(w.out);
  const receipt = names.find((name) => name.startsWith("receipt-run-cus__alpha"));
  assert.ok(receipt);
  const kept = await readFile(path.join(w.out, receipt), "utf8");
  await unlink(path.join(w.out, receipt));
  const writes = w.writes.length;
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"run-receipt-missing"}'));
  assert.ok(w.printed.includes("receipt missing customer=cus_alpha batch=batch-1"));
  assert.equal(w.writes.length, writes, "canary 0 was not picked again");
  await writeFile(path.join(w.out, receipt), kept);

  // A run that never finished.
  await store.save({ ...done, step: "adopting", outcome: null });
  assert.equal(
    await runRunner(w.args({ ask: { kind: "canary", index: 1 }, batchId: "batch-2" }), w.deps),
    EXIT.refused,
  );
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"run-record-unfinished"}'));
  assert.ok(w.printed.includes("unfinished customer=cus_alpha batch=batch-1 step=adopting"));
  assert.equal(w.writes.length, writes);
});

await test("run: a forged receipt with no run record is never counted, and is alerted", async () => {
  const w = await world();
  // An adopted canary 0 receipt this root's records never produced.
  await recordReceipt(
    w.out,
    buildRunReceipt({
      role: "canary-0",
      customerId: "cus_alpha",
      subscriptionId: "sub_B",
      batchId: "forged",
      writtenAt: T0,
      accessReadSide: "cb",
      teamsSha256: null,
      organizationId: "org_1",
      railsSourceId: "9001",
      before: { state: "rails_owned", generation: 0 },
      after: { state: "cb_owned", generation: 1 },
      generation: 1,
      guards: [],
      holds: [],
      adoption: { grantsWritten: 1, grantsClosed: 1, membershipsCleared: 0 },
      readBack: { ok: true, mismatches: [] },
      startedAt: T0 - 60,
      flipAt: T0 - 30,
      adoptedAt: T0 - 10,
      finishedAt: T0,
      outcome: { kind: "adopted", subscriptionId: "handover_sub_x" },
    }),
  );
  // It doesn't make canary 0 look adopted: canary 0 runs as if it were never there.
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.ok(w.alerts.includes('alert=handover-receipt-unproven {"count":1}'));
  assert.ok(w.printed.includes("unproven receipt kind=run customer=cus_alpha"));
  // Nor a planned handback.
  const elsewhere = await world({ people: [ALPHA] });
  await recordReceipt(
    elsewhere.out,
    (await loadReceipts(w.out)).find((r) => r.kind === "run" && r.batchId === "forged") ??
      assert.fail("no forged receipt"),
  );
  assert.equal(
    await runRunner(
      elsewhere.args({ ask: { kind: "handback", customerId: "cus_alpha" }, batchId: "b-2" }),
      elsewhere.deps,
    ),
    EXIT.refused,
  );
  assert.ok(
    elsewhere.alerts.includes('alert=handover-runner-refused {"reasons":"not-adopted-by-runner"}'),
  );
  assert.deepEqual(elsewhere.writes, []);
});

await test("run: a customer with two map rows is not eligible, and nothing moves (chunk 3 r1 item 4)", async () => {
  // BETA's map row names ALPHA's customer: two teams behind one customer-wide marker.
  const w = await world({ people: [ALPHA, { ...BETA, customerId: "cus_alpha" }] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.ok(w.printed.some((line) => line.includes("customer=cus_alpha reasons=not-one-map-row")));
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"none-eligible"}'));
  assert.deepEqual(w.writes, []);
});

// ---------------------------------------------------------------------------
// Chunk 3 r1 items 5–9

await test("args: a batch id follows the code rule, so no uppercase letter or dot", () => {
  const base = ["--canary", "0", ...teams, "--out", "/o", "--access-read-side", "cb"];
  for (const bad of ["S5.canary0", "Batch-1", "b.1", ""])
    assert.ok("error" in parseRunnerArgs([...base, "--batch", bad], "/o"), bad);
  for (const good of ["s5-canary0", "b_1", "b:1"])
    assert.ok(!("error" in parseRunnerArgs([...base, "--batch", good], "/o")), good);
});

await test("run: refused preconditions alert the desk (item 6)", async () => {
  const w = await world({ preconditions: "refused" });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.ok(
    w.alerts.includes('alert=handover-runner-refused {"reasons":"alert-drain-unproven"}'),
    w.alerts.join("\n"),
  );
  assert.deepEqual(w.writes, []);
});

await test("run: a receipt id it can't hold refuses before anything moves (item 5)", async () => {
  const w = await world({ people: [{ ...ALPHA, sourceId: "90 01" }] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused, w.printed.join("\n"));
  assert.ok(
    w.alerts.includes('alert=handover-runner-refused {"reasons":"rails-source-id-invalid"}'),
    w.alerts.join("\n"),
  );
  assert.deepEqual(w.writes, []);
  assert.equal(await fileRunStore(w.out, "cus_alpha").load(), null);
});

await test("run: a receipt that won't build leaves a fallback receipt and a desk case (item 5)", async () => {
  const w = await world({ people: [ALPHA], organizationFor: () => "org with space" });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(
    w.alerts.some((line) => line.startsWith("alert=handover-receipt-failed")),
    w.alerts.join("\n"),
  );
  const files = await w.files();
  const fallback = files.find((f) => f.name.startsWith("receipt-receipt-failed-cus__alpha"));
  assert.ok(fallback, files.map((f) => f.name).join(","));
  assert.ok(!files.some((f) => f.name.startsWith("receipt-run-")));
  const desk = files.find((f) => f.name.startsWith("desk-case-receipt-failed-cus__alpha"));
  assert.ok(desk);
  const deskCase: unknown = JSON.parse(desk.text);
  assert.ok(typeof deskCase === "object" && deskCase !== null);
  assert.deepEqual(Reflect.get(deskCase, "reasons"), ["receipt-build-failed", "adopted"]);
  // Our own fallback is proven by its record, never reported as a forgery,
  // and it counts for no gate: the next batch still waits on the desk.
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.ok(!w.alerts.some((line) => line.startsWith("alert=handover-receipt-unproven")));
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"run-receipt-missing"}'));
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  await assertValueFree(w);
});

await test("receipts: a receipt on file is never overwritten (item 8)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt);
  const before = await w.files();
  await assert.rejects(
    recordReceipt(w.out, { ...receipt, writtenAt: receipt.writtenAt + 1 }),
    ReceiptExistsError,
  );
  assert.deepEqual(await w.files(), before, "nothing changed, the log included");
});

await test("run: a finished batch never runs again, even as a handback (item 8)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const before = await w.files();
  assert.equal(
    await runRunner(w.args({ ask: { kind: "handback", customerId: "cus_alpha" } }), w.deps),
    EXIT.refused,
  );
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"batch-already-used"}'));
  assert.ok(w.printed.includes("batch used batch=batch-1"));
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  assert.deepEqual(await w.files(), before);
});

await test("receipts: a run with no record says after: null, never a state nobody read (item 9)", () => {
  const receipt = buildRunReceipt({
    role: "canary-0",
    customerId: "cus_alpha",
    subscriptionId: "sub_B",
    batchId: "batch-1",
    writtenAt: T0,
    accessReadSide: "cb",
    teamsSha256: null,
    organizationId: null,
    railsSourceId: "9001",
    before: null,
    after: null,
    generation: 0,
    guards: [],
    holds: [],
    adoption: null,
    readBack: null,
    startedAt: T0,
    flipAt: null,
    adoptedAt: null,
    finishedAt: T0,
    outcome: { kind: "aborted-before-write", reasons: ["ownership-unreadable"] },
  });
  assert.equal(receipt.kind === "run" ? receipt.after : "not-run", null);
});

await test("run: the same batch resumes its crashed run; another batch still refuses", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const store = fileRunStore(w.out, "cus_alpha");
  const done = await store.load();
  assert.ok(done?.step === "done");
  // The crash: adoption was under way, no outcome and no receipt.
  for (const name of await readdir(w.out))
    if (name.startsWith("receipt-") || name.startsWith("desk-case-"))
      await unlink(path.join(w.out, name));
  await store.save({ ...done, step: "adopting", outcome: null });

  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"run-record-unfinished"}'));

  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.printed.includes("resume customer=cus_alpha batch=batch-1 step=adopting"));
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt?.kind === "run" && receipt.outcome.kind === "adopted");
  assert.equal(receipt.batchId, "batch-1");
  assert.deepEqual(w.writes, ["cus_alpha:1"], "no second marker write");
});

await test("run: a done batch with no receipt gets the fallback once, then it is the desk's", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  for (const name of await readdir(w.out))
    if (name.startsWith("receipt-")) await unlink(path.join(w.out, name));

  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved, w.printed.join("\n"));
  assert.ok(w.printed.includes("receipt fallback customer=cus_alpha batch=batch-1"));
  const files = await w.files();
  assert.ok(files.some((f) => f.name.startsWith("receipt-receipt-failed-cus__alpha-batch-1")));

  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.ok(
    w.alerts.includes('alert=handover-runner-refused {"reasons":"receipt-fallback-on-file"}'),
  );
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
});

// ---------------------------------------------------------------------------
// Chunk 4c: renewal confirmation

const confirm = (customerId: string) => ({ kind: "confirm-renewal", customerId }) as const;

/** A paid renewal invoice for `subscription` whose new period runs from `start` to `end`. */
const renewalInvoice = (subscription: string, start: number, end = T0 + 14 * DAY) => ({
  id: "in_renewal",
  status: "paid",
  billing_reason: "subscription_cycle",
  subscription,
  lines: {
    has_more: false,
    data: [{ type: "subscription", subscription, period: { start, end } }],
  },
});

await test("args: --confirm-renewal takes one Stripe customer and no --list", () => {
  const base = ["--batch", "b-1", "--out", "/o", "--access-read-side", "cb"];
  const parsed = parseRunnerArgs(["--confirm-renewal", "cus_gamma", ...base], "/o");
  assert.ok(!("error" in parsed) && parsed.ask.kind === "confirm-renewal");
  for (const bad of [
    ["--confirm-renewal", "gamma", ...base],
    ["--confirm-renewal", "cus_gamma", "--next", ...base],
    ["--confirm-renewal", "cus_gamma", "--list", ...base],
  ])
    assert.ok("error" in parseRunnerArgs(bad, "/o"), bad.join(" "));
});

await test("run: the ruled order end to end: canary 1's renewal confirmed, then --next moves (chunk 4c)", async () => {
  const w = await world({ people: [ALPHA, BETA, GAMMA] });
  // Canary 0: adopted, handed back, adopted again.
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.moved,
  );
  assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.moved);
  // Canary 1: the two-member team.
  const one = w.args({ ask: { kind: "canary", index: 1 }, batchId: "batch-4" });
  assert.equal(await runRunner(one, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.printed.includes("picked customer=cus_gamma subscription=sub_C"));
  const adopted = (await loadReceipts(w.out)).find(
    (receipt) => receipt.kind === "run" && receipt.role === "canary-1",
  );
  assert.ok(adopted?.kind === "run" && adopted.adoptedAt !== null);
  const { adoptedAt } = adopted;
  assert.ok(T0 + 14 * DAY > adoptedAt, "the renewal below starts after adoption");

  // --next waits on the renewal.
  assert.equal(
    await runRunner(w.args({ ask: { kind: "next" }, batchId: "batch-5" }), w.deps),
    EXIT.refused,
  );
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"canary-1-renewal-missing"}',
  );

  // Before the renewal is paid: reasons printed, nothing written, no alert.
  const alerts = w.alerts.length;
  const before = (await w.files()).length;
  const ask = w.args({ ask: confirm("cus_gamma"), batchId: "renew-1" });
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  assert.ok(
    w.printed.includes("renewal not confirmed customer=cus_gamma reasons=renewal-not-paid"),
  );
  assert.equal(w.alerts.length, alerts);
  assert.equal((await w.files()).length, before);

  // Paid, the next period from the old one's end: not yet on the row or Stripe's period.
  const RENEWED = T0 + 44 * DAY;
  w.renewal.invoices.push(renewalInvoice("sub_C", T0 + 14 * DAY, RENEWED));
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  assert.ok(
    w.printed.includes("renewal not confirmed customer=cus_gamma reasons=renewal-not-applied"),
    w.printed.join("\n"),
  );
  // Stripe moves on; the row hasn't yet (4c r1 finding: the row must advance).
  w.renewal.stripePeriodEnd = RENEWED;
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  assert.ok(
    w.printed.includes(
      "renewal not confirmed customer=cus_gamma reasons=row-period-mismatch,renewal-not-applied",
    ),
  );
  // The row reaches the renewed period: confirmed, on a receipt bound to the adopting batch.
  w.renewal.rowPeriodEnd = RENEWED;
  w.log.length = 0;
  assert.equal(await runRunner(ask, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(!w.log.includes("preconditions") && !w.log.includes("sweep"), "read-only");
  assert.ok(w.printed.includes("renewal confirmed customer=cus_gamma invoice=in_renewal"));
  const confirmed = (await loadReceipts(w.out)).find(
    (receipt) => receipt.kind === "renewal-confirmed",
  );
  assert.deepEqual(confirmed && { ...confirmed, writtenAt: 0 }, {
    format: "egghead-handover-receipt/v1",
    kind: "renewal-confirmed",
    role: "canary-1",
    customerId: "cus_gamma",
    subscriptionId: "sub_C",
    batchId: "renew-1",
    writtenAt: 0,
    adoptingBatchId: "batch-4",
    generation: adopted.generation,
    invoiceId: "in_renewal",
    invoicePeriodStart: T0 + 14 * DAY,
    rowPeriodEnd: RENEWED,
    stripeCurrentPeriodEnd: RENEWED,
  });
  // The record holds the renewal too (chunk 3 r2 item 3).
  assert.deepEqual((await fileRunStore(w.out, "cus_gamma").load())?.history.at(-1), {
    batchId: "renew-1",
    generation: adopted.generation,
    outcome: "renewal-confirmed",
    role: "canary-1",
    purpose: "confirm-renewal",
    invoiceId: "in_renewal",
    // What was judged, so a crash before the receipt can still write it (r3 B4).
    renewal: {
      invoicePeriodStart: T0 + 14 * DAY,
      rowPeriodEnd: RENEWED,
      stripePeriodEnd: RENEWED,
    },
  });
  // Again: already confirmed, nothing new.
  const files = (await w.files()).length;
  assert.equal(
    await runRunner(w.args({ ask: confirm("cus_gamma"), batchId: "renew-2" }), w.deps),
    EXIT.moved,
  );
  assert.ok(w.printed.includes("renewal already confirmed customer=cus_gamma batch=batch-4"));
  assert.equal((await w.files()).length, files);

  // The gate opens: the rest, one at a time.
  assert.equal(
    await runRunner(w.args({ ask: { kind: "next" }, batchId: "batch-6" }), w.deps),
    EXIT.moved,
    w.printed.join("\n"),
  );
  assert.ok(w.writes.some((write) => write.startsWith("cus_beta:")));
  assert.ok(!w.alerts.some((line) => line.startsWith("alert=handover-receipt-unproven")));
  await assertValueFree(w);
});

await test("run: --confirm-renewal refuses a team it never adopted, or one moved since adoption", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(
    await runRunner(w.args({ ask: confirm("cus_alpha"), batchId: "renew-1" }), w.deps),
    EXIT.refused,
  );
  assert.ok(w.alerts.includes('alert=handover-runner-refused {"reasons":"not-adopted-by-runner"}'));
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.moved,
  );
  // Handed back: the adoption's receipt stands, but the record moved on.
  w.renewal.invoices.push(renewalInvoice("sub_B", w.clock() + DAY));
  assert.equal(
    await runRunner(w.args({ ask: confirm("cus_alpha"), batchId: "renew-2" }), w.deps),
    EXIT.refused,
  );
  assert.ok(
    w.alerts.includes('alert=handover-runner-refused {"reasons":"not-cb-owned-since-adoption"}'),
  );
  assert.ok(!(await w.files()).some((file) => file.name.startsWith("receipt-renewal-confirmed")));
});

await test("run: --confirm-renewal names what didn't hold, and an unreadable read is a reason", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt?.kind === "run" && receipt.adoptedAt !== null);
  w.renewal.invoices.push(renewalInvoice("sub_B", receipt.adoptedAt + DAY));
  w.renewal.rowPeriodEnd = T0 + 13 * DAY;
  const ask = w.args({ ask: confirm("cus_alpha"), batchId: "renew-1" });
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  assert.ok(
    w.printed.includes(
      "renewal not confirmed customer=cus_alpha reasons=row-period-mismatch,renewal-not-applied",
    ),
  );
  w.renewal.fail = true;
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved);
  assert.ok(
    w.printed.includes("renewal not confirmed customer=cus_alpha reasons=renewal-facts-unreadable"),
  );
  assert.ok(!(await w.files()).some((file) => file.name.startsWith("receipt-renewal-confirmed")));
});

// ---------------------------------------------------------------------------
// Chunk 3 r2 item 1: a batch id names one run, once

await test("run: a batch id used anywhere in the root refuses, on its customer or a new one (r2 item 1)", async () => {
  const w = await world({ people: [ALPHA, BETA, GAMMA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.moved,
  );
  const files = await w.files();
  const writes = [...w.writes];
  // Canary 0's old batch, after its handback: never a second adoption under it.
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-already-used"}');
  assert.ok(w.printed.includes("batch used batch=batch-1"));
  // The handback's batch, as a run.
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-already-used"}');
  // A done batch on a new customer.
  assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: { kind: "canary", index: 1 }, batchId: "batch-1" }), w.deps),
    EXIT.refused,
  );
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-already-used"}');
  // Or as a handback.
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-3" }), w.deps),
    EXIT.refused,
  );
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-already-used"}');
  assert.deepEqual(w.writes, [...writes, "cus_alpha:3"], "only batch-3 wrote");
  assert.ok((await w.files()).length > files.length);
});

await test("run: a batch only a run record remembers still refuses, its receipts lost (r2 item 1)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.moved,
  );
  for (const name of await readdir(w.out))
    if (name.includes("-batch-1.")) await unlink(path.join(w.out, name));
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-already-used"}');
  assert.deepEqual(w.writes, ["cus_alpha:1", "cus_alpha:2"]);
});

await test("run: a stop the desk cleared doesn't let its batch run again (r2 item 1)", async () => {
  const w = await world({
    people: [ALPHA],
    adopt: () => ({ status: "held", holds: ["roster_unmapped"] }),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
    batchId: "clear-1",
  });
  assert.equal(await runRunner(clear, w.deps), EXIT.moved);
  const writes = w.writes.length;
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-already-used"}');
  assert.equal(w.writes.length, writes);
});

await test("receipts: no two batch ids share a file, so canary:0 and canary_0 both record (r2 item 1)", async () => {
  const ids = ["canary:0", "canary_0", "canary__0", "canary_-0", "Canary_0", "canary_c0"];
  const keys = ids.map((id) => fileKey(id).toLowerCase());
  assert.equal(new Set(keys).size, ids.length, keys.join(" "));
  assert.throws(() => fileKey("a b"));
  const out = await mkdtemp(path.join(os.tmpdir(), "handover-keys-"));
  await Promise.all(
    ["canary:0", "canary_0"].map((batchId, index) =>
      recordReceipt(
        out,
        buildReceiptFailedReceipt({ ...failedIds, batchId, writtenAt: T0 + index }),
      ),
    ),
  );
  assert.deepEqual(
    (await loadReceipts(out)).map((receipt) => receipt.kind !== "desk-cleared" && receipt.batchId),
    ["canary:0", "canary_0"],
  );
});

await test("receipts: two writers of one receipt never share a temp file; one wins, whole (r2 item 8)", async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), "handover-temp-"));
  const results = await Promise.allSettled(
    [1, 2].map((writtenAt) =>
      recordReceipt(out, buildReceiptFailedReceipt({ ...failedIds, writtenAt })),
    ),
  );
  const won = results.flatMap((result, index) =>
    result.status === "fulfilled" ? [index + 1] : [],
  );
  assert.equal(won.length, 1);
  for (const result of results)
    if (result.status === "rejected") assert.ok(result.reason instanceof ReceiptExistsError);
  const [receipt] = await loadReceipts(out);
  assert.equal(receipt?.writtenAt, won[0]);
  assert.ok(!(await readdir(out)).some((name) => name.endsWith(".tmp")), "no temp left");
});

await test("run: a receipt that won't record after real effects still leaves the fallback, alerted (r2 item 1)", async () => {
  const w = await world({ people: [ALPHA] });
  // Something already holds the run receipt's name when the run gets there.
  const deps: RunnerDeps = {
    ...w.deps,
    readBack: async () => {
      await mkdir(path.join(w.out, "receipt-run-cus__alpha-batch-1.json"));
      return [];
    },
  };
  assert.equal(await runRunner(w.args(), deps), EXIT.moved);
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  assert.ok(
    w.alerts.includes(
      'alert=handover-receipt-failed {"customerId":"cus_alpha","batchId":"batch-1"}',
    ),
    w.alerts.join("\n"),
  );
  const names = await readdir(w.out);
  assert.ok(names.includes("receipt-receipt-failed-cus__alpha-batch-1.json"), names.join(","));
  assert.ok(names.includes("desk-case-receipt-failed-cus__alpha-batch-1.json"));
});

await test("run: a release that didn't read back writes its run receipt first, and settles only with both (r2 item 7)", async () => {
  const w = await world({
    people: [ALPHA],
    releaseFacts: { rowReleased: true, importedGrantsReopened: false, memberFlagsRestored: true },
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.notMoved,
  );
  const log = (await readFile(path.join(w.out, "handover-runs.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => Reflect.get(Object(JSON.parse(line)), "kind"));
  assert.deepEqual(log, ["run", "run", "handed-back-planned"]);
  const unsettledWithout = async (name: string) => {
    const file = path.join(w.out, name);
    const kept = await readFile(file, "utf8");
    await unlink(file);
    w.printed.length = 0;
    assert.equal(await runRunner(w.args({ batchId: "batch-9" }), w.deps), EXIT.refused, name);
    assert.ok(w.printed.includes("receipt missing customer=cus_alpha batch=batch-2"), name);
    await writeFile(file, kept);
  };
  await unsettledWithout("receipt-run-cus__alpha-batch-2.json");
  await unsettledWithout("receipt-handed-back-planned-cus__alpha-batch-2.json");
});

await test("run: a crashed --handback resumes with its batch, or gets the fallback once (r2 item 6)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const ask = w.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(ask, w.deps), EXIT.moved);
  const store = fileRunStore(w.out, "cus_alpha");
  const done = await store.load();
  assert.ok(done?.step === "done" && done.purpose === "planned-handback");
  // A crash after the outcome, before the receipt: the fallback, never batch-already-run.
  await unlink(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"));
  assert.equal(await runRunner(ask, w.deps), EXIT.notMoved, w.printed.join("\n"));
  assert.ok(w.printed.includes("receipt fallback customer=cus_alpha batch=batch-2"));
  assert.equal(await runRunner(ask, w.deps), EXIT.refused);
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"receipt-fallback-on-file"}',
  );

  // A crash mid-release: the same batch resumes it to its receipt.
  const v = await world({ people: [ALPHA] });
  assert.equal(await runRunner(v.args(), v.deps), EXIT.moved);
  const vask = v.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(vask, v.deps), EXIT.moved);
  const vstore = fileRunStore(v.out, "cus_alpha");
  const vdone = await vstore.load();
  assert.ok(vdone?.step === "done");
  await unlink(path.join(v.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"));
  await vstore.save({
    ...vdone,
    step: "releasing",
    outcome: null,
    history: vdone.history.slice(0, -1),
  });
  assert.equal(await runRunner(vask, v.deps), EXIT.moved, v.printed.join("\n"));
  assert.ok(
    (await loadReceipts(v.out)).some(
      (receipt) => receipt.kind === "handed-back-planned" && receipt.batchId === "batch-2",
    ),
  );
});

await test("run records: saves never share a temp file, and leave none (r2 item 8)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const store = fileRunStore(w.out, "cus_alpha");
  const done = await store.load();
  assert.ok(done);
  const saves = await Promise.allSettled(
    [1, 2, 3, 4].map((tries) => store.save({ ...done, handbackTries: tries })),
  );
  assert.deepEqual(
    saves.map((save) => save.status),
    ["fulfilled", "fulfilled", "fulfilled", "fulfilled"],
  );
  assert.ok(!(await readdir(w.out)).some((name) => name.endsWith(".tmp")));
  assert.ok([1, 2, 3, 4].includes((await store.load())?.handbackTries ?? 0));
});

// ---------------------------------------------------------------------------
// Chunk 3 r2 item 2: a run remembers what it was asked to be

/** Canary 0 adopted, then crashed back to mid-adoption with no receipt. */
async function crashedCanaryZero() {
  const w = await world({ people: [ALPHA, GAMMA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const store = fileRunStore(w.out, "cus_alpha");
  const done = await store.load();
  assert.ok(done?.step === "done");
  for (const name of await readdir(w.out))
    if (name.startsWith("receipt-") || name.startsWith("desk-case-"))
      await unlink(path.join(w.out, name));
  await store.save({ ...done, step: "adopting", outcome: null, history: [] });
  return w;
}

await test("run: a crashed canary 0 resumes only as canary 0, never as --canary 1 or --next (r2 item 2)", async () => {
  const w = await crashedCanaryZero();
  const files = (await w.files()).map((file) => file.name);
  const refusedAs = async (ask: RunnerArgs["ask"]) => {
    assert.equal(await runRunner(w.args({ ask }), w.deps), EXIT.refused, ask.kind);
    assert.equal(
      w.alerts.at(-1),
      'alert=handover-runner-refused {"reasons":"batch-role-mismatch"}',
    );
  };
  await refusedAs({ kind: "canary", index: 1 });
  await refusedAs({ kind: "next" });
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  assert.deepEqual(
    (await w.files()).map((file) => file.name),
    files,
    "nothing written",
  );
  // As itself it resumes, and its receipt says canary 0.
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved, w.printed.join("\n"));
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt?.kind === "run" && receipt.role === "canary-0");
  assert.equal((await fileRunStore(w.out, "cus_alpha").load())?.history[0]?.role, "canary-0");
});

await test("run: a done canary 0 with no receipt gets its fallback only as canary 0 (r2 item 2)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  for (const name of await readdir(w.out))
    if (name.startsWith("receipt-")) await unlink(path.join(w.out, name));
  assert.equal(
    await runRunner(w.args({ ask: { kind: "canary", index: 1 } }), w.deps),
    EXIT.refused,
  );
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-role-mismatch"}');
  assert.ok(!(await readdir(w.out)).some((name) => name.startsWith("receipt-")));
});

await test("run: a crashed planned handback resumes only through --handback (r2 item 2)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const ask = w.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(ask, w.deps), EXIT.moved);
  const store = fileRunStore(w.out, "cus_alpha");
  const done = await store.load();
  assert.ok(done?.step === "done");
  await unlink(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"));
  await store.save({
    ...done,
    step: "releasing",
    outcome: null,
    history: done.history.slice(0, -1),
  });
  const files = (await w.files()).map((file) => file.name);
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"batch-purpose-mismatch"}',
  );
  assert.deepEqual(
    (await w.files()).map((file) => file.name),
    files,
  );
  // A record saved for another role than the adoption's doesn't resume either.
  const crashed = await store.load();
  assert.ok(crashed);
  await store.save({ ...crashed, role: "canary-1" });
  assert.equal(await runRunner(ask, w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-role-mismatch"}');
  await store.save(crashed);
  assert.equal(await runRunner(ask, w.deps), EXIT.moved, w.printed.join("\n"));
  // And a run's batch never resumes as a handback: canary 0's second adoption crashed.
  assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.moved);
  const second = await store.load();
  assert.ok(second?.step === "done" && second.batchId === "batch-3");
  await unlink(path.join(w.out, "receipt-run-cus__alpha-batch-3.json"));
  await store.save({
    ...second,
    step: "adopting",
    outcome: null,
    history: second.history.slice(0, -1),
  });
  const writes = [...w.writes];
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-3" }), w.deps),
    EXIT.refused,
  );
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"batch-purpose-mismatch"}',
  );
  assert.deepEqual(w.writes, writes);
});

await test("run: a resume under another --access-read-side refuses, with no receipt (r2 items 12, 15)", async () => {
  const w = await crashedCanaryZero();
  const files = (await w.files()).map((file) => file.name);
  assert.equal(await runRunner(w.args({ accessReadSide: "rails" }), w.deps), EXIT.refused);
  assert.ok(w.printed.includes("refused read-side-mismatch,cb"), w.printed.join("\n"));
  assert.deepEqual(w.writes, ["cus_alpha:1"]);
  assert.deepEqual(
    (await w.files()).map((file) => file.name),
    files,
  );
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
});

// ---------------------------------------------------------------------------
// Chunk 3 r2 item 3 and 4c r1: the renewal is judged live, never invented

/** Canary 0's whole chain, then canary 1 adopted and its renewal confirmed. */
async function renewedCanaryOne(setup: Parameters<typeof world>[0] = {}) {
  const w = await world({ people: [ALPHA, BETA, GAMMA], ...setup });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.moved,
  );
  assert.equal(await runRunner(w.args({ batchId: "batch-3" }), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: { kind: "canary", index: 1 }, batchId: "batch-4" }), w.deps),
    EXIT.moved,
  );
  w.renewal.invoices.push(renewalInvoice("sub_C", T0 + 14 * DAY, T0 + 44 * DAY));
  w.renewal.stripePeriodEnd = T0 + 44 * DAY;
  w.renewal.rowPeriodEnd = T0 + 44 * DAY;
  const confirmAsk = w.args({ ask: confirm("cus_gamma"), batchId: "renew-1" });
  assert.equal(await runRunner(confirmAsk, w.deps), EXIT.moved, w.printed.join("\n"));
  return w;
}

await test("run: --next re-judges canary 1's renewal live; a receipt alone moves nothing (r2 item 3)", async () => {
  const w = await renewedCanaryOne();
  const writes = [...w.writes];
  const next = w.args({ ask: { kind: "next" }, batchId: "batch-6" });
  // The row's period went back since the confirmation: the receipt isn't enough.
  w.renewal.rowPeriodEnd = T0 + 14 * DAY;
  assert.equal(await runRunner(next, w.deps), EXIT.refused);
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"canary-1-renewal-not-live"}',
  );
  assert.ok(
    w.printed.includes("canary 1 renewal not live reasons=row-period-mismatch,renewal-not-applied"),
    w.printed.join("\n"),
  );
  // Unreadable is a reason too.
  w.renewal.rowPeriodEnd = T0 + 44 * DAY;
  w.renewal.fail = true;
  assert.equal(await runRunner(next, w.deps), EXIT.refused);
  assert.ok(w.printed.includes("canary 1 renewal not live reasons=renewal-facts-unreadable"));
  assert.deepEqual(w.writes, writes, "nothing moved");
  // Live again: it moves.
  w.renewal.fail = false;
  assert.equal(await runRunner(next, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.writes.some((write) => write.startsWith("cus_beta:")));
});

await test("run: an invented renewal receipt proves nothing, and --next still waits (r2 item 3)", async () => {
  const w = await renewedCanaryOne();
  const store = fileRunStore(w.out, "cus_gamma");
  const record = await store.load();
  assert.ok(record);
  // The receipt stays; the record never confirmed it.
  await store.save({
    ...record,
    history: record.history.filter((entry) => entry.outcome !== "renewal-confirmed"),
  });
  const writes = [...w.writes];
  assert.equal(
    await runRunner(w.args({ ask: { kind: "next" }, batchId: "batch-6" }), w.deps),
    EXIT.refused,
  );
  assert.ok(w.alerts.includes('alert=handover-receipt-unproven {"count":1}'));
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"canary-1-renewal-missing"}',
  );
  assert.deepEqual(w.writes, writes);
});

await test("run: a confirm after a handback refuses, even with a renewal on file (4c r1 B4)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const [receipt] = await loadReceipts(w.out);
  assert.ok(receipt?.kind === "run" && receipt.adoptedAt !== null);
  w.renewal.invoices.push(renewalInvoice("sub_B", receipt.adoptedAt + DAY));
  const ask = w.args({ ask: confirm("cus_alpha"), batchId: "renew-1" });
  assert.equal(await runRunner(ask, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.moved,
  );
  assert.equal(
    await runRunner(w.args({ ask: confirm("cus_alpha"), batchId: "renew-2" }), w.deps),
    EXIT.refused,
  );
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"not-cb-owned-since-adoption"}',
  );
  assert.ok(!w.printed.some((line) => line.startsWith("renewal already confirmed")));
  // A used batch, on a team still adopted, refuses too.
  const v = await world({ people: [ALPHA] });
  assert.equal(await runRunner(v.args(), v.deps), EXIT.moved);
  assert.equal(
    await runRunner(v.args({ ask: confirm("cus_alpha"), batchId: "batch-1" }), v.deps),
    EXIT.refused,
  );
  assert.equal(v.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"batch-already-used"}');
});

// ---------------------------------------------------------------------------
// Chunk 3 r2 items 4, 5, 14: the records scan and the desk clear

await test("run: a record under another customer's file name, or one that won't parse, refuses root-corrupt (r2 item 4)", async () => {
  const w = await world();
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const text = await readFile(path.join(w.out, "handover-run-cus_alpha.json"), "utf8");
  // A copy that would prove ALPHA's run for BETA.
  await writeFile(path.join(w.out, "handover-run-cus_beta.json"), text);
  await assert.rejects(listRunRecords(w.out), RootCorruptError);
  const writes = [...w.writes];
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"root-corrupt"}');
  await writeFile(path.join(w.out, "handover-run-cus_beta.json"), "{");
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"root-corrupt"}');
  assert.deepEqual(w.writes, writes);
});

await test("run: a desk clear no record proves never counts as cleared (r2 item 5)", async () => {
  const w = await world({
    people: [ALPHA],
    adopt: () => ({ status: "held", holds: ["roster_unmapped"] }),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  // A desk-cleared receipt for the stopped batch, at another generation: unproven.
  await recordReceipt(
    w.out,
    buildDeskClearedReceipt({
      customerId: "cus_alpha",
      clearedBatchId: "batch-1",
      clearedGeneration: 7,
      clearedOutcome: "handed-back",
      cleared: "desk-stop",
      clearedBy: "egghead-desk",
      writtenAt: T0,
    }),
  );
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
    batchId: "clear-1",
  });
  assert.equal(await runRunner(clear, w.deps), EXIT.refused);
  assert.ok(!w.printed.some((line) => line.startsWith("already cleared")));
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"desk-cleared-receipt-on-file"}',
  );
  // Reported as a receipt no record proves.
  assert.ok(w.alerts.includes('alert=handover-receipt-unproven {"count":1}'), w.alerts.join("\n"));
});

await test("run: the desk settles a batch that moved nothing and whose receipt failed, once (r2 item 14)", async () => {
  // A second map row at L1 aborts the send; the receipt won't build, so the fallback is on file.
  const w = await world({
    people: [ALPHA],
    organizationFor: () => "org with space",
    mapRows: (_call, _ids, clock) => (clock > T0 ? 2 : 1),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  const failed = (await loadReceipts(w.out)).find((receipt) => receipt.kind === "receipt-failed");
  assert.ok(failed?.kind === "receipt-failed");
  assert.notEqual(failed.outcome, "adopted");
  w.printed.length = 0;
  await runRunner(w.args({ batchId: "batch-2" }), w.deps);
  assert.ok(
    w.printed.some((line) => line.startsWith("receipt missing")),
    w.printed.join("\n"),
  );
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "rails-off-boss" },
    batchId: "clear-1",
  });
  assert.equal(await runRunner(clear, w.deps), EXIT.moved, w.printed.join("\n"));
  const cleared = (await loadReceipts(w.out)).find((receipt) => receipt.kind === "desk-cleared");
  assert.ok(cleared?.kind === "desk-cleared");
  assert.equal(cleared.cleared, "receipt-failed");
  assert.equal(await runRunner(clear, w.deps), EXIT.moved);
  assert.ok(w.printed.includes("already cleared customer=cus_alpha batch=batch-1"));
  // Settled: the gate no longer waits on its receipt.
  w.printed.length = 0;
  await runRunner(w.args({ batchId: "batch-3" }), w.deps);
  assert.ok(!w.printed.some((line) => line.startsWith("receipt missing")), w.printed.join("\n"));
});

await test("run: a moved batch whose receipt failed gets its own receipt rebuilt, never a plain clear (r3 G3)", async () => {
  // Canary 0 adopts, and its receipt won't build: the fallback is on file.
  let mismatches: readonly string[] = ["grants-not-roster"];
  const w = await world({
    people: [ALPHA, BETA],
    organizationFor: () => "org with space",
    readBackAt: (call) => (call === 0 ? [] : mismatches),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "secret-desk" },
    batchId: "clear-1",
  });
  // The team no longer reads back: nothing is rebuilt or cleared, and the batch stays blocked.
  const before = (await w.files()).length;
  assert.equal(await runRunner(clear, w.deps), EXIT.refused);
  assert.ok(
    w.alerts.includes(
      'alert=handover-runner-refused {"reasons":"receipt-rebuild-blocked,rebuild-readback-mismatch"}',
    ),
    w.alerts.join("\n"),
  );
  assert.equal((await w.files()).length, before, "nothing written");
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.equal(w.alerts.at(-1), 'alert=handover-runner-refused {"reasons":"run-receipt-missing"}');
  // It reads back clean: the adoption's own receipt is rebuilt from the record, and proven.
  mismatches = [];
  assert.equal(await runRunner(clear, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.printed.includes("receipt rebuilt customer=cus_alpha batch=batch-1 outcome=adopted"));
  const receipts = await loadReceipts(w.out);
  assert.equal(receipts.filter((receipt) => receipt.kind === "desk-cleared").length, 0);
  const rebuilt = receipts.find((receipt) => receipt.kind === "run");
  assert.ok(rebuilt?.kind === "run");
  assert.deepEqual(rebuilt.readBack, { ok: true, mismatches: [] });
  const entry = (await fileRunStore(w.out, "cus_alpha").load())?.history.at(-1);
  assert.ok(entry?.adoptedAt !== undefined);
  assert.equal(rebuilt.adoptedAt, entry.adoptedAt, "from the record's entry");
  assert.equal(rebuilt.organizationId, null);
  // The chain remembers the team: canary 0's next step is its handback, never a second customer.
  w.printed.length = 0;
  assert.equal(await runRunner(w.args({ batchId: "batch-2" }), w.deps), EXIT.refused);
  assert.ok(
    !w.printed.some((line) => line.startsWith("picked customer=cus_beta")),
    w.printed.join("\n"),
  );
  assert.equal(await runRunner(w.args({ ask: handback(), batchId: "back-1" }), w.deps), EXIT.moved);
  await assertValueFree(w);
});

await test("run: a handback whose receipt failed is rebuilt against the live marker, then its stop is cleared on its own (r3 G1, G3)", async () => {
  // A hold after the marker hands back (a desk stop), and the receipt won't build.
  let timeless = false;
  const w = await world({
    people: [ALPHA],
    organizationFor: () => "org with space",
    adopt: () => ({ status: "held", holds: ["roster_unmapped"] }),
    liveOverride: (live) => (timeless ? { ...live, landedAt: null } : live),
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.notMoved);
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
    batchId: "clear-1",
  });
  // No live read: blocked, nothing written.
  timeless = true;
  const before = (await w.files()).length;
  assert.equal(await runRunner(clear, w.deps), EXIT.refused);
  assert.ok(w.alerts.at(-1)?.includes("rebuild-readback-unreadable"), w.alerts.at(-1));
  assert.equal((await w.files()).length, before, "nothing written");
  timeless = false;
  // First the receipt, rebuilt against the live marker back at Rails.
  assert.equal(await runRunner(clear, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(
    w.printed.includes("receipt rebuilt customer=cus_alpha batch=batch-1 outcome=handed-back"),
  );
  assert.equal(
    (await loadReceipts(w.out)).filter((receipt) => receipt.kind === "desk-cleared").length,
    0,
    "a rebuild is no clear",
  );
  // Then the stop, its own clear.
  assert.equal(await runRunner(clear, w.deps), EXIT.moved);
  assert.ok(
    w.printed.includes(
      "desk-cleared customer=cus_alpha batch=batch-1 outcome=handed-back cleared=desk-stop",
    ),
  );
  assert.equal(await runRunner(clear, w.deps), EXIT.moved);
  assert.ok(w.printed.includes("already cleared customer=cus_alpha batch=batch-1"));
  await assertValueFree(w);
});

await test("run: a receipt-failed clear never lifts a desk stop; a desk-stop clear does (r3 G1)", async () => {
  const w = await world({
    people: [ALPHA],
    releaseFacts: { rowReleased: true, importedGrantsReopened: false, memberFlagsRestored: true },
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.notMoved,
  );
  const entry = (await fileRunStore(w.out, "cus_alpha").load())?.history.at(-1);
  assert.ok(entry);
  const clearOf = (cleared: "receipt-failed" | "desk-stop") =>
    recordReceipt(
      w.out,
      buildDeskClearedReceipt({
        customerId: "cus_alpha",
        clearedBatchId: "batch-2",
        clearedGeneration: entry.generation,
        clearedOutcome: "release-mismatch",
        cleared,
        clearedBy: "egghead-desk",
        writtenAt: T0,
      }),
    );
  // A clear of the other kind, for this very batch as it finished: the hold stands.
  await clearOf("receipt-failed");
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-3" }), w.deps),
    EXIT.refused,
  );
  assert.ok(w.printed.includes("refused desk-hold,batch-2,release-mismatch"), w.printed.join("\n"));
  // Its own kind lifts it.
  await clearOf("desk-stop");
  w.printed.length = 0;
  await runRunner(w.args({ ask: handback(), batchId: "batch-4" }), w.deps);
  assert.ok(!w.printed.some((line) => line.includes("desk-hold")), w.printed.join("\n"));
});

await test("receipts: a desk clear counts for its batch only as it finished: generation, outcome, kind (r2 items 5, 14)", () => {
  const clear = buildDeskClearedReceipt({
    customerId: "cus_alpha",
    clearedBatchId: "batch-1",
    clearedGeneration: 2,
    clearedOutcome: "handed-back",
    cleared: "desk-stop",
    clearedBy: "egghead-desk",
    writtenAt: T0,
  });
  const done = {
    customerId: "cus_alpha",
    batchId: "batch-1",
    generation: 2,
    outcome: "handed-back",
  } as const;
  assert.equal(clearedByDesk([clear], done), true);
  assert.equal(clearedByDesk([clear], done, "desk-stop"), true);
  assert.equal(clearedByDesk([clear], done, "receipt-failed"), false);
  assert.equal(clearedByDesk([clear], { ...done, generation: 3 }), false);
  assert.equal(clearedByDesk([clear], { ...done, outcome: "needs-operator" }), false);
  assert.equal(clearedByDesk([clear], { ...done, batchId: "batch-2" }), false);
  assert.equal(clearedByDesk([clear], { ...done, customerId: "cus_beta" }), false);
});

await test("run: a second map row after the request stops the send at L1 (r2 item 10)", async () => {
  // A row naming ALPHA's customer appears once the handover is requested and waiting.
  const w = await world({
    people: [ALPHA],
    mapRows: (_call, _ids, clock) => (clock > T0 ? 2 : 1),
  });
  const code = await runRunner(w.args(), w.deps);
  assert.notEqual(code, EXIT.moved);
  // Generation 1, the handover, never went out; 2 is the fence that cancels it.
  assert.deepEqual(w.writes, ["cus_alpha:2"], "the handover was never sent");
  assert.ok(
    w.printed.some((line) => line.includes("not-one-map-row")) ||
      w.alerts.some((line) => line.includes("not-one-map-row")),
    [...w.printed, ...w.alerts].join("\n"),
  );
  await assertValueFree(w);
});

await test("run: an unreadable map count makes a customer unreadable, never eligible (r2 item 10)", async () => {
  const w = await world({ people: [ALPHA], mapRows: () => "throws" });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.refused);
  assert.deepEqual(w.writes, []);
  assert.ok(
    [...w.printed, ...w.alerts].some((line) => line.includes("map-rows-unreadable")),
    [...w.printed, ...w.alerts].join("\n"),
  );
});

await test("run: --handback of a customer with two map rows still goes back, alerted (r2 item 10)", async () => {
  let rows = 1;
  const w = await world({ people: [ALPHA], mapRows: () => rows });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  rows = 2;
  const ask = w.args({ ask: handback(), batchId: "batch-2" });
  assert.equal(await runRunner(ask, w.deps), EXIT.moved);
  assert.deepEqual(w.writes, ["cus_alpha:1", "cus_alpha:2"]);
  assert.ok(
    w.alerts.includes(
      'alert=handover-handback-not-one-map-row {"customerId":"cus_alpha","rows":2}',
    ),
    w.alerts.join("\n"),
  );
  assert.ok(w.printed.includes("handback map rows customer=cus_alpha rows=2"));
  await assertValueFree(w);
});

await test("run: the release read-back checks against the set read before the release (r2 item 13)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  w.log.length = 0;
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), w.deps),
    EXIT.moved,
  );
  const restoreAt = w.log.indexOf("restore:sub_B");
  const releaseAt = w.log.findIndex((line) => line.startsWith("release:cus_alpha"));
  assert.ok(restoreAt >= 0 && restoreAt < releaseAt, w.log.join("\n"));
  assert.deepEqual(w.releaseExpected, [
    { stripeSubscriptionId: "sub_B", expected: { grantIds: ["grant_sub_B"], membershipIds: [] } },
  ]);
});

// ---------------------------------------------------------------------------
// Chunk 3 r3

/** Crash the first sleep that `when` picks, once: the runner dies mid-run. */
function crashingSleep(w: Awaited<ReturnType<typeof world>>, when: () => boolean): RunnerDeps {
  let crashed = false;
  return {
    ...w.deps,
    sleepUntil: async (at) => {
      if (!crashed && when()) {
        crashed = true;
        throw new Error("crash");
      }
      return w.deps.sleepUntil(at);
    },
  };
}

await test("run: a resumed --next re-judges canary 1's renewal before any send, and carries on after one (r3 B1)", async () => {
  const w = await renewedCanaryOne();
  const next = w.args({ ask: { kind: "next" }, batchId: "batch-6" });
  const betaSent = () => w.writes.some((write) => write.startsWith("cus_beta:"));
  // It crashes before its first marker send.
  await assert.rejects(
    runRunner(
      next,
      crashingSleep(w, () => !betaSent()),
    ),
  );
  assert.equal(betaSent(), false);
  // The renewal no longer holds: the resume refuses, and still sends nothing.
  w.renewal.rowPeriodEnd = T0 + 14 * DAY;
  assert.equal(await runRunner(next, w.deps), EXIT.refused, w.printed.join("\n"));
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"canary-1-renewal-not-live"}',
  );
  assert.equal(betaSent(), false, "nothing sent");
  // Live again: the resume moves.
  w.renewal.rowPeriodEnd = T0 + 44 * DAY;
  assert.equal(await runRunner(next, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(betaSent());
  // Judged again on the resume, so not only at the start.
  const receipt = (await loadReceipts(w.out)).find(
    (entry) => entry.kind === "run" && entry.batchId === "batch-6",
  );
  assert.ok(receipt?.kind === "run");
  assert.equal(receipt.renewalJudgedAtStart, false);
});

await test("run: a resumed --next whose marker went out carries on, noting the renewal was judged at its start (r3 B1)", async () => {
  const w = await renewedCanaryOne();
  const next = w.args({ ask: { kind: "next" }, batchId: "batch-6" });
  const betaSent = () => w.writes.some((write) => write.startsWith("cus_beta:"));
  // It crashes after its marker went out.
  await assert.rejects(runRunner(next, crashingSleep(w, betaSent)));
  assert.ok(betaSent());
  w.renewal.rowPeriodEnd = T0 + 14 * DAY;
  assert.equal(await runRunner(next, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(
    w.printed.includes("resume renewal judged at start customer=cus_beta batch=batch-6"),
    w.printed.join("\n"),
  );
  // And the receipt says so (Piston, r3).
  const receipt = (await loadReceipts(w.out)).find(
    (entry) => entry.kind === "run" && entry.batchId === "batch-6",
  );
  assert.ok(receipt?.kind === "run");
  assert.equal(receipt.renewalJudgedAtStart, true);
});

await test("run: already confirmed still reads the live marker: Rails owning it now refuses (r3 B3)", async () => {
  let moved = false;
  const w = await renewedCanaryOne({
    liveOverride: (live, customerId) =>
      moved && customerId === "cus_gamma" ? { ...live, marker: readOwnerMarker({}) } : live,
  });
  const again = w.args({ ask: confirm("cus_gamma"), batchId: "renew-2" });
  assert.equal(await runRunner(again, w.deps), EXIT.moved);
  assert.ok(w.printed.includes("renewal already confirmed customer=cus_gamma batch=batch-4"));
  moved = true;
  assert.equal(await runRunner(again, w.deps), EXIT.refused);
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"not-cb-owned-since-adoption"}',
  );
  assert.ok(w.printed.some((line) => line.startsWith("not cb owned customer=cus_gamma reasons=")));
});

await test("run: a confirm that crashed before its receipt writes it from its entry on a same-batch rerun (r3 B4)", async () => {
  const w = await renewedCanaryOne();
  const name = "receipt-renewal-confirmed-cus__gamma-renew-1.json";
  const first = await readFile(path.join(w.out, name), "utf8");
  // The crash: the entry is saved, the receipt never written.
  await unlink(path.join(w.out, name));
  // The renewal has since gone stale: the rerun writes what the entry recorded, not a new judgement.
  w.renewal.rowPeriodEnd = T0 + 14 * DAY;
  const rerun = w.args({ ask: confirm("cus_gamma"), batchId: "renew-1" });
  assert.equal(await runRunner(rerun, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.printed.includes("resume confirm customer=cus_gamma batch=renew-1"));
  const again = await readFile(path.join(w.out, name), "utf8");
  assert.deepEqual(
    { ...parseReceipt(again), writtenAt: 0 },
    { ...parseReceipt(first), writtenAt: 0 },
  );
  // And it is proven: the next rerun is already confirmed.
  assert.equal(await runRunner(rerun, w.deps), EXIT.moved);
  assert.ok(w.printed.includes("renewal already confirmed customer=cus_gamma batch=batch-4"));
});

await test("run: a confirm receipt that won't record leaves a fallback, and a same-batch rerun writes it (r3 B4)", async () => {
  const w = await renewedCanaryOne();
  const name = "receipt-renewal-confirmed-cus__gamma-renew-9.json";
  const ask = w.args({ ask: confirm("cus_gamma"), batchId: "renew-9" });
  // Something holds the receipt's name by the time the confirmation gets there.
  const blocked: RunnerDeps = {
    ...w.deps,
    renewal: {
      ...w.deps.renewal,
      rowPeriodEnd: async (subscriptionId) => {
        await mkdir(path.join(w.out, name), { recursive: true });
        return w.deps.renewal.rowPeriodEnd(subscriptionId);
      },
    },
  };
  // renew-1 is on file: delete it so renew-9 judges afresh.
  await unlink(path.join(w.out, "receipt-renewal-confirmed-cus__gamma-renew-1.json"));
  const store = fileRunStore(w.out, "cus_gamma");
  const record = await store.load();
  assert.ok(record);
  await store.save({
    ...record,
    history: record.history.filter((entry) => entry.batchId !== "renew-1"),
  });
  assert.equal(await runRunner(ask, blocked), EXIT.notMoved, w.printed.join("\n"));
  assert.ok(w.alerts.some((line) => line.startsWith("alert=handover-receipt-failed")));
  const names = await readdir(w.out);
  assert.ok(names.includes("receipt-receipt-failed-cus__gamma-renew-9.json"), names.join(","));
  await rmdir(path.join(w.out, name));
  assert.equal(await runRunner(ask, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.printed.includes("resume confirm customer=cus_gamma batch=renew-9"));
  assert.ok((await w.files()).some((file) => file.name === name));
});

await test("run: a run's desk case and its fallback's are both on file; one on file is reported (r3 G2)", async () => {
  // A release that didn't read back opens its run receipt's case; the planned receipt then fails.
  const w = await world({
    people: [ALPHA],
    releaseFacts: { rowReleased: true, importedGrantsReopened: false, memberFlagsRestored: true },
  });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const blocked: RunnerDeps = {
    ...w.deps,
    readBackRelease: async (subscriptionId, expected) => {
      await mkdir(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"));
      return w.deps.readBackRelease(subscriptionId, expected);
    },
  };
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), blocked),
    EXIT.notMoved,
  );
  const names = await readdir(w.out);
  assert.ok(names.includes("desk-case-run-cus__alpha-batch-2.json"), names.join(","));
  assert.ok(names.includes("desk-case-receipt-failed-cus__alpha-batch-2.json"), names.join(","));
  // With no receipt on file, a different case is a crash's leftover: replaced, and
  // reported as opened (PR 189 r1 Sol B4).
  const heldWorld = () =>
    world({ people: [ALPHA], adopt: () => ({ status: "held", holds: ["roster_unmapped"] }) });
  const caseFile = "desk-case-run-cus__alpha-batch-1.json";
  const stray = await heldWorld();
  await mkdir(stray.out, { recursive: true });
  await writeFile(path.join(stray.out, caseFile), "{}\n");
  assert.equal(await runRunner(stray.args(), stray.deps), EXIT.notMoved);
  assert.ok(stray.printed.some((line) => line.startsWith("desk case customer=cus_alpha")));
  const opened = await readFile(path.join(stray.out, caseFile), "utf8");
  assert.notEqual(opened, "{}\n");
  // The same case already on file is reported and alerted, never printed as opened.
  const held = await heldWorld();
  await mkdir(held.out, { recursive: true });
  await writeFile(path.join(held.out, caseFile), opened);
  assert.equal(await runRunner(held.args(), held.deps), EXIT.notMoved);
  assert.ok(
    held.printed.some((line) =>
      line.startsWith("desk case on file customer=cus_alpha batch=batch-1"),
    ),
    held.printed.join("\n"),
  );
  assert.ok(held.alerts.some((line) => line.startsWith("alert=handover-desk-case-on-file")));
  assert.ok(!held.printed.some((line) => line.startsWith("desk case customer=")));
});

// ---------------------------------------------------------------------------
// Item 16: the read-backs run on the reader account

await test("run: the read connection must be the pinned reader, and the writer another account (item 16)", async () => {
  const refusedWith = async (
    setup: Parameters<typeof world>[0],
    reason: string,
    ask: RunnerArgs["ask"] = { kind: "canary", index: 0 },
  ) => {
    const w = await world({ people: [ALPHA], ...setup });
    assert.equal(await runRunner(w.args({ ask }), w.deps), EXIT.refused, reason);
    assert.equal(w.alerts.at(-1), `alert=handover-runner-refused {"reasons":"${reason}"}`);
    assert.ok(!w.log.includes("preconditions"), "refused before anything else");
    assert.deepEqual(w.writes, []);
    // Neither hash nor account is ever printed or alerted.
    for (const line of [...w.printed, ...w.alerts]) {
      assert.ok(!line.includes(READER_PIN) && !line.includes("@"), line);
      assert.ok(!/[0-9a-f]{64}/.test(line), line);
    }
  };
  await refusedWith({ readerCheck: { pin: undefined } }, "reader-pin-missing");
  await refusedWith({ readerCheck: { pin: "not-a-hash" } }, "reader-pin-missing");
  await refusedWith({ readerCheck: { pin: READER_PIN.toUpperCase() } }, "reader-pin-missing");
  await refusedWith({ users: "throws" }, "connection-user-unreadable");
  await refusedWith(
    { users: { reader: "other@%", writer: "writer@%" } },
    "read-connection-not-reader",
  );
  await refusedWith(
    { users: { reader: READER_USER, writer: READER_USER } },
    "writer-connection-is-reader",
  );
  // Every ask is checked, the desk's and --list included.
  await refusedWith(
    { users: { reader: "other@%", writer: "writer@%" } },
    "read-connection-not-reader",
    {
      kind: "desk-clear",
      customerId: "cus_alpha",
      clearedBy: "egghead-desk",
    },
  );
  const listed = await world({ people: [ALPHA], readerCheck: { pin: undefined } });
  assert.equal(await runRunner(listed.args({ listOnly: true }), listed.deps), EXIT.refused);
  // The pinned reader with another writer runs.
  const ok = await world({ people: [ALPHA] });
  assert.equal(await runRunner(ok.args(), ok.deps), EXIT.moved);
  assert.equal(ok.readerReads(), 1, "read once, first");
  assert.equal(ok.log[0], "preconditions");
  // A local Docker rehearsal skips it, and says so.
  const local = await world({ people: [ALPHA], readerCheck: "local", users: "throws" });
  assert.equal(await runRunner(local.args(), local.deps), EXIT.moved);
  assert.ok(local.printed.includes("reader check skipped runtime=local"));
});

await test("reader check: codes only, by rule (item 16)", () => {
  const users = { reader: READER_USER, writer: "writer@%" };
  assert.deepEqual(readerProblems(READER_PIN, users), []);
  assert.deepEqual(readerProblems(undefined, users), ["reader-pin-missing"]);
  assert.deepEqual(readerProblems(READER_PIN, null), ["connection-user-unreadable"]);
  assert.deepEqual(readerProblems(READER_PIN, { reader: "x", writer: READER_USER }), [
    "read-connection-not-reader",
    "writer-connection-is-reader",
  ]);
});

await test("run: a release whose receipt failed is rebuilt only when grants and flags read back against its saved set (r4 B2)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  // The planned receipt's name is taken by the time the release reads back: the fallback.
  const blocked: RunnerDeps = {
    ...w.deps,
    readBackRelease: async (subscriptionId, expected) => {
      await mkdir(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"), {
        recursive: true,
      });
      return w.deps.readBackRelease(subscriptionId, expected);
    },
  };
  assert.equal(
    await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), blocked),
    EXIT.moved,
  );
  await rmdir(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"));
  const saved = await fileRunStore(w.out, "cus_alpha").load();
  assert.deepEqual(saved?.restore, { grantIds: ["grant_sub_B"], membershipIds: [] });
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "secret-desk" },
    batchId: "clear-1",
  });
  // One grant isn't reopened any more: nothing is rebuilt, and the batch stays blocked.
  const reopenedNothing: RunnerDeps = {
    ...w.deps,
    readBackRelease: async (subscriptionId, expected) => {
      await w.deps.readBackRelease(subscriptionId, expected);
      return { rowReleased: true, importedGrantsReopened: false, memberFlagsRestored: true };
    },
  };
  assert.equal(await runRunner(clear, reopenedNothing), EXIT.refused);
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"receipt-rebuild-blocked,rebuild-readback-mismatch"}',
  );
  assert.ok(
    !(await readdir(w.out)).some((name) => name.startsWith("receipt-handed-back-planned-")),
  );
  // Against the set the batch saved, not one read now.
  assert.deepEqual(w.releaseExpected.at(-1)?.expected, saved?.restore);
  // All restored: rebuilt from the record, and the batch settles.
  assert.equal(await runRunner(clear, w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(
    w.printed.includes("receipt rebuilt customer=cus_alpha batch=batch-2 outcome=released"),
  );
  const planned = (await loadReceipts(w.out)).find((r) => r.kind === "handed-back-planned");
  assert.ok(planned?.kind === "handed-back-planned");
  assert.equal(planned.importedGrantsReopened, true);
});

await test("run: a release rebuild with no saved set stays blocked (r4 B2)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const blocked: RunnerDeps = {
    ...w.deps,
    readBackRelease: async (subscriptionId, expected) => {
      await mkdir(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"), {
        recursive: true,
      });
      return w.deps.readBackRelease(subscriptionId, expected);
    },
  };
  await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), blocked);
  await rmdir(path.join(w.out, "receipt-handed-back-planned-cus__alpha-batch-2.json"));
  const store = fileRunStore(w.out, "cus_alpha");
  const saved = await store.load();
  assert.ok(saved);
  const { restore: _dropped, ...without } = saved;
  await store.save(without);
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
    batchId: "clear-1",
  });
  assert.equal(await runRunner(clear, w.deps), EXIT.refused);
  assert.equal(
    w.alerts.at(-1),
    'alert=handover-runner-refused {"reasons":"receipt-rebuild-blocked,rebuild-restore-set-missing"}',
  );
});

await test("run: a rebuilt run receipt copies renewalJudgedAtStart from the batch's entry (final r1)", async () => {
  const w = await renewedCanaryOne();
  const next = w.args({ ask: { kind: "next" }, batchId: "batch-6" });
  const betaSent = () => w.writes.some((write) => write.startsWith("cus_beta:"));
  await assert.rejects(runRunner(next, crashingSleep(w, betaSent)));
  w.renewal.rowPeriodEnd = T0 + 14 * DAY;
  // The resume carries on, but its receipt can't be written: the fallback is on file.
  const name = path.join(w.out, "receipt-run-cus__beta-batch-6.json");
  const blocked: RunnerDeps = {
    ...w.deps,
    readBack: async (subscriptionId) => {
      await mkdir(name, { recursive: true });
      return w.deps.readBack(subscriptionId);
    },
  };
  assert.equal(await runRunner(next, blocked), EXIT.moved, w.printed.join("\n"));
  await rmdir(name);
  const entry = (await fileRunStore(w.out, "cus_beta").load())?.history.at(-1);
  assert.equal(entry?.batchId, "batch-6");
  assert.equal(entry.renewalJudgedAtStart, true, "saved on the entry");
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_beta", clearedBy: "egghead-desk" },
    batchId: "clear-1",
  });
  assert.equal(await runRunner(clear, w.deps), EXIT.moved, w.printed.join("\n"));
  const rebuilt = (await loadReceipts(w.out)).find(
    (receipt) => receipt.kind === "run" && receipt.batchId === "batch-6",
  );
  assert.ok(rebuilt?.kind === "run");
  assert.equal(rebuilt.renewalJudgedAtStart, true, "from the entry, not defaulted");
});

await test("run: a rebuilt release-mismatch receipt stays a mismatch and opens its desk case (final r1 Sol B3)", async () => {
  const w = await world({ people: [ALPHA] });
  assert.equal(await runRunner(w.args(), w.deps), EXIT.moved);
  const unrestored: RunnerDeps = {
    ...w.deps,
    readBackRelease: async (subscriptionId, expected) => {
      await w.deps.readBackRelease(subscriptionId, expected);
      return { rowReleased: true, importedGrantsReopened: false, memberFlagsRestored: true };
    },
  };
  // Neither receipt records: the run receipt (which opens the desk case) and the planned one.
  const names = [
    "receipt-run-cus__alpha-batch-2.json",
    "receipt-handed-back-planned-cus__alpha-batch-2.json",
  ].map((name) => path.join(w.out, name));
  const blocked: RunnerDeps = {
    ...unrestored,
    readBackRelease: async (subscriptionId, expected) => {
      await Promise.all(names.map((name) => mkdir(name, { recursive: true })));
      return unrestored.readBackRelease(subscriptionId, expected);
    },
  };
  await runRunner(w.args({ ask: handback(), batchId: "batch-2" }), blocked);
  await Promise.all(names.map((name) => rmdir(name)));
  const saved = await fileRunStore(w.out, "cus_alpha").load();
  assert.equal(saved?.outcome?.kind, "release-mismatch");
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_alpha", clearedBy: "egghead-desk" },
    batchId: "clear-1",
  });
  const cases = async () =>
    (await w.files()).filter(({ name }) => name.startsWith("desk-case-")).map(({ name }) => name);
  const casesBefore = await cases();
  await runRunner(clear, unrestored);
  assert.ok(
    w.printed.includes("receipt rebuilt customer=cus_alpha batch=batch-2 outcome=release-mismatch"),
    w.printed.join("\n"),
  );
  const receipts = await loadReceipts(w.out);
  const planned = receipts.find((r) => r.kind === "handed-back-planned");
  assert.ok(planned?.kind === "handed-back-planned");
  assert.equal(planned.importedGrantsReopened, false, "claims no restoration");
  const run = receipts.find((r) => r.kind === "run" && r.batchId === "batch-2");
  assert.ok(run?.kind === "run");
  assert.equal(run.outcome.kind, "release-mismatch", "stays a mismatch");
  const opened = (await cases()).filter((name) => !casesBefore.includes(name));
  assert.deepEqual(opened, ["desk-case-run-cus__alpha-batch-2.json"], "its desk case opened");
});

await test("run: a --next that crashed mid-rollback at handback-sending resumes with no renewal re-judge (PR 189 M5)", async () => {
  // Adoption holds for beta once its marker is out, so the loop hands back.
  const w = await renewedCanaryOne({
    adopt: (person) =>
      person.customerId === "cus_beta" ? { status: "held", holds: ["roster_drift"] } : null,
  });
  const next = w.args({ ask: { kind: "next" }, batchId: "batch-6" });
  let crashed = false;
  const crashing: RunnerDeps = {
    ...w.deps,
    runStore: (customerId) => {
      const store = w.deps.runStore(customerId);
      return {
        load: store.load,
        save: async (run) => {
          await store.save(run);
          if (!crashed && run.step === "handback-sending") {
            crashed = true;
            throw new Error("crash");
          }
        },
      };
    },
  };
  await assert.rejects(runRunner(next, crashing));
  assert.ok(crashed, "crashed at handback-sending");
  const saved = await fileRunStore(w.out, "cus_beta").load();
  assert.equal(saved?.step, "handback-sending");
  // Canary 1's renewal has gone stale meanwhile: a re-judge would refuse the resume.
  w.renewal.rowPeriodEnd = T0 + 14 * DAY;
  await runRunner(next, w.deps);
  assert.ok(
    w.printed.includes("resume renewal judged at start customer=cus_beta batch=batch-6"),
    w.printed.join("\n"),
  );
  assert.ok(
    !w.alerts.some((alert) => alert.includes("renewal")),
    `no renewal refusal: ${w.alerts.join("\n")}`,
  );
});

await test("the CLI closes its pools on every path: a result, a refusal code, a throw (PR 189 M9)", async () => {
  let closed = 0;
  const close = async () => {
    closed += 1;
  };
  assert.equal(await closingAfter(async () => EXIT.moved, close), EXIT.moved);
  assert.equal(await closingAfter(async () => EXIT.refused, close), EXIT.refused);
  await assert.rejects(
    closingAfter(async () => {
      throw new Error("crash");
    }, close),
    /crash/,
  );
  assert.equal(closed, 3);
});

await test("run: --next holds a team before the marker; once the desk clears it, a new batch moves it (PR 189 r1 Opus residual 2)", async () => {
  // The list's preview passes; the run's own, one call later, holds.
  let betaPreviews = 0;
  let holdAt: number | null = null;
  const w = await renewedCanaryOne({
    previewHolds: (person) => {
      if (person.customerId !== "cus_beta") return null;
      betaPreviews += 1;
      return betaPreviews === holdAt ? ["billing_in_flight"] : null;
    },
  });
  const next = (batchId: string) => w.args({ ask: { kind: "next" }, batchId });
  const writes = [...w.writes];
  // Held at the run's preview: nothing sent, a nothing-moved receipt.
  holdAt = betaPreviews + 2;
  await runRunner(next("batch-6"), w.deps);
  const held = (await loadReceipts(w.out)).find(
    (receipt) => receipt.kind === "run" && receipt.batchId === "batch-6",
  );
  assert.ok(held?.kind === "run" && held.customerId === "cus_beta");
  assert.equal(held.outcome.kind, "held-before-marker");
  assert.deepEqual(w.writes, writes);
  // Billing settles, but the stop isn't cleared: still left out, nothing moves.
  assert.notEqual(await runRunner(next("batch-7"), w.deps), EXIT.moved);
  assert.deepEqual(w.writes, writes);
  // The desk clears that stop.
  const clear = w.args({
    ask: { kind: "desk-clear", customerId: "cus_beta", clearedBy: "egghead-desk" },
    batchId: "clear-1",
  });
  assert.equal(await runRunner(clear, w.deps), EXIT.moved, w.printed.join("\n"));
  const cleared = (await loadReceipts(w.out)).find((receipt) => receipt.kind === "desk-cleared");
  assert.ok(cleared?.kind === "desk-cleared");
  assert.equal(cleared.clearedBatchId, "batch-6");
  assert.equal(cleared.clearedOutcome, "held-before-marker");
  // A new batch goes past the old run record and moves the team.
  assert.equal(await runRunner(next("batch-8"), w.deps), EXIT.moved, w.printed.join("\n"));
  assert.ok(w.writes.some((write) => write.startsWith("cus_beta:")));
});
