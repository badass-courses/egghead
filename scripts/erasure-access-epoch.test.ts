import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import type { ApplyOptions } from "../apps/web/src/access/rails-access-delta-store";
import { parsePlan, parseCursor } from "../apps/web/src/access/rails-access-delta-plan";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { accessEvidenceAfterLift } from "../apps/web/src/access/erasure-import-epoch";
import {
  parseRailsAccessExport,
  projectionIds,
  simulateApply,
  type CbSnapshot,
  type RailsPurchase,
} from "../apps/web/src/access/rails-access-delta";
import { accessImportEpochContext } from "./access-import-epoch-run";
import { analyze, buildReceipt, defaultGateInputs } from "./access-delta-run";
import { redactAccessReport } from "./access-report-privacy";
import { railsUser } from "./access-delta.fixtures";

const KEY = "synthetic-access-epoch-key";
const EMAIL = "epoch-fixture@example.test";
const SOURCE_ID = "991337000000001";
const CLEAN_ID = "991337000000002";
const LIFT = "2026-11-01T00:00:00.000Z";
const AFTER = "2026-11-01T00:00:01.000Z";
const NOW = "2026-11-03T00:00:00.000Z";
const reference = (domain: string, value: string) =>
  createHmac("sha256", KEY)
    .update("synthetic-review\0")
    .update(domain)
    .update("\0")
    .update(value)
    .digest("hex")
    .slice(0, 24);

function source(rows: readonly unknown[]) {
  const count = (kind: string) =>
    rows.filter(
      (row) => typeof row === "object" && row !== null && Reflect.get(row, "kind") === kind,
    ).length;
  const manifest = {
    kind: "manifest",
    format: "egghead-rails-access-export/v3",
    exportedAt: NOW,
    counts: {
      user: count("user"),
      role_grant: count("role_grant"),
      basic_grant: count("basic_grant"),
      subscription: count("subscription"),
      purchase: count("purchase"),
      pro_holder: count("pro_holder"),
      backing_grant: count("backing_grant"),
    },
  };
  return parseRailsAccessExport([...rows, manifest].map((row) => JSON.stringify(row)).join("\n"));
}
function purchase(id: string, userId: string, createdAt: string | null): RailsPurchase {
  return {
    kind: "purchase",
    railsSellablePurchaseId: id,
    railsUserId: userId,
    railsApplicationId: "10",
    sellableType: "Playlist",
    sellableId: "synthetic-playlist",
    purchaseState: "paid",
    bulk: false,
    restrictedToCountry: null,
    expiresAt: null,
    createdAt,
  };
}
function snapshot(): CbSnapshot {
  return {
    users: [
      {
        id: "cb_clean_fixture",
        email: "clean-epoch@example.test",
        legacyRailsUserId: CLEAN_ID,
        matchedExportEmails: [],
      },
    ],
    exportEmailKeys: {},
    memberships: [],
    entitlements: [],
    organizationIds: [],
  };
}
async function plan(input: ReturnType<typeof source>, target: CbSnapshot, active = false) {
  const hmac = await suppressionHmac(EMAIL, KEY);
  const context = await accessImportEpochContext({
    key: KEY,
    rows: [{ hmac, liftedAt: active ? null : LIFT }],
    source: input,
    snapshot: target,
    reference,
  });
  const evidence = accessEvidenceAfterLift(input, context.policy);
  const analysis = analyze(evidence.projected, target, Date.parse(NOW), {
    erasureEpochPolicy: context.policy,
    reportPrivacy: context.reportPrivacy,
    erasureOpaqueId: reference,
    erasureSourceRecordsExcluded: evidence.excluded,
  });
  return { context, evidence, analysis };
}
function receipt(
  input: ReturnType<typeof source>,
  analysis: ReturnType<typeof analyze>,
  reviewed = false,
) {
  return buildReceipt(input, analysis, {
    mode: "dry-run",
    generatedAt: NOW,
    target: {
      runtime: "local",
      database: "synthetic_epoch_test",
      hostSha256: "0".repeat(64),
      databaseUserSha256: "1".repeat(64),
    },
    gateInputs: defaultGateInputs(
      reviewed
        ? {
            acceptErasureOrgHolds: analysis.plan.erasureOrgHolds.scopeSha256,
            erasureHoldReview: "ratking:3n3syntheticepochreview",
          }
        : {},
    ),
    previousBackingCounts: null,
  });
}

void test("old v7 plans and their v1 cursors refuse with an explicit new dry-run instruction", () => {
  assert.throws(
    () => parsePlan(JSON.stringify({ format: "egghead-access-delta-plan/v7" })),
    /rerun the dry run/,
  );
  assert.throws(
    () => parseCursor(JSON.stringify({ format: "egghead-access-delta-cursor/v1" })),
    /rerun the dry run/,
  );
});

void test("duplicate CB email candidates all inherit the original source lift restriction", async () => {
  const input = source([railsUser(SOURCE_ID, EMAIL), purchase("new-duplicate", SOURCE_ID, AFTER)]);
  const target = {
    ...snapshot(),
    users: [
      {
        id: "cb-duplicate-one",
        email: EMAIL,
        legacyRailsUserId: null,
        matchedExportEmails: [EMAIL],
      },
      {
        id: "cb-duplicate-two",
        email: EMAIL,
        legacyRailsUserId: null,
        matchedExportEmails: [EMAIL],
      },
    ],
  };
  const result = await plan(input, target);
  assert.equal(result.context.policy.byCbUserId.get("cb-duplicate-one")?.(LIFT), true);
  assert.equal(result.context.policy.byCbUserId.get("cb-duplicate-two")?.(LIFT), true);
});

void test("post-lift grants wait visibly for an existing CB identity, while unrelated safe work proceeds", async () => {
  const input = source([
    railsUser(SOURCE_ID, EMAIL),
    railsUser(CLEAN_ID, "clean-epoch@example.test"),
    purchase("old-fixture", SOURCE_ID, "2026-10-31T23:59:59Z"),
    purchase("equal-fixture", SOURCE_ID, LIFT),
    purchase("missing-fixture", SOURCE_ID, null),
    purchase("new-fixture", SOURCE_ID, AFTER),
    purchase("clean-fixture", CLEAN_ID, AFTER),
  ]);
  const first = await plan(input, snapshot());
  assert.equal(first.evidence.excluded.purchases, 3);
  assert.equal(first.analysis.plan.identities.get(SOURCE_ID)?.kind, "pending_identity");
  assert.equal(first.analysis.plan.erasurePendingIdentities.count, 1);
  assert.equal(first.analysis.plan.erasurePendingIdentities.items[0]?.eligibleGrants, 1);
  assert.match(
    first.analysis.plan.erasurePendingIdentities.items[0]?.opaqueId ?? "",
    /^[a-f0-9]{24}$/,
  );
  assert.equal(
    first.analysis.plan.ops.some((op) => op.kind.startsWith("user_")),
    false,
  );
  assert.equal(first.analysis.plan.ops.filter((op) => op.kind === "entitlement_grant").length, 1);
  const reported = receipt(input, first.analysis);
  assert.equal(reported.gate.pass, true);
  assert.equal(reported.gate.complete, false);
  assert.equal(reported.gate.completionState, "pending_identity");
  assert.equal(reported.gate.pending_identity.count, 1);
  assert.equal(reported.gate.pending_identity.blocksUnrelatedWrites, false);
  assert.equal(
    JSON.stringify(redactAccessReport(reported, first.analysis.reportPrivacy)).includes(SOURCE_ID),
    false,
  );

  // The identity is supplied by CB sign-in, not by importing the old User row.
  const afterUnrelated = simulateApply(snapshot(), first.analysis.plan.ops, NOW);
  const signedIn: CbSnapshot = {
    ...afterUnrelated,
    users: [
      ...afterUnrelated.users,
      {
        id: "cb_returned_fixture",
        email: EMAIL,
        legacyRailsUserId: null,
        matchedExportEmails: [EMAIL],
      },
    ],
  };
  const second = await plan(input, signedIn);
  assert.equal(second.analysis.plan.identities.get(SOURCE_ID)?.kind, "existing_only");
  assert.equal(second.analysis.plan.erasurePendingIdentities.count, 0);
  assert.equal(
    second.analysis.plan.ops.some((op) => op.kind.startsWith("user_")),
    false,
  );
  const grants = second.analysis.plan.ops.filter((op) => op.kind === "entitlement_grant");
  assert.equal(grants.length, 1);
  const grant = grants[0];
  assert.ok(grant && "entitlement" in grant);
  assert.equal(grant.entitlement.sourceId, "new-fixture");
  const applied = simulateApply(signedIn, second.analysis.plan.ops, NOW);
  assert.equal(
    applied.users.find((user) => user.id === "cb_returned_fixture")?.legacyRailsUserId,
    null,
  );
  assert.equal(
    applied.entitlements.some(
      (row) =>
        row.sourceId === "old-fixture" ||
        row.sourceId === "equal-fixture" ||
        row.sourceId === "missing-fixture",
    ),
    false,
  );
  assert.equal(receipt(input, second.analysis).gate.pending_identity.count, 0);
});

void test("a forced Rails-only exclusion holds the derived CB target against revocation", () => {
  const input = source([
    railsUser(CLEAN_ID, "clean-epoch@example.test"),
    purchase("held-fixture", CLEAN_ID, AFTER),
  ]);
  const original = analyze(input, snapshot(), Date.parse(NOW));
  const applied = simulateApply(snapshot(), original.plan.ops, NOW);
  assert.equal(applied.entitlements.length, 1);
  const remaining = source([railsUser(CLEAN_ID, "clean-epoch@example.test")]);
  const held = analyze(remaining, applied, Date.parse(NOW), {
    excludedRailsUserIds: new Set([CLEAN_ID]),
    excludedCbUserIds: new Set(),
    erasureOpaqueId: reference,
  });
  assert.equal(
    held.plan.ops.some(
      (op) => op.kind === "entitlement_revoke" || op.kind === "entitlement_expire",
    ),
    false,
  );
  assert.deepEqual(simulateApply(applied, held.plan.ops, NOW).entitlements, applied.entitlements);
});

// A bounded caller inventory, not a new runtime scanner. Native canary/top-up
// tests separately execute apply/resume/rollback; the cloud rehearsal is never
// invoked by this local source-contract test.
function callsIn(file: string, name: string) {
  const ast = ts.createSourceFile(
    file,
    readFileSync(new URL(file, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      const called = ts.isIdentifier(expression)
        ? expression.text
        : ts.isPropertyAccessExpression(expression)
          ? expression.name.text
          : "";
      if (called === name) calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return calls;
}
for (const file of [
  "access-delta-run.ts",
  "access-delta-fixture-proof.ts",
  "access-delta.test.ts",
]) {
  void test(`direct delta caller ${file} explicitly supplies the frozen source map`, () => {
    const required: undefined extends ApplyOptions["sourceEmailsByRailsId"] ? false : true = true;
    assert.equal(required, true);
    const calls = callsIn(file, "applyDeltaOps");
    assert.equal(calls.length, 1);
    for (const call of calls) {
      const options = call.arguments[3];
      assert.ok(options && ts.isObjectLiteralExpression(options));
      assert.ok(
        options.properties.some(
          (property) =>
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            property.name.text === "sourceEmailsByRailsId",
        ),
      );
    }
  });
}
void test("CLI apply/resume/canary routes through the guarded applyAndVerify seam", () => {
  assert.equal(callsIn("access-delta.ts", "applyAndVerify").length, 1);
  assert.equal(callsIn("access-delta.ts", "applyDeltaOps").length, 0);
});
for (const [file, callee] of [
  ["access-delta-rollback.ts", "rollbackRows"],
  ["access-delta-mutation.ts", "partitionBackingGrants"],
] as const) {
  void test(`${file} is not an unguarded personal-grant delta caller`, () => {
    assert.equal(callsIn(file, "applyDeltaOps").length, 0);
    // Mutation invokes its pure assertion in a child source string. Rollback
    // invokes its own reviewed-preimage path, not positive delta grant ops.
    if (callee === "rollbackRows") assert.equal(callsIn(file, callee).length, 1);
  });
}

void test("target creation proof is immutable and an update never backfills an unproved target", async () => {
  const input = source([
    railsUser(CLEAN_ID, "clean-epoch@example.test"),
    purchase("immutable-fixture", CLEAN_ID, AFTER),
  ]);
  const first = await plan(input, snapshot());
  const applied = simulateApply(snapshot(), first.analysis.plan.ops, NOW);
  const created = applied.entitlements.find((row) => row.sourceId === "immutable-fixture");
  assert.ok(created);
  assert.equal(created.metadata["sourceCreatedAt"], AFTER);
  const changedSource = source([
    railsUser(CLEAN_ID, "clean-epoch@example.test"),
    purchase("immutable-fixture", CLEAN_ID, "2026-11-02T00:00:00Z"),
  ]);
  const second = await plan(changedSource, applied);
  assert.equal(
    second.analysis.plan.ops.length,
    0,
    "later export cannot rewrite original target creation proof",
  );
  const unproved = {
    ...applied,
    entitlements: applied.entitlements.map((row) => {
      const metadata = Object.assign({}, row.metadata);
      delete metadata["sourceCreatedAt"];
      return Object.assign({}, row, { metadata });
    }),
  };
  const third = await plan(changedSource, unproved);
  assert.equal(
    third.analysis.plan.ops.length,
    0,
    "source creation cannot backfill an existing unproved target",
  );
});

void test("undated role history and recent sign-in never become a new standalone pro grant", async () => {
  const input = source([
    railsUser(SOURCE_ID, EMAIL),
    { kind: "role_grant", railsUserId: SOURCE_ID, roleName: "VIP" },
    { kind: "basic_grant", railsUserId: SOURCE_ID },
    { kind: "pro_holder", railsUserId: SOURCE_ID, lastSignInOn: "2026-11-02" },
  ]);
  const result = await plan(input, {
    ...snapshot(),
    users: [
      {
        id: "cb_returned_fixture",
        email: EMAIL,
        legacyRailsUserId: null,
        matchedExportEmails: [EMAIL],
      },
    ],
  });
  assert.equal(result.evidence.excluded.roles, 1);
  assert.equal(result.evidence.excluded.basic, 1);
  assert.equal(result.analysis.plan.barePro.active.length, 0);
  assert.equal(result.analysis.plan.ops.length, 0);
  assert.equal(result.analysis.plan.erasurePendingIdentities.count, 0);
});

void test("CB-only native seats constrain shared imports without entering identity matching", async () => {
  const account = "synthetic-account";
  const org = projectionIds.organization(account);
  const input = source([
    railsUser(CLEAN_ID, "clean-epoch@example.test"),
    {
      kind: "subscription",
      railsAccountSubscriptionId: "synthetic-new-sub",
      railsAccountId: account,
      accountName: "Synthetic account",
      accountSlug: null,
      accountGuid: null,
      status: "active",
      quantity: 2,
      currentPeriodStart: null,
      currentPeriodEnd: "2026-12-01T00:00:00Z",
      cancelAtPeriodEnd: false,
      createdAt: AFTER,
      stripeCustomerIdPresent: false,
      stripeSubscriptionIdPresent: false,
      members: [
        {
          railsAccountUserId: "synthetic-clean-member",
          railsUserId: CLEAN_ID,
          hasMemberRole: true,
          hasOwnerRole: false,
          createdAt: AFTER,
        },
      ],
    },
  ]);
  const target: CbSnapshot = {
    ...snapshot(),
    organizationIds: [org],
    privacySubjects: [{ id: "cb_private_seat_fixture", email: EMAIL, legacyRailsUserId: null }],
    memberships: [
      {
        id: "native-member-fixture",
        organizationId: org,
        userId: "cb_private_seat_fixture",
        role: "member",
        fields: { hasAccountMemberRole: true },
        createdAt: "2026-10-31T00:00:00Z",
      },
    ],
    entitlements: [
      {
        id: "old-financial-fixture",
        entitlementType: "egghead_all_access_subscription",
        userId: null,
        organizationId: org,
        organizationMembershipId: null,
        sourceType: "rails_account_subscription",
        sourceId: "synthetic-old-sub",
        metadata: {},
        expiresAt: "2026-12-01T00:00:00Z",
        deletedAt: null,
      },
    ],
  };
  const result = await plan(input, target);
  assert.equal(
    result.analysis.snapshot.users.some((user) => user.id === "cb_private_seat_fixture"),
    false,
  );
  assert.equal(result.analysis.plan.erasureOrgHolds.count, 1);
  assert.equal(result.analysis.plan.erasureOrgHolds.cleanMembersDeferred, 1);
  assert.equal(result.analysis.plan.erasureOrgHolds.heldRevocations.count, 1);
  assert.equal(result.analysis.plan.ops.length, 0);
  assert.equal(receipt(input, result.analysis).gate.pass, false);
  const reviewed = receipt(input, result.analysis, true);
  assert.equal(reviewed.gate.pass, true);
  assert.equal(reviewed.gate.complete, false);
  assert.equal(reviewed.gate.completionState, "reviewed_erasure_deferrals");
  const serialized = JSON.stringify(redactAccessReport(reviewed, result.analysis.reportPrivacy));
  assert.equal(serialized.includes("cb_private_seat_fixture"), false);
  const changed: CbSnapshot = {
    ...target,
    entitlements: target.entitlements.map((row) =>
      Object.assign({}, row, { metadata: { changed: true } }),
    ),
  };
  assert.notEqual(
    (await plan(input, changed)).analysis.plan.erasureOrgHolds.scopeSha256,
    result.analysis.plan.erasureOrgHolds.scopeSha256,
  );
});

void test("report serialization redacts active identities, composite references and user queries without changing counts", async () => {
  const input = source([
    railsUser(SOURCE_ID, EMAIL),
    purchase("synthetic-active-order", SOURCE_ID, AFTER),
  ]);
  const result = await plan(
    input,
    {
      ...snapshot(),
      users: [
        {
          id: "cb_private_fixture",
          email: EMAIL,
          legacyRailsUserId: SOURCE_ID,
          matchedExportEmails: [],
        },
      ],
    },
    true,
  );
  const value = {
    query: EMAIL,
    railsUserId: SOURCE_ID,
    cbUserId: "cb_private_fixture",
    count: 1,
    sourceId: `lifetime_subscriber:${SOURCE_ID}`,
    nested: { [SOURCE_ID]: "not-an-identity" },
    actualReceipt: receipt(input, result.analysis),
  };
  const serialized = JSON.stringify(redactAccessReport(value, result.analysis.reportPrivacy));
  for (const forbidden of [EMAIL, SOURCE_ID, "cb_private_fixture"])
    assert.equal(serialized.includes(forbidden), false);
  const decoded: unknown = JSON.parse(serialized);
  assert.equal(
    typeof decoded === "object" && decoded !== null ? Reflect.get(decoded, "count") : null,
    1,
  );
  assert.match(serialized, /opaque:[a-f0-9]{24}/);
});
