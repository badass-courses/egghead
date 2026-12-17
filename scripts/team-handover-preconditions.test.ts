import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { hostSha256, databaseUserSha256 } from "../apps/web/src/access/rails-access-delta-plan";
import {
  analyze,
  assembleCliReceipt,
  buildReceipt,
  cliApplyRecord,
  defaultGateInputs,
} from "./access-delta-run";
import {
  ACCESS_DELTA_RECEIPT_MAX_AGE_MS,
  EMPTY_SNAPSHOT,
  syntheticExport,
  ALERT_DRAIN_PROOF_FORMAT,
  checkAccessDeltaReceipt,
  checkAlertDrainProof,
  checkRunnerPreconditions,
  runnerPreconditions,
  r5SelfTest,
  R5_MERGED_AT,
  thisBuildsPlanner,
  type ImportPlanner,
} from "./team-handover-preconditions";

const NOW = R5_MERGED_AT + 2 * 24 * 60 * 60 * 1000;
const TARGET = { hostSha256: hostSha256("primary.example.invalid"), database: "egghead" };
const productionTarget = {
  runtime: "production",
  ...TARGET,
  databaseUserSha256: databaseUserSha256("importer"),
};
/** The bare built receipt, before the CLI adds its run fields. */
const built = (mode: "dry-run" | "apply" | "resume", nowMs = NOW) =>
  buildReceipt(syntheticExport(), analyze(syntheticExport(), EMPTY_SNAPSHOT, nowMs), {
    mode,
    generatedAt: new Date(nowMs - 60_000).toISOString(),
    target: productionTarget,
    gateInputs: defaultGateInputs(),
    previousBackingCounts: null,
  });
/** A complete apply record, as the CLI writes one after a finished apply (r1 Sol B1). */
const completeApply = cliApplyRecord({
  cursor: { planSha256: "a".repeat(64), appliedOps: 4, totalOps: 4, complete: true },
  rollbackRows: 4,
  cursorFile: "/private/out/cursor.json",
  planFile: "/private/out/plan.json",
  batchSize: 50,
  timing: { batches: 1, elapsedMs: 120 },
  verify: { remainingOps: 0, verifiedUsers: 4 },
});
/**
 * A receipt as the access-delta CLI serializes it (PR 189 M2): its own
 * `assembleCliReceipt`, with the run fields and the dry run's plan file or the
 * apply's record.
 */
const cliReceipt = (mode: "dry-run" | "apply" | "resume", nowMs = NOW) =>
  JSON.stringify(
    assembleCliReceipt(
      built(mode, nowMs),
      { analysisClock: new Date(nowMs - 120_000).toISOString(), snapshotTransaction: true },
      mode === "dry-run" ? { planFile: "/private/out/plan.json" } : { apply: completeApply },
    ),
  );
const written: Record<string, unknown> = JSON.parse(cliReceipt("dry-run"));
const receipt = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ ...written, ...overrides });
const check = (text: string, now = NOW, target = TARGET) =>
  checkAccessDeltaReceipt(text, now, target);
const drainProof = JSON.stringify({
  format: ALERT_DRAIN_PROOF_FORMAT,
  requestId: "req_synthetic",
  desk: "egghead/rails-off-boss",
  seenAt: new Date(NOW - 3_600_000).toISOString(),
});

/** A pre-R5 build: the planner never sees the handed-over list. */
const preR5Planner: ImportPlanner = (railsExport, snapshot) =>
  thisBuildsPlanner(railsExport, { ...snapshot, handedOver: [] });

// A planner that never writes the team can't show the skip works.
const inert: ImportPlanner = (railsExport, snapshot) => ({
  ...thisBuildsPlanner(railsExport, snapshot),
  ops: [],
});
// One that imports the team, then never writes it again, even unprotected.
const importsOnce: ImportPlanner = (railsExport, snapshot) => {
  const planned = thisBuildsPlanner(railsExport, snapshot);
  return snapshot.entitlements.length === 0 ? planned : { ...planned, ops: [] };
};
// A planner that counts the team as withheld but still writes into it.
const leaky: ImportPlanner = (railsExport, snapshot) => ({
  ...thisBuildsPlanner(railsExport, snapshot),
  ops: thisBuildsPlanner(railsExport, { ...snapshot, handedOver: [] }).ops,
});

await test("S5 runner: this build's import planner withholds an adopted team", () => {
  const result = r5SelfTest();
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.withheld.teams, 1);
  assert.ok(result.withheld.entitlementOps + result.withheld.membershipOps > 0);
});

await test("S5 runner: the self-test refuses a pre-R5 planner, and one whose data proves nothing", () => {
  assert.deepEqual(r5SelfTest(preR5Planner), { ok: false, refusal: "r5-self-test-failed" });
  assert.deepEqual(r5SelfTest(inert), { ok: false, refusal: "r5-self-test-inconclusive" });
  assert.deepEqual(r5SelfTest(importsOnce), { ok: false, refusal: "r5-self-test-inconclusive" });
  assert.deepEqual(r5SelfTest(leaky), { ok: false, refusal: "r5-self-test-failed" });
});

await test("S5 runner: only a recent production receipt from after R5 merged passes", () => {
  assert.deepEqual(check(receipt()), {
    ok: true,
    generatedAt: new Date(NOW - 60_000).toISOString(),
    mode: "dry-run",
  });
  const refusal = (text: string) => {
    const result = check(text);
    return result.ok ? "passed" : result.refusal;
  };
  assert.equal(refusal("not json"), "access-delta-receipt-unreadable");
  assert.equal(refusal(receipt({ mode: undefined })), "access-delta-receipt-unreadable");
  assert.equal(refusal(receipt({ format: "something-else/v1" })), "access-delta-receipt-format");
  assert.equal(
    refusal(receipt({ target: { ...productionTarget, runtime: "beta" } })),
    "access-delta-receipt-not-production",
  );
  assert.equal(refusal(receipt({ handedOver: undefined })), "access-delta-receipt-pre-r5");
  assert.equal(refusal(receipt({ handedOver: { teams: 0 } })), "access-delta-receipt-unreadable");
  assert.equal(
    refusal(receipt({ generatedAt: new Date(R5_MERGED_AT - 1000).toISOString() })),
    "access-delta-receipt-before-r5-merge",
  );
  // Generated a minute before NOW: exactly 7 days old still passes, a millisecond more is stale.
  const sevenDays = NOW - 60_000 + ACCESS_DELTA_RECEIPT_MAX_AGE_MS;
  assert.equal(check(receipt(), sevenDays).ok, true);
  assert.deepEqual(check(receipt(), sevenDays + 1), {
    ok: false,
    refusal: "access-delta-receipt-stale",
  });
  assert.equal(
    refusal(receipt({ generatedAt: new Date(NOW + 60 * 60_000).toISOString() })),
    "access-delta-receipt-stale",
  );
});

await test("S5 runner: the alert drain is proven only by a well-formed receipt", () => {
  assert.equal(checkAlertDrainProof(drainProof, NOW), true);
  assert.equal(checkAlertDrainProof("{}", NOW), false);
  assert.equal(checkAlertDrainProof("not json", NOW), false);
  assert.equal(
    checkAlertDrainProof(JSON.stringify({ ...JSON.parse(drainProof), desk: "" }), NOW),
    false,
  );
});

await test("S5 runner: every refusal is reported at once, value-free, and the check itself raises no alert", async () => {
  const files: Record<string, string> = { "/receipt.json": receipt(), "/drain.json": drainProof };
  const read = async (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error("ENOENT");
    return text;
  };
  const passed = await checkRunnerPreconditions({
    accessDeltaReceipt: "/receipt.json",
    alertDrainProven: "/drain.json",
    nowMs: NOW,
    target: TARGET,
    read,
  });
  assert.equal(passed.ok, true);
  const alerts = mock.method(console, "error", () => {});
  try {
    const refused = await checkRunnerPreconditions({
      accessDeltaReceipt: undefined,
      alertDrainProven: "/missing.json",
      nowMs: NOW,
      target: TARGET,
      read,
      plan: preR5Planner,
    });
    assert.deepEqual(refused, {
      ok: false,
      refusals: ["r5-self-test-failed", "access-delta-receipt-missing", "alert-drain-unproven"],
    });
    // The runner raises the one alert for these (item 6); the check itself is quiet.
    assert.equal(alerts.mock.callCount(), 0);
  } finally {
    alerts.mock.restore();
  }
});

await test("S5 runner: a receipt must be the writer's exact shape, with non-negative counts and this target (Sol B1)", () => {
  const refusal = (text: string, target = TARGET) => {
    const result = check(text, NOW, target);
    return result.ok ? "passed" : result.refusal;
  };
  const handedOver = written["handedOver"];
  assert.ok(typeof handedOver === "object" && handedOver !== null);
  assert.equal(refusal(receipt()), "passed", "this build's own receipt passes");
  assert.equal(
    refusal(receipt({ handedOver: { ...handedOver, teams: -1 } })),
    "access-delta-receipt-unreadable",
  );
  assert.equal(
    refusal(receipt({ handedOver: { ...handedOver, withheldEverything: 0 } })),
    "access-delta-receipt-unreadable",
  );
  assert.equal(refusal(receipt({ surprise: true })), "access-delta-receipt-format");
  assert.equal(refusal(receipt({ law: undefined })), "access-delta-receipt-format");
  assert.equal(refusal(JSON.stringify([written])), "access-delta-receipt-unreadable");
  assert.equal(
    refusal(receipt({ target: { ...productionTarget, url: "mysql://x" } })),
    "access-delta-receipt-unreadable",
  );
  assert.equal(
    refusal(receipt(), { ...TARGET, hostSha256: hostSha256("replica.example.invalid") }),
    "access-delta-receipt-target-mismatch",
  );
  assert.equal(
    refusal(receipt(), { ...TARGET, database: "egghead_staging" }),
    "access-delta-receipt-target-mismatch",
  );
});

await test("S5 runner: receipt times need a zone, and a broken clock refuses (Sol B2, B3)", () => {
  const refusal = (text: string, now = NOW) => {
    const result = check(text, now);
    return result.ok ? "passed" : result.refusal;
  };
  const at = new Date(NOW - 60_000);
  const zoneless = at.toISOString().slice(0, 19);
  assert.equal(refusal(receipt({ generatedAt: zoneless })), "access-delta-receipt-unreadable");
  assert.equal(
    refusal(receipt({ generatedAt: zoneless.replace("T", " ") })),
    "access-delta-receipt-unreadable",
  );
  assert.equal(
    refusal(receipt({ generatedAt: at.toUTCString() })),
    "access-delta-receipt-unreadable",
  );
  const plusTwo = new Date(NOW - 60_000 + 2 * 3_600_000).toISOString().slice(0, 19);
  assert.equal(refusal(receipt({ generatedAt: `${plusTwo}+02:00` })), "passed");
  assert.equal(refusal(receipt(), Number.NaN), "runner-clock-invalid");
  assert.equal(refusal(receipt(), Number.POSITIVE_INFINITY), "runner-clock-invalid");
  // Future skew stays at five minutes.
  const ahead = (ms: number) => receipt({ generatedAt: new Date(NOW + ms).toISOString() });
  assert.equal(refusal(ahead(4 * 60_000)), "passed");
  assert.equal(refusal(ahead(6 * 60_000)), "access-delta-receipt-stale");
});

await test("S5 runner: a drain proof needs real names, a zoned time and no future (Sol B4)", () => {
  const proof = (overrides: Record<string, unknown>) =>
    JSON.stringify({ ...JSON.parse(drainProof), ...overrides });
  assert.equal(checkAlertDrainProof(proof({ requestId: "   " }), NOW), false);
  assert.equal(checkAlertDrainProof(proof({ desk: "\t " }), NOW), false);
  const seen = new Date(NOW - 60_000).toISOString();
  assert.equal(checkAlertDrainProof(proof({ seenAt: seen.slice(0, 19) }), NOW), false);
  assert.equal(
    checkAlertDrainProof(proof({ seenAt: new Date(NOW + 60 * 60_000).toISOString() }), NOW),
    false,
  );
  assert.equal(
    checkAlertDrainProof(proof({ seenAt: new Date(NOW + 4 * 60_000).toISOString() }), NOW),
    true,
  );
  assert.equal(checkAlertDrainProof(drainProof, Number.NaN), false);
});

await test("S5 runner: a throwing planner refuses and the other checks still run (Sol B5)", async () => {
  const files: Record<string, string> = { "/receipt.json": receipt({ surprise: 1 }) };
  const read = async (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error("ENOENT");
    return text;
  };
  const alerts = mock.method(console, "error", () => {});
  try {
    const refused = await checkRunnerPreconditions({
      accessDeltaReceipt: "/receipt.json",
      alertDrainProven: undefined,
      nowMs: Number.NaN,
      target: TARGET,
      read,
      plan: () => {
        throw new Error("planner exploded with a secret");
      },
    });
    assert.deepEqual(refused, {
      ok: false,
      refusals: ["runner-clock-invalid", "r5-self-test-error", "alert-drain-unproven"],
    });
    // The runner raises the one alert for these (item 6); the check itself is quiet.
    assert.equal(alerts.mock.callCount(), 0);
  } finally {
    alerts.mock.restore();
  }
});

await test("S5 runner: with a finite clock, a throwing planner still leaves the receipt and drain checks to refuse on their own (Piston r2)", async () => {
  const files: Record<string, string> = {
    "/receipt.json": receipt({ target: { ...productionTarget, database: "egghead_staging" } }),
    "/drain.json": JSON.stringify({ ...JSON.parse(drainProof), desk: "   " }),
  };
  const read = async (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error("ENOENT");
    return text;
  };
  const alerts = mock.method(console, "error", () => {});
  try {
    const refused = await checkRunnerPreconditions({
      accessDeltaReceipt: "/receipt.json",
      alertDrainProven: "/drain.json",
      nowMs: NOW,
      target: TARGET,
      read,
      plan: () => {
        throw new Error("planner exploded");
      },
    });
    assert.deepEqual(refused, {
      ok: false,
      refusals: [
        "r5-self-test-error",
        "access-delta-receipt-target-mismatch",
        "alert-drain-unproven",
      ],
    });
    // The runner raises the one alert for these (item 6); the check itself is quiet.
    assert.equal(alerts.mock.callCount(), 0);
  } finally {
    alerts.mock.restore();
  }
});

await test("S5 runner: the CLI's preconditions use Date.now in milliseconds (chunk 3 r1 item 13)", async () => {
  // Real time, as the CLI runs: a receipt written a minute ago and a drain seen now.
  const nowMs = Date.now();
  const fresh = cliReceipt("dry-run", nowMs);
  const files: Record<string, string> = {
    "/receipt.json": fresh,
    "/drain.json": JSON.stringify({
      ...JSON.parse(drainProof),
      seenAt: new Date(nowMs).toISOString(),
    }),
  };
  const read = async (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error("ENOENT");
    return text;
  };
  const cli = runnerPreconditions({ target: TARGET, read });
  const passed = await cli({
    accessDeltaReceipt: "/receipt.json",
    alertDrainProven: "/drain.json",
  });
  assert.deepEqual(passed.ok ? [] : passed.refusals, []);
  // A clock in seconds reads the same files as decades stale.
  const seconds = runnerPreconditions({
    target: TARGET,
    read,
    clockMs: () => Math.floor(Date.now() / 1000),
  });
  const refused = await seconds({
    accessDeltaReceipt: "/receipt.json",
    alertDrainProven: "/drain.json",
  });
  assert.equal(refused.ok, false);
});

await test("S5 runner: a receipt the access-delta CLI wrote passes, dry run or apply; the bare built shape refuses (PR 189 M2)", () => {
  for (const mode of ["dry-run", "apply", "resume"] as const)
    assert.deepEqual(
      check(cliReceipt(mode)),
      {
        ok: true,
        generatedAt: new Date(NOW - 60_000).toISOString(),
        mode,
      },
      mode,
    );
  // What the check used to expect: every real receipt refused.
  assert.deepEqual(check(JSON.stringify(built("dry-run"))), {
    ok: false,
    refusal: "access-delta-receipt-format",
  });
  // Each mode's outcome key is its own: a dry run's plan file on an apply refuses.
  const crossed = { ...JSON.parse(cliReceipt("dry-run")), mode: "apply" };
  assert.deepEqual(check(JSON.stringify(crossed)), {
    ok: false,
    refusal: "access-delta-receipt-format",
  });
});

await test("S5 runner: an apply receipt's apply record has exactly the CLI's keys and kinds (PR 189 r1 Sol B1)", () => {
  const applied: Record<string, unknown> = JSON.parse(cliReceipt("apply"));
  const withApply = (apply: unknown) => check(JSON.stringify({ ...applied, apply }));
  assert.equal(withApply(completeApply).ok, true);
  const { verify: _verify, ...noVerify } = completeApply;
  for (const [name, apply] of [
    ["no verify", noVerify],
    ["an extra key", { ...completeApply, note: "x" }],
    ["an empty record", {}],
    ["a cursor that's not an object", { ...completeApply, cursor: "done" }],
    ["a batch size that's an object", { ...completeApply, batchSize: {} }],
    // Each field's own kind, not just "not an object" (r2 S1).
    ["a batch size that's a string", { ...completeApply, batchSize: "50" }],
    ["a cursor file that's a boolean", { ...completeApply, cursorFile: true }],
    ["a verify that's a list", { ...completeApply, verify: [] }],
    ["no record", null],
  ] as const)
    assert.deepEqual(withApply(apply), { ok: false, refusal: "access-delta-receipt-format" }, name);
});
