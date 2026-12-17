// The S5 runner loop over the ownership machine, with a fake Stripe and a virtual
// clock (s5-runner-scoping.svx §2; s5-runner-step5-amendment.txt;
// runner-chunk2-r1-owner-check.txt).
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { lenientStatusRule } from "../apps/web/src/subscriptions/ownership/access-rule";
import {
  suggestedOwnershipPolicy,
  type OwnershipPolicy,
  type TransitionFacts,
} from "../apps/web/src/subscriptions/ownership/machine";
import {
  ownerMarkerMetadata,
  readOwnerMarker,
  type OwnerMarker,
} from "../apps/web/src/subscriptions/ownership/marker";
import {
  fileRunStore,
  LANDING_GRACE_SECONDS,
  parseRunRecord,
  runHandover,
  SEND_MARGIN_SECONDS,
  WRITE_BACKOFF_SECONDS,
  type AdoptOutcome,
  type PreviewResult,
  type RunOutcome,
  type RunRecord,
  type RunnerPorts,
  type WriteEffect,
  type WriteResponse,
} from "./team-handover-loop";

const T0 = 1_800_000_000;
const CUSTOMER = "cus_loop_test";
const DAY = 24 * 60 * 60;
const policy: OwnershipPolicy = suggestedOwnershipPolicy({
  cbAccessRule: lenientStatusRule,
  accessReadSide: "cb",
  cbMembershipWritesAllowed: true,
});
const FLIP_AT = T0 + policy.flipLeadSeconds;
const DEADLINE = FLIP_AT - policy.markerCacheTtlSeconds - policy.landingMarginSeconds;
const SEND_AT = DEADLINE - SEND_MARGIN_SECONDS;

/** The value for call `index`; the last one repeats. */
const pick = <T>(values: readonly T[], index: number, fallback: T) =>
  values[Math.min(index, values.length - 1)] ?? fallback;

type WriteMode =
  | "ok"
  | "applied-then-timeout"
  | "server-error"
  | "throws"
  | "key-in-use"
  | "rate-limited"
  /** Someone else writes a newer marker; ours fails with a 5xx. */
  | "foreign"
  /** Times out unapplied, then lands at the next facts read. */
  | "late";
type Adoption = { readonly members: number };
type Store = Pick<RunnerPorts<Adoption>, "load" | "save">;

const memoryStore = () => {
  const memory: RunRecord[] = [];
  const store: Store = {
    load: async () => memory.at(-1) ?? null,
    save: async (run) => {
      memory.push(run);
    },
  };
  return { memory, store };
};

/** One Stripe customer: metadata, Stripe's clock, scripted faults. */
function scenario(
  setup: {
    /** Write outcomes in order; the last one repeats. */
    writes?: readonly WriteMode[];
    /** Members Rails reports at each facts read, by call; the last repeats. */
    members?: readonly number[];
    /** Open invoices at each facts read, by call; the last repeats. */
    openInvoices?: readonly number[];
    /** Facts reads that fail, by call. */
    gatherFails?: (call: number) => boolean;
    /** Preview holds, by preview call. */
    previewHolds?: (call: number) => readonly string[] | null;
    /** Live reads that fail, by read. */
    readFails?: (read: number) => boolean;
    adopt?: (members: number, call: number) => AdoptOutcome;
    readBack?: readonly string[];
    /** How far past the requested time a sleep wakes. */
    oversleep?: number;
    /** The first sleep to exactly this time wakes a second early. */
    earlyWakeAt?: number;
    /** Throw from a sleep to this target, once (a crash mid-wait). */
    sleepCrashAt?: (at: number) => boolean;
    /** Runs when the clock reaches a time (a late landing). */
    atTime?: { readonly at: number; readonly land: () => void };
    /** Stripe's clock minus ours. */
    stripeSkew?: number;
    /** Crash before or after a save, once. */
    crashBefore?: (run: RunRecord) => boolean;
    crashAfter?: (run: RunRecord) => boolean;
    /** Seconds a save takes (an fsync that crosses a deadline). */
    saveTakes?: (run: RunRecord) => number;
    store?: Store;
    /** Where the clock starts (a later batch on the same customer). */
    start?: number;
  } = {},
) {
  let clock = setup.start ?? T0;
  let metadata: Record<string, string> = {};
  const skew = setup.stripeSkew ?? 0;
  const events = [T0 - DAY];
  const log: string[] = [];
  const writes: { readonly effect: WriteEffect; readonly at: number }[] = [];
  const alerts: string[] = [];
  const saved: RunRecord[] = [];
  let gathers = 0;
  let previews = 0;
  let reads = 0;
  let adopts = 0;
  let late: WriteEffect | null = null;
  let earlyWoken = false;
  let sleepCrashed = false;
  let timeFired = false;
  const crashed = { before: false, after: false };
  const own = memoryStore();
  const store = setup.store ?? own.store;
  const apply = (effect: WriteEffect) => {
    metadata = { ...metadata, ...effect.metadata };
    events.push(clock + skew);
  };
  const live = (): OwnerMarker => readOwnerMarker(metadata);
  const transitionFacts = (openInvoices: number, members: number): TransitionFacts => ({
    billingInFlight: {
      openInvoices,
      pendingInvoiceItems: 0,
      activeSubscriptionSchedules: 0,
      openDisputes: 0,
      refundsInFlight: 0,
      complete: true,
    },
    liveMarker: live(),
    subscriptions: [
      {
        subscriptionId: "sub_loop_test",
        status: "active",
        paidThroughAt: T0 + 20 * DAY,
        seats: { quantity: 3, holders: members },
        railsEnabled: true,
        team: { seatsProjectedToCb: true, pendingSeatChange: false },
      },
    ],
    lastStripeEventAt: Math.max(...events),
    acceptAccessChange: false,
  });
  const ports: RunnerPorts<Adoption> = {
    now: () => clock,
    sleepUntil: async (at) => {
      if (setup.sleepCrashAt?.(at) && !sleepCrashed) {
        sleepCrashed = true;
        throw new Error("crash");
      }
      if (at <= clock) return;
      log.push("sleep");
      clock = at + (setup.oversleep ?? 0);
      if (at === setup.earlyWakeAt && !earlyWoken) {
        earlyWoken = true;
        clock = at - 1;
      }
      if (setup.atTime && !timeFired && clock >= setup.atTime.at) {
        timeFired = true;
        setup.atTime.land();
      }
    },
    gather: async () => {
      const call = gathers++;
      log.push("gather");
      if (late) {
        apply(late);
        late = null;
      }
      if (setup.gatherFails?.(call)) return { ok: false, missing: "rails-read-failed" };
      const members = pick(setup.members ?? [2], call, 2);
      return {
        ok: true,
        transition: transitionFacts(pick(setup.openInvoices ?? [0], call, 0), members),
        adoption: { members },
      };
    },
    readLive: async () => {
      reads += 1;
      if (setup.readFails?.(reads)) throw new Error("stripe down");
      return { marker: live(), landedAt: clock + skew };
    },
    writeMarker: async (effect): Promise<WriteResponse> => {
      const mode = pick(setup.writes ?? ["ok"], writes.length, "ok");
      writes.push({ effect, at: clock });
      log.push(`write:${effect.generation}`);
      switch (mode) {
        case "server-error":
          return { status: "failed", failure: "server_error", error: "500" };
        case "key-in-use":
          return { status: "failed", failure: "key_in_use", error: "409" };
        case "rate-limited":
          return { status: "failed", failure: "rate_limited", error: "429" };
        case "throws":
          throw new Error("socket hang up");
        case "foreign":
          metadata = ownerMarkerMetadata(
            [
              { owner: "rails", since: 0 },
              { owner: "cb", since: clock + 5000 },
            ],
            99,
          );
          return { status: "failed", failure: "server_error", error: "500" };
        case "late":
          late = effect;
          return { status: "failed", failure: "timeout", error: "timeout" };
        case "applied-then-timeout":
          apply(effect);
          return { status: "failed", failure: "timeout", error: "timeout" };
        default:
          apply(effect);
          return { status: "ok", marker: live(), landedAt: clock + skew };
      }
    },
    preview: async ({ members }): Promise<PreviewResult> => {
      const call = previews++;
      log.push("preview");
      const holds = setup.previewHolds?.(call);
      if (holds) return { status: "held", holds };
      return members > 3
        ? { status: "held", holds: ["seats_over_capacity"] }
        : { status: "would-adopt" };
    },
    adopt: async ({ members }, readOwnership) => {
      const call = adopts++;
      log.push("adopt");
      const ownership = await readOwnership();
      if (ownership.owner !== "cb") return { status: "not-owner" };
      if (setup.adopt) return setup.adopt(members, call);
      return {
        status: call === 0 ? "adopted" : "already-adopted",
        subscriptionId: "handover_sub_x",
      };
    },
    readBack: async () => {
      log.push("readback");
      return setup.readBack ?? [];
    },
    load: () => store.load(),
    save: async (run) => {
      if (!crashed.before && setup.crashBefore?.(run)) {
        crashed.before = true;
        throw new Error("crash");
      }
      saved.push(run);
      await store.save(run);
      clock += setup.saveTakes?.(run) ?? 0;
      if (!crashed.after && setup.crashAfter?.(run)) {
        crashed.after = true;
        throw new Error("crash");
      }
    },
    alert: (code, detail) => {
      alerts.push(`${code} ${JSON.stringify(detail)}`);
    },
  };
  return {
    ports,
    log,
    writes,
    alerts,
    saved,
    memory: own.memory,
    marker: live,
    clock: () => clock,
    adopts: () => adopts,
    setMetadata: (next: Record<string, string>) => {
      metadata = next;
    },
    run: (batchId = "batch-1") => runHandover(ports, { customerId: CUSTOMER, batchId, policy }),
  };
}

const owners = (marker: OwnerMarker) => marker.timeline.map((entry) => entry.owner).join(">");
const handoverWrites = (s: ReturnType<typeof scenario>) =>
  s.writes.filter(({ effect }) => effect.timeline.at(-1)?.owner === "cb");
const kind = (outcome: RunOutcome) =>
  outcome.kind === "needs-operator" ? `needs-operator:${outcome.reason}` : outcome.kind;
const ADOPTED = { kind: "adopted", subscriptionId: "handover_sub_x" } as const;
const text = (value: unknown) => JSON.stringify(value);
const heldAfterMarker = () => ({ status: "held", holds: ["roster_unmapped"] }) as const;

// ---------------------------------------------------------------------------
// The happy path and holds before the marker

await test("S5 loop: preview, request, hold the write for L1, write, adopt at flipAt, read back", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  assert.deepEqual(s.log, [
    "gather",
    "preview",
    "sleep",
    "gather",
    "preview",
    "write:1",
    "sleep",
    "gather",
    "adopt",
    "readback",
  ]);
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0]?.at, SEND_AT, "the write went at L1, deadline − margin");
  assert.equal(s.writes[0]?.effect.notAfter, DEADLINE);
  assert.equal(owners(s.marker()), "rails>cb");
  assert.equal(s.marker().timeline.at(-1)?.since, FLIP_AT);
  assert.ok(s.clock() >= FLIP_AT, "adoption waited for flipAt");
  assert.deepEqual(s.alerts, []);
  // The accepted request, flipAt and the deadline are one save (item 8).
  const requested = s.saved.filter((run) => run.step === "requested");
  assert.equal(requested.length, 1);
  assert.equal(requested[0]?.flipAt, FLIP_AT);
  assert.equal(requested[0]?.deadline, DEADLINE);
  assert.equal(requested[0]?.ownership.state, "handover_pending");
  // The record was saved before the write went out.
  const sending = s.saved.find((run) => run.step === "write-sending");
  assert.equal(sending?.ownership.state, "handover_pending");
  assert.equal(sending?.writeSent, true);
});

await test("S5 loop: a hold before the marker writes nothing to Stripe", async () => {
  const held = scenario({ members: [4] });
  assert.deepEqual(await held.run(), {
    kind: "held-before-marker",
    stage: "preview",
    reasons: ["seats_over_capacity"],
  });
  const refused = scenario({ openInvoices: [1] });
  assert.deepEqual(await refused.run(), {
    kind: "held-before-marker",
    stage: "request",
    reasons: ["open_invoices"],
  });
  for (const s of [held, refused]) {
    assert.deepEqual(s.writes, []);
    assert.equal(s.marker().source, "absent");
  }
});

await test("S5 loop: L1 failing aborts while pending: the flip never reaches Stripe", async () => {
  const cases = [
    { setup: { members: [2, 4] }, reason: "seats_over_capacity" },
    { setup: { openInvoices: [0, 1] }, reason: "open_invoices" },
    { setup: { gatherFails: (call: number) => call === 1 }, reason: "rails-read-failed" },
  ];
  const runs = await Promise.all(
    cases.map(async ({ setup, reason }) => {
      const s = scenario(setup);
      return { s, reason, outcome: await s.run() };
    }),
  );
  for (const { s, reason, outcome } of runs) {
    assert.deepEqual(outcome, { kind: "aborted-before-write", reasons: [reason] });
    assert.equal(s.log.includes("adopt"), false);
    assert.deepEqual(handoverWrites(s), [], "only the harmless generation fence went out");
    assert.equal(owners(s.marker()), "rails");
    assert.ok(s.alerts.some((line) => line.startsWith("ownership-transition_aborted")));
  }
});

await test("S5 loop: oversleeping L1 past the deadline sends nothing and settles on Rails", async () => {
  const s = scenario({ oversleep: 10 * 60 });
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["deadline-passed-unsent"],
  });
  assert.deepEqual(s.writes, []);
  assert.equal(owners(s.marker()), "rails");
});

// ---------------------------------------------------------------------------
// Writes of unknown outcome (amendment 1; items 3–6, 9)

await test("S5 loop: a write that lands and then times out is read back as landed, never sent again", async () => {
  const s = scenario({ writes: ["applied-then-timeout"] });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(s.writes.length, 1, "no second write");
  assert.equal(owners(s.marker()), "rails>cb");
});

await test("S5 loop: a write that did not land is retried before the deadline with a new key after a 5xx", async () => {
  const s = scenario({ writes: ["server-error", "ok"] });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(s.writes.length, 2);
  assert.notEqual(s.writes[0]?.effect.idempotencyKey, s.writes[1]?.effect.idempotencyKey);
  assert.equal(s.writes[0]?.effect.generation, s.writes[1]?.effect.generation);
});

await test("S5 loop: key_in_use and rate_limited back off before the retry; key_in_use keeps the key (item 6)", async () => {
  const runs = await Promise.all(
    (["key-in-use", "rate-limited"] as const).map(async (mode) => {
      const s = scenario({ writes: [mode, "ok"] });
      return { s, outcome: await s.run() };
    }),
  );
  for (const { s, outcome } of runs) {
    assert.deepEqual(outcome, ADOPTED);
    const [first, second] = s.writes;
    assert.ok(first && second);
    assert.ok(second.at - first.at >= WRITE_BACKOFF_SECONDS, "waited before retrying");
    assert.equal(second.effect.idempotencyKey, first.effect.idempotencyKey);
  }
});

await test("S5 loop: an unreadable read-back after an unknown write stops with no adoption", async () => {
  // Reads: the first sighting, then the read-back after the throw fails.
  const s = scenario({ writes: ["throws"], readFails: (read) => read > 1 });
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:marker-unreadable");
  assert.equal(s.log.includes("adopt"), false);
  assert.ok(s.alerts.some((line) => line.startsWith("handover-marker-unreadable")));
  assert.ok(s.alerts.some((line) => line.startsWith("handover-runner-stopped")));
});

await test("S5 loop: a foreign marker on read-back goes to the machine, and is never written over (item 3)", async () => {
  // L1 fails, so the only write is the abort's fence; a foreign write lands meanwhile.
  const s = scenario({ members: [2, 4], writes: ["foreign"] });
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:ownership-conflict");
  assert.equal(s.writes.length, 1, "the fence was not sent again over the foreign marker");
  assert.equal(s.marker().generation, 99);
  assert.ok(s.alerts.some((line) => line.startsWith("ownership-external_write")));
});

await test("S5 loop: a fence of unknown outcome is read back too, never re-sent blind (item 4)", async () => {
  const s = scenario({ members: [2, 4], writes: ["applied-then-timeout"] });
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["seats_over_capacity"],
  });
  assert.equal(s.writes.length, 1);
  assert.equal(s.marker().generation, s.writes[0]?.effect.generation, "the fence landed");
});

await test("S5 loop: a write that lands after an absent read-back is observed by the abort, not fenced (item 5)", async () => {
  // The write times out unapplied, reads back absent, then lands; the next facts read fails.
  const s = scenario({ writes: ["late"], gatherFails: (call) => call === 2 });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(owners(s.marker()), "rails>cb");
  assert.equal(
    s.alerts.some((line) => line.startsWith("ownership-transition_aborted")),
    false,
  );
});

await test("S5 loop: a write sent and never confirmed gets one last read after its deadline (item 6)", async () => {
  // Every send fails: five tries, then the machine settles back with a fence (five tries too).
  const quiet = scenario({ writes: ["server-error"] });
  assert.deepEqual(await quiet.run(), { kind: "write-not-landed", reasons: ["not-confirmed"] });
  assert.ok(quiet.clock() >= DEADLINE + LANDING_GRACE_SECONDS, "waited for the grace read");
  // The same, but the first attempt lands late, after the run gave up on it.
  const s = scenario({
    writes: ["server-error"],
    atTime: {
      at: DEADLINE + LANDING_GRACE_SECONDS,
      land: () => {
        const first = s.writes[0];
        if (first) s.setMetadata(first.effect.metadata);
      },
    },
  });
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:ownership-conflict");
  assert.equal(owners(s.marker()), "rails>cb");
  assert.ok(s.alerts.some((line) => line.startsWith("ownership-fenced_write_landed")));
});

await test("S5 loop: the deadline is checked again after the save, right before the send (item 9)", async () => {
  // The durable save of the sending step crosses the deadline.
  const s = scenario({ saveTakes: (run) => (run.step === "write-sending" ? 3 * 60 : 0) });
  const outcome = await s.run();
  assert.notEqual(outcome.kind, "adopted");
  assert.deepEqual(s.writes, [], "nothing sent at or after notAfter");
  assert.equal(owners(s.marker()), "rails");
});

await test("S5 loop: every handover retry reruns the preview, and a new hold aborts it (item 7)", async () => {
  const s = scenario({
    writes: ["server-error", "ok"],
    previewHolds: (call) => (call >= 2 ? ["roster_mismatch"] : null),
  });
  assert.deepEqual(await s.run(), { kind: "write-not-landed", reasons: ["roster_mismatch"] });
  assert.equal(handoverWrites(s).length, 1, "the retry never went out");
  assert.equal(owners(s.marker()), "rails");
});

// ---------------------------------------------------------------------------
// After the marker: adoption, holds and the handback (items 1, 2, 8, 13, 14)

await test("S5 loop: adoption held after the marker hands back after the settle wait, and reports the gap", async () => {
  const s = scenario({ adopt: heldAfterMarker });
  const outcome = await s.run();
  assert.equal(outcome.kind, "handed-back");
  assert.ok(outcome.kind === "handed-back");
  assert.deepEqual(outcome.holds, ["roster_unmapped"]);
  // Our own write at SEND_AT is a Stripe event: the handback waited out the settle guard.
  const handbackFlip = SEND_AT + policy.eventSettleSeconds + policy.flipLeadSeconds;
  assert.deepEqual(outcome.window, { from: FLIP_AT, to: handbackFlip });
  assert.equal(outcome.gapSeconds, handbackFlip - FLIP_AT);
  assert.equal(outcome.handbackTries, 1);
  assert.equal(owners(s.marker()), "rails>cb>rails");
  assert.ok(
    s.alerts.includes(
      'handover-adoption-held {"customerId":"cus_loop_test","holds":"roster_unmapped"}',
    ),
  );
  assert.equal(s.writes.length, 2);
});

await test("S5 loop: not-owner, unreadable facts at flipAt, and a throw from adoption", async () => {
  const notOwner = scenario({ adopt: () => ({ status: "not-owner" }) });
  const blind = scenario({ gatherFails: (call) => call === 2 });
  const thrown = scenario({
    adopt: () => {
      throw new Error("deadlock");
    },
  });
  const [a, b, c] = await Promise.all([notOwner.run(), blind.run(), thrown.run()]);
  assert.equal(a.kind, "handed-back");
  assert.ok(
    notOwner.alerts.includes(
      'handover-adoption-held {"customerId":"cus_loop_test","holds":"not-owner"}',
    ),
  );
  // Item 2: unreadable facts at flipAt are a hold the desk hears about.
  assert.equal(b.kind, "handed-back");
  assert.ok(
    blind.alerts.includes(
      'handover-adoption-held {"customerId":"cus_loop_test","holds":"rails-read-failed"}',
    ),
  );
  // A throw may have committed: stop for the desk, never hand back blind.
  assert.equal(kind(c), "needs-operator:adoption-error");
  assert.equal(thrown.writes.length, 1);
  assert.equal(owners(thrown.marker()), "rails>cb");
});

await test("S5 loop: a read-back mismatch is reported with an alert", async () => {
  const s = scenario({ readBack: ["imported-grants-open"] });
  assert.deepEqual(await s.run(), {
    kind: "readback-mismatch",
    subscriptionId: "handover_sub_x",
    mismatches: ["imported-grants-open"],
  });
  assert.ok(s.alerts.some((line) => line.startsWith("handover-readback-mismatch")));
});

await test("S5 loop: an early wake before flipAt sleeps again, so adoption never reads Rails as owner (item 8)", async () => {
  const s = scenario({ earlyWakeAt: FLIP_AT });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(s.alerts.length, 0);
});

await test("S5 loop: a handback is never aborted: unreadable facts are retried to its deadline, then the desk (item 1)", async () => {
  // Facts reads: request 0, L1 1, flipAt 2, handback refused 3, handback accepted 4, then fail.
  const s = scenario({
    adopt: heldAfterMarker,
    writes: ["ok", "server-error"],
    gatherFails: (call) => call >= 5,
  });
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:handback-not-landed");
  assert.equal(owners(s.marker()), "rails>cb");
  assert.equal(
    s.alerts.some((line) => line.startsWith("ownership-transition_aborted")),
    false,
  );
  assert.ok(s.alerts.some((line) => line.startsWith("handover-runner-stopped")));
  assert.ok(s.writes.length >= 2);
});

await test("S5 loop: a handback whose marker can't be read is retried to its deadline, then the desk (item 1)", async () => {
  // Live reads after the handback write fail.
  let failFrom = Number.POSITIVE_INFINITY;
  const s = scenario({
    adopt: heldAfterMarker,
    writes: ["ok", "throws"],
    readFails: (read) => read >= failFrom,
  });
  const writeMarker = s.ports.writeMarker;
  const ports = {
    ...s.ports,
    writeMarker: async (effect: WriteEffect) => {
      if (effect.timeline.at(-1)?.owner === "rails") failFrom = 0;
      return writeMarker(effect);
    },
  };
  const outcome = await runHandover(ports, { customerId: CUSTOMER, batchId: "batch-1", policy });
  assert.equal(kind(outcome), "needs-operator:handback-not-landed");
  assert.ok(
    s.alerts.filter((line) => line.startsWith("handover-marker-unreadable")).length > 1,
    "retried",
  );
});

await test("S5 loop: a handback the machine keeps refusing stops for the desk, naming why", async () => {
  const s = scenario({ openInvoices: [0, 0, 0, 1], adopt: heldAfterMarker });
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:handback-refused");
  assert.ok(outcome.kind === "needs-operator" && outcome.reasons.includes("open_invoices"));
  assert.equal(owners(s.marker()), "rails>cb");
});

await test("S5 loop: a refused handback request leaves the saved step where a resume hands back", async () => {
  const s = scenario({ adopt: heldAfterMarker });
  assert.equal((await s.run()).kind, "handed-back");
  assert.deepEqual(
    s.saved.filter((run) => run.step === "handback-sending" && run.ownership.state === "cb_owned"),
    [],
  );
});

await test("S5 loop: the settle try is saved before the wait, so a crash mid-wait still spends it (item 13)", async () => {
  const settleAt = SEND_AT + policy.eventSettleSeconds;
  const s = scenario({ adopt: heldAfterMarker, sleepCrashAt: (at) => at === settleAt });
  await assert.rejects(s.run(), /crash/);
  assert.equal(s.memory.at(-1)?.handbackTries, 1);
  const outcome = await s.run();
  assert.ok(outcome.kind === "handed-back");
  assert.equal(outcome.handbackTries, 2);
});

// ---------------------------------------------------------------------------
// Crashes, resumes and the record (amendment 2; items 7, 10–12, 15)

await test("S5 loop: a crash after the write and before recording resumes without writing again", async () => {
  const s = scenario({ crashBefore: (run) => run.ownership.state === "cb_owned" });
  await assert.rejects(s.run(), /crash/);
  assert.equal(s.memory.at(-1)?.step, "write-sending");
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(s.writes.length, 1, "the resumed run read the marker back instead of writing again");
  assert.deepEqual(await s.run(), ADOPTED, "a finished run returns its outcome");
  assert.equal(s.writes.length, 1);
});

await test("S5 loop: a resumed send whose facts changed runs L1 again and aborts (item 7)", async () => {
  // Crash once the sending step is saved, before the request leaves; a member joins meanwhile.
  const s = scenario({
    crashAfter: (run) => run.step === "write-sending",
    members: [2, 2, 4],
  });
  await assert.rejects(s.run(), /crash/);
  assert.deepEqual(s.writes, []);
  const outcome = await s.run();
  assert.notEqual(outcome.kind, "adopted");
  assert.deepEqual(handoverWrites(s), [], "the resumed run never sent the handover write");
  assert.equal(owners(s.marker()), "rails");
});

await test("S5 loop: a crash after adoption commits resumes into already-adopted (overruled B6, pinned)", async () => {
  const s = scenario({
    crashBefore: (run) => run.step === "done" && run.outcome?.kind === "adopted",
  });
  await assert.rejects(s.run(), /crash/);
  assert.equal(s.memory.at(-1)?.step, "adopting");
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(s.adopts(), 2, "adoption ran again and reported already-adopted");
  assert.equal(s.writes.length, 1);
});

await test("S5 loop: the watermark is Stripe's time, so a Stripe clock behind ours still commits (item 11)", async () => {
  const s = scenario({ stripeSkew: -15 * 60 });
  assert.deepEqual(await s.run(), ADOPTED);
  const first = s.saved[0];
  assert.equal(first?.ownership.lastObservedAt, T0 - 15 * 60);
});

await test("S5 loop: the customer's record carries generations across runs, so no key is reused (item 12)", async () => {
  const { store } = memoryStore();
  // Run 1: every send fails, handover and fence: generations 1 and 2 are issued, nothing lands.
  const first = scenario({ store, writes: ["server-error"] });
  assert.equal((await first.run("batch-1")).kind, "write-not-landed");
  assert.equal(first.marker().generation, 0);
  // Run 2, a new batch on the same record, with writes that land.
  const second = scenario({ store, start: first.clock() + 60 });
  const outcome = await second.run("batch-2");
  assert.deepEqual(outcome, ADOPTED);
  const keys = [...first.writes, ...second.writes].map(({ effect }) => effect.idempotencyKey);
  assert.equal(new Set(keys).size, keys.length, "no idempotency key is reused");
  assert.equal(second.writes[0]?.effect.generation, 3);
});

await test("S5 loop: a new batch never starts over another batch's unfinished run", async () => {
  const { store } = memoryStore();
  const s = scenario({ store, crashAfter: (run) => run.step === "requested" });
  await assert.rejects(s.run("batch-1"), /crash/);
  assert.deepEqual(await scenario({ store }).run("batch-2"), {
    kind: "needs-operator",
    reason: "unfinished-run",
    reasons: ["batch-1"],
  });
});

await test("S5 loop: an unrecognized live marker stops before anything (conflict)", async () => {
  const s = scenario();
  s.setMetadata({ egghead_owner: "cb" });
  const outcome = await s.run();
  assert.equal(outcome.kind, "needs-operator");
  assert.deepEqual(s.writes, []);
  assert.ok(s.alerts.some((line) => line.startsWith("ownership-marker_unrecognized")));
});

await test("S5 loop: the record is saved atomically and parsed strictly, nested ids and objects included", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "handover-run-"));
  const store = fileRunStore(dir, CUSTOMER);
  assert.equal(await store.load(), null);
  const s = scenario({ store });
  const outcome = await s.run();
  const saved = await store.load();
  assert.ok(saved);
  assert.equal(saved.step, "done");
  assert.deepEqual(saved.outcome, outcome);
  const file = path.join(dir, `handover-run-${CUSTOMER}.json`);
  assert.deepEqual(parseRunRecord(await readFile(file, "utf8")), saved);
  assert.throws(() => parseRunRecord(text({ ...saved, step: "somewhere" })));
  // Item 10: the embedded ownership record must be this customer's.
  assert.throws(
    () =>
      parseRunRecord(
        text({ ...saved, ownership: { ...saved.ownership, customerId: "cus_other" } }),
      ),
    /another customer/,
  );
  // Item 15: nested objects are strict too.
  assert.throws(() =>
    parseRunRecord(text({ ...saved, ownership: { ...saved.ownership, extra: 1 } })),
  );
  const pending = s.saved.find((run) => run.ownership.state === "handover_pending");
  assert.ok(pending && pending.ownership.state === "handover_pending");
  assert.doesNotThrow(() => parseRunRecord(text(pending)));
  const loosePending = text({
    ...pending,
    ownership: { ...pending.ownership, pending: { ...pending.ownership.pending, extra: 1 } },
  });
  assert.throws(() => parseRunRecord(loosePending));
  await writeFile(path.join(dir, "handover-run-cus_other.json"), text(saved));
  await assert.rejects(fileRunStore(dir, "cus_other").load(), /another customer/);
});
