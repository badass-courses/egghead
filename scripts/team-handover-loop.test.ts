// The S5 runner loop over the ownership machine, with a fake Stripe and a virtual
// clock (s5-runner-scoping.svx §2; s5-runner-step5-amendment.txt;
// runner-chunk2-r1-owner-check.txt).
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { lenientStatusRule } from "../apps/web/src/subscriptions/ownership/access-rule";
import {
  suggestedOwnershipPolicy,
  type OwnershipPolicy,
  type TransitionFacts,
} from "../apps/web/src/subscriptions/ownership/machine";
import {
  ownerMarkerIdempotencyKey,
  ownerMarkerMetadata,
  readOwnerMarker,
  type OwnerMarker,
} from "@egghead/core/owner-timeline";
import {
  acquireRunLock,
  fileRunStore,
  handbackAsked,
  HANDBACK_RETRY_LIMIT,
  parseRunRecord,
  movedNothing,
  runHandover,
  runPlannedHandback,
  SEND_MARGIN_SECONDS,
  SEND_SETTLE_SECONDS,
  STRIPE_REQUEST_TIMEOUT_SECONDS,
  WRITE_BACKOFF_SECONDS,
  type AdoptOutcome,
  type PeopleSinceMove,
  type PreviewResult,
  type ReleaseFacts,
  type ReleaseOutcome,
  type RunOutcome,
  type RunRecord,
  type RunnerPorts,
  type WriteEffect,
  type WriteResponse,
  type RestorationSet,
} from "./team-handover-loop";

const T0 = 1_800_000_000;
const CUSTOMER = "cus_loop_test";
const SUBSCRIPTION = "sub_loop_test";
const DAY = 24 * 60 * 60;
const policy: OwnershipPolicy = suggestedOwnershipPolicy({
  cbAccessRule: lenientStatusRule,
  accessReadSide: "cb",
  cbMembershipWritesAllowed: true,
});
const FLIP_AT = T0 + policy.flipLeadSeconds;
const DEADLINE = FLIP_AT - policy.markerCacheTtlSeconds - policy.landingMarginSeconds;
const SEND_AT = DEADLINE - SEND_MARGIN_SECONDS;
/** Ruling F: the last read after a flip settles back, once the flip could route. */
const GRACE_AT = FLIP_AT + policy.markerCacheTtlSeconds;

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
const NOBODY_SINCE: PeopleSinceMove = { added: 0, takenOff: 0, sha256: "a".repeat(64) };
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
    /** While true, sleeps return without the clock moving. */
    frozen?: () => boolean;
    /** Live reads Stripe answers without a Date header, by read. */
    undated?: (read: number) => boolean;
    /** Marker writes Stripe answers without a Date header. */
    undatedWrites?: boolean;
    /** The store's release answer, by call (default released, then already-released). */
    release?: (call: number) => ReleaseOutcome | "throws";
    /** The release read-back (default all true). */
    releaseFacts?: ReleaseFacts;
    /** What a planned handback hears before it asks, by call (default: go ahead). */
    beforeHandback?: (call: number) => readonly string[] | null;
    /** Who came and went since the move, as read after the release. */
    peopleAfter?: () => PeopleSinceMove | null | "throws";
    /** The restoration-set read throws. */
    restoreFails?: boolean;
    /** The restoration-set read finds no adopted row. */
    restoreNull?: boolean;
  } = {},
) {
  let clock = setup.start ?? T0;
  let metadata: Record<string, string> = {};
  let skew = setup.stripeSkew ?? 0;
  const events = [T0 - DAY];
  const log: string[] = [];
  const writes: { readonly effect: WriteEffect; readonly at: number }[] = [];
  /** When each live read was asked for, failed or not. */
  const readTimes: number[] = [];
  const alerts: string[] = [];
  const saved: RunRecord[] = [];
  let gathers = 0;
  let previews = 0;
  let reads = 0;
  let adopts = 0;
  let releases = 0;
  let asks = 0;
  let adoptedStamp: number | null = null;
  const restoreSeen: (RestorationSet | null)[] = [];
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
  const transitionFacts = (
    openInvoices: number,
    members: number,
    marker: OwnerMarker,
  ): TransitionFacts => ({
    billingInFlight: {
      openInvoices,
      pendingInvoiceItems: 0,
      activeSubscriptionSchedules: 0,
      openDisputes: 0,
      refundsInFlight: 0,
      complete: true,
    },
    liveMarker: marker,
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
      if (at <= clock || setup.frozen?.()) return;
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
      // The facts read the marker first; a late write lands after that read.
      const seen = live();
      if (late) {
        apply(late);
        late = null;
      }
      if (setup.gatherFails?.(call)) return { ok: false, missing: "rails-read-failed" };
      const members = pick(setup.members ?? [2], call, 2);
      return {
        ok: true,
        transition: transitionFacts(pick(setup.openInvoices ?? [0], call, 0), members, seen),
        adoption: { members },
      };
    },
    readLive: async () => {
      reads += 1;
      readTimes.push(clock);
      if (setup.readFails?.(reads)) throw new Error("stripe down");
      return { marker: live(), landedAt: setup.undated?.(reads) ? null : clock + skew };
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
          return {
            status: "ok",
            marker: live(),
            landedAt: setup.undatedWrites === true ? null : clock + skew,
          };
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
      // The store stamps the adopting transaction once; a retry reads that stamp back.
      adoptedStamp ??= clock;
      return {
        status: call === 0 ? "adopted" : "already-adopted",
        subscriptionId: "handover_sub_x",
        adoptedAt: adoptedStamp,
      };
    },
    readBack: async () => {
      log.push("readback");
      return setup.readBack ?? [];
    },
    release: async (readOwnership) => {
      const call = releases++;
      log.push("release");
      const ownership = await readOwnership();
      if (ownership.owner !== "rails") return { status: "not-owner" };
      const scripted = setup.release?.(call);
      if (scripted === "throws") throw new Error("db down");
      return scripted ?? { status: call === 0 ? "released" : "already-released" };
    },
    beforeHandback: async () => {
      log.push("before-handback");
      const holds = setup.beforeHandback?.(asks++) ?? null;
      return holds === null ? { ok: true, people: NOBODY_SINCE } : { ok: false, holds };
    },
    peopleSinceMove: async () => {
      const people = setup.peopleAfter ? setup.peopleAfter() : NOBODY_SINCE;
      if (people === "throws") throw new Error("db down");
      return people;
    },
    restorationSet: async () => {
      log.push("restore");
      if (setup.restoreFails === true) throw new Error("db down");
      return releases > 0 || setup.restoreNull === true ? null : RESTORE;
    },
    readBackRelease: async (expected) => {
      log.push("release-readback");
      restoreSeen.push(expected);
      return (
        setup.releaseFacts ?? {
          rowReleased: true,
          importedGrantsReopened: true,
          memberFlagsRestored: true,
        }
      );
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
    readTimes,
    /** Move the clock while the runner is down (between a crash and its resume). */
    advance: (seconds: number) => {
      clock += seconds;
    },
    adopts: () => adopts,
    setMetadata: (next: Record<string, string>) => {
      metadata = next;
    },
    run: (batchId = "batch-1", deskCleared = false) =>
      runHandover(ports, {
        customerId: CUSTOMER,
        subscriptionId: SUBSCRIPTION,
        batchId,
        role: "canary-0",
        accessReadSide: "cb",
        policy,
        deskCleared,
      }),
    handBack: (batchId = "batch-2", deskCleared = false) =>
      runPlannedHandback(ports, {
        customerId: CUSTOMER,
        subscriptionId: SUBSCRIPTION,
        batchId,
        role: "canary-0",
        accessReadSide: "cb",
        policy,
        deskCleared,
      }),
    releases: () => releases,
    /** Move Stripe's clock against ours (PR 189 M4). */
    setSkew: (next: number) => {
      skew = next;
    },
    restoreSeen,
  };
}

const owners = (marker: OwnerMarker) => marker.timeline.map((entry) => entry.owner).join(">");
const handoverWrites = (s: ReturnType<typeof scenario>) =>
  s.writes.filter(({ effect }) => effect.timeline.at(-1)?.owner === "cb");
const kind = (outcome: RunOutcome) =>
  outcome.kind === "needs-operator" ? `needs-operator:${outcome.reason}` : outcome.kind;
const RESTORE: RestorationSet = { grantIds: ["eh_grant_a"], membershipIds: ["eh_orgmem_a"] };
const ADOPTED = { kind: "adopted", subscriptionId: "handover_sub_x" } as const;
const text = (value: unknown) => JSON.stringify(value);
const heldAfterMarker = () => ({ status: "held", holds: ["roster_unmapped"] }) as const;
const handbackWrites = (s: ReturnType<typeof scenario>) =>
  s.writes.filter(({ effect }) => effect.timeline.length === 3);
const RAILS_ONLY = [{ owner: "rails", since: 0 }] as const;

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
  assert.ok(quiet.clock() >= GRACE_AT, "waited past flipAt and the cache for the grace read");
  // The same, but the first attempt lands late, after the run gave up on it.
  const s = scenario({
    writes: ["server-error"],
    atTime: {
      at: GRACE_AT,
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
  // Ruling I: nothing left, so the outcome says so rather than write-not-landed.
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["deadline-passed-unsent"],
  });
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
  const outcome = await runHandover(ports, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-1",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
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
  const next = scenario({ store });
  assert.deepEqual(await next.run("batch-2"), {
    kind: "needs-operator",
    reason: "unfinished-run",
    reasons: ["batch-1"],
  });
  // Ruling I: the desk hears about it.
  assert.deepEqual(next.alerts, [
    'handover-unfinished-run {"customerId":"cus_loop_test","batchId":"batch-1"}',
  ]);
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

// ---------------------------------------------------------------------------
// Round 2 (runner-chunk2-r2-owner-check.txt, A–I)

await test("S5 loop r2 A: a same-timeline marker at a higher generation is never written over", async () => {
  // Another writer bumps the generation on the same (Rails) timeline before L1.
  const s = scenario({
    atTime: {
      at: SEND_AT,
      land: () => s.setMetadata(ownerMarkerMetadata([...RAILS_ONLY], 50)),
    },
  });
  assert.deepEqual(await s.run(), { kind: "aborted-before-write", reasons: ["marker-moved"] });
  assert.deepEqual(handoverWrites(s), [], "the older generation never went over it");
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0]?.effect.generation, 51, "the fence went above the newer marker");
  assert.equal(owners(s.marker()), "rails");
});

await test("S5 loop r2 A: a fence retry never goes over a lower-generation marker with another timeline", async () => {
  // L1 fails, so the fence goes; it 5xxes while someone writes generation 1 routing to CB.
  const s = scenario({ members: [2, 4], writes: ["server-error"] });
  const writeMarker = s.ports.writeMarker;
  const ports: RunnerPorts<Adoption> = {
    ...s.ports,
    writeMarker: async (effect) => {
      const response = await writeMarker(effect);
      s.setMetadata(
        ownerMarkerMetadata(
          [
            { owner: "rails", since: 0 },
            { owner: "cb", since: T0 + 5000 },
          ],
          1,
        ),
      );
      return response;
    },
  };
  const outcome = await runHandover(ports, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-1",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.equal(kind(outcome), "needs-operator:ownership-conflict");
  assert.equal(s.writes.length, 1, "the fence was not retried over it");
  assert.equal(s.marker().generation, 1);
  // Below what CB issued, so the machine names it a landed write it didn't expect.
  assert.ok(s.alerts.some((line) => line.startsWith("ownership-fenced_write_landed")));
});

await test("S5 loop r2 A: a resumed handback never writes over the desk's fix", async () => {
  const s = scenario({
    adopt: heldAfterMarker,
    crashAfter: (run) => run.step === "handback-sending",
  });
  await assert.rejects(s.run(), /crash/);
  const before = s.writes.length;
  const pending = s.memory.at(-1)?.ownership;
  assert.ok(pending?.state === "handback_pending");
  // The desk routes the customer back to Rails by hand, one generation below ours.
  s.setMetadata(ownerMarkerMetadata([...RAILS_ONLY], pending.pending.generation - 1));
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:ownership-conflict");
  assert.equal(s.writes.length, before, "nothing was written over the fix");
  assert.equal(owners(s.marker()), "rails");
});

await test("S5 loop r2 A: a resumed handback re-runs its guards, so an invoice opened meanwhile stops it", async () => {
  // Facts reads: request 0, L1 1, flipAt 2, handback refused 3, accepted 4; the resume reads 5.
  const s = scenario({
    adopt: heldAfterMarker,
    openInvoices: [0, 0, 0, 0, 0, 1],
    crashAfter: (run) => run.step === "handback-sending",
  });
  await assert.rejects(s.run(), /crash/);
  assert.deepEqual(handbackWrites(s), []);
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:handback-not-landed");
  assert.deepEqual(handbackWrites(s), [], "the handback write never went");
  assert.ok(s.alerts.some((line) => line.startsWith("ownership-flip_guard_failed")));
  // With nothing new, the same resume sends the handback with a new key.
  const clean = scenario({
    adopt: heldAfterMarker,
    crashAfter: (run) => run.step === "handback-sending",
  });
  await assert.rejects(clean.run(), /crash/);
  assert.equal((await clean.run()).kind, "handed-back");
  assert.equal(handbackWrites(clean).length, 1);
  assert.equal(owners(clean.marker()), "rails>cb>rails");
});

await test("S5 loop r2 B: a write that lands during the final attempt's facts read is committed, not fenced", async () => {
  // Four 5xx, then the fifth times out unapplied and lands after the facts read the marker.
  const s = scenario({
    writes: ["server-error", "server-error", "server-error", "server-error", "late"],
  });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(handoverWrites(s).length, 5);
  assert.equal(s.writes.length, 5, "no fence went over the landed write");
  assert.equal(owners(s.marker()), "rails>cb");
});

await test("S5 loop r2 C: a crash between a cancel and its fence resumes by sending the fence", async () => {
  const { store } = memoryStore();
  const s = scenario({
    store,
    members: [2, 4],
    crashAfter: (run) => run.ownership.fence !== null,
  });
  await assert.rejects(s.run(), /crash/);
  assert.equal(s.writes.length, 0);
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["seats_over_capacity"],
  });
  assert.equal(s.writes.length, 1, "the fence went on resume");
  assert.equal(s.marker().generation, s.writes[0]?.effect.generation);
  // The fence is settled, so the next batch is judged on its facts, not fence_outstanding.
  const next = await s.run("batch-2");
  assert.deepEqual(next, {
    kind: "held-before-marker",
    stage: "preview",
    reasons: ["seats_over_capacity"],
  });
});

await test("S5 loop r2 C/I: a fence past notAfter on resume is dropped, never sent late", async () => {
  const { store } = memoryStore();
  const s = scenario({
    store,
    members: [2, 4],
    crashAfter: (run) => run.ownership.fence !== null,
  });
  await assert.rejects(s.run(), /crash/);
  const saved = await store.load();
  assert.ok(saved?.ownership.fence);
  // Down until past the fence's notAfter.
  s.advance(DEADLINE - s.clock() + 1);
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["seats_over_capacity"],
  });
  assert.deepEqual(s.writes, [], "nothing sent at or after notAfter");
  assert.equal((await store.load())?.ownership.fence, null, "the fence was dropped");
  assert.equal(owners(s.marker()), "rails");
});

await test("S5 loop r2 D: a resume at adopting with unreadable facts stops; it never hands back", async () => {
  const s = scenario({
    crashBefore: (run) => run.step === "done" && run.outcome?.kind === "adopted",
    gatherFails: (call) => call >= 3,
  });
  await assert.rejects(s.run(), /crash/);
  const outcome = await s.run();
  assert.equal(kind(outcome), "needs-operator:adoption-state-unknown");
  assert.ok(s.alerts.includes('handover-adoption-state-unknown {"customerId":"cus_loop_test"}'));
  assert.equal(s.writes.length, 1, "no handback write");
  assert.equal(owners(s.marker()), "rails>cb");
});

await test("S5 loop r2 E: a preview held with no reasons fails, at the request and at L1", async () => {
  const atRequest = scenario({ previewHolds: (call) => (call === 0 ? [] : null) });
  assert.deepEqual(await atRequest.run(), {
    kind: "held-before-marker",
    stage: "preview",
    reasons: ["held"],
  });
  const atL1 = scenario({ previewHolds: (call) => (call === 1 ? [] : null) });
  assert.deepEqual(await atL1.run(), { kind: "aborted-before-write", reasons: ["held"] });
  for (const s of [atRequest, atL1]) assert.deepEqual(handoverWrites(s), []);
});

await test("S5 loop r2 F: the grace read sleeps again after an early wake, and stops if it never gets there", async () => {
  const early = scenario({ writes: ["server-error"], earlyWakeAt: GRACE_AT });
  assert.deepEqual(await early.run(), { kind: "write-not-landed", reasons: ["not-confirmed"] });
  assert.ok(early.readTimes.some((at) => at >= GRACE_AT));
  let stuck = false;
  const never = scenario({
    writes: ["server-error"],
    frozen: () => stuck,
  });
  const sleepUntil = never.ports.sleepUntil;
  const ports: RunnerPorts<Adoption> = {
    ...never.ports,
    sleepUntil: async (at) => {
      if (at === GRACE_AT) stuck = true;
      return sleepUntil(at);
    },
  };
  const outcome = await runHandover(ports, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-1",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.equal(kind(outcome), "needs-operator:grace-read-early");
});

/** A handback in flight whose live reads fail from its write on. */
function unreadableHandback(setup: { frozen?: boolean; failures?: number } = {}) {
  let failed = 0;
  let from = Number.POSITIVE_INFINITY;
  const s = scenario({
    adopt: heldAfterMarker,
    writes: ["ok", "applied-then-timeout"],
    frozen: () => setup.frozen === true && s.writes.length >= 2,
    readFails: (read) => {
      if (read < from || failed >= (setup.failures ?? Number.POSITIVE_INFINITY)) return false;
      failed += 1;
      return true;
    },
  });
  const writeMarker = s.ports.writeMarker;
  const ports: RunnerPorts<Adoption> = {
    ...s.ports,
    writeMarker: async (effect) => {
      const response = await writeMarker(effect);
      if (effect.timeline.length === 3) from = 0;
      return response;
    },
  };
  return {
    s,
    run: () =>
      runHandover(ports, {
        customerId: CUSTOMER,
        subscriptionId: SUBSCRIPTION,
        batchId: "batch-1",
        role: "canary-0",
        accessReadSide: "cb",
        policy,
      }),
  };
}

await test("S5 loop r2 G: handback read retries stop by count when the clock never moves", async () => {
  const { s, run } = unreadableHandback({ frozen: true });
  const outcome = await run();
  assert.equal(kind(outcome), "needs-operator:handback-not-landed");
  assert.equal(
    s.alerts.filter((line) => line.startsWith("handover-marker-unreadable")).length,
    HANDBACK_RETRY_LIMIT + 1,
  );
  assert.ok(s.alerts.some((line) => line.startsWith("handover-handback-not-landed")));
});

await test("S5 loop r2 G: the last handback retry happens at the deadline, not before it", async () => {
  const { s, run } = unreadableHandback();
  const outcome = await run();
  assert.equal(kind(outcome), "needs-operator:handback-not-landed");
  const deadline = s.saved.find((saved) => saved.ownership.state === "handback_pending")?.deadline;
  assert.ok(deadline);
  assert.ok(s.readTimes.includes(deadline), "a read at the deadline");
});

await test("S5 loop r2 H: no Stripe time leaves the watermark unset, and a read without one is unreadable", async () => {
  const unset = scenario({ undated: (read) => read === 1 });
  assert.deepEqual(await unset.run(), ADOPTED);
  assert.equal(unset.saved[0]?.ownership.lastObservedAt, null);
  const blind = scenario({ undated: (read) => read === 2 });
  assert.equal(kind(await blind.run()), "needs-operator:marker-unreadable");
  assert.deepEqual(blind.writes, []);
  assert.ok(blind.alerts.some((line) => line.startsWith("handover-marker-unreadable")));
  // A write answered without a time is read back, never trusted.
  const answered = scenario({ undatedWrites: true });
  assert.deepEqual(await answered.run(), ADOPTED);
  assert.equal(answered.writes.length, 1);
});

await test("S5 loop r2 I: a send saved but never answered reports send-unconfirmed, after the grace read", async () => {
  const s = scenario({ crashAfter: (run) => run.step === "write-sending" });
  await assert.rejects(s.run(), /crash/);
  assert.deepEqual(s.writes, []);
  s.advance(DEADLINE - s.clock() + 1);
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["send-unconfirmed"],
  });
  assert.ok(s.clock() >= GRACE_AT, "the grace read still ran");
  assert.deepEqual(s.writes, []);
});

await test("S5 loop r2 I: handbackTries counts settle waits only, not unreadable facts", async () => {
  // Facts reads: request 0, L1 1, flipAt 2, then the first handback read fails.
  const s = scenario({ adopt: heldAfterMarker, gatherFails: (call) => call === 3 });
  const outcome = await s.run();
  assert.ok(outcome.kind === "handed-back");
  assert.equal(outcome.handbackTries, 1);
});

await test("S5 loop r2 I: a desk stop refuses the next batch until the desk clears it", async () => {
  const { store } = memoryStore();
  const first = scenario({
    store,
    adopt: () => {
      throw new Error("deadlock");
    },
  });
  assert.equal(kind(await first.run("batch-1")), "needs-operator:adoption-error");
  const alerts = first.alerts.length;
  const writes = first.writes.length;
  assert.deepEqual(await first.run("batch-2"), {
    kind: "needs-operator",
    reason: "desk-hold",
    reasons: ["batch-1", "needs-operator"],
  });
  assert.deepEqual(first.alerts.slice(alerts), [
    'handover-desk-hold {"customerId":"cus_loop_test","batchId":"batch-1","outcome":"needs-operator"}',
  ]);
  assert.equal(first.writes.length, writes);
  // Cleared, the next batch runs (CB already owns it, so there is nothing to move).
  assert.equal(kind(await first.run("batch-2", true)), "needs-operator:not-rails-owned");
});

await test("S5 loop r2 I: a handback that ends not landed reads once more, and a late landing is a handback", async () => {
  const { s, run } = unreadableHandback({ frozen: true, failures: HANDBACK_RETRY_LIMIT + 1 });
  const outcome = await run();
  assert.equal(outcome.kind, "handed-back");
  assert.equal(owners(s.marker()), "rails>cb>rails");
});

await test("S5 loop J: the customer's run lock is exclusive until released", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "handover-lock-"));
  const held = await acquireRunLock(dir, CUSTOMER);
  assert.ok(held);
  assert.equal(await acquireRunLock(dir, CUSTOMER), null, "a second run refuses");
  assert.ok(await acquireRunLock(dir, "cus_other"), "another customer is independent");
  await held.release();
  const again = await acquireRunLock(dir, CUSTOMER);
  assert.ok(again, "released, it can be taken again");
  await again.release();
});

// ---------------------------------------------------------------------------
// Chunk 4: the planned handback (canary 0's proof)

const ALL_RELEASED = {
  rowReleased: true,
  importedGrantsReopened: true,
  memberFlagsRestored: true,
} as const;

await test("a planned handback asks before each request, and stays where it is on a hold", async () => {
  // It waits for Stripe to settle first, so it asks again: by then it's too late to go.
  const s = scenario({ beforeHandback: (call) => (call === 1 ? ["renewal-notices-now"] : null) });
  assert.deepEqual(await s.run(), ADOPTED);
  const writes = s.writes.length;
  assert.deepEqual(await s.handBack(), {
    kind: "held-before-marker",
    stage: "request",
    reasons: ["renewal-notices-now"],
  });
  assert.equal(s.writes.length, writes, "nothing was asked at Stripe");
  assert.equal(owners(s.marker()), "rails>cb");
  assert.equal(s.releases(), 0);
  // Nothing moved, so another batch can go without the desk.
  assert.equal((await s.handBack("batch-3")).kind, "released");
});

await test("the tool's own return after a failed step is never asked whether it may go", async () => {
  const s = scenario({
    adopt: () => ({ status: "held", holds: ["seats_over_capacity"] }),
    beforeHandback: () => ["renewal-notices-now"],
  });
  assert.equal((await s.run()).kind, "handed-back");
  assert.ok(!s.log.includes("before-handback"));
});

await test("a planned handback cut off before its send can still wait, and never after it", async () => {
  const cut = async (at: (run: RunRecord) => boolean) => {
    const s = scenario({
      crashAfter: (run) => run.purpose === "planned-handback" && at(run),
    });
    assert.deepEqual(await s.run(), ADOPTED);
    await assert.rejects(s.handBack());
    return { s, run: s.saved.at(-1) ?? assert.fail() };
  };
  const waiting = await cut((run) => run.handbackTries === 1);
  assert.equal(waiting.run.step, "handing-back");
  assert.equal(handbackAsked(waiting.run), false);
  const requested = await cut((run) => run.ownership.state === "handback_pending");
  assert.equal(requested.run.step, "handback-sending");
  assert.equal(handbackAsked(requested.run), false);
  // Any one sign that it went out is enough.
  for (const sign of [
    { writeSent: true },
    { writeLeft: true },
    { sendSavedAt: T0 },
    { step: "releasing" as const },
  ])
    assert.equal(handbackAsked({ ...requested.run, ...sign }), true);
  const past = [
    (run: RunRecord) => run.writeSent,
    (run: RunRecord) => run.writeLeft,
    (run: RunRecord) => run.step === "releasing",
  ];
  await mapInOrder(past, async (at) => {
    const { s, run } = await cut(at);
    assert.equal(handbackAsked(run), true);
    const asked = s.log.filter((entry) => entry === "before-handback").length;
    assert.equal((await s.handBack()).kind, "released");
    assert.equal(s.log.filter((entry) => entry === "before-handback").length, asked);
  });
});

await test("people who came or went after the marker was out never stop a handback, and are said out loud", async () => {
  const other = { added: 1, takenOff: 0, sha256: "b".repeat(64) };
  const answers = [
    [() => other, { added: 1, takenOff: 0, check: "changed" }],
    // As many as before, and somebody else.
    [
      () => ({ ...NOBODY_SINCE, sha256: "b".repeat(64) }),
      { added: 0, takenOff: 0, check: "changed" },
    ],
    [() => null, { added: 0, takenOff: 0, check: "unread" }],
    [() => "throws" as const, { added: 0, takenOff: 0, check: "unread" }],
  ] as const;
  await mapInOrder(answers, async ([peopleAfter, people]) => {
    const s = scenario({ peopleAfter });
    assert.deepEqual(await s.run(), ADOPTED);
    const outcome = await s.handBack();
    assert.ok(outcome.kind === "released", text(outcome));
    assert.deepEqual(outcome.people, people);
    assert.deepEqual(s.alerts, [
      `handover-people-changed-meanwhile {"customerId":"cus_loop_test","check":"${people.check}","added":${people.added},"takenOff":0}`,
    ]);
  });
});

await test("S5 loop chunk 4: a planned handback flips back, releases at flipAt and reads it back", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  const adopted = s.log.length;
  const outcome = await s.handBack();
  assert.equal(outcome.kind, "released", text(outcome));
  assert.ok(outcome.kind === "released");
  assert.deepEqual(outcome.facts, ALL_RELEASED);
  assert.equal(owners(s.marker()), "rails>cb>rails");
  const flip = s.marker().timeline.at(-1);
  assert.equal(outcome.flipAt, flip?.since);
  assert.equal(outcome.generation, s.marker().generation);
  assert.ok(s.clock() >= outcome.flipAt, "the release waited for the handback's flipAt");
  const after = s.log.slice(adopted);
  assert.deepEqual(after.slice(-2), ["release", "release-readback"]);
  assert.equal(after.filter((entry) => entry === "release").length, 1);
  assert.deepEqual(s.alerts, []);
  // Done: the same batch answers its outcome and releases nothing again.
  assert.deepEqual(await s.handBack(), outcome);
  assert.equal(s.releases(), 1);
});

await test("S5 loop chunk 4: a held release alerts and stops for the desk", async () => {
  const s = scenario({ release: () => ({ status: "held", holds: ["recorded_row_moved"] }) });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.deepEqual(await s.handBack(), {
    kind: "needs-operator",
    reason: "release-held",
    reasons: ["recorded_row_moved"],
  });
  assert.ok(
    s.alerts.includes(
      'handover-release-held {"customerId":"cus_loop_test","holds":"recorded_row_moved"}',
    ),
    s.alerts.join("\n"),
  );
  assert.equal(owners(s.marker()), "rails>cb>rails", "Rails owns the events again");
  assert.equal(kind(await s.handBack("batch-3")), "needs-operator:desk-hold");
});

await test("S5 loop chunk 4: a release that throws stops for the desk", async () => {
  const s = scenario({ release: () => "throws" });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(kind(await s.handBack()), "needs-operator:release-error");
});

await test("S5 loop chunk 4: a release read-back with a false fact is release-mismatch, alerted and a desk stop", async () => {
  const s = scenario({ releaseFacts: { ...ALL_RELEASED, memberFlagsRestored: false } });
  assert.deepEqual(await s.run(), ADOPTED);
  const outcome = await s.handBack();
  assert.equal(outcome.kind, "release-mismatch");
  assert.ok(
    s.alerts.includes(
      'handover-release-readback-mismatch {"customerId":"cus_loop_test","mismatches":"member-flags-cleared"}',
    ),
    s.alerts.join("\n"),
  );
  assert.deepEqual(await s.run("batch-3"), {
    kind: "needs-operator",
    reason: "desk-hold",
    reasons: ["batch-2", "release-mismatch"],
  });
});

await test("S5 loop chunk 4: a crash at releasing resumes into the release, once", async () => {
  const s = scenario({ crashAfter: (run) => run.step === "releasing" });
  assert.deepEqual(await s.run(), ADOPTED);
  await assert.rejects(s.handBack());
  assert.equal(s.releases(), 0);
  const outcome = await s.handBack();
  assert.equal(outcome.kind, "released", text(outcome));
  assert.equal(s.releases(), 1);
});

await test("S5 loop chunk 4: a planned handback needs this runner's adoption, and a batch has one purpose", async () => {
  const none = scenario();
  assert.equal(kind(await none.handBack()), "needs-operator:no-handover-record");
  assert.deepEqual(none.writes, []);

  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  assert.deepEqual(await s.handBack("batch-1"), {
    kind: "needs-operator",
    reason: "batch-purpose-mismatch",
    reasons: ["handover"],
  });
  assert.equal(s.writes.length, 1, "nothing was handed back");

  // A team handed back after a hold is Rails-owned: no planned handback, even cleared.
  const back = scenario({ adopt: heldAfterMarker });
  assert.equal((await back.run()).kind, "handed-back");
  assert.equal(kind(await back.handBack()), "needs-operator:desk-hold");
  const writes = back.writes.length;
  assert.equal(kind(await back.handBack("batch-2", true)), "needs-operator:not-cb-owned");
  assert.equal(back.writes.length, writes);
  assert.equal(back.releases(), 0);
});

// ---------------------------------------------------------------------------
// Loop r3 (runner-chunk2-r3-owner-check.txt)

/** Ports that record saves, live reads and writes in one order. */
function traced(s: ReturnType<typeof scenario>) {
  const trace: string[] = [];
  const ports: RunnerPorts<Adoption> = {
    ...s.ports,
    save: async (run) => {
      trace.push(`save:${run.step}:${run.writeSent ? "sent" : "unsent"}`);
      await s.ports.save(run);
    },
    readLive: async () => {
      trace.push("read");
      return s.ports.readLive();
    },
    writeMarker: async (effect) => {
      trace.push(`write:${effect.generation}`);
      return s.ports.writeMarker(effect);
    },
  };
  return { trace, ports };
}

await test("S5 loop r3 B2: the live read comes after the sending save, right before the write", async () => {
  const s = scenario();
  const { trace, ports } = traced(s);
  assert.deepEqual(
    await runHandover(ports, {
      customerId: CUSTOMER,
      subscriptionId: SUBSCRIPTION,
      batchId: "batch-1",
      role: "canary-0",
      accessReadSide: "cb",
      policy,
    }),
    ADOPTED,
  );
  const write = trace.indexOf("write:1");
  assert.deepEqual(trace.slice(write - 2, write + 1), [
    "save:write-sending:sent",
    "read",
    "write:1",
  ]);

  // The desk moves the marker while the sending record is saved: the read after
  // the save sees it, and the handover write never goes. (The abort's fence carries
  // the same Rails-only timeline: routing is unchanged, B1 overruled.)
  const moved = scenario();
  const crossing: RunnerPorts<Adoption> = {
    ...moved.ports,
    save: async (run) => {
      await moved.ports.save(run);
      if (run.step === "write-sending" && run.writeSent)
        moved.setMetadata(ownerMarkerMetadata([...RAILS_ONLY], 7));
    },
  };
  const outcome = await runHandover(crossing, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-1",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.deepEqual(handoverWrites(moved), [], "the handover write never went");
  assert.deepEqual(outcome, { kind: "aborted-before-write", reasons: ["marker-moved"] });
  assert.ok(
    moved.writes.every(({ effect }) => owners(readOwnerMarker(effect.metadata)) === "rails"),
  );
  assert.equal(owners(moved.marker()), "rails");
});

await test("S5 loop r3 B3: a crash after a saved drop takes its owed live read first on resume", async () => {
  const s = scenario({ oversleep: 10 * 60, crashAfter: (run) => run.pendingLiveRead });
  await assert.rejects(s.run(), /crash/);
  assert.equal(s.memory.at(-1)?.pendingLiveRead, true, "the drop and the owed read are one save");
  const reads = s.readTimes.length;
  const { trace, ports } = traced(s);
  const outcome = await runHandover(ports, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-1",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.equal(outcome.kind, "aborted-before-write");
  assert.equal(trace[0], "read", "the owed read before anything else");
  assert.ok(s.readTimes.length > reads);
  assert.equal(s.memory.at(-1)?.pendingLiveRead, false);
  assert.deepEqual(s.writes, []);
});

/**
 * A handback crashed right after its request was saved, then resumed: `recent`
 * makes the resumed facts show a Stripe event a second ago.
 */
async function resumedHandback(setup: Parameters<typeof scenario>[0] = {}) {
  const s = scenario({
    adopt: heldAfterMarker,
    crashAfter: (run) => run.step === "handback-sending" && !run.writeSent,
    ...setup,
  });
  await assert.rejects(s.run(), /crash/);
  const saved = s.memory.at(-1);
  assert.ok(saved?.ownership.state === "handback_pending");
  let recent = 0;
  const ports: RunnerPorts<Adoption> = {
    ...s.ports,
    gather: async () => {
      const gathered = await s.ports.gather();
      if (!gathered.ok || recent <= 0) return gathered;
      recent -= 1;
      return {
        ...gathered,
        transition: { ...gathered.transition, lastStripeEventAt: s.clock() - 1 },
      };
    },
  };
  return {
    s,
    saved,
    pending: saved.ownership.pending,
    resume: (recentReads: number) => {
      recent = recentReads;
      return runHandover(ports, {
        customerId: CUSTOMER,
        subscriptionId: SUBSCRIPTION,
        batchId: "batch-1",
        role: "canary-0",
        accessReadSide: "cb",
        policy,
      });
    },
  };
}

await test("S5 loop r3 B4: a resumed handback refused near its deadline reads last after deadline + cache", async () => {
  const { s, pending, resume } = await resumedHandback();
  // Down until the settle window runs past the deadline.
  s.advance(pending.deadline - policy.eventSettleSeconds - s.clock() + 1);
  const outcome = await resume(1);
  assert.equal(kind(outcome), "needs-operator:handback-not-landed");
  assert.ok(s.alerts.some((line) => line.startsWith("handover-handback-not-landed")));
  assert.ok(
    (s.readTimes.at(-1) ?? 0) >= pending.deadline + policy.markerCacheTtlSeconds,
    "the last read waited out the deadline and the marker cache",
  );
  assert.deepEqual(handbackWrites(s), []);

  // The cancel fences the pending handback; a pre-crash handback write landing
  // after that fence is the machine's fenced-write conflict: the desk, never silent.
  let landAt = Number.POSITIVE_INFINITY;
  let land: (() => void) | null = null;
  const late = await resumedHandback({
    atTime: {
      get at() {
        return landAt;
      },
      land: () => land?.(),
    },
  });
  late.s.advance(late.pending.deadline - policy.eventSettleSeconds - late.s.clock() + 1);
  landAt = late.pending.deadline + 30;
  land = () =>
    late.s.setMetadata(ownerMarkerMetadata(late.pending.timeline, late.pending.generation));
  const lateOutcome = await late.resume(1);
  assert.deepEqual(lateOutcome, {
    kind: "needs-operator",
    reason: "ownership-conflict",
    reasons: ["fenced_write_landed"],
  });
  assert.ok(late.s.alerts.some((line) => line.startsWith("ownership-fenced_write_landed")));
  assert.deepEqual(handbackWrites(late.s), [], "no handback was sent again");

  // One that lands before the last read, with no fence over it yet, is a handback.
  const early = await resumedHandback();
  early.s.advance(early.pending.deadline - policy.eventSettleSeconds - early.s.clock() + 1);
  early.s.setMetadata(ownerMarkerMetadata(early.pending.timeline, early.pending.generation));
  const earlyOutcome = await early.resume(1);
  assert.equal(earlyOutcome.kind, "handed-back", text(earlyOutcome));
});

await test("S5 loop r3 B5: a timeless read in the store's ownership callback is unreadable", async () => {
  const s = scenario();
  let timeless = false;
  const ports: RunnerPorts<Adoption> = {
    ...s.ports,
    readLive: async () => {
      const live = await s.ports.readLive();
      return timeless ? { ...live, landedAt: null } : live;
    },
    adopt: async (adoption, readOwnership) => {
      timeless = true;
      try {
        return await s.ports.adopt(adoption, readOwnership);
      } finally {
        timeless = false;
      }
    },
  };
  const outcome = await runHandover(ports, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-1",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.equal(kind(outcome), "needs-operator:ownership-unreadable");
  assert.ok(s.alerts.includes('handover-marker-unreadable {"customerId":"cus_loop_test"}'));
  assert.equal(handbackWrites(s).length, 0, "never handed back on an unreadable read");

  // The planned handback's release reads ownership the same way.
  const planned = scenario();
  assert.deepEqual(await planned.run(), ADOPTED);
  let releasing = false;
  const releasePorts: RunnerPorts<Adoption> = {
    ...planned.ports,
    readLive: async () => {
      const live = await planned.ports.readLive();
      return releasing ? { ...live, landedAt: null } : live;
    },
    release: async (readOwnership) => {
      releasing = true;
      try {
        return await planned.ports.release(readOwnership);
      } finally {
        releasing = false;
      }
    },
  };
  const released = await runPlannedHandback(releasePorts, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-2",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.equal(kind(released), "needs-operator:ownership-unreadable");
});

await test("S5 loop r3 B6: a resumed handback's settle waits are counted and saved", async () => {
  const { s, saved, resume } = await resumedHandback();
  const outcome = await resume(1);
  assert.ok(outcome.kind === "handed-back", text(outcome));
  assert.equal(outcome.handbackTries, saved.handbackTries + 1);
  assert.ok(
    s.memory.some(
      (run) => run.step === "handback-sending" && run.handbackTries === saved.handbackTries + 1,
    ),
    "the wait was saved before it",
  );
});

await test("S5 loop r3 B7: a resumed send saved but unanswered waits out the client timeout, then re-drives the same write", async () => {
  const s = scenario({
    adopt: heldAfterMarker,
    crashAfter: (run) => run.step === "handback-sending" && run.writeSent && !run.writeLeft,
  });
  await assert.rejects(s.run(), /crash/);
  const saved = s.memory.at(-1);
  assert.ok(saved?.ownership.state === "handback_pending");
  assert.ok(saved.sendSavedAt !== null);
  const { pending } = saved.ownership;
  const reads = s.readTimes.length;
  const outcome = await s.run();
  assert.equal(outcome.kind, "handed-back");
  assert.ok(
    (s.readTimes[reads] ?? 0) >= saved.sendSavedAt + SEND_SETTLE_SECONDS,
    "the observe-first read waited for the request to settle",
  );
  // Only the key differs from the request that may have been in flight.
  const [again] = handbackWrites(s);
  assert.ok(again);
  assert.equal(again.effect.generation, pending.generation);
  assert.deepEqual(again.effect.timeline, pending.timeline);
  assert.deepEqual(
    again.effect.metadata,
    ownerMarkerMetadata(pending.timeline, pending.generation),
  );
  assert.notEqual(
    again.effect.idempotencyKey,
    ownerMarkerIdempotencyKey(CUSTOMER, pending.generation, pending.keyNonce),
  );
});

await test("S5 loop r3: a fence resumed at exactly notAfter is dropped, never sent", async () => {
  const { store } = memoryStore();
  const s = scenario({
    store,
    members: [2, 4],
    crashAfter: (run) => run.ownership.fence !== null,
  });
  await assert.rejects(s.run(), /crash/);
  const fence = (await store.load())?.ownership.fence;
  assert.ok(fence && fence.notAfter !== null);
  s.advance(fence.notAfter - s.clock());
  assert.equal(s.clock(), fence.notAfter);
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["seats_over_capacity"],
  });
  assert.deepEqual(s.writes, [], "nothing sent at notAfter");
  assert.equal((await store.load())?.ownership.fence, null);
});

await test("S5 loop chunk 3 r1: a record is one subscription's, and keeps every finished batch", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  const other = await runPlannedHandback(s.ports, {
    customerId: CUSTOMER,
    subscriptionId: "sub_other_team",
    batchId: "batch-2",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.equal(kind(other), "needs-operator:subscription-mismatch");
  assert.equal(s.writes.length, 1, "nothing flipped for another subscription");
  assert.equal((await s.handBack()).kind, "released");
  assert.deepEqual(s.memory.at(-1)?.history, [
    {
      batchId: "batch-1",
      generation: 1,
      outcome: "adopted",
      role: "canary-0",
      purpose: "handover",
      // When adoption committed, on the clock it committed by (r3 B2): flipAt, slept past.
      adoptedAt: T0 + 900,
    },
    {
      batchId: "batch-2",
      generation: 2,
      outcome: "released",
      role: "canary-0",
      purpose: "planned-handback",
    },
  ]);
});

await test("S5 loop r4: the in-flight wait covers a read that took its full timeout, then the write's", async () => {
  // The send was saved; the post-save read took its whole timeout, then the
  // write left and is still in flight past +10 s. It lands at +19 s.
  let landAt = Number.POSITIVE_INFINITY;
  let land: (() => void) | null = null;
  const s = scenario({
    adopt: heldAfterMarker,
    crashAfter: (run) => run.step === "handback-sending" && run.writeSent && !run.writeLeft,
    atTime: {
      get at() {
        return landAt;
      },
      land: () => land?.(),
    },
  });
  await assert.rejects(s.run(), /crash/);
  const saved = s.memory.at(-1);
  assert.ok(saved?.ownership.state === "handback_pending" && saved.sendSavedAt !== null);
  const { pending } = saved.ownership;
  landAt = saved.sendSavedAt + 2 * STRIPE_REQUEST_TIMEOUT_SECONDS - 1;
  land = () => s.setMetadata(ownerMarkerMetadata(pending.timeline, pending.generation));
  const outcome = await s.run();
  assert.equal(outcome.kind, "handed-back", text(outcome));
  assert.deepEqual(handbackWrites(s), [], "the write in flight landed; none was sent again");
});

await test("S5 loop r4: a record saved before sendSavedAt and pendingLiveRead parses with their defaults", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  const saved = s.memory.at(-1);
  assert.ok(saved);
  const old = Object.fromEntries(
    Object.entries(saved).filter(([key]) => key !== "sendSavedAt" && key !== "pendingLiveRead"),
  );
  const parsed = parseRunRecord(JSON.stringify(old));
  assert.equal(parsed.sendSavedAt, null);
  assert.equal(parsed.pendingLiveRead, false);
  assert.deepEqual(parsed, { ...saved, sendSavedAt: null, pendingLiveRead: false });
});

await test("S5 loop chunk 3 r2: a batch resumes only as the role and read side it started with", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  const saved = s.memory.at(-1);
  assert.ok(saved);
  assert.equal(saved.role, "canary-0");
  assert.equal(saved.accessReadSide, "cb");
  const again = (role: "canary-0" | "canary-1", accessReadSide: "cb" | "rails") =>
    runHandover(s.ports, {
      customerId: CUSTOMER,
      subscriptionId: SUBSCRIPTION,
      batchId: "batch-1",
      role,
      accessReadSide,
      policy,
    });
  const saves = s.memory.length;
  const outcome = await again("canary-1", "cb");
  assert.equal(kind(outcome), "needs-operator:batch-role-mismatch");
  assert.ok(movedNothing(outcome));
  assert.equal(kind(await again("canary-0", "rails")), "needs-operator:read-side-mismatch");
  assert.equal(s.memory.length, saves, "nothing saved");
  assert.equal(s.writes.length, 1, "nothing sent");
  assert.deepEqual(await again("canary-0", "cb"), ADOPTED);
  assert.ok(!movedNothing(ADOPTED));
});

await test("S5 loop chunk 3 r2: a runner clock ahead of Stripe adopts and releases only once Stripe passes the flip", async () => {
  // Stripe runs 40 s behind us: at our flipAt, Stripe hasn't reached it.
  const s = scenario({ stripeSkew: -40 });
  const at: { adopt: number[]; release: number[] } = { adopt: [], release: [] };
  const ports: RunnerPorts<Adoption> = {
    ...s.ports,
    adopt: async (adoption, readOwnership) => {
      at.adopt.push(s.clock());
      return s.ports.adopt(adoption, readOwnership);
    },
    release: async (readOwnership) => {
      at.release.push(s.clock());
      return s.ports.release(readOwnership);
    },
  };
  const input = {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  } as const;
  assert.deepEqual(await runHandover(ports, { ...input, batchId: "batch-1" }), ADOPTED);
  const flipped = s.marker().timeline.at(-1);
  assert.ok(flipped?.owner === "cb");
  assert.ok((at.adopt[0] ?? 0) - 40 >= flipped.since, "Stripe's time had passed the flip");
  const back = await runPlannedHandback(ports, { ...input, batchId: "batch-2" });
  assert.equal(back.kind, "released", JSON.stringify(back));
  const returned = s.marker().timeline.at(-1);
  assert.ok(returned?.owner === "rails");
  assert.ok((at.release[0] ?? 0) - 40 >= returned.since, "Stripe's time had passed the flip");
});

await test("S5 loop chunk 3 r2: Stripe's time stuck before the flip stops for the desk, never adopts or releases", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  let stuck: number | null = null;
  const ports: RunnerPorts<Adoption> = {
    ...s.ports,
    readLive: async () => {
      const live = await s.ports.readLive();
      return stuck === null ? live : { ...live, landedAt: stuck };
    },
    release: async (readOwnership) => {
      stuck = null;
      return s.ports.release(readOwnership);
    },
  };
  // From the handback's send on, Stripe's clock reads the time before its flip.
  stuck = s.clock();
  const outcome = await runPlannedHandback(ports, {
    customerId: CUSTOMER,
    subscriptionId: SUBSCRIPTION,
    batchId: "batch-2",
    role: "canary-0",
    accessReadSide: "cb",
    policy,
  });
  assert.equal(kind(outcome), "needs-operator:stripe-time-before-flip");
  assert.equal(s.releases(), 0, "nothing released");
});

// ---------------------------------------------------------------------------
// Chunk 3 r4

await test("S5 loop r4 B1: a retry after the commit records the commit's adoptedAt, never its own time", async () => {
  const s = scenario({
    crashBefore: (run) => run.step === "done" && run.outcome?.kind === "adopted",
  });
  await assert.rejects(s.run(), /crash/);
  const committedAt = T0 + 900;
  // The runner comes back a day later; the store answers already-adopted with its stamp.
  s.advance(DAY);
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(s.adopts(), 2);
  assert.equal(s.memory.at(-1)?.history.at(-1)?.adoptedAt, committedAt);
  assert.ok(s.clock() > committedAt + DAY - 1, "not the retry's time");
});

await test("S5 loop r4 B2: the restoration set is saved on the record before the release, and read back against", async () => {
  const s = scenario();
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal((await s.handBack()).kind, "released");
  const logged = s.log.filter((line) => line === "restore" || line === "release");
  assert.deepEqual(logged, ["restore", "release"], "read before the release");
  // Saved before the release went out.
  const beforeRelease = s.memory.find(
    (run) => run.step === "releasing" && run.restore !== undefined,
  );
  assert.deepEqual(beforeRelease?.restore, RESTORE);
  assert.deepEqual(s.restoreSeen, [RESTORE]);
});

await test("S5 loop r4 B2: a resume after the release reads back against the saved set; an unreadable set releases nothing", async () => {
  const s = scenario({
    crashBefore: (run) => run.step === "done" && run.outcome?.kind === "released",
  });
  assert.deepEqual(await s.run(), ADOPTED);
  await assert.rejects(s.handBack(), /crash/);
  // The row is released now: a fresh read finds no set, so only the saved one can prove it.
  const outcome = await s.handBack();
  assert.equal(outcome.kind, "released", JSON.stringify(outcome));
  assert.deepEqual(s.restoreSeen, [RESTORE, RESTORE]);

  const blind = scenario({ restoreFails: true });
  assert.deepEqual(await blind.run(), ADOPTED);
  assert.equal(kind(await blind.handBack()), "needs-operator:restoration-set-unreadable");
  assert.equal(blind.releases(), 0, "nothing released");
});

await test("S5 loop final r1 D2: no baseline, no release", async () => {
  // The row isn't adopted and isn't released: stop before release().
  const s = scenario({
    restoreNull: true,
    releaseFacts: { rowReleased: false, importedGrantsReopened: false, memberFlagsRestored: false },
  });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(kind(await s.handBack()), "needs-operator:restoration-set-missing");
  assert.equal(s.releases(), 0, "nothing released");
  assert.equal(s.memory.at(-1)?.restore, undefined);

  // Already released with no saved set: nothing to prove it against.
  const late = scenario({ restoreNull: true });
  assert.deepEqual(await late.run(), ADOPTED);
  assert.equal(kind(await late.handBack()), "needs-operator:release-restore-set-missing");
  assert.equal(late.releases(), 0, "release() never runs without a saved set");
  assert.deepEqual(late.restoreSeen, [null], "only the row-released probe");
});

await test("S5 loop final r1 Opus 5: adoptedAt comes from adopt(), never from a preview's already-adopted", async () => {
  const s = scenario({
    adopt: () => ({
      status: "already-adopted",
      subscriptionId: "handover_sub_x",
      adoptedAt: T0 + 7,
    }),
  });
  assert.deepEqual(await s.run(), ADOPTED);
  assert.equal(s.memory.at(-1)?.history.at(-1)?.adoptedAt, T0 + 7);
});

await test("S5 loop PR 189 M4: a write is dropped once Stripe's clock is past notAfter, even with ours behind", async () => {
  const { store } = memoryStore();
  const s = scenario({
    store,
    members: [2, 4],
    crashAfter: (run) => run.ownership.fence !== null,
  });
  await assert.rejects(s.run(), /crash/);
  const fence = (await store.load())?.ownership.fence;
  assert.ok(fence && fence.notAfter !== null);
  // Our clock a minute short of notAfter; Stripe's a minute past it.
  s.advance(fence.notAfter - 60 - s.clock());
  s.setSkew(120);
  assert.deepEqual(await s.run(), {
    kind: "aborted-before-write",
    reasons: ["seats_over_capacity"],
  });
  assert.deepEqual(s.writes, [], "nothing sent past notAfter in Stripe time");
  assert.equal((await store.load())?.ownership.fence, null);
});
