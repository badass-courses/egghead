// Canary picking, the receipt gates, receipts and desk cases
// (s5-runner-scoping.svx §3–§4; Piston 3n4twg4agslw2).
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CANARY_1_RENEWAL_WINDOW,
  canaryGate,
  ineligibleReasons,
  pick,
  rankCandidates,
  type CanaryAsk,
  type CanaryFacts,
} from "./team-handover-canary";
import { valueShapes } from "./team-handover-value-free";
import {
  buildDeskClearedReceipt,
  buildReceiptFailedReceipt,
  buildRunReceipt,
  deskCaseFor,
  HANDOVER_RECEIPT_FORMAT,
  loadReceipts,
  provenance,
  ReceiptExistsError,
  recordReceipt,
  writeReplacingForTest,
  RUN_LOG,
  type RecordHistory,
  type HandedBackPlannedReceipt,
  type HandoverReceipt,
  type RenewalConfirmedReceipt,
  type RunReceipt,
  type RunReceiptInput,
} from "./team-handover-receipts";

const NOW = 1_800_000_000;
const DAY = 24 * 60 * 60;
const ZERO: CanaryAsk = { kind: "canary", index: 0 };
const ONE: CanaryAsk = { kind: "canary", index: 1 };
const NEXT: CanaryAsk = { kind: "next" };

const facts = (overrides: Partial<CanaryFacts> = {}): CanaryFacts => ({
  customerId: "cus_a",
  subscriptionId: "sub_a",
  guards: [],
  holds: [],
  people: 1,
  addedHere: 0,
  takenOffHere: 0,
  withoutAccount: 0,
  seats: 3,
  ownerOnly: true,
  ownerIsMember: true,
  membersMapped: true,
  hasDiscount: false,
  scheduleAttached: false,
  billingInFlight: false,
  interval: "month",
  priceInPortal: true,
  lastInvoicePaid: true,
  renewsAt: NOW + 14 * DAY,
  railsTeams: 1,
  mapRows: 1,
  ...overrides,
});

const runInput = (overrides: Partial<RunReceiptInput> = {}): RunReceiptInput => ({
  role: "canary-0",
  customerId: "cus_a",
  subscriptionId: "sub_a",
  batchId: "batch-1",
  writtenAt: NOW,
  accessReadSide: "cb",
  teamsSha256: "c".repeat(64),
  organizationId: "org_1",
  railsSourceId: "9001",
  before: { state: "rails_owned", generation: 0 },
  after: { state: "cb_owned", generation: 1 },
  generation: 1,
  guards: [],
  holds: [],
  adoption: { grantsWritten: 1, grantsClosed: 1, membershipsCleared: 0 },
  readBack: { ok: true, mismatches: [] },
  startedAt: NOW - 1200,
  flipAt: NOW - 60,
  adoptedAt: NOW - 30,
  finishedAt: NOW,
  outcome: { kind: "adopted", subscriptionId: "handover_sub_x" },
  ...overrides,
});
const run = (overrides: Partial<RunReceiptInput> = {}): RunReceipt =>
  buildRunReceipt(runInput(overrides));
const handback = (overrides: Partial<HandedBackPlannedReceipt> = {}): HandedBackPlannedReceipt => ({
  format: HANDOVER_RECEIPT_FORMAT,
  kind: "handed-back-planned",
  role: "canary-0",
  customerId: "cus_a",
  subscriptionId: "sub_a",
  batchId: "handback-1",
  writtenAt: NOW + DAY,
  generation: 2,
  flipAt: NOW + DAY - 60,
  rowReleased: true,
  importedGrantsReopened: true,
  memberFlagsRestored: true,
  people: { added: 0, takenOff: 0 },
  ...overrides,
});
const renewal = (overrides: Partial<RenewalConfirmedReceipt> = {}): RenewalConfirmedReceipt => ({
  format: HANDOVER_RECEIPT_FORMAT,
  kind: "renewal-confirmed",
  role: "canary-1",
  customerId: "cus_b",
  subscriptionId: "sub_b",
  batchId: "renewal-1",
  writtenAt: NOW + 20 * DAY,
  adoptingBatchId: "batch-c1",
  generation: 1,
  invoiceId: "in_renewal",
  invoicePeriodStart: NOW + 14 * DAY,
  rowPeriodEnd: NOW + 44 * DAY,
  stripeCurrentPeriodEnd: NOW + 44 * DAY,
  ...overrides,
});
/** Canary 0 fully proven: adopted, a planned handback, adopted again. */
const canary0Proven = (): HandoverReceipt[] => [
  run(),
  handback(),
  run({ batchId: "batch-2", writtenAt: NOW + 2 * DAY, finishedAt: NOW + 2 * DAY, generation: 3 }),
];
const canary1Adopted = () =>
  run({
    role: "canary-1",
    customerId: "cus_b",
    subscriptionId: "sub_b",
    batchId: "batch-c1",
    writtenAt: NOW + 3 * DAY,
    finishedAt: NOW + 3 * DAY,
    adoptedAt: NOW + 3 * DAY - 30,
  });

// ---------------------------------------------------------------------------
// Eligibility and order

await test("canary 0: owner-only, no discount, no schedule, not billing in flight; monthly first, then lowest id", () => {
  assert.deepEqual(ineligibleReasons(ZERO, facts(), NOW), []);
  assert.deepEqual(
    ineligibleReasons(
      ZERO,
      facts({
        ownerOnly: false,
        hasDiscount: true,
        scheduleAttached: true,
        billingInFlight: true,
        guards: ["renewal_window"],
        holds: ["roster_unmapped"],
      }),
      NOW,
    ),
    [
      "renewal_window",
      "roster_unmapped",
      "not-owner-only",
      "has-discount",
      "schedule-attached",
      "billing-in-flight",
    ],
  );
  const ranked = rankCandidates(
    ZERO,
    [
      facts({ customerId: "cus_y1", subscriptionId: "sub_A1", interval: "year" }),
      facts({ customerId: "cus_m2", subscriptionId: "sub_M2" }),
      facts({ customerId: "cus_m1", subscriptionId: "sub_B9" }),
      facts({ customerId: "cus_x", subscriptionId: "sub_0", ownerOnly: false }),
    ],
    [],
    NOW,
    true,
  );
  assert.deepEqual(
    ranked.eligible.map((f) => f.customerId),
    ["cus_m1", "cus_m2", "cus_y1"],
  );
  assert.deepEqual(ranked.ineligible, [{ customerId: "cus_x", reasons: ["not-owner-only"] }]);
});

await test("canary 0: a team of two only if no team on the list has just its owner", () => {
  const two = facts({
    customerId: "cus_two",
    subscriptionId: "sub_2",
    people: 2,
    ownerOnly: false,
  });
  const ids = (list: readonly CanaryFacts[], receipts: readonly HandoverReceipt[] = []) =>
    rankCandidates(ZERO, list, receipts, NOW, true).eligible.map((f) => f.customerId);
  assert.deepEqual(ids([two]), ["cus_two"]);
  assert.equal(rankCandidates(ZERO, [two], [], NOW, true).twoAllowed, true);
  // One person's plan isn't a team, so it doesn't count.
  assert.deepEqual(ids([two, facts({ seats: 1 })]), ["cus_two"]);
  // Nobody knows whether this one is a team, or what's in the ones that weren't read.
  assert.deepEqual(ids([two, facts({ seats: null })]), []);
  const partly = rankCandidates(ZERO, [two], [], NOW, false);
  assert.deepEqual([partly.eligible, partly.twoAllowed], [[], false]);
  assert.deepEqual(partly.ineligible, [{ customerId: "cus_two", reasons: ["not-owner-only"] }]);
  assert.equal(pick(ZERO, [two], [], NOW, false).ok, false);
  // A team with only its owner is right whatever else is on the list.
  assert.equal(rankCandidates(ZERO, [facts()], [], NOW, false).eligible.length, 1);
  // A team with only its owner goes first, and is waited for if it can't go now.
  assert.deepEqual(ids([two, facts()]), ["cus_a"]);
  assert.deepEqual(ids([two, facts({ guards: ["renewal_window"] })]), []);
  const stopped = run({
    outcome: { kind: "held-before-marker", stage: "gather", reasons: ["renewal_window"] },
  });
  assert.deepEqual(ids([two, facts()], [stopped]), []);
  // Exactly the owner and one more, both with an account here.
  for (const other of [
    { people: 3 },
    { people: 1 },
    { ownerIsMember: false },
    { membersMapped: false },
  ])
    assert.deepEqual(rankCandidates(ZERO, [{ ...two, ...other }], [], NOW, true).ineligible, [
      { customerId: "cus_two", reasons: ["not-owner-only-or-two"] },
    ]);
  assert.deepEqual(
    ineligibleReasons(ZERO, { ...two, hasDiscount: true, billingInFlight: true }, NOW, true),
    ["has-discount", "billing-in-flight"],
  );
  // The other asks never say so.
  for (const ask of [ONE, NEXT])
    assert.equal(rankCandidates(ask, [two], [], NOW, true).twoAllowed, false);
  // Its second handover is its own, whoever else is on the list by then.
  const again = [
    run({ customerId: "cus_two", subscriptionId: "sub_2" }),
    handback({ customerId: "cus_two", subscriptionId: "sub_2" }),
  ];
  for (const allRead of [true, false]) {
    const second = pick(ZERO, [facts(), two], again, NOW, allRead);
    assert.ok(second.ok);
    assert.equal(second.facts.customerId, "cus_two");
  }
  assert.equal(pick(ZERO, [{ ...two, people: 3 }], again, NOW, true).ok, false);
});

await test("a one-seat plan, or one whose seats Stripe doesn't say, is never picked", () => {
  for (const ask of [ZERO, ONE, NEXT])
    for (const [seats, refused] of [
      [0, true],
      [1, true],
      [null, true],
      [2, false],
    ] as const)
      assert.equal(
        ineligibleReasons(ask, facts({ seats }), NOW).includes("fewer-than-two-seats"),
        refused,
        `${JSON.stringify(ask)} ${seats}`,
      );
});

await test("canary 1: 2 or 3 mapped members, a portal price, last invoice paid, 7 to 30 days from renewal", () => {
  const ok = facts({ people: 2, ownerOnly: false });
  assert.deepEqual(ineligibleReasons(ONE, ok, NOW), []);
  assert.deepEqual(ineligibleReasons(ONE, { ...ok, people: 3 }, NOW), []);
  assert.deepEqual(ineligibleReasons(ONE, { ...ok, people: 4 }, NOW), ["not-2-or-3-members"]);
  assert.deepEqual(ineligibleReasons(ONE, { ...ok, people: 1 }, NOW), ["not-2-or-3-members"]);
  // The owner must be one of the members (item 10).
  assert.deepEqual(ineligibleReasons(ONE, { ...ok, ownerIsMember: false }, NOW), [
    "owner-not-member",
  ]);
  assert.deepEqual(
    ineligibleReasons(
      ONE,
      { ...ok, membersMapped: false, priceInPortal: false, lastInvoicePaid: false },
      NOW,
    ),
    ["members-unmapped", "price-not-in-portal", "last-invoice-unpaid"],
  );
  const at = (seconds: number | null) =>
    ineligibleReasons(ONE, { ...ok, renewsAt: seconds === null ? null : NOW + seconds }, NOW);
  assert.deepEqual(at(CANARY_1_RENEWAL_WINDOW.from), []);
  assert.deepEqual(at(CANARY_1_RENEWAL_WINDOW.to), []);
  assert.deepEqual(at(CANARY_1_RENEWAL_WINDOW.from - 1), ["renewal-not-7-to-30-days"]);
  assert.deepEqual(at(CANARY_1_RENEWAL_WINDOW.to + 1), ["renewal-not-7-to-30-days"]);
  assert.deepEqual(at(null), ["renewal-not-7-to-30-days"]);
  // Canary 1 takes the lowest id, with no monthly preference.
  const ranked = rankCandidates(
    ONE,
    [
      { ...ok, customerId: "cus_m", subscriptionId: "sub_Z", interval: "month" },
      { ...ok, customerId: "cus_y", subscriptionId: "sub_A", interval: "year" },
    ],
    [],
    NOW,
    true,
  );
  assert.deepEqual(
    ranked.eligible.map((f) => f.customerId),
    ["cus_y", "cus_m"],
  );
});

await test("--next needs only clear guards and holds; customers with a receipt are left out", () => {
  const busy = facts({ people: 9, ownerOnly: false, interval: "year", renewsAt: null });
  assert.deepEqual(ineligibleReasons(NEXT, busy, NOW), []);
  assert.deepEqual(ineligibleReasons(NEXT, { ...busy, guards: ["open_invoices"] }, NOW), [
    "open_invoices",
  ]);
  const ranked = rankCandidates(
    NEXT,
    [facts(), facts({ customerId: "cus_b", subscriptionId: "sub_b" })],
    [run({ outcome: { kind: "held-before-marker", stage: "preview", reasons: ["x"] } })],
    NOW,
    true,
  );
  assert.deepEqual(
    ranked.eligible.map((f) => f.customerId),
    ["cus_b"],
  );
  assert.deepEqual(ranked.alreadyRun, ["cus_a"]);
});

// ---------------------------------------------------------------------------
// The gates

await test("gate: canary 0 runs once, then waits for its planned handback, then pins its second handover", () => {
  assert.deepEqual(canaryGate(ZERO, []), { ok: true, pinned: null });
  // A canary-0 run that held is not an adoption: canary 0 is still unpicked.
  const held = run({ outcome: { kind: "held-before-marker", stage: "preview", reasons: ["x"] } });
  assert.deepEqual(canaryGate(ZERO, [held]), { ok: true, pinned: null });
  assert.deepEqual(canaryGate(ZERO, [run()]), { ok: false, refusal: "canary-0-handback-missing" });
  assert.deepEqual(canaryGate(ZERO, [run(), handback()]), { ok: true, pinned: "cus_a" });
  assert.deepEqual(canaryGate(ZERO, canary0Proven()), { ok: false, refusal: "canary-0-complete" });
});

await test("gate: canary 1 refuses until canary 0's handback and second handover pass, naming the missing receipt", () => {
  assert.deepEqual(canaryGate(ONE, []), { ok: false, refusal: "canary-0-adoption-missing" });
  assert.deepEqual(canaryGate(ONE, [run()]), { ok: false, refusal: "canary-0-handback-missing" });
  // A partial handback is not proof: every read-back fact must be true.
  for (const partial of [
    { rowReleased: false },
    { importedGrantsReopened: false },
    { memberFlagsRestored: false },
  ])
    assert.deepEqual(canaryGate(ONE, [run(), handback(partial)]), {
      ok: false,
      refusal: "canary-0-handback-missing",
    });
  // Another customer's handback, or one older than the adoption, doesn't count.
  assert.deepEqual(canaryGate(ONE, [run(), handback({ customerId: "cus_z" })]), {
    ok: false,
    refusal: "canary-0-handback-missing",
  });
  assert.deepEqual(canaryGate(ONE, [run(), handback({ generation: 1 })]), {
    ok: false,
    refusal: "canary-0-handback-missing",
  });
  assert.deepEqual(canaryGate(ONE, [run(), handback()]), {
    ok: false,
    refusal: "canary-0-second-handover-missing",
  });
  // A second adoption at an older generation than the handback is not the second handover.
  assert.deepEqual(
    canaryGate(ONE, [
      run(),
      handback(),
      run({ batchId: "b2", writtenAt: NOW + 2 * DAY, generation: 2 }),
    ]),
    { ok: false, refusal: "canary-0-second-handover-missing" },
  );
  assert.deepEqual(canaryGate(ONE, canary0Proven()), { ok: true, pinned: null });
  assert.deepEqual(canaryGate(ONE, [...canary0Proven(), canary1Adopted()]), {
    ok: false,
    refusal: "canary-1-already-adopted",
  });
});

await test("gate: --next refuses until canary 1's renewal matches its adoption by customer and generation", () => {
  const before = [...canary0Proven()];
  assert.deepEqual(canaryGate(NEXT, []), { ok: false, refusal: "canary-0-adoption-missing" });
  assert.deepEqual(canaryGate(NEXT, before), { ok: false, refusal: "canary-1-adoption-missing" });
  const adopted = [...before, canary1Adopted()];
  assert.deepEqual(canaryGate(NEXT, adopted), { ok: false, refusal: "canary-1-renewal-missing" });
  for (const wrong of [
    { customerId: "cus_other" },
    { subscriptionId: "sub_other" },
    { generation: 2 },
    { adoptingBatchId: "batch-other" },
    { invoicePeriodStart: NOW + 3 * DAY - 30 },
  ])
    assert.deepEqual(canaryGate(NEXT, [...adopted, renewal(wrong)]), {
      ok: false,
      refusal: "canary-1-renewal-missing",
    });
  assert.deepEqual(canaryGate(NEXT, [...adopted, renewal()]), { ok: true, pinned: null });
});

await test("pick: the first eligible, the pinned canary 0, or a named refusal", () => {
  const two = [
    facts({ customerId: "cus_b", subscriptionId: "sub_b" }),
    facts({ customerId: "cus_a", subscriptionId: "sub_a" }),
  ];
  const first = pick(ZERO, two, [], NOW, true);
  assert.ok(first.ok);
  assert.equal(first.facts.customerId, "cus_a");
  const pinned = pick(
    ZERO,
    two,
    [
      run({ customerId: "cus_b", subscriptionId: "sub_b" }),
      handback({ customerId: "cus_b", subscriptionId: "sub_b" }),
    ],
    NOW,
    true,
  );
  assert.ok(pinned.ok);
  assert.equal(pinned.facts.customerId, "cus_b", "canary 0's second handover is the same customer");
  const blocked = pick(
    ZERO,
    [facts({ customerId: "cus_b", subscriptionId: "sub_b", guards: ["renewal_window"] })],
    [
      run({ customerId: "cus_b", subscriptionId: "sub_b" }),
      handback({ customerId: "cus_b", subscriptionId: "sub_b" }),
    ],
    NOW,
    true,
  );
  assert.deepEqual(blocked, { ok: false, refusal: "pinned-not-eligible", ranked: null });
  const none = pick(ZERO, [facts({ ownerOnly: false })], [], NOW, true);
  assert.equal(none.ok, false);
  assert.ok(!none.ok && none.refusal === "none-eligible");
  assert.deepEqual(pick(ONE, two, [], NOW, true), {
    ok: false,
    refusal: "canary-0-adoption-missing",
    ranked: null,
  });
});

// ---------------------------------------------------------------------------
// Receipts, desk cases and the value-free pass

/** Nothing email-, card-, amount- or name-shaped anywhere in the text. */
function assertValueFree(text: string, where: string) {
  assert.deepEqual(valueShapes(text), [], `${where}: a value-shaped string in ${text}`);
}

await test("receipts: copied field by field, so extra values a caller holds never ride along", () => {
  const leaky = {
    ...runInput(),
    email: "ada@example.com",
    name: "Ada Lovelace",
    card: "4242 4242 4242 4242",
    amount: 1999,
    outcome: {
      kind: "adopted",
      subscriptionId: "handover_sub_x",
      email: "ada@example.com",
    } as const,
    adoption: { grantsWritten: 1, grantsClosed: 1, membershipsCleared: 0, total: "19.99" },
    before: { state: "rails_owned", generation: 0, liveMarker: { amount: 1999 } } as const,
  };
  const receipt = buildRunReceipt(leaky);
  assertValueFree(JSON.stringify(receipt), "run receipt");
  // A value in an id or code field is refused, not written.
  assert.throws(() => buildRunReceipt({ ...runInput(), organizationId: "ada@example.com" }));
  assert.throws(() => buildRunReceipt({ ...runInput(), holds: ["Ada Lovelace"] }));
  assert.throws(() => buildRunReceipt({ ...runInput(), customerId: "ada@example.com" }));
});

await test("desk cases: one per customer not moved cleanly, every reason named; a post-marker hold carries the replay window", () => {
  assert.equal(deskCaseFor(run()), null);
  const handedBack = run({
    outcome: {
      kind: "handed-back",
      holds: ["roster_unmapped", "seats_over_capacity"],
      window: { from: NOW - 60, to: NOW + 1500 },
      gapSeconds: 1560,
      handbackTries: 1,
    },
  });
  assert.deepEqual(deskCaseFor(handedBack), {
    format: "egghead-handover-desk-case/v1",
    customerId: "cus_a",
    subscriptionId: "sub_a",
    batchId: "batch-1",
    openedAt: NOW,
    outcome: "handed-back",
    reasons: ["roster_unmapped", "seats_over_capacity"],
    replay: {
      receipt: "no-local-subscription",
      stripeSubscriptionId: "sub_a",
      from: NOW - 60,
      to: NOW + 1500,
    },
  });
  const stopped = deskCaseFor(
    run({
      outcome: {
        kind: "needs-operator",
        reason: "ownership-conflict",
        reasons: ["external_write", "ownership-conflict"],
      },
    }),
  );
  assert.deepEqual(stopped?.reasons, ["ownership-conflict", "external_write"]);
  assert.equal(stopped?.replay, null);
});

await test("the --out folder: receipts, desk cases and the run log round-trip, value-free; a broken receipt stops the read", async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), "handover-out-"));
  assert.deepEqual(await loadReceipts(path.join(out, "missing")), []);
  const held = run({
    batchId: "batch-0",
    writtenAt: NOW - 10,
    outcome: {
      kind: "handed-back",
      holds: ["roster_unmapped"],
      window: { from: NOW - 60, to: NOW + 1500 },
      gapSeconds: 1560,
      handbackTries: 0,
    },
  });
  const written = [run(), held, handback(), renewal()];
  const deskCases = await Promise.all(written.map((receipt) => recordReceipt(out, receipt)));
  assert.equal(deskCases.filter(Boolean).length, 1);
  const loaded = await loadReceipts(out);
  assert.deepEqual(
    loaded.map((r) => `${r.kind}:${r.kind === "desk-cleared" ? r.clearedBatchId : r.batchId}`),
    ["run:batch-0", "run:batch-1", "handed-back-planned:handback-1", "renewal-confirmed:renewal-1"],
  );
  const names = await readdir(out);
  assert.equal(names.filter((name) => name.startsWith("desk-case-")).length, 1);
  const texts = await Promise.all(names.map((name) => readFile(path.join(out, name), "utf8")));
  for (const [index, text] of texts.entries()) assertValueFree(text, names[index] ?? "?");
  const log = await readFile(path.join(out, RUN_LOG), "utf8");
  assert.equal(log.trim().split("\n").length, 4);
  await writeFile(path.join(out, "receipt-run-broken.json"), "{");
  await assert.rejects(loadReceipts(out));
});

// ---------------------------------------------------------------------------
// Provenance (chunk 3 r1 item 3)

const zero = { role: "canary-0", purpose: "handover" } as const;
const zeroBack = { role: "canary-0", purpose: "planned-handback" } as const;
const one = { role: "canary-1", purpose: "handover" } as const;

/** Canary 0's record after its whole chain, and canary 1's after adoption and renewal. */
const chainRecords = (): RecordHistory[] => [
  {
    customerId: "cus_a",
    subscriptionId: "sub_a",
    history: [
      { batchId: "batch-1", generation: 1, outcome: "adopted", ...zero, adoptedAt: NOW - 30 },
      { batchId: "handback-1", generation: 2, outcome: "released", ...zeroBack },
      { batchId: "batch-2", generation: 3, outcome: "adopted", ...zero, adoptedAt: NOW - 30 },
    ],
  },
  {
    customerId: "cus_b",
    subscriptionId: "sub_b",
    history: [
      {
        batchId: "batch-c1",
        generation: 1,
        outcome: "adopted",
        ...one,
        adoptedAt: NOW + 3 * DAY - 30,
      },
      {
        batchId: "renewal-1",
        generation: 1,
        outcome: "renewal-confirmed",
        role: "canary-1",
        purpose: "confirm-renewal",
        invoiceId: "in_renewal",
      },
    ],
  },
];

await test("provenance: a receipt counts only when its customer's record finished that batch, as it says", () => {
  const all = [...canary0Proven(), canary1Adopted(), renewal()];
  assert.deepEqual(provenance(all, chainRecords()).unproven, []);
  for (const forged of [
    // No record at all, or another root's.
    run({ customerId: "cus_z", subscriptionId: "sub_z" }),
    // A batch the record never ran, or another generation, outcome or subscription.
    run({ batchId: "forged" }),
    run({ generation: 2 }),
    run({ subscriptionId: "sub_other" }),
    run({
      outcome: { kind: "aborted-before-write", reasons: ["seats_over_capacity"] },
      readBack: null,
      adoption: null,
      adoptedAt: null,
    }),
    // An adopted run with no read-back, or a failed one.
    run({ readBack: null }),
    // An adoption time the record never saved: an earlier one would count a pre-adoption invoice (r3 B2).
    run({ adoptedAt: NOW - 30 * DAY }),
    run({ adoptedAt: null }),
    run({ readBack: { ok: false, mismatches: ["grants-not-roster"] } }),
    // A planned handback whose facts don't match the record's outcome.
    handback({ memberFlagsRestored: false }),
    handback({ generation: 5 }),
    renewal({ adoptingBatchId: "batch-forged" }),
    // Another role than the batch ran as (chunk 3 r2 item 2).
    run({ role: "canary-1" }),
    handback({ role: "next" }),
    renewal({ role: "canary-0" }),
    // A renewal its record never confirmed, or another invoice (chunk 3 r2 item 3).
    renewal({ batchId: "renewal-forged" }),
    renewal({ invoiceId: "in_other" }),
  ]) {
    const split = provenance([forged], chainRecords());
    assert.deepEqual(split.proven, [], JSON.stringify(forged));
  }
  // A forged adoption can't stand in for canary 0's first run.
  const forgedOnly = provenance([run({ batchId: "forged" })], chainRecords()).proven;
  assert.deepEqual(canaryGate(ZERO, forgedOnly), { ok: true, pinned: null });
});

await test("gate: canary 0's chain is one subscription; a handback of another does not prove it", () => {
  const other = [run(), handback({ subscriptionId: "sub_other" })];
  assert.deepEqual(canaryGate(ZERO, other), { ok: false, refusal: "canary-0-handback-missing" });
  const second = [
    run(),
    handback(),
    run({
      batchId: "batch-2",
      subscriptionId: "sub_other",
      writtenAt: NOW + 2 * DAY,
      finishedAt: NOW + 2 * DAY,
      generation: 3,
    }),
  ];
  assert.deepEqual(canaryGate(ONE, second), {
    ok: false,
    refusal: "canary-0-second-handover-missing",
  });
});

await test("eligibility: one Rails team and one map row per customer, for every ask (chunk 3 r1 item 4)", () => {
  for (const ask of [ZERO, ONE, NEXT]) {
    assert.ok(ineligibleReasons(ask, facts({ railsTeams: 2 }), NOW).includes("not-one-rails-team"));
    assert.ok(ineligibleReasons(ask, facts({ railsTeams: 0 }), NOW).includes("not-one-rails-team"));
    assert.ok(ineligibleReasons(ask, facts({ mapRows: 2 }), NOW).includes("not-one-map-row"));
  }
  assert.deepEqual(ineligibleReasons(NEXT, facts(), NOW), []);
});

// ---------------------------------------------------------------------------
// PR 189 M3: a team held once comes back once the desk clears it

await test("a nothing-moved stop leaves a customer out until the desk clears it; anything that moved, for good (PR 189 M3)", () => {
  const held = run({
    outcome: { kind: "held-before-marker", stage: "preview", reasons: ["recent_stripe_event"] },
    after: { state: "rails_owned", generation: 0 },
    generation: 0,
  });
  const candidates = [facts(), facts({ customerId: "cus_b", subscriptionId: "sub_b" })];
  const listed = (receipts: HandoverReceipt[]) =>
    rankCandidates(NEXT, candidates, receipts, NOW, true).eligible.map((f) => f.customerId);
  const clear = (overrides: Partial<Parameters<typeof buildDeskClearedReceipt>[0]> = {}) =>
    buildDeskClearedReceipt({
      customerId: "cus_a",
      clearedBatchId: "batch-1",
      clearedGeneration: 0,
      clearedOutcome: "held-before-marker",
      cleared: "desk-stop",
      clearedBy: "egghead-desk",
      writtenAt: NOW,
      ...overrides,
    });
  assert.deepEqual(listed([held]), ["cus_b"], "held, waiting on the desk");
  assert.deepEqual(listed([held, clear()]), ["cus_a", "cus_b"], "cleared: back on the list");
  // A clear for another batch, outcome or generation is not this stop's clear.
  assert.deepEqual(listed([held, clear({ clearedBatchId: "batch-9" })]), ["cus_b"]);
  assert.deepEqual(listed([held, clear({ clearedOutcome: "aborted-before-write" })]), ["cus_b"]);
  assert.deepEqual(listed([held, clear({ clearedGeneration: 3 })]), ["cus_b"]);
  // Two nothing-moved stops: both must be cleared.
  const again = run({
    batchId: "batch-2",
    outcome: held.outcome,
    after: held.after,
    generation: 0,
  });
  assert.deepEqual(listed([held, again, clear()]), ["cus_b"]);
  assert.deepEqual(listed([held, again, clear(), clear({ clearedBatchId: "batch-2" })]), [
    "cus_a",
    "cus_b",
  ]);
  // A fallback for a nothing-moved stop clears the same way.
  const failed = buildReceiptFailedReceipt({
    role: "canary-0",
    customerId: "cus_a",
    subscriptionId: "sub_a",
    batchId: "batch-1",
    writtenAt: NOW,
    outcome: "write-not-landed",
  });
  assert.deepEqual(listed([failed]), ["cus_b"]);
  assert.deepEqual(
    listed([failed, clear({ clearedOutcome: "write-not-landed", cleared: "receipt-failed" })]),
    ["cus_a", "cus_b"],
  );
  // Each stop takes its own kind of clear (r1 Sol B2): a desk-stop clear never
  // settles a failed receipt, nor a receipt-failed clear a desk stop.
  assert.deepEqual(
    listed([failed, clear({ clearedOutcome: "write-not-landed", cleared: "desk-stop" })]),
    ["cus_b"],
  );
  assert.deepEqual(listed([held, clear({ cleared: "receipt-failed" })]), ["cus_b"]);
  // Something moved: a desk clear never puts it back.
  const adopted = run();
  assert.deepEqual(listed([adopted, clear({ clearedOutcome: "adopted", clearedGeneration: 1 })]), [
    "cus_b",
  ]);
  assert.deepEqual(listed([handback()]), ["cus_b"]);
});

// ---------------------------------------------------------------------------
// PR 189 M8: desk case, then receipt, then run log; a same-receipt retry repairs

await test("recordReceipt writes the desk case before the receipt, and a retry of the same receipt repairs what's missing (PR 189 M8)", async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), "handover-m8-"));
  const held = run({
    outcome: { kind: "held-before-marker", stage: "preview", reasons: ["recent_stripe_event"] },
  });
  const receiptName = "receipt-run-cus__a-batch-1.json";
  const caseName = "desk-case-run-cus__a-batch-1.json";
  const logLines = async () =>
    (await readFile(path.join(out, RUN_LOG), "utf8")).split("\n").filter((line) => line !== "");
  // The run log fails: the case and the receipt are already on file, in that order.
  await mkdir(path.join(out, RUN_LOG), { recursive: true });
  await assert.rejects(recordReceipt(out, held));
  assert.deepEqual((await readdir(out)).toSorted(), [caseName, RUN_LOG, receiptName].toSorted());
  await rmdir(path.join(out, RUN_LOG));
  // The retry finds this exact receipt: no throw, the log line written once.
  const retried = await recordReceipt(out, held);
  assert.equal(retried?.written, false, "the case was already there");
  assert.equal((await logLines()).length, 1);
  // A crash between the case and the receipt: the retry writes the receipt.
  await unlink(path.join(out, receiptName));
  await recordReceipt(out, held);
  assert.ok((await readdir(out)).includes(receiptName));
  // The case went missing: the same receipt again puts it back, and logs nothing twice.
  await unlink(path.join(out, caseName));
  const repaired = await recordReceipt(out, held);
  assert.equal(repaired?.written, true, "the case reopened");
  assert.ok((await readdir(out)).includes(caseName));
  assert.equal((await logLines()).length, 1);
  // Another receipt under the same name: refused, and nothing written for it.
  await unlink(path.join(out, caseName));
  const other = run({
    outcome: { kind: "aborted-before-write", reasons: ["seats_over_capacity"] },
  });
  await assert.rejects(recordReceipt(out, other), ReceiptExistsError);
  assert.ok(!(await readdir(out)).includes(caseName), "no case for a receipt that was refused");
  assert.equal((await logLines()).length, 1);
});

await test("a desk case left by a crash before its receipt is replaced by the retry's own (PR 189 r1 Sol B4)", async () => {
  const caseName = "desk-case-run-cus__a-batch-1.json";
  const held = run({
    outcome: { kind: "held-before-marker", stage: "preview", reasons: ["recent_stripe_event"] },
  });
  const aborted = run({
    outcome: { kind: "aborted-before-write", reasons: ["seats_over_capacity"] },
  });
  // What a crash after the case leaves: the held run's case, no receipt, no log.
  const first = await mkdtemp(path.join(os.tmpdir(), "handover-b4a-"));
  await recordReceipt(first, held);
  const crashed = await mkdtemp(path.join(os.tmpdir(), "handover-b4b-"));
  await writeFile(path.join(crashed, caseName), await readFile(path.join(first, caseName), "utf8"));
  // The retry ran on and stopped another way: its case replaces the stray one.
  const recorded = await recordReceipt(crashed, aborted);
  assert.equal(recorded?.written, true);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(crashed, caseName), "utf8")),
    recorded?.deskCase,
  );
  assert.notDeepEqual(
    await readFile(path.join(crashed, caseName), "utf8"),
    await readFile(path.join(first, caseName), "utf8"),
  );
  assert.deepEqual(
    (await readdir(crashed)).filter((name) => name.endsWith(".tmp")),
    [],
    "no temp file left",
  );
  // The same case already there, with no receipt: kept, not rewritten.
  const same = await mkdtemp(path.join(os.tmpdir(), "handover-b4c-"));
  await writeFile(path.join(same, caseName), await readFile(path.join(first, caseName), "utf8"));
  assert.equal((await recordReceipt(same, held))?.written, false);
});

await test("the atomic replace leaves no temp file when the write, sync or close throws (PR 189 r2 S2)", async () => {
  const failing = ["writeFile", "sync", "close", "rename"] as const;
  // One folder per failure, so they run side by side.
  await Promise.all(
    failing.map(async (fails) => {
      const out = await mkdtemp(path.join(os.tmpdir(), "handover-s2-"));
      const file = path.join(out, "desk-case.json");
      await writeFile(file, "old\n");
      const ports = {
        open: async (...args: Parameters<typeof open>) => {
          const handle = await open(...args);
          if (fails === "rename") return handle;
          return new Proxy(handle, {
            get(target, property) {
              const value: unknown = Reflect.get(target, property);
              if (property !== fails || typeof value !== "function") {
                return typeof value === "function" ? value.bind(target) : value;
              }
              return async () => {
                // The real close still runs, so the descriptor isn't leaked by the test.
                if (fails === "close") await target.close();
                throw new Error(`${fails} failed`);
              };
            },
          });
        },
        rename: async (...args: Parameters<typeof rename>) => {
          if (fails === "rename") throw new Error("rename failed");
          return rename(...args);
        },
      };
      await assert.rejects(writeReplacingForTest(file, "new\n", ports), new RegExp(fails));
      assert.deepEqual(await readdir(out), ["desk-case.json"], fails);
      assert.equal(await readFile(file, "utf8"), "old\n", `${fails}: the old file stands`);
    }),
  );
});

await test("the atomic replace never removes a temp file it didn't create (PR 189 r3)", async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), "handover-r3-"));
  const file = path.join(out, "desk-case.json");
  await writeFile(file, "old\n");
  // Someone else's file already holds the temp name: open("wx") fails with EEXIST.
  let taken = "";
  const ports = {
    open: async (...args: Parameters<typeof open>) => {
      taken = String(args[0]);
      await writeFile(taken, "theirs\n");
      return open(...args);
    },
    rename,
  };
  await assert.rejects(writeReplacingForTest(file, "new\n", ports), { code: "EEXIST" });
  assert.equal(await readFile(taken, "utf8"), "theirs\n", "left alone");
  assert.equal(await readFile(file, "utf8"), "old\n");
});
