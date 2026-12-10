import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalBridge, bridgeHash } from "../apps/web/src/access/access-bridge-model";
import { planConfirmedErasure, parseRearmPlan } from "./erasure-rearm-authority";
import { fixtureAuthority } from "./fixtures/erasure-cb/completed-authority";
import { axiomAuthoritySchema, parseCompletedAuthority } from "./erasure-cb-authority-contract";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import { fixtureCustodyBytes, fixtureCustodyRecord } from "./fixtures/erasure-cb/custody-authority";
const hmac = "a".repeat(64);
const target = "b".repeat(64);
const now = Date.parse("2026-12-10T00:00:00.000Z");
const receipt = () => ({
  format: "egghead-custody-erasure-receipt/v1",
  approvalRef: "synthetic-custody-approval",
  confirmed: true,
  confirmedAt: "2026-12-09T00:00:00.000Z",
  target,
  hmacs: [hmac],
});
const plan = (bytes: string, scope = [hmac], authoritySha256 = bridgeHash(bytes)) =>
  planConfirmedErasure({ scope, authorityBytes: bytes, authoritySha256, target, now });
void test("confirmed-erasure plan binds approved scope, original custody bytes, target and authority event time", () => {
  const bytes = `${canonicalBridge(receipt())}\n`;
  const frozen = plan(bytes);
  assert.deepEqual(frozen.plan.ops, [
    { hmac, at: receipt().confirmedAt, authority: "custody_erase_receipt" },
  ]);
  assert.deepEqual(parseRearmPlan(frozen.text, frozen.hash), frozen.plan);
  const sourceOnlyReceipt = Object.fromEntries(
    Object.entries(receipt()).filter(([name]) => name !== "target"),
  );
  assert.equal(plan(`${canonicalBridge(sourceOnlyReceipt)}\n`).plan.target, target);
  assert.throws(() => parseRearmPlan(frozen.text, "f".repeat(64)));
  assert.throws(() => parseRearmPlan(` ${frozen.text}`, bridgeHash(` ${frozen.text}`)));
});
void test("Axiom adapter selects completed episode time, never capture time or the earlier deletion start", () => {
  const erasedAt = "2026-11-01T00:00:00.000Z";
  const bytes = fixtureAuthority({
    candidateBytes: "synthetic",
    records: [{ hmac, erasedAt }],
    candidateCount: 1,
  });
  const frozen = plan(bytes);
  assert.equal(frozen.plan.ops[0]?.at, "2026-11-01T00:00:01.000Z");
  assert.equal(frozen.plan.ops[0]?.authority, "axiom_completed_episode");
});
void test("Axiom re-arm refuses valid mixed and custody-only PR 125 authorities", () => {
  const other = "c".repeat(64);
  const candidateBytes = JSON.stringify({ version: 2, hmacs: [hmac, other] });
  const custodyBytes = fixtureCustodyBytes([fixtureCustodyRecord(hmac)]);
  for (const records of [[], [{ hmac: other, erasedAt: "2026-11-01T00:00:00.000Z" }]]) {
    const axiom = axiomAuthoritySchema.parse(
      JSON.parse(
        fixtureAuthority({
          candidateBytes,
          records,
          candidateCount: 2,
        }),
      ),
    );
    const { authorityBytes } = mergeCustodyAuthority({
      axiom,
      candidateBytes,
      custodyBytes,
      custodySha256: bridgeHash(custodyBytes),
      validationNowMs: now,
    });
    assert.equal(parseCompletedAuthority(authorityBytes, now).version, 3);
    assert.throws(() => plan(authorityBytes), /version/);
  }
});
void test("incomplete, noncanonical, duplicate, unrelated, changed or future authority cannot become a re-arm", () => {
  const base = receipt();
  const cases: unknown[] = [
    { ...base, confirmed: false },
    { ...base, target: "f".repeat(64) },
    { ...base, confirmedAt: "2026-12-11T00:00:00.000Z" },
    { ...base, hmacs: [hmac, hmac] },
    { ...base, hmacs: ["c".repeat(64)] },
    { ...base, capturedAt: base.confirmedAt },
    { ...base, approvalRef: "" },
    { version: 1, records: [{ hmac, erasedAt: base.confirmedAt }] },
  ];
  for (const value of cases) assert.throws(() => plan(`${canonicalBridge(value)}\n`));
  const bytes = `${canonicalBridge(base)}\n`;
  assert.throws(() => plan(JSON.stringify(base, null, 2) + "\n"));
  assert.throws(() => plan(bytes, [hmac, hmac]));
  assert.throws(() => plan(bytes, [hmac], "f".repeat(64)));
});
