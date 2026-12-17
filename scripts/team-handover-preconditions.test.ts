import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { RECEIPT_FORMAT } from "./access-delta-run";
import {
  ACCESS_DELTA_RECEIPT_MAX_AGE_MS,
  ALERT_DRAIN_PROOF_FORMAT,
  checkAccessDeltaReceipt,
  checkAlertDrainProof,
  checkRunnerPreconditions,
  r5SelfTest,
  R5_MERGED_AT,
  thisBuildsPlanner,
  type ImportPlanner,
} from "./team-handover-preconditions";

const NOW = R5_MERGED_AT + 2 * 24 * 60 * 60 * 1000;
const withheld = { teams: 0, entitlementOps: 0, membershipOps: 0, organizationOps: 0 };
const receipt = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: RECEIPT_FORMAT,
    mode: "dry-run",
    generatedAt: new Date(NOW - 60_000).toISOString(),
    target: { runtime: "production", hostSha256: "h", databaseUserSha256: "u", database: "d" },
    handedOver: withheld,
    ...overrides,
  });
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
  assert.deepEqual(checkAccessDeltaReceipt(receipt(), NOW), {
    ok: true,
    generatedAt: new Date(NOW - 60_000).toISOString(),
    mode: "dry-run",
  });
  const refusal = (text: string) => {
    const result = checkAccessDeltaReceipt(text, NOW);
    return result.ok ? "passed" : result.refusal;
  };
  assert.equal(refusal("not json"), "access-delta-receipt-unreadable");
  assert.equal(refusal(receipt({ mode: undefined })), "access-delta-receipt-unreadable");
  assert.equal(refusal(receipt({ format: "something-else/v1" })), "access-delta-receipt-format");
  assert.equal(
    refusal(receipt({ target: { runtime: "beta" } })),
    "access-delta-receipt-not-production",
  );
  assert.equal(refusal(receipt({ handedOver: undefined })), "access-delta-receipt-pre-r5");
  assert.equal(refusal(receipt({ handedOver: { teams: 0 } })), "access-delta-receipt-pre-r5");
  assert.equal(
    refusal(receipt({ generatedAt: new Date(R5_MERGED_AT - 1000).toISOString() })),
    "access-delta-receipt-before-r5-merge",
  );
  // Generated a minute before NOW: exactly 7 days old still passes, a millisecond more is stale.
  const sevenDays = NOW - 60_000 + ACCESS_DELTA_RECEIPT_MAX_AGE_MS;
  assert.equal(checkAccessDeltaReceipt(receipt(), sevenDays).ok, true);
  assert.deepEqual(checkAccessDeltaReceipt(receipt(), sevenDays + 1), {
    ok: false,
    refusal: "access-delta-receipt-stale",
  });
  assert.equal(
    refusal(receipt({ generatedAt: new Date(NOW + 60 * 60_000).toISOString() })),
    "access-delta-receipt-stale",
  );
});

await test("S5 runner: the alert drain is proven only by a well-formed receipt", () => {
  assert.equal(checkAlertDrainProof(drainProof), true);
  assert.equal(checkAlertDrainProof("{}"), false);
  assert.equal(checkAlertDrainProof("not json"), false);
  assert.equal(
    checkAlertDrainProof(JSON.stringify({ ...JSON.parse(drainProof), desk: "" })),
    false,
  );
});

await test("S5 runner: every refusal is reported at once, in one value-free alert", async () => {
  const files: Record<string, string> = { "/receipt.json": receipt(), "/drain.json": drainProof };
  const read = async (path: string) => {
    const text = files[path];
    if (text === undefined) throw new Error("ENOENT");
    return text;
  };
  const passed = await checkRunnerPreconditions({
    accessDeltaReceipt: "/receipt.json",
    alertDrainProven: "/drain.json",
    now: NOW,
    read,
  });
  assert.equal(passed.ok, true);
  const alerts = mock.method(console, "error", () => {});
  try {
    const refused = await checkRunnerPreconditions({
      accessDeltaReceipt: undefined,
      alertDrainProven: "/missing.json",
      now: NOW,
      read,
      plan: preR5Planner,
    });
    assert.deepEqual(refused, {
      ok: false,
      refusals: ["r5-self-test-failed", "access-delta-receipt-missing", "alert-drain-unproven"],
    });
    const lines = alerts.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /alert=handover-runner-refused/);
    assert.match(
      lines[0] ?? "",
      /r5-self-test-failed,access-delta-receipt-missing,alert-drain-unproven/,
    );
    assert.equal(/missing\.json|example|req_synthetic/.test(lines[0] ?? ""), false);
  } finally {
    alerts.mock.restore();
  }
});
