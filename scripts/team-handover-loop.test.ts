// The S5 runner loop over the ownership machine, with a fake Stripe and a virtual
// clock (s5-runner-scoping.svx §2; s5-runner-step5-amendment.txt).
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
import { readOwnerMarker } from "../apps/web/src/subscriptions/ownership/marker";
import {
  fileRunStore,
  parseRunRecord,
  runHandover,
  SEND_MARGIN_SECONDS,
  type AdoptOutcome,
  type PreviewResult,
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

/** The value for call `index`; the last one repeats. */
const pick = <T>(values: readonly T[], index: number, fallback: T) =>
  values[Math.min(index, values.length - 1)] ?? fallback;

type WriteMode = "ok" | "applied-then-timeout" | "server-error" | "throws";
type Adoption = { readonly members: number };

/** One Stripe customer: metadata, an event clock, scripted write and read faults. */
function scenario(
  setup: {
    /** Write outcomes in order; the last one repeats. */
    writes?: readonly WriteMode[];
    /** Members Rails reports at each gather, by call; the last repeats. */
    members?: readonly number[];
    /** Open invoices at each gather, by call; the last repeats. */
    openInvoices?: readonly number[];
    /** Make every live read after the first N fail. */
    readsBeforeUnreadable?: number;
    adopt?: (members: number) => AdoptOutcome;
    /** How far past the requested time a sleep wakes. */
    oversleep?: number;
    /** Throw from save when the record reaches this state the first time (a crash). */
    crashWhen?: (run: RunRecord) => boolean;
    store?: Pick<RunnerPorts<Adoption>, "load" | "save">;
  } = {},
) {
  let clock = T0;
  let metadata: Record<string, string> = {};
  const events = [T0 - DAY];
  const log: string[] = [];
  const writes: WriteEffect[] = [];
  const alerts: string[] = [];
  const saved: RunRecord[] = [];
  let gathers = 0;
  let reads = 0;
  let crashed = false;

  const transitionFacts = (openInvoices: number, members: number): TransitionFacts => ({
    billingInFlight: {
      openInvoices,
      pendingInvoiceItems: 0,
      activeSubscriptionSchedules: 0,
      openDisputes: 0,
      refundsInFlight: 0,
      complete: true,
    },
    liveMarker: readOwnerMarker(metadata),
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
  const memory: RunRecord[] = [];
  const store = setup.store ?? {
    load: async () => memory.at(-1) ?? null,
    save: async (run: RunRecord) => {
      memory.push(run);
    },
  };
  const ports: RunnerPorts<Adoption> = {
    now: () => clock,
    sleepUntil: async (at) => {
      if (at > clock) {
        clock = at + (setup.oversleep ?? 0);
        log.push("sleep");
      }
    },
    gather: async () => {
      const call = gathers++;
      log.push("gather");
      const members = pick(setup.members ?? [2], call, 2);
      return {
        ok: true,
        transition: transitionFacts(pick(setup.openInvoices ?? [0], call, 0), members),
        adoption: { members },
      };
    },
    readLive: async () => {
      reads += 1;
      if (setup.readsBeforeUnreadable !== undefined && reads > setup.readsBeforeUnreadable)
        throw new Error("stripe down");
      return { marker: readOwnerMarker(metadata), landedAt: clock };
    },
    writeMarker: async (effect): Promise<WriteResponse> => {
      const mode = pick(setup.writes ?? ["ok"], writes.length, "ok");
      writes.push(effect);
      log.push(`write:${effect.generation}`);
      if (mode === "server-error")
        return { status: "failed", failure: "server_error", error: "500" };
      if (mode === "throws") throw new Error("socket hang up");
      metadata = { ...metadata, ...effect.metadata };
      events.push(clock);
      if (mode === "applied-then-timeout")
        return { status: "failed", failure: "timeout", error: "timeout" };
      return { status: "ok", marker: readOwnerMarker(metadata), landedAt: clock };
    },
    preview: async ({ members }): Promise<PreviewResult> => {
      log.push("preview");
      return members > 3
        ? { status: "held", holds: ["seats_over_capacity"] }
        : { status: "would-adopt" };
    },
    adopt: async ({ members }, readOwnership) => {
      log.push("adopt");
      const ownership = await readOwnership();
      if (ownership.owner !== "cb") return { status: "not-owner" };
      return setup.adopt?.(members) ?? { status: "adopted", subscriptionId: "handover_sub_x" };
    },
    readBack: async () => {
      log.push("readback");
      return [];
    },
    load: () => store.load(),
    save: async (run) => {
      if (!crashed && setup.crashWhen?.(run)) {
        crashed = true;
        throw new Error("crash");
      }
      saved.push(run);
      await store.save(run);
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
    marker: () => readOwnerMarker(metadata),
    clock: () => clock,
    run: () => runHandover(ports, { customerId: CUSTOMER, batchId: "batch-1", policy }),
  };
}

const owners = (marker: ReturnType<typeof readOwnerMarker>) =>
  marker.timeline.map((entry) => entry.owner).join(">");

await test("S5 loop: preview, request, hold the write for L1, write, adopt at flipAt, read back", async () => {
  const s = scenario();
  const outcome = await s.run();
  assert.deepEqual(outcome, { kind: "adopted", subscriptionId: "handover_sub_x" });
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
  const [write] = s.writes;
  assert.ok(write);
  // The write went at L1, deadline − margin, and before its deadline.
  const flipAt = T0 + policy.flipLeadSeconds;
  const deadline = flipAt - policy.markerCacheTtlSeconds - policy.landingMarginSeconds;
  assert.equal(write.notAfter, deadline);
  assert.equal(s.saved.find((run) => run.step === "write-sending")?.flipAt, flipAt);
  assert.equal(owners(s.marker()), "rails>cb");
  assert.equal(s.marker().timeline.at(-1)?.since, flipAt);
  assert.ok(s.clock() >= flipAt, "adoption waited for flipAt");
  assert.deepEqual(s.alerts, []);
  // The record was saved before the write went out.
  const sending = s.saved.findIndex((run) => run.step === "write-sending");
  assert.ok(sending >= 0);
  assert.equal(s.saved[sending]?.ownership.state, "handover_pending");
  assert.equal(SEND_MARGIN_SECONDS, 120);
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

await test("S5 loop: L1 failing aborts while pending: the flip never reaches Stripe and adoption never runs", async () => {
  // A member joins (preview holds) or an invoice opens (a guard) between request and L1.
  const cases = [
    { setup: { members: [2, 4] }, reason: "seats_over_capacity" },
    { setup: { openInvoices: [0, 1] }, reason: "open_invoices" },
  ];
  const runs = await Promise.all(
    cases.map(async ({ setup, reason }) => {
      const s = scenario(setup);
      return { s, reason, outcome: await s.run() };
    }),
  );
  for (const { s, reason, outcome } of runs) {
    assert.equal(outcome.kind, "aborted-before-write");
    assert.ok(outcome.kind === "aborted-before-write" && outcome.reasons.includes(reason));
    assert.equal(s.log.includes("adopt"), false);
    // Only the machine's harmless generation fence went out: the timeline is still Rails'.
    assert.equal(owners(s.marker()), "rails");
    assert.ok(s.writes.length > 0 && s.writes.every((write) => write.timeline.length === 1));
    assert.ok(s.alerts.some((line) => line.startsWith("ownership-transition_aborted")));
  }
});

await test("S5 loop: a write that lands and then times out is read back as landed, never sent again (amendment 1)", async () => {
  const s = scenario({ writes: ["applied-then-timeout"] });
  assert.deepEqual(await s.run(), { kind: "adopted", subscriptionId: "handover_sub_x" });
  assert.equal(s.writes.length, 1, "no second write");
  assert.equal(owners(s.marker()), "rails>cb");
});

await test("S5 loop: a write that did not land is retried before the deadline with a new key after a 5xx", async () => {
  const s = scenario({ writes: ["server-error", "ok"] });
  assert.deepEqual(await s.run(), { kind: "adopted", subscriptionId: "handover_sub_x" });
  assert.equal(s.writes.length, 2);
  assert.notEqual(s.writes[0]?.idempotencyKey, s.writes[1]?.idempotencyKey);
  assert.equal(s.writes[0]?.generation, s.writes[1]?.generation);
});

await test("S5 loop: a write of unknown outcome whose marker can't be read stops with no adoption (amendment 1)", async () => {
  // Reads: the first sighting, then the read-back after the throw fails.
  const s = scenario({ writes: ["throws"], readsBeforeUnreadable: 1 });
  const outcome = await s.run();
  assert.equal(outcome.kind, "needs-operator");
  assert.ok(outcome.kind === "needs-operator" && outcome.reason === "marker-unreadable");
  assert.equal(s.log.includes("adopt"), false);
  assert.ok(s.alerts.some((line) => line.startsWith("handover-marker-unreadable")));
  assert.ok(s.alerts.some((line) => line.startsWith("handover-runner-stopped")));
});

await test("S5 loop: oversleeping L1 past the deadline sends nothing and settles on Rails", async () => {
  const s = scenario({ oversleep: 10 * 60 });
  const outcome = await s.run();
  assert.equal(outcome.kind, "write-not-landed");
  assert.deepEqual(s.writes, []);
  assert.equal(s.log.includes("adopt"), false);
  assert.equal(owners(s.marker()), "rails");
});

await test("S5 loop: adoption held after the marker landed hands back at once, after the settle wait, and alerts", async () => {
  const s = scenario({ adopt: () => ({ status: "held", holds: ["roster_unmapped"] }) });
  const outcome = await s.run();
  assert.equal(outcome.kind, "handed-back");
  assert.ok(outcome.kind === "handed-back");
  assert.deepEqual(outcome.holds, ["roster_unmapped"]);
  const flipAt = T0 + policy.flipLeadSeconds;
  assert.equal(outcome.window.from, flipAt);
  assert.ok(outcome.window.to > flipAt);
  assert.equal(owners(s.marker()), "rails>cb>rails");
  assert.equal(s.marker().timeline.at(-1)?.since, outcome.window.to);
  assert.ok(
    s.alerts.some((line) =>
      line.startsWith(
        'handover-adoption-held {"customerId":"cus_loop_test","holds":"roster_unmapped"}',
      ),
    ),
  );
  // Our own marker write is a Stripe event, so the handback waited out the settle window.
  const handoverWrite =
    T0 +
    policy.flipLeadSeconds -
    policy.markerCacheTtlSeconds -
    policy.landingMarginSeconds -
    SEND_MARGIN_SECONDS;
  assert.equal(
    outcome.window.to,
    handoverWrite + policy.eventSettleSeconds + policy.flipLeadSeconds,
  );
  assert.equal(s.writes.length, 2);
});

await test("S5 loop: a handback the machine keeps refusing stops for the desk, naming why", async () => {
  // An invoice opens after the flip: the handback guard holds it on CourseBuilder.
  const s = scenario({
    openInvoices: [0, 0, 1],
    adopt: () => ({ status: "held", holds: ["roster_unmapped"] }),
  });
  const outcome = await s.run();
  assert.equal(outcome.kind, "needs-operator");
  assert.ok(outcome.kind === "needs-operator");
  assert.equal(outcome.reason, "handback-refused");
  assert.ok(outcome.reasons.includes("open_invoices"));
  assert.equal(owners(s.marker()), "rails>cb");
});

await test("S5 loop: a crash after the write and before recording resumes from the record without writing again (amendment 2)", async () => {
  const memory: RunRecord[] = [];
  const store = {
    load: async () => memory.at(-1) ?? null,
    save: async (run: RunRecord) => {
      memory.push(run);
    },
  };
  // The save that records the landed write is the crash point.
  const s = scenario({ store, crashWhen: (run) => run.ownership.state === "cb_owned" });
  await assert.rejects(s.run(), /crash/);
  assert.equal(memory.at(-1)?.step, "write-sending");
  assert.equal(s.writes.length, 1);
  const outcome = await s.run();
  assert.deepEqual(outcome, { kind: "adopted", subscriptionId: "handover_sub_x" });
  assert.equal(s.writes.length, 1, "the resumed run read the marker back instead of writing again");
  // A finished run returns its outcome and does nothing more.
  const writes = s.writes.length;
  assert.deepEqual(await s.run(), outcome);
  assert.equal(s.writes.length, writes);
});

await test("S5 loop: a refused handback request leaves the saved step where a resume hands back", async () => {
  // The settle guard refuses the first handback request. A refused event changes
  // nothing, so no saved record may claim a handback write is going out while the
  // machine still says CourseBuilder: a resume from that record would skip the
  // handback and stop as not landed.
  const s = scenario({ adopt: () => ({ status: "held", holds: ["roster_unmapped"] }) });
  assert.equal((await s.run()).kind, "handed-back");
  const refusedAt = s.saved.findIndex((run) => run.step === "handing-back");
  assert.ok(refusedAt >= 0);
  assert.deepEqual(
    s.saved.filter((run) => run.step === "handback-sending" && run.ownership.state === "cb_owned"),
    [],
  );
});

await test("S5 loop: an unrecognized live marker stops before anything (conflict)", async () => {
  const s = scenario();
  await s.ports.writeMarker({
    type: "write_marker",
    customerId: CUSTOMER,
    generation: 1,
    timeline: [],
    metadata: { egghead_owner: "cb" },
    idempotencyKey: "seed",
    notAfter: null,
  });
  s.writes.length = 0;
  s.log.length = 0;
  const outcome = await s.run();
  assert.equal(outcome.kind, "needs-operator");
  assert.deepEqual(s.writes, []);
  assert.ok(s.alerts.some((line) => line.startsWith("ownership-marker_unrecognized")));
});

await test("S5 loop: the run record is saved atomically to --out and a bad record stops the run", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "handover-run-"));
  const store = fileRunStore(dir, CUSTOMER);
  assert.equal(await store.load(), null);
  const s = scenario({ store });
  const outcome = await s.run();
  const saved = await store.load();
  assert.equal(saved?.step, "done");
  assert.deepEqual(saved?.outcome, outcome);
  const file = path.join(dir, `handover-run-${CUSTOMER}.json`);
  assert.deepEqual(parseRunRecord(await readFile(file, "utf8")), saved);
  await writeFile(file, JSON.stringify({ ...saved, step: "somewhere" }));
  await assert.rejects(store.load());
  // Another customer's record under this customer's name is refused.
  await writeFile(path.join(dir, "handover-run-cus_other.json"), JSON.stringify(saved));
  await assert.rejects(fileRunStore(dir, "cus_other").load(), /another customer/);
});
