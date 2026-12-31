// access-delta tests.
//
// Pure tests always run. The MySQL suite runs when ACCESS_DELTA_MYSQL_URL points
// at a disposable loopback database whose name ends in `_test`; it drops and
// recreates the four tables it uses, so never point it at a shared database.
//
//   ACCESS_DELTA_MYSQL_URL=mysql://user:pass@127.0.0.1:PORT/name_test pnpm access:delta:test

import { suppressionHmac } from "@egghead/core/erasure-suppression";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { z } from "zod";

import {
  EGGHEAD_RAILS_APPLICATION_IDS,
  emailUniquenessKey,
  mysqlExpiryOrNull,
  parseRailsAccessExport,
  projectionIds,
  railsTimestampToIso,
  RailsExportError,
  simulateApply,
  type CbEntitlement,
  type CbSnapshot,
  type CbUser,
  type DeltaOp,
  assertHeldNotOrphaned,
  opPerson,
  opRow,
  computeDeltaPlan,
  DELTA_OP_KINDS,
  type DeltaOpKind,
} from "../apps/web/src/access/rails-access-delta";
import { NOBODY_BLOCKED } from "../apps/web/src/access/blocked-people";
import {
  gateInputsDiff,
  hostSha256,
  databaseUserSha256,
  newCursor,
  parseCursor,
  parsePlan,
  planSha256,
  serializePlan,
  type ApplyCursor,
  type GateInputs,
} from "../apps/web/src/access/rails-access-delta-plan";
import { parseCarryBarePro } from "../apps/web/src/access/bare-pro-carry";
import type { AccessEntitlementRow } from "../apps/web/src/access/evaluate";
import { adoptedTeam, HandoverMarkerError } from "../apps/web/src/access/handed-over";
import { undoForOps } from "../apps/web/src/access/rails-access-delta-rollback";
import { findUserShadow } from "../apps/web/src/access/rails-access-shadow";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import {
  CB_NATIVE_LINK_USER,
  CB_NATIVE_STRIPE_USER,
  FIXTURE_DDL,
  FIXTURE_TABLES,
  ids,
  julyCourseBuilder,
  novemberExportLines,
  novemberExportText,
  NOW_ISO,
  backingGrant,
  proHolder,
  QUARANTINE_ENTITLEMENT,
  member,
  railsUser,
  subscription,
  STRIPE_NATIVE_ENTITLEMENT,
} from "./access-delta.fixtures";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import {
  analysisClockMs,
  analyze,
  ApplyBatchError,
  applyRefusals,
  buildReceipt,
  defaultGateInputs,
  emailMoveCollisions,
  lockConflictReport,
  parseDurationMs,
  previousReceiptProblems,
  databaseUserProblem,
  RECEIPT_FORMAT,
  railsIdListSha256,
  revokesOnHeldUsers,
  spreadSample,
  type DeltaAnalysis,
  VerificationReadError,
} from "./access-delta-run";
import { changesARow, opsOfEveryKind, WHO_AN_OP_IS_ABOUT } from "./access-delta-scenario.fixtures";

const NOW_MS = Date.parse(NOW_ISO);
const EXPORT_ANCHOR_ISO = "2026-11-19T11:00:00.000Z";
const EXPORT_ANCHOR_MS = Date.parse(EXPORT_ANCHOR_ISO);

/** The fixture's held stale legacy subscription (7704, user 123). */
const FIXTURE_STALE_LEGACY_SHA = railsIdListSha256(["7704"]);
/** What a reviewer of the fixture export accepts on a first run. */
const FIXTURE_FIRST_BACKING = {
  rails_gift: 1,
  rails_legacy_subscription: 1,
  rails_managed_subscription: 1,
};
/** The same acceptances as CLI flags. */
const FIXTURE_ACCEPT_ARGS = [
  "--accept-first-backing",
  "rails_gift=1",
  "--accept-first-backing",
  "rails_managed_subscription=1",
  "--accept-first-backing",
  "rails_legacy_subscription=1",
  "--accept-stale-legacy",
  FIXTURE_STALE_LEGACY_SHA,
];

/** That person's own plan in the grant writer's test. */
const writerPlanOf = (person: string) => `9711${person}`;

/** Stripe's exhausted-retry list with nobody on it, captured a minute before that export. */
async function emptyExhaustedList(exportFile: string) {
  const list = `${exportFile}.exhausted.json`;
  const { manifest } = parseRailsAccessExport(await readFile(exportFile, "utf8"));
  const capturedAt = new Date(Date.parse(manifest.exportedAt) - 60_000).toISOString();
  await writeFile(list, JSON.stringify({ capturedAt, pairs: [] }), { mode: 0o600 });
  return list;
}

/** Receipt context for pure tests: a reviewed first dry run of the fixture. */
const CTX = {
  mode: "dry-run" as const,
  generatedAt: NOW_ISO,
  target: {
    runtime: "local",
    hostSha256: hostSha256("127.0.0.1"),
    databaseUserSha256: databaseUserSha256("root"),
    database: "fixture_test",
  },
  gateInputs: defaultGateInputs({
    acceptFirstBacking: FIXTURE_FIRST_BACKING,
    acceptStaleLegacy: FIXTURE_STALE_LEGACY_SHA,
  }),
  previousBackingCounts: null,
};

/** CTX with some gate inputs changed. */
function ctx(
  overrides: Partial<GateInputs>,
  previousBackingCounts: Record<string, number> | null = null,
) {
  return {
    ...CTX,
    gateInputs: Object.assign({}, CTX.gateInputs, overrides),
    previousBackingCounts,
  };
}

function julySnapshot(): CbSnapshot {
  const july = julyCourseBuilder();
  const railsExport = parseRailsAccessExport(novemberExportText());
  const railsIds = new Set(railsExport.users.map((user) => user.railsUserId));
  const emails = new Set(railsExport.users.map((user) => emailUniquenessKey(user.email)));
  return {
    // What the store would find: legacy-id matches plus email matches.
    users: july.users
      .map((user) => {
        const legacy = user.fields["legacyRailsUserId"];
        return {
          id: user.id,
          email: user.email,
          legacyRailsUserId: typeof legacy === "string" ? legacy : null,
          matchedExportEmails: [],
        };
      })
      .filter(
        (user) =>
          (user.legacyRailsUserId !== null && railsIds.has(user.legacyRailsUserId)) ||
          emails.has(emailUniquenessKey(user.email)),
      ),
    exportEmailKeys: {},
    handedOver: [],
    mappedSourceIds: [],
    movedOffExportEmail: [],
    blocked: NOBODY_BLOCKED,
    entitlements: july.entitlements,
    memberships: july.memberships,
    organizationIds: july.organizations
      .map((org) => org.id)
      .filter((id) =>
        railsExport.subscriptions.some(
          (sub) => sub.railsAccountId && projectionIds.organization(sub.railsAccountId) === id,
        ),
      ),
  };
}

function classCounts(ops: readonly DeltaOp[]) {
  const counts: Record<string, number> = {};
  for (const op of ops) counts[op.kind] = (counts[op.kind] ?? 0) + 1;
  return counts;
}

const EXPECTED_CLASSES = {
  user_create: 6, // 103, 109, 114, backed 120, 121, 122; grantless 113/115 stay cold
  user_link: 1, // 111 -> beta signup
  organization_create: 1, // account 7003; trialing 7014 has no grant
  membership_create: 2, // 8003 (103), 8006 (106)
  // 9003 org+seat, 9004 seat 106, lifetime 108, purchases 6001 and 6002,
  // basic 114, 9011 org+seat; trialing 9014 grants nothing.
  // Backed pro: gift 120, managed 121, legacy subscription 122.
  entitlement_grant: 12,
  entitlement_update: 4, // 9001 and 9004 org+seat acquire strict paid boundaries
  membership_revoke: 2, // 8002 (cancelled), 8007 (removed seat)
  entitlement_revoke: 5, // 9002 and past_due 9010 org+seat, 9004 seat 107
  entitlement_expire: 1, // purchase 6009 ran out in September
};
const EXPECTED_TOTAL = 34;

/** Export text for these data lines, with a manifest counted from them. */
function exportText(lines: readonly string[], exportedAt = EXPORT_ANCHOR_ISO) {
  const counts: Record<string, number> = {
    user: 0,
    role_grant: 0,
    basic_grant: 0,
    subscription: 0,
    purchase: 0,
    pro_holder: 0,
    backing_grant: 0,
  };
  for (const value of lines) {
    const kind = /"kind":"([a-z_]+)"/.exec(value)?.[1];
    if (kind) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  const manifest = JSON.stringify({
    kind: "manifest",
    format: "egghead-rails-access-export/v4",
    exportedAt,
    counts,
  });
  return `${[...lines, manifest].join("\n")}\n`;
}

/** November data lines without the manifest. */
function novemberData() {
  return novemberExportLines().slice(0, -1);
}

/** Append lines to the November export and rewrite its manifest counts. */
function exportWith(extra: readonly string[]) {
  return parseRailsAccessExport(exportText([...novemberData(), ...extra]));
}

/** November export with one user's email changed (Rails-side edit after July). */
function exportWithEmail(railsUserId: string, email: string | null) {
  const lines = novemberData().map((value) =>
    value.includes(`"railsUserId":"${railsUserId}","email"`)
      ? value.replace(`"u${railsUserId}@example.test"`, JSON.stringify(email))
      : value,
  );
  return parseRailsAccessExport(exportText(lines));
}

function straßeLines() {
  return learnerLines("130", "straße@example.test", "600");
}

/** Whether an op is for this learner. */
function reaches(op: DeltaOp, person: string) {
  const target = opPerson(op);
  return target.railsUserId === person || target.userId === ids.user(person);
}

const addressHere = (person: string) => `here${person}@example.test`;

/** A Rails user line plus one playlist purchase (granting, not bulk). */
function learnerLines(railsUserId: string, email: string, sellableId: string) {
  return [
    JSON.stringify({
      kind: "user",
      railsUserId,
      email,
      firstName: "Learner",
      lastName: railsUserId,
      avatarUrl: null,
      confirmedAt: null,
      createdAt: "2025-01-01 00:00:00",
      isBanned: false,
      signInCount: 1,
      hasAuthenticationToken: false,
    }),
    JSON.stringify({
      kind: "purchase",
      railsSellablePurchaseId: `60${railsUserId}`,
      railsUserId,
      railsApplicationId: "10",
      sellableType: "Playlist",
      sellableId,
      purchaseState: "paid",
      bulk: false,
      restrictedToCountry: null,
      expiresAt: null,
      createdAt: "2026-10-01 00:00:00",
    }),
  ];
}

/** Move every fixture date, including nested member dates, with the export clock. */
function shiftFixtureDates(lines: readonly string[], exportedAtMs: number) {
  const offsetMs = exportedAtMs - EXPORT_ANCHOR_MS;
  return lines.map((line) =>
    line.replace(
      /"(\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?)"/g,
      (quoted: string, date: string) => {
        if (offsetMs === 0) return quoted;
        const iso = railsTimestampToIso(date);
        assert.ok(iso, `invalid fixture date: ${date}`);
        // Date-only and Rails UTC values become full timestamps: truncating to
        // a calendar date would lose the sub-day distance from exportedAt.
        return JSON.stringify(new Date(Date.parse(iso) + offsetMs).toISOString());
      },
    ),
  );
}

/** Collect nested JSON dates independently of the shifter's matching regex. */
function fixtureDates(value: unknown): number[] {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    const iso = railsTimestampToIso(value);
    assert.ok(iso);
    return [Date.parse(iso)];
  }
  if (Array.isArray(value)) return value.flatMap(fixtureDates);
  if (typeof value === "object" && value !== null) {
    return Object.values(value).flatMap(fixtureDates);
  }
  return [];
}

/** Write an export whose exportedAt is `ageMs` before now, without aging its scenarios. */
async function writeExportIn(
  dir: string,
  name: string,
  lines: readonly string[],
  ageMs: number,
  now: () => number = Date.now,
) {
  const file = path.join(dir, name);
  const exportedAtMs = now() - ageMs;
  await writeFile(
    file,
    exportText(shiftFixtureDates(lines, exportedAtMs), new Date(exportedAtMs).toISOString()),
  );
  return file;
}

/** What a plan keeps of the block list's key, and the yes to a list that nobody is on. */
const markOf = async (used: string) => (await suppressionKeyFingerprint(used)).slice(0, 16);
const keyChecked = (mark: string) => ["--accept-no-block-list-match", mark];

/** Stop after this many changes, one per batch. */
const oneByOne = (count: string) => ["--batch-size", "1", "--max-batches", count];

/** The managed ends and the clock in a saved receipt. */
async function managedEndsIn(out: string, name: string) {
  const value: unknown = JSON.parse(await readFile(path.join(out, name), "utf8"));
  assert.ok(typeof value === "object" && value !== null && "backingGrants" in value);
  assert.ok(typeof value.backingGrants === "object" && value.backingGrants !== null);
  assert.ok("managedEnds" in value.backingGrants && "analysisClock" in value);
  return { ends: value.backingGrants.managedEnds, clock: value.analysisClock };
}

const idsIn = (rows: unknown) =>
  new Set(
    z
      .array(z.object({ id: z.unknown() }))
      .catch([])
      .parse(rows)
      .map(({ id }) => id),
  );

/** The rows of `later` that `earlier` has too, and every grant: an undo leaves people and teams. */
function thoseIn(earlier: Record<string, unknown>[], later: Record<string, unknown>[]) {
  return later.map(({ table, rows }, index) => ({
    table,
    rows:
      Array.isArray(rows) && /_(?:User|Organization|OrganizationMembership)$/.test(String(table))
        ? rows.filter((row) => idsIn(earlier[index]?.["rows"]).has(Reflect.get(row, "id")))
        : rows,
  }));
}

/** The plan sha a dry run saved in `out`. */
async function planShaIn(out: string) {
  return parsePlan(await readFile(path.join(out, "plan.json"), "utf8")).planSha256;
}

function opFor(ops: readonly DeltaOp[], kind: DeltaOp["kind"], id: string) {
  return ops.find((op) => op.kind === kind && op.key.endsWith(`:${id}`));
}

/** How many old grants a dry run doesn't give, and the list's sha. */
const notGivenIn = async (out: string) => {
  const receipt = await readFile(path.join(out, "receipt.json"), "utf8");
  const found = /"legacyNotGiven":\{"count":(\d+),"sha256":"([0-9a-f]{64})"/.exec(
    JSON.stringify(JSON.parse(receipt)),
  );
  assert.ok(found?.[1] && found[2]);
  return { count: Number(found[1]), sha: found[2] };
};

/** The old grant of a person whose subscription is `78<person>`. */
const oldGrantId = (person: string) =>
  ids.backingEntitlement("rails_legacy_subscription", `78${person}`, person);

/** An old subscription of member 103, as an export line. */
function oldPlanLine(match: Parameters<typeof backingGrant>[4], id = "7801") {
  const dates = { currentPeriodEnd: "2026-11-30" };
  return JSON.stringify(backingGrant("legacy_subscription", id, "103", dates, match));
}

const writesFor = (kind: DeltaOpKind) => WHO_AN_OP_IS_ABOUT[kind] === "whom it writes for";
const closes = (kind: DeltaOpKind) => WHO_AN_OP_IS_ABOUT[kind] === "whose row it closes";

void describe("CLI fixture clock", () => {
  void test("is the identity at the November export anchor", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "access-delta-anchor-"));
    try {
      const lines = novemberData();
      assert.deepEqual(shiftFixtureDates(lines, EXPORT_ANCHOR_MS), lines);
      const file = await writeExportIn(
        dir,
        "anchor.jsonl",
        lines,
        60_000,
        () => EXPORT_ANCHOR_MS + 60_000,
      );
      assert.equal(await readFile(file, "utf8"), exportText(lines));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void test("preserves every date's distance and November access decisions 400 days later", async () => {
    // Include a fractional day so a date-only rewrite cannot silently round.
    const futureMs = EXPORT_ANCHOR_MS + 400 * 86_400_000 + 12_345;
    const dir = await mkdtemp(path.join(tmpdir(), "access-delta-future-"));
    try {
      const lines = novemberData();
      const file = await writeExportIn(dir, "future.jsonl", lines, 60_000, () => futureMs + 60_000);
      const text = await readFile(file, "utf8");
      const shifted = parseRailsAccessExport(text);
      assert.equal(shifted.manifest.exportedAt, new Date(futureMs).toISOString());
      // Cover date-only, Rails UTC, ISO, and nested member timestamps.
      const originalDates = lines.flatMap((line) => fixtureDates(JSON.parse(line)));
      const futureDates = text
        .trim()
        .split("\n")
        .slice(0, -1)
        .flatMap((line) => fixtureDates(JSON.parse(line)));
      assert.ok(originalDates.length > 40);
      assert.deepEqual(
        futureDates.map((date) => date - futureMs),
        originalDates.map((date) => date - EXPORT_ANCHOR_MS),
      );
      const original = parseRailsAccessExport(exportText(lines));
      const baseline = analyze(original, julySnapshot(), EXPORT_ANCHOR_MS);
      const future = analyze(shifted, julySnapshot(), futureMs);
      assert.deepEqual(classCounts(future.plan.ops), classCounts(baseline.plan.ops));
      assert.deepEqual(
        future.plan.ops.map((op) => op.key).toSorted(),
        baseline.plan.ops.map((op) => op.key).toSorted(),
      );
      const receipt = buildReceipt(shifted, future, CTX);
      assert.equal(receipt.gate.pass, true, receipt.gate.failures.join());
      assert.equal(future.plan.heldManagedSubscriptions.length, 0);
      assert.deepEqual(
        future.plan.heldLegacySubscriptions.map((row) => row.railsSourceId),
        ["7704"],
      );
      assert.ok(
        opFor(
          future.plan.ops,
          "entitlement_grant",
          ids.backingEntitlement("rails_managed_subscription", "7702", "121"),
        ),
      );
      assert.ok(
        opFor(
          future.plan.ops,
          "entitlement_grant",
          ids.backingEntitlement("rails_legacy_subscription", "7703", "122"),
        ),
      );
      assert.equal(
        future.plan.ops.some((op) => op.key.includes(ids.org("7014"))),
        false,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  void test("unshifted January 1 data holds managed backing 7702 for user 121", () => {
    const exportedAt = "2027-01-01T00:00:00.000Z";
    const unshifted = parseRailsAccessExport(exportText(novemberData(), exportedAt));
    const analysis = analyze(unshifted, julySnapshot(), Date.parse(exportedAt));
    assert.deepEqual(
      analysis.plan.heldManagedSubscriptions.map((row) => [row.railsSourceId, row.railsUserId]),
      [["7702", "121"]],
    );
    const receipt = buildReceipt(unshifted, analysis, CTX);
    assert.equal(receipt.gate.pass, false);
    assert.match(receipt.gate.failures.join(), /1 managed subscriptions held/);
  });
});

function conflict(errno: number) {
  return Object.assign(new Error("lock"), { errno });
}

void describe("lock conflict report (R5 r3 B2)", () => {
  void test("a conflict while reading: exit 75, nothing written, rerun the same command", () => {
    const report = lockConflictReport(new Error("read failed", { cause: conflict(1205) }));
    assert.equal(report?.exitCode, 75);
    assert.match(
      report?.message ?? "",
      /MySQL 1205\) while reading; retryable\. Nothing was written\. Rerun the same command/,
    );
    assert.doesNotMatch(report?.message ?? "", /--resume/);
  });
  void test("a conflict in an apply batch: exit 75, the batch rolled back, --resume", () => {
    const report = lockConflictReport(new ApplyBatchError(conflict(1213)));
    assert.equal(report?.exitCode, 75);
    assert.match(
      report?.message ?? "",
      /MySQL 1213\); retryable\. This batch rolled back and wrote nothing/,
    );
    assert.match(report?.message ?? "", /--resume in place of --apply/);
  });
  void test("a conflict while verifying: exit 76, writes committed, --resume to verify", () => {
    // The CLI leaves a verification error unwrapped; wrapped, it still reads as verification.
    for (const error of [
      new VerificationReadError(conflict(1205)),
      new ApplyBatchError(new VerificationReadError(conflict(1205))),
    ]) {
      const report = lockConflictReport(error);
      assert.equal(report?.exitCode, 76);
      assert.match(
        report?.message ?? "",
        /while verifying; retryable\. Every batch that ran committed/,
      );
      assert.match(
        report?.message ?? "",
        /--resume in place of --apply: it applies any pending batches, then verifies/,
      );
      assert.doesNotMatch(report?.message ?? "", /wrote nothing/);
    }
  });
  void test("any other error is not a lock conflict", () => {
    assert.equal(lockConflictReport(new ApplyBatchError(new Error("refused"))), null);
    assert.equal(lockConflictReport(Object.assign(new Error("dup"), { errno: 1062 })), null);
    assert.equal(lockConflictReport("text"), null);
  });
});

void describe("export parsing", () => {
  void test("accepts a complete export and reports its sha256", () => {
    const text = novemberExportText();
    const parsed = parseRailsAccessExport(text);
    assert.equal(parsed.users.length, 16);
    assert.equal(parsed.sha256, createHash("sha256").update(text).digest("hex"));
  });

  void test("refuses a truncated export (no manifest)", () => {
    const lines = novemberExportLines();
    assert.throws(() => parseRailsAccessExport(lines.slice(0, -1).join("\n")), RailsExportError);
  });

  void test("refuses an export whose counts disagree with its manifest", () => {
    const lines = novemberExportLines();
    const withoutAPurchase = [...lines.slice(0, -2), lines.at(-1) ?? ""].join("\n");
    assert.throws(
      () => parseRailsAccessExport(withoutAPurchase),
      /manifest says 4 backing_grant lines but the file has 3/,
    );
  });

  void test("refuses data after the manifest; a dangling user reference is a held orphan", () => {
    const lines = novemberExportLines();
    assert.throws(
      () => parseRailsAccessExport([...lines, lines[0]].join("\n")),
      /after the manifest/,
    );
    const noUser109 = lines.filter((value) => !value.includes('"railsUserId":"109","email"'));
    const manifest = (noUser109.at(-1) ?? "").replace('"user":16', '"user":15');
    const orphaned = parseRailsAccessExport([...noUser109.slice(0, -1), manifest].join("\n"));
    assert.deepEqual(orphaned.orphanRailsUserIds, ["109"]);
  });

  void test("treats Rails timestamps without an offset as UTC", () => {
    assert.equal(railsTimestampToIso("2026-08-01 00:00:00"), "2026-08-01T00:00:00.000Z");
    assert.equal(railsTimestampToIso("2026-08-01T00:00:00.5"), "2026-08-01T00:00:00.500Z");
    assert.equal(railsTimestampToIso("2026-08-01T00:00:00+02:00"), "2026-07-31T22:00:00.000Z");
    assert.equal(railsTimestampToIso(null), null);
    assert.equal(railsTimestampToIso("2026-12-31T00:00:00Z"), "2026-12-31T00:00:00.000Z");
  });

  void test("expiries past MySQL's 2038 limit mean no expiry, as in July", () => {
    assert.equal(mysqlExpiryOrNull("2099-01-01T00:00:00.000Z"), null);
    assert.equal(mysqlExpiryOrNull("2030-01-01T00:00:00.000Z"), "2030-01-01T00:00:00.000Z");
  });

  void test("ids match the July projection's hashing", () => {
    assert.equal(projectionIds.user("101"), ids.user("101"));
    assert.equal(projectionIds.organization("7001"), ids.org("7001"));
    assert.equal(projectionIds.membership("8001"), ids.membership("8001"));
  });
});

/** Who gets which address. */
const addressMoves = (ops: readonly DeltaOp[]) =>
  ops.flatMap((op) => (op.kind === "user_email_update" ? [[op.userId, op.email]] : []));

void describe("delta rules (pure, July snapshot vs November export)", () => {
  const railsExport = parseRailsAccessExport(novemberExportText());
  const analysis: DeltaAnalysis = analyze(railsExport, julySnapshot(), NOW_MS);
  const { ops } = analysis.plan;

  void test("change classes match the matrix", () => {
    assert.deepEqual(classCounts(ops), EXPECTED_CLASSES);
  });

  void test("July subscription rows acquire a boundary; unchanged memberships produce no ops", () => {
    for (const id of [ids.subOrgEntitlement("9004", "7004"), ids.seatEntitlement("9004", "8005")]) {
      const op = opFor(ops, "entitlement_update", id);
      assert.ok(op && op.kind === "entitlement_update", id);
      assert.equal(op.entitlement.expiresAt, "2026-12-31T00:00:00.000Z");
    }
    assert.equal(
      ops.some((op) => op.key.endsWith(`:${ids.membership("8004")}`)),
      false,
    );
  });

  void test("renewed user: old lenient row gains the paid-through boundary and law", () => {
    const op = opFor(ops, "entitlement_update", ids.seatEntitlement("9001", "8001"));
    assert.ok(op && op.kind === "entitlement_update");
    assert.ok(op.reasons.includes("expires_at_earlier"));
    assert.equal(op.entitlement.expiresAt, "2026-12-31T00:00:00.000Z");
    assert.equal(op.entitlement.metadata["currentPeriodEnd"], "2026-12-31T00:00:00.000Z");
  });

  void test("past_due loses subscription access under ADR-0008", () => {
    assert.ok(opFor(ops, "entitlement_revoke", ids.seatEntitlement("9010", "8010")));
    const shadow = analysis.after.users.find((user) => user.cbUserId === ids.user("110"));
    assert.equal(shadow?.underGrant.length ?? 0, 0);
    assert.equal(shadow?.cbSays["all_access"], undefined);
  });

  void test("cancelled user and removed seat are revoked; their seat flags are cleared", () => {
    for (const id of [
      ids.subOrgEntitlement("9002", "7002"),
      ids.seatEntitlement("9002", "8002"),
      ids.seatEntitlement("9004", "8007"),
    ]) {
      assert.ok(opFor(ops, "entitlement_revoke", id), id);
    }
    assert.ok(opFor(ops, "membership_revoke", ids.membership("8002")));
    assert.ok(opFor(ops, "membership_revoke", ids.membership("8007")));
  });

  void test("new paying user, team seat, lifetime role and lifetime purchase are granted", () => {
    assert.ok(opFor(ops, "user_create", ids.user("103")));
    assert.ok(opFor(ops, "entitlement_grant", ids.seatEntitlement("9003", "8003")));
    assert.ok(opFor(ops, "entitlement_grant", ids.seatEntitlement("9004", "8006")));
    const lifetime = opFor(
      ops,
      "entitlement_grant",
      ids.roleEntitlement("lifetime_subscriber", "108"),
    );
    assert.ok(lifetime && lifetime.kind === "entitlement_grant");
    assert.equal(lifetime.entitlement.entitlementType, "egghead_lifetime_access");
    const purchase = opFor(ops, "entitlement_grant", ids.purchaseEntitlement("6001"));
    assert.ok(purchase && purchase.kind === "entitlement_grant");
    assert.equal(purchase.entitlement.expiresAt, null);
  });

  void test("a beta signup is linked by email, case-insensitively, not duplicated", () => {
    const link = opFor(ops, "user_link", CB_NATIVE_LINK_USER);
    assert.ok(link && link.kind === "user_link");
    assert.equal(link.railsUserId, "111");
    const grant = opFor(ops, "entitlement_grant", ids.purchaseEntitlement("6002"));
    assert.ok(grant && grant.kind === "entitlement_grant");
    assert.equal(grant.entitlement.userId, CB_NATIVE_LINK_USER);
  });

  void test("CourseBuilder-native and quarantine rows are never touched", () => {
    for (const id of [STRIPE_NATIVE_ENTITLEMENT, QUARANTINE_ENTITLEMENT]) {
      assert.equal(
        ops.some((op) => op.key.endsWith(`:${id}`)),
        false,
        id,
      );
    }
    const native = analysis.after.users.find((user) => user.cbUserId === CB_NATIVE_STRIPE_USER);
    assert.equal(native, undefined, "a user with only CourseBuilder grants is out of shadow scope");
  });

  void test("bulk purchases grant nothing", () => {
    assert.equal(
      ops.some((op) => op.key.endsWith(`:${ids.purchaseEntitlement("6003")}`)),
      false,
    );
    assert.equal(analysis.plan.expected.policy.bulkPlaylistPurchases, 1);
  });

  void test("shadow: before shows the drift, after the simulated apply shows none, and the plan converges", () => {
    assert.equal(analysis.before.summary.underGrantUsers, 9); // trialing 115 no longer grants
    assert.equal(analysis.before.summary.overGrantUsers, 3); // 102, 107, past_due 110
    assert.equal(analysis.after.summary.underGrantUsers, 0);
    assert.equal(analysis.after.summary.overGrantUsers, 0);
    assert.equal(analysis.remainingAfterSimulation, 0);
  });

  void test("receipt: counts per class, at most 20 samples without emails, and a passing gate", () => {
    const receipt = buildReceipt(railsExport, analysis, CTX);
    assert.equal(receipt.changes.total, EXPECTED_TOTAL);
    assert.equal(receipt.changes.byClass["entitlement_revoke"], 5);
    assert.ok(receipt.samples.length <= 20);
    assert.equal(new Set(receipt.samples.map((sample) => sample["kind"])).size, 9);
    assert.equal(JSON.stringify(receipt).includes("@example.test"), false);
    assert.deepEqual(receipt.gate, { pass: true, failures: [] });
    assert.equal(receipt.identity.created, 6);
    assert.deepEqual(receipt.identity.skippedGrantless, {
      users: 2,
      organizations: 1,
      memberships: 1,
      sampleRailsUserIds: ["113", "115"],
      sampleRailsAccountIds: ["7014"],
      sampleRailsAccountUserIds: [],
    });
  });

  void test("receipt forecasts holder losses without counting organization and seat twice", () => {
    const loss = buildReceipt(railsExport, analysis, CTX).subscriptionBoundaryLoss;
    assert.equal(loss.currentSubscriptionHolders, 5);
    assert.equal(loss.losingHolders, 3);
    assert.equal(loss.retainedHolders, 2);
    assert.deepEqual(loss.byReason.boundary_passed, {
      holders: 1,
      sampleRailsSubscriptionIds: ["9010"],
    });
    assert.deepEqual(loss.byReason.no_seat, { holders: 1, sampleRailsSubscriptionIds: ["9004"] });
    assert.deepEqual(loss.byReason.subscription_missing, {
      holders: 1,
      sampleRailsSubscriptionIds: ["9002"],
    });
    assert.equal(JSON.stringify(loss).includes("@"), false);
  });

  void test("shadow compare for one user: Rails says X, CourseBuilder says Y", () => {
    const context = {
      railsUserIdByEmailKey: new Map(
        railsExport.users.map((user) => [emailUniquenessKey(user.email), user.railsUserId]),
      ),
      cbUserIdByEmailKey: new Map<string, string>(),
    };
    const before102 = findUserShadow(analysis.before, ids.user("102"), context, emailUniquenessKey);
    assert.deepEqual(before102?.overGrant, ["all_access"]);
    assert.deepEqual(before102?.railsSays, {});
    const before109 = findUserShadow(
      analysis.before,
      "u109@example.test",
      context,
      emailUniquenessKey,
    );
    assert.deepEqual(before109?.underGrant, ["sellable:Playlist:555"]);
    const after109 = findUserShadow(analysis.after, "109", context, emailUniquenessKey);
    assert.deepEqual(after109?.underGrant, []);
  });

  void test("identity conflict: Rails email held by another Rails user's account holds access and fails the gate", () => {
    const snapshot = julySnapshot();
    const conflicted: CbSnapshot = {
      ...snapshot,
      users: [
        ...snapshot.users,
        {
          id: "cb-other",
          email: "u109@example.test",
          legacyRailsUserId: "999",
          matchedExportEmails: [],
        },
      ],
    };
    const conflictAnalysis = analyze(railsExport, conflicted, NOW_MS);
    assert.equal(opFor(conflictAnalysis.plan.ops, "user_create", ids.user("109")), undefined);
    assert.equal(conflictAnalysis.after.summary.missingIdentityUsers, 1);
    const receipt = buildReceipt(railsExport, conflictAnalysis, CTX);
    assert.equal(receipt.gate.pass, false);
    assert.deepEqual(receipt.identity["unresolved:email_owned_by_other_rails_user"], 1);
  });

  void test("an unresolved Rails user's existing grant is held, not revoked", () => {
    const snapshot = julySnapshot();
    const lines = novemberExportLines().map((value) =>
      value.includes('"railsUserId":"105","email"')
        ? value.replace('"u105@example.test"', '""')
        : value,
    );
    // 105's CB user no longer carries the legacy id (say, edited by hand) and Rails lost the email.
    const unlinked: CbSnapshot = {
      ...snapshot,
      users: snapshot.users.filter((user) => user.id !== ids.user("105")),
    };
    const held = analyze(parseRailsAccessExport(lines.join("\n")), unlinked, NOW_MS);
    assert.equal(
      opFor(held.plan.ops, "entitlement_revoke", ids.seatEntitlement("9004", "8005")),
      undefined,
    );
    assert.equal(held.plan.revokeHeldForIdentity, 1);
    // #7: the seat flag on 8005 is held too; clearing it would cut org-level access.
    assert.equal(opFor(held.plan.ops, "membership_revoke", ids.membership("8005")), undefined);
    assert.equal(held.plan.membershipRevokeHeldForIdentity, 1);
  });

  void test("already-linked blank sources remain unresolved and cannot mutate users, seats or grants", () => {
    [null, "", " \t\r\n", "\0\v\f"].forEach((email) => {
      const snapshot = julySnapshot();
      const held = analyze(exportWithEmail("105", email), snapshot, NOW_MS);
      assert.deepEqual(held.plan.identities.get("105"), {
        kind: "unresolved",
        reason: "empty_email",
      });
      const simulated = simulateApply(snapshot, held.plan.ops, NOW_ISO);
      assert.deepEqual(
        simulated.users.find((row) => row.id === ids.user("105")),
        snapshot.users.find((row) => row.id === ids.user("105")),
      );
      assert.deepEqual(
        simulated.memberships.filter((row) => row.userId === ids.user("105")),
        snapshot.memberships.filter((row) => row.userId === ids.user("105")),
      );
      assert.deepEqual(
        simulated.entitlements.filter((row) => row.userId === ids.user("105")),
        snapshot.entitlements.filter((row) => row.userId === ids.user("105")),
      );
    });
  });

  void test("basic legacy role survives, but trialing creates no grantless membership", () => {
    const basic = opFor(ops, "entitlement_grant", ids.basicEntitlement("114"));
    assert.ok(basic && basic.kind === "entitlement_grant");
    assert.equal(basic.entitlement.entitlementType, "egghead_basic_legacy_access");
    const roleMember = opFor(ops, "membership_create", ids.roleMembership("7014", "115"));
    assert.equal(roleMember, undefined);
    const seat = ops.find(
      (op) =>
        op.kind === "entitlement_grant" &&
        op.entitlement.organizationMembershipId === ids.roleMembership("7014", "115"),
    );
    assert.equal(seat, undefined);
  });

  void test("two enabled subscriptions on one account share one membership", () => {
    assert.ok(opFor(ops, "entitlement_grant", ids.subOrgEntitlement("9011", "7001")));
    assert.ok(opFor(ops, "entitlement_grant", ids.seatEntitlement("9011", "8001")));
    assert.equal(
      ops.some((op) => op.key.endsWith(`:${ids.membership("8001")}`)),
      false,
    );
  });

  void test("a purchase without a sellable is counted, not projected", () => {
    assert.equal(analysis.plan.expected.policy.purchasesWithoutSellable, 1);
  });

  void test("another Skill Recordings site's purchase grants nothing on egghead", () => {
    // Rails is multi-tenant: Epic React (109), Just JavaScript (181) and the
    // others share sellable_purchases. Only egghead's applications grant.
    const tenantLines = (railsUserId: string, sellableId: string, applicationId: string | null) =>
      learnerLines(railsUserId, `u${railsUserId}@example.test`, sellableId).map((line) =>
        line.includes('"kind":"purchase"')
          ? line.replace(
              '"railsApplicationId":"10"',
              `"railsApplicationId":${JSON.stringify(applicationId)}`,
            )
          : line,
      );
    const tenantExport = exportWith([
      ...tenantLines("150", "800", "109"),
      ...tenantLines("151", "801", "181"),
      ...tenantLines("152", "802", "10"),
      ...tenantLines("153", "803", null),
    ]);
    const tenant = analyze(tenantExport, julySnapshot(), NOW_MS);
    const grantsFor = (railsUserId: string) =>
      tenant.plan.ops.filter(
        (op) =>
          op.kind === "entitlement_grant" &&
          op.entitlement.metadata?.["railsUserId"] === railsUserId,
      ).length;
    assert.equal(grantsFor("150"), 0);
    assert.equal(grantsFor("151"), 0);
    assert.equal(grantsFor("152"), 1);
    assert.equal(grantsFor("153"), 1);
    assert.equal(tenant.plan.expected.policy.otherTenantPurchases, 2);
  });

  void test("the export SQL filters sellable purchases to the same egghead applications", () => {
    // Users are exported only when a granting line references them, so the SQL
    // filter keeps other sites' buyers out of the export entirely.
    const sql = readFileSync(new URL("./sql/rails-access-export.sql", import.meta.url), "utf8");
    const match = sql.match(/sp\.application_id IS NULL OR sp\.application_id IN \(([^)]*)\)/);
    assert.ok(match, "export SQL must filter sellable_purchases by application_id");
    const sqlIds = (match[1] ?? "")
      .split(",")
      .map((id) => id.trim())
      .toSorted();
    assert.deepEqual(sqlIds, [...EGGHEAD_RAILS_APPLICATION_IDS].toSorted());
  });

  void test("#11: an owned purchase that expired by export time is an expire, not a revoke", () => {
    const op = opFor(ops, "entitlement_expire", ids.purchaseEntitlement("6009"));
    assert.ok(op);
    assert.equal(opFor(ops, "entitlement_revoke", ids.purchaseEntitlement("6009")), undefined);
    assert.equal(analysis.largeRevoke.entitlementRevokes, 5);
    assert.equal(analysis.largeRevoke.datesMovedEarlier, 4, "July's open account rows get an end");
    assert.equal(analysis.largeRevoke.revokes, 11, "plus those and the two seat-flag clears");
  });

  void test("#11: many expired purchases do not trip the revoke alarm", () => {
    const snapshot = julySnapshot();
    const expired = Array.from({ length: 80 }, (_, index) => ({
      id: `eh_entitlement_expired_${index}`,
      entitlementType: "egghead_playlist_access",
      userId: ids.user("101"),
      organizationId: null,
      organizationMembershipId: null,
      sourceType: "rails_sellable_purchase",
      sourceId: `expired-${index}`,
      metadata: { sellableType: "Playlist", sellableId: `8${index}` },
      expiresAt: "2026-10-01T00:00:00.000Z",
      deletedAt: null,
    }));
    const result = analyze(
      railsExport,
      { ...snapshot, entitlements: [...snapshot.entitlements, ...expired] },
      NOW_MS,
    );
    assert.equal(classCounts(result.plan.ops)["entitlement_expire"], 81);
    assert.equal(result.largeRevoke.tripped, false);
  });

  void test("#10: a seat flag on an org that also holds CourseBuilder grants is held and fails the gate", () => {
    const snapshot = julySnapshot();
    const native: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements,
        {
          id: "stripe_ent_team_7004",
          entitlementType: "egghead_all_access_subscription",
          userId: null,
          organizationId: ids.org("7004"),
          organizationMembershipId: null,
          sourceType: "stripe_subscription",
          sourceId: "local-team-sub",
          metadata: {},
          expiresAt: "2026-12-31T00:00:00.000Z",
          deletedAt: null,
        },
      ],
    };
    const held = analyze(railsExport, native, NOW_MS);
    assert.equal(opFor(held.plan.ops, "membership_revoke", ids.membership("8007")), undefined);
    assert.equal(held.plan.membershipFlagHeldForNativeOrganization, 1);
    const receipt = buildReceipt(railsExport, held, CTX);
    assert.equal(receipt.policy.membershipFlagHeldForNativeOrganization, 1);
    assert.equal(receipt.gate.pass, false, "107 stays over-granted through the Rails org row");
  });

  void test("#14: losing account_member while staying in account_users is one update, not update plus revoke", () => {
    // Rails derives 105's `pro` from the seat, so losing it drops the pro line.
    const lines = novemberData()
      .filter((value) => value !== JSON.stringify(proHolder("105")))
      .map((value) =>
        value.includes('"railsAccountSubscriptionId":"9004"')
          ? value.replace(
              '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":true',
              '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":false',
            )
          : value,
      );
    const result = analyze(parseRailsAccessExport(exportText(lines)), julySnapshot(), NOW_MS);
    const update = opFor(result.plan.ops, "membership_update", ids.membership("8005"));
    assert.ok(update && update.kind === "membership_update");
    assert.equal(update.membership.fields["hasAccountMemberRole"], false);
    assert.equal(opFor(result.plan.ops, "membership_revoke", ids.membership("8005")), undefined);
    assert.ok(opFor(result.plan.ops, "entitlement_revoke", ids.seatEntitlement("9004", "8005")));
    assert.equal(result.after.summary.overGrantUsers, 0);
  });

  void test("#9: identity pairs emails MySQL's collation calls equal", () => {
    const railsWithStraße = exportWith(straßeLines());
    const snapshot = julySnapshot();
    const paired: CbSnapshot = {
      ...snapshot,
      users: [
        ...snapshot.users,
        {
          id: "cb-strasse",
          email: "strasse@example.test",
          legacyRailsUserId: null,
          matchedExportEmails: ["straße@example.test"],
        },
      ],
    };
    const result = analyze(railsWithStraße, paired, NOW_MS);
    const link = opFor(result.plan.ops, "user_link", "cb-strasse");
    assert.ok(link && link.kind === "user_link");
    assert.equal(link.railsUserId, "130");
    assert.equal(opFor(result.plan.ops, "user_create", ids.user("130")), undefined);
  });

  void test("#12: the analysis clock defaults to the export's exportedAt", () => {
    assert.equal(analysisClockMs(railsExport, null), Date.parse("2026-11-19T11:00:00.000Z"));
    assert.equal(analysisClockMs(railsExport, 5), 5);
  });

  void test("#8: --apply refuses without the reviewed plan sha, on drift, or on a failing gate", () => {
    const sha = planSha256(analysis.plan.ops);
    const exportedAtMs = Date.parse(railsExport.manifest.exportedAt);
    const base = {
      expectPlan: sha,
      reviewedPlan: {
        planSha256: sha,
        exportSha256: railsExport.sha256,
        database: "db_test",
        hostSha256: hostSha256("db.example.test"),
        databaseUserSha256: databaseUserSha256("branch-user"),
      },
      exportSha256: railsExport.sha256,
      database: "db_test",
      hostSha256: hostSha256("db.example.test"),
      databaseUserSha256: databaseUserSha256("branch-user"),
      exportedAtMs,
      nowMs: exportedAtMs + 30 * 60_000,
      maxExportAgeMs: 2 * 3_600_000,
      exhaustedCapturedAtMs: null,
      freshPlanSha256: sha,
      keptForWriter: { reviewed: "k", now: "k" },
      keyMark: { reviewed: "m", now: "m" },
      gate: { pass: true, failures: [] },
    };
    assert.deepEqual(applyRefusals(base), []);
    for (const [keyMark, why] of [
      [{ reviewed: null, now: "m" }, /older version, without a mark of the block list's key/],
      [{ reviewed: null, now: null }, /older version, without a mark of the block list's key/],
      [{ reviewed: "m", now: "other" }, /isn't the key the reviewed dry run/],
      [{ reviewed: "m", now: null }, /isn't the key the reviewed dry run/],
    ] as const) {
      const [refusal, ...more] = applyRefusals({ ...base, keyMark });
      assert.match(refusal ?? "", why);
      assert.deepEqual(more, []);
    }
    assert.match(applyRefusals({ ...base, expectPlan: undefined }).join(), /--expect-plan/);
    assert.match(applyRefusals({ ...base, expectPlan: "other" }).join(), /does not match/);
    assert.match(applyRefusals({ ...base, freshPlanSha256: "drift" }).join(), /changed since/);
    assert.match(
      applyRefusals({ ...base, gate: { pass: false, failures: ["1 users under-granted"] } }).join(),
      /gate: 1 users under-granted/,
    );
    assert.match(applyRefusals({ ...base, database: "other_test" }).join(), /targets db_test/);
  });

  void test("#2.9: --apply refuses a plan reviewed as another database user on the same host", () => {
    const sha = planSha256(analysis.plan.ops);
    const host = hostSha256("aws.connect.example.test");
    const refusals = applyRefusals({
      expectPlan: sha,
      reviewedPlan: {
        planSha256: sha,
        exportSha256: railsExport.sha256,
        database: "egghead",
        hostSha256: host,
        databaseUserSha256: databaseUserSha256("branch-user"),
      },
      exportSha256: railsExport.sha256,
      database: "egghead",
      hostSha256: host,
      databaseUserSha256: databaseUserSha256("main-user"),
      exportedAtMs: NOW_MS,
      nowMs: NOW_MS,
      maxExportAgeMs: 3_600_000,
      exhaustedCapturedAtMs: null,
      freshPlanSha256: sha,
      keptForWriter: { reviewed: "k", now: "k" },
      keyMark: { reviewed: "m", now: "m" },
      gate: { pass: true, failures: [] },
    });
    assert.equal(refusals.length, 1);
    assert.match(refusals.join(), /different database user/);
    assert.notEqual(databaseUserSha256("Branch-User"), databaseUserSha256("branch-user"));
  });

  void test("#14: --apply refuses a plan made against another host with the same database name", () => {
    const sha = planSha256(analysis.plan.ops);
    const host = hostSha256("beta.example.test");
    const refusals = applyRefusals({
      expectPlan: sha,
      reviewedPlan: {
        planSha256: sha,
        exportSha256: railsExport.sha256,
        database: "db",
        hostSha256: host,
        databaseUserSha256: "u",
      },
      exportSha256: railsExport.sha256,
      database: "db",
      hostSha256: hostSha256("production.example.test"),
      databaseUserSha256: "u",
      exportedAtMs: NOW_MS,
      nowMs: NOW_MS,
      maxExportAgeMs: 3_600_000,
      exhaustedCapturedAtMs: null,
      freshPlanSha256: sha,
      keptForWriter: { reviewed: "k", now: "k" },
      keyMark: { reviewed: "m", now: "m" },
      gate: { pass: true, failures: [] },
    });
    assert.deepEqual(refusals, ["the saved plan was computed against a different database host"]);
    assert.notEqual(host, "beta.example.test", "the plan stores a hash, not the host");
  });

  void test("#16: --apply refuses an export older than --max-export-age, or from the future", () => {
    const sha = planSha256(analysis.plan.ops);
    const base = {
      expectPlan: sha,
      reviewedPlan: {
        planSha256: sha,
        exportSha256: railsExport.sha256,
        database: "db",
        hostSha256: "h",
        databaseUserSha256: "u",
      },
      exportSha256: railsExport.sha256,
      database: "db",
      hostSha256: "h",
      databaseUserSha256: "u",
      exportedAtMs: NOW_MS,
      maxExportAgeMs: 2 * 3_600_000,
      exhaustedCapturedAtMs: null,
      freshPlanSha256: sha,
      keptForWriter: { reviewed: "k", now: "k" },
      keyMark: { reviewed: "m", now: "m" },
      gate: { pass: true, failures: [] },
    };
    assert.deepEqual(applyRefusals({ ...base, nowMs: NOW_MS + 119 * 60_000 }), []);
    assert.match(
      applyRefusals({ ...base, nowMs: NOW_MS + 121 * 60_000 }).join(),
      /121 minutes old, over --max-export-age 120 minutes/,
    );
    assert.match(applyRefusals({ ...base, nowMs: NOW_MS - 3_600_000 }).join(), /in the future/);
    assert.equal(parseDurationMs("2h"), 7_200_000);
    assert.equal(parseDurationMs("90m"), 5_400_000);
    assert.equal(parseDurationMs("soon"), null);
  });

  void test("#8: two Rails users the email collation treats as one are a conflict, not two creates", () => {
    const twins = exportWith([
      ...learnerLines("130", "straße@example.test", "600"),
      ...learnerLines("131", "strasse@example.test", "601"),
    ]);
    // Without the column's weights the JS key misses ß = ss: both would be creates,
    // and the second would collide on apply forever.
    const naive = analyze(twins, julySnapshot(), NOW_MS);
    assert.ok(opFor(naive.plan.ops, "user_create", ids.user("130")));
    assert.ok(opFor(naive.plan.ops, "user_create", ids.user("131")));

    const weighted: CbSnapshot = {
      ...julySnapshot(),
      exportEmailKeys: { "straße@example.test": "AB12", "strasse@example.test": "AB12" },
    };
    const result = analyze(twins, weighted, NOW_MS);
    assert.ok(
      opFor(result.plan.ops, "user_create", ids.user("130")),
      "lower Rails id keeps the email",
    );
    assert.equal(opFor(result.plan.ops, "user_create", ids.user("131")), undefined);
    assert.deepEqual(result.plan.identities.get("131"), {
      kind: "unresolved",
      reason: "duplicate_rails_email",
    });
    const receipt = buildReceipt(twins, result, CTX);
    assert.equal(receipt.identityConflicts.duplicateEmail, 1);
    assert.equal(receipt.gate.pass, false);
    assert.match(receipt.gate.failures.join(), /1 identity conflicts/);
  });

  void test("#9: a Rails email change after July becomes user_email_update (Rails wins until the flip)", () => {
    const renamed = exportWithEmail("101", "renamed101@example.test");
    const result = analyze(renamed, julySnapshot(), NOW_MS);
    const op = opFor(result.plan.ops, "user_email_update", ids.user("101"));
    assert.ok(op && op.kind === "user_email_update");
    assert.equal(op.email, "renamed101@example.test");
    assert.equal(op.previousEmail, "u101@example.test");
    assert.equal(result.remainingAfterSimulation, 0);
    const receipt = buildReceipt(renamed, result, CTX);
    assert.equal(receipt.changes.byClass["user_email_update"], 1);
    assert.equal(receipt.identity["matched:email_update"], 1);
    assert.equal(receipt.gate.pass, true);
    assert.doesNotMatch(JSON.stringify(receipt.samples), /renamed101/, "no emails in the receipt");

    // A case-only change is the same email under the collation: no update.
    const recased = analyze(exportWithEmail("101", "U101@Example.test"), julySnapshot(), NOW_MS);
    assert.equal(opFor(recased.plan.ops, "user_email_update", ids.user("101")), undefined);
  });

  void test("a recorded email change is never undone: the update is held, access stays, and the gate fails", () => {
    const renamed = exportWithEmail("101", "renamed101@example.test");
    const result = analyze(
      renamed,
      { ...julySnapshot(), movedOffExportEmail: [ids.user("101")] },
      NOW_MS,
    );
    assert.equal(opFor(result.plan.ops, "user_email_update", ids.user("101")), undefined);
    assert.equal(result.remainingAfterSimulation, 0);
    const receipt = buildReceipt(renamed, result, CTX);
    assert.equal(receipt.identityConflicts.emailUpdateHeld, 1);
    assert.equal(receipt.gate.pass, false);
    assert.equal(result.after.summary.underGrantUsers, 0, "101 keeps access by legacy id");
  });

  void test("#9: an email update onto an address another user holds is held and fails the gate", () => {
    const renamed = exportWithEmail("101", "taken@example.test");
    const snapshot = julySnapshot();
    const taken: CbSnapshot = {
      ...snapshot,
      users: [
        ...snapshot.users,
        {
          id: "cb-taken",
          email: "taken@example.test",
          legacyRailsUserId: null,
          matchedExportEmails: ["taken@example.test"],
        },
      ],
    };
    const result = analyze(renamed, taken, NOW_MS);
    assert.equal(opFor(result.plan.ops, "user_email_update", ids.user("101")), undefined);
    assert.equal(opFor(result.plan.ops, "user_link", "cb-taken"), undefined);
    const receipt = buildReceipt(renamed, result, CTX);
    assert.equal(receipt.identityConflicts.emailUpdateHeld, 1);
    assert.equal(receipt.identity["matched:email_update_held"], 1);
    assert.equal(receipt.gate.pass, false);
    assert.equal(result.after.summary.underGrantUsers, 0, "101 keeps access by legacy id");
  });

  void test("#8: backed pro holders are granted on their backing", () => {
    const gift = opFor(
      ops,
      "entitlement_grant",
      ids.backingEntitlement("rails_gift", "7701", "120"),
    );
    assert.ok(gift && gift.kind === "entitlement_grant");
    assert.equal(gift.entitlement.entitlementType, "egghead_all_access_subscription");
    assert.equal(
      gift.entitlement.expiresAt,
      "2027-03-01T00:00:00.000Z",
      "a gift ends on its own clock",
    );
    assert.equal(gift.entitlement.metadata["accessLaw"], "gift_expires_at_v1");
    const managed = opFor(
      ops,
      "entitlement_grant",
      ids.backingEntitlement("rails_managed_subscription", "7702", "121"),
    );
    assert.ok(managed && managed.kind === "entitlement_grant");
    assert.equal(
      managed.entitlement.expiresAt,
      "2027-01-01T00:00:00.000Z",
      "paid to December 1, plus 30 days",
    );
    assert.equal(managed.entitlement.metadata["currentPeriodEnd"], "2026-12-01T00:00:00.000Z");
    const legacy = opFor(
      ops,
      "entitlement_grant",
      ids.backingEntitlement("rails_legacy_subscription", "7703", "122"),
    );
    assert.ok(legacy && legacy.kind === "entitlement_grant");
    assert.equal(
      legacy.entitlement.expiresAt,
      null,
      "lenient: the stale period end is metadata only",
    );
    assert.equal(legacy.entitlement.metadata["currentPeriodEnd"], "2026-11-01T00:00:00.000Z");

    const receipt = buildReceipt(railsExport, analysis, CTX);
    assert.deepEqual(receipt.backingGrants.bySourceType, {
      rails_gift: 1,
      rails_managed_subscription: 1,
      rails_legacy_subscription: 1,
      rails_bare_pro_active: 0,
    });
    assert.equal(receipt.backingGrants.legacySubscriptionsPastPeriodEnd, 1);
    assert.deepEqual(receipt.backingGrants.backedWithoutPro, {
      rails_gift: 0,
      rails_managed_subscription: 2,
      rails_legacy_subscription: 1,
    });
    assert.equal(receipt.proCrossCheck.bareProHolders.count, 0);
    assert.equal(receipt.proCrossCheck.railsProHolders, 11);
    assert.deepEqual(receipt.proCrossCheck.exportHasRailsLacksSample, []);
    assert.equal(receipt.gate.pass, true);
    assert.equal(analysis.after.summary.underGrantUsers, 0);
  });

  void test("#8: an expired gift grants nothing and is not held: its July row expires", () => {
    const snapshot = julySnapshot();
    const expired: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements,
        {
          id: ids.backingEntitlement("rails_gift", "7799", "101"),
          entitlementType: "egghead_all_access_subscription",
          userId: ids.user("101"),
          organizationId: null,
          organizationMembershipId: null,
          sourceType: "rails_gift",
          sourceId: "7799:101",
          metadata: { railsUserId: "101" },
          expiresAt: "2026-10-01T00:00:00.000Z",
          deletedAt: null,
        },
      ],
    };
    const result = analyze(railsExport, expired, NOW_MS);
    assert.ok(
      opFor(
        result.plan.ops,
        "entitlement_expire",
        ids.backingEntitlement("rails_gift", "7799", "101"),
      ),
    );
    assert.equal(buildReceipt(railsExport, result, CTX).proCrossCheck.bareProHolders.count, 0);
  });

  void test("#8: bare pro is a held list of ids; accepting it binds the exact set", () => {
    const bare = exportWith([JSON.stringify(proHolder("130")), JSON.stringify(proHolder("131"))]);
    const bareAnalysis = analyze(bare, julySnapshot(), NOW_MS);
    const failing = buildReceipt(bare, bareAnalysis, CTX);
    assert.deepEqual(failing.proCrossCheck.bareProHolders.railsUserIds, ["130", "131"]);
    assert.equal(failing.proCrossCheck.bareProHolders.sha256, railsIdListSha256(["131", "130"]));
    assert.equal(failing.gate.pass, false);
    assert.match(failing.gate.failures.join(), /2 bare pro holders/);
    const sha = failing.proCrossCheck.bareProHolders.sha256;
    assert.equal(buildReceipt(bare, bareAnalysis, ctx({ acceptBarePro: sha })).gate.pass, true);
    // A same-size swap of who is bare does not pass on the old acceptance.
    const swapped = exportWith([
      JSON.stringify(proHolder("130")),
      JSON.stringify(proHolder("132")),
    ]);
    assert.equal(
      buildReceipt(swapped, analyze(swapped, julySnapshot(), NOW_MS), ctx({ acceptBarePro: sha }))
        .gate.pass,
      false,
    );
    // A pro holder with a special role, seat or backing is never on the list.
    assert.deepEqual(
      buildReceipt(railsExport, analysis, CTX).proCrossCheck.bareProHolders.railsUserIds,
      [],
    );
  });

  void test("#8: a backed source type that more than doubles since the previous run alarms", () => {
    const counts = { rails_gift: 1, rails_managed_subscription: 1, rails_legacy_subscription: 1 };
    assert.equal(buildReceipt(railsExport, analysis, ctx({}, counts)).gate.pass, true);
    const grown = buildReceipt(railsExport, analysis, ctx({}, { ...counts, rails_gift: 0 }));
    assert.equal(grown.gate.pass, false);
    assert.match(grown.gate.failures.join(), /rails_gift grew from 0 to 1/);
    assert.equal(
      buildReceipt(
        railsExport,
        analysis,
        ctx({ allowBackingGrowth: true }, { ...counts, rails_gift: 0 }),
      ).gate.pass,
      true,
    );
  });

  void test("#11: an X->Y move then a new signup on X clears through an identity pass", () => {
    const lines = novemberData().map((value) =>
      value.includes('"railsUserId":"101","email"')
        ? value.replace('"u101@example.test"', '"moved101@example.test"')
        : value,
    );
    const chain = parseRailsAccessExport(
      exportText([...lines, ...learnerLines("140", "u101@example.test", "700")]),
    );
    // As the store reads it: 101's CourseBuilder email pairs with the export's
    // u101 line (now Rails user 140's address).
    const july = julySnapshot();
    const snapshot: CbSnapshot = {
      ...july,
      users: [
        ...july.users.filter((user) => user.id !== ids.user("101")),
        ...july.users
          .filter((user) => user.id === ids.user("101"))
          .map(
            (user): CbUser =>
              Object.assign({}, user, { matchedExportEmails: ["u101@example.test"] }),
          ),
      ],
    };
    const full = analyze(chain, snapshot, NOW_MS);
    assert.deepEqual(full.plan.identities.get("140"), {
      kind: "unresolved",
      reason: "email_owned_by_other_rails_user",
    });
    assert.equal(buildReceipt(chain, full, CTX).gate.pass, false);

    const identity = analyze(chain, snapshot, NOW_MS, { pass: "identity" });
    assert.deepEqual(
      identity.plan.ops.map((op) => op.kind),
      ["user_email_update", "user_link"],
    );
    const identityReceipt = buildReceipt(chain, identity, CTX);
    assert.equal(identityReceipt.pass, "identity");
    assert.equal(identityReceipt.gate.pass, true, identityReceipt.gate.failures.join());
    assert.deepEqual(identity.afterIdentityPass, {
      underGrantUsers: 0,
      overGrantUsers: 0,
      identityConflicts: 0,
      fullPlanOps: EXPECTED_TOTAL + 1, // 140's create and grant, minus the link
    });

    const moved = simulateApply(snapshot, identity.plan.ops, NOW_ISO);
    const replanned = analyze(chain, moved, NOW_MS);
    assert.ok(opFor(replanned.plan.ops, "user_create", ids.user("140")));
    assert.equal(buildReceipt(chain, replanned, CTX).gate.pass, true);
  });

  void test("an address one member leaves goes to another member only in a later plan", () => {
    const [leaves, takes] = [ids.user("101"), ids.user("105")];
    const freed = "u101@example.test";
    const chain = parseRailsAccessExport(
      exportText(
        novemberData().map((value) =>
          value.includes('"railsUserId":"101","email"')
            ? value.replace(`"${freed}"`, '"moved101@example.test"')
            : value.includes('"railsUserId":"105","email"')
              ? value.replace('"u105@example.test"', `"${freed}"`)
              : value,
        ),
      ),
    );
    const july = julySnapshot();
    const snapshot: CbSnapshot = {
      ...july,
      users: july.users.map(
        (user): CbUser =>
          user.id === leaves ? Object.assign({}, user, { matchedExportEmails: [freed] }) : user,
      ),
    };

    // Both passes move only the member who leaves, so no plan has the address belong to nobody
    // between two of its batches.
    const full = analyze(chain, snapshot, NOW_MS);
    const identity = analyze(chain, snapshot, NOW_MS, { pass: "identity" });
    assert.deepEqual(addressMoves(full.plan.ops), [[leaves, "moved101@example.test"]]);
    assert.deepEqual(addressMoves(identity.plan.ops), [[leaves, "moved101@example.test"]]);
    // And neither may be applied as it is: a person has to look at it first.
    assert.match(buildReceipt(chain, full, CTX).gate.failures.join(), /1 email updates held/);
    assert.match(
      buildReceipt(chain, identity, CTX).gate.failures.join(),
      /plan does not converge: 1 ops remain after simulation/,
    );
    const later = analyze(chain, simulateApply(snapshot, identity.plan.ops, NOW_ISO), NOW_MS);
    assert.deepEqual(addressMoves(later.plan.ops), [[takes, freed]]);
  });

  void test("#12: a held seat flag takes a named ruling: clear revokes it, keep accepts the over-grant", () => {
    const snapshot = julySnapshot();
    const native: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements,
        {
          id: "stripe_ent_team_7004",
          entitlementType: "egghead_all_access_subscription",
          userId: null,
          organizationId: ids.org("7004"),
          organizationMembershipId: null,
          sourceType: "stripe_subscription",
          sourceId: "local-team-sub",
          metadata: {},
          expiresAt: "2026-12-31T00:00:00.000Z",
          deletedAt: null,
        },
      ],
    };
    const held = analyze(railsExport, native, NOW_MS);
    const heldReceipt = buildReceipt(railsExport, held, CTX);
    assert.deepEqual(
      heldReceipt.heldSeatFlags.map((flag) => [flag.membershipId, flag.ruling]),
      [[ids.membership("8007"), null]],
    );
    assert.equal(heldReceipt.gate.pass, false);

    const seat = ids.membership("8007");
    const cleared = analyze(railsExport, native, NOW_MS, {
      seatFlagRulings: new Map([[seat, "clear"]]),
    });
    assert.ok(opFor(cleared.plan.ops, "membership_revoke", seat));
    assert.equal(buildReceipt(railsExport, cleared, CTX).gate.pass, true);

    const kept = analyze(railsExport, native, NOW_MS, {
      seatFlagRulings: new Map([[seat, "keep"]]),
    });
    assert.equal(opFor(kept.plan.ops, "membership_revoke", seat), undefined);
    const keptReceipt = buildReceipt(railsExport, kept, CTX);
    assert.equal(keptReceipt.overGrantAcceptedBySeatFlagKeep, 1);
    assert.equal(keptReceipt.gate.pass, true, keptReceipt.gate.failures.join());

    const stale = analyze(railsExport, native, NOW_MS, {
      seatFlagRulings: new Map([["eh_orgmem_not_held", "clear"]]),
    });
    assert.match(
      buildReceipt(railsExport, stale, CTX).gate.failures.join(),
      /not held: eh_orgmem_not_held/,
    );
  });

  void test("#14: the alarm counts access moves, seat clears by update and subscription expiries", () => {
    const snapshot = julySnapshot();
    const seat101 = ids.seatEntitlement("9001", "8001");
    const subscriptionRow = ids.subOrgEntitlement("9002", "7002");
    const moved: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements.filter((row) => row.id !== seat101 && row.id !== subscriptionRow),
        ...snapshot.entitlements
          .filter((row) => row.id === seat101)
          .map((row): CbEntitlement => Object.assign({}, row, { userId: ids.user("104") })),
        ...snapshot.entitlements
          .filter((row) => row.id === subscriptionRow)
          .map(
            (row): CbEntitlement =>
              Object.assign({}, row, { expiresAt: "2026-08-01T00:00:00.000Z" }),
          ),
      ],
    };
    // Rails derives 105's `pro` from the seat, so losing it drops the pro line.
    const lines = novemberData()
      .filter((value) => value !== JSON.stringify(proHolder("105")))
      .map((value) =>
        value.includes('"railsAccountSubscriptionId":"9004"')
          ? value.replace(
              '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":true',
              '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":false',
            )
          : value,
      );
    const result = analyze(parseRailsAccessExport(exportText(lines)), moved, NOW_MS);
    assert.equal(
      result.largeRevoke.entitlementMoves,
      1,
      "101's seat row now points at another user",
    );
    assert.equal(result.largeRevoke.seatClearsByUpdate, 1, "8005 lost account_member");
    assert.equal(result.largeRevoke.subscriptionExpires, 1, "9002's org row with a past expiresAt");
    assert.equal(
      result.largeRevoke.revokes,
      result.largeRevoke.entitlementRevokes +
        result.largeRevoke.membershipRevokes +
        result.largeRevoke.entitlementMoves +
        result.largeRevoke.seatClearsByUpdate +
        result.largeRevoke.subscriptionExpires +
        result.largeRevoke.datesMovedEarlier,
    );
  });

  void test("#17: the receipt stores a hash of the host, never the host", () => {
    const receipt = buildReceipt(railsExport, analysis, CTX);
    assert.equal(receipt.target.hostSha256, hostSha256("127.0.0.1"));
    assert.doesNotMatch(JSON.stringify(receipt), /127\.0\.0\.1/);
  });

  void test("#17: seat-flag clears count toward the revoke alarm", () => {
    const snapshot = julySnapshot();
    const template = snapshot.memberships.find((row) => row.id === ids.membership("8002"));
    assert.ok(template);
    const extra = Array.from({ length: 60 }, (_, index) => ({
      ...template,
      id: `eh_orgmem_stale_${index}`,
      userId: `eh_user_stale_${index}`,
      fields: { ...template.fields, legacyRailsUserId: `9${index}` },
    }));
    const result = analyze(
      railsExport,
      { ...snapshot, memberships: [...snapshot.memberships, ...extra] },
      NOW_MS,
    );
    assert.equal(result.largeRevoke.membershipRevokes, 62);
    assert.equal(result.largeRevoke.entitlementRevokes, 5);
    assert.equal(result.largeRevoke.datesMovedEarlier, 4);
    assert.equal(result.largeRevoke.revokes, 71);
    assert.equal(result.largeRevoke.tripped, true);
  });

  void test("a large revoke trips the alarm and blocks the gate until allowed", () => {
    const snapshot = julySnapshot();
    const extra = Array.from({ length: 60 }, (_, index) => ({
      id: `eh_entitlement_stale_${index}`,
      entitlementType: "egghead_playlist_access",
      userId: ids.user("101"),
      organizationId: null,
      organizationMembershipId: null,
      sourceType: "rails_sellable_purchase",
      sourceId: `stale-${index}`,
      metadata: { sellableType: "Playlist", sellableId: `9${index}` },
      expiresAt: null,
      deletedAt: null,
    }));
    const stale = analyze(
      railsExport,
      { ...snapshot, entitlements: [...snapshot.entitlements, ...extra] },
      NOW_MS,
    );
    assert.equal(stale.largeRevoke.tripped, true);
    assert.equal(buildReceipt(railsExport, stale, CTX).gate.pass, false);
    assert.equal(buildReceipt(railsExport, stale, ctx({ allowLargeRevoke: true })).gate.pass, true);
  });

  void test("a soft-deleted row Rails grants again is restored as a grant", () => {
    const snapshot = julySnapshot();
    const seat = ids.seatEntitlement("9004", "8005");
    const original = snapshot.entitlements.find((row) => row.id === seat);
    assert.ok(original);
    const revoked: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements.filter((row) => row.id !== seat),
        { ...original, deletedAt: "2026-09-01T00:00:00.000Z" },
      ],
    };
    const restored = analyze(railsExport, revoked, NOW_MS);
    const op = opFor(restored.plan.ops, "entitlement_grant", seat);
    assert.ok(op && op.kind === "entitlement_grant");
    assert.deepEqual(op.reasons, ["restored"]);
    assert.equal(restored.after.summary.underGrantUsers, 0);
  });

  void test("plan files round-trip and refuse tampering", () => {
    const text = serializePlan({
      exportSha256: railsExport.sha256,
      database: "fixture_test",
      hostSha256: hostSha256("127.0.0.1"),
      databaseUserSha256: databaseUserSha256("root"),
      pass: "full",
      gateInputs: CTX.gateInputs,
      generatedAt: NOW_ISO,
      ops,
    });
    assert.equal(parsePlan(text).ops.length, ops.length);
    const tampered = JSON.parse(text);
    tampered.ops.pop();
    assert.throws(() => parsePlan(JSON.stringify(tampered)), /planSha256/);
  });
});

// ---------------------------------------------------------------------------
// MySQL fixture

const mysqlUrl = process.env["ACCESS_DELTA_MYSQL_URL"];

/** A bare `pro` holder line with a latest sign-in date. */
function proLine(railsUserId: string, lastSignInOn: string | null) {
  return JSON.stringify({ kind: "pro_holder", railsUserId, lastSignInOn });
}

function emailUpdateOp(userId: string, email: string): DeltaOp {
  return {
    kind: "user_email_update",
    key: `user_email_update:${userId}:${email}`,
    userId,
    railsUserId: userId,
    email,
    previousEmail: `${userId}@example.test`,
  };
}

function linkOp(userId: string, railsUserId: string): DeltaOp {
  return { kind: "user_link", key: `user_link:${userId}:${railsUserId}`, userId, railsUserId };
}

/** A legacy subscription long past its period end. */
function staleLegacyLine(id: string, user: string) {
  return JSON.stringify(
    backingGrant("legacy_subscription", id, user, { currentPeriodEnd: "2025-01-01" }),
  );
}

/** The two fields --previous-receipt checks. */
function receiptStub(
  format: unknown,
  exportedAt: unknown,
  overrides: { target?: unknown; gate?: unknown } = {},
) {
  return Object.assign(
    { format, export: { exportedAt }, target: CTX.target, gate: { pass: true } },
    overrides,
  );
}

/** No op of any kind names this row or membership id. */
function noOpNames(ops: readonly DeltaOp[], id: string) {
  return !ops.some((op) => op.key.endsWith(`:${id}`));
}

function liveRow(
  row: Omit<CbEntitlement, "deletedAt" | "organizationId" | "organizationMembershipId">,
): CbEntitlement {
  return Object.assign(
    { organizationId: null, organizationMembershipId: null, deletedAt: null },
    row,
  );
}

void describe("round 5: pro-gated backing, holds and bound gate inputs (pure)", () => {
  const railsExport = parseRailsAccessExport(novemberExportText());
  const analysis: DeltaAnalysis = analyze(railsExport, julySnapshot(), NOW_MS);
  const staleRow = ids.backingEntitlement("rails_legacy_subscription", "7704", "123");

  void test("#2.1: a first run must accept every granted source type by its exact count", () => {
    const none = buildReceipt(railsExport, analysis, ctx({ acceptFirstBacking: {} }));
    assert.equal(none.gate.pass, false);
    for (const type of ["rails_gift", "rails_managed_subscription", "rails_legacy_subscription"]) {
      assert.match(none.gate.failures.join("\n"), new RegExp(`first run: 1 ${type} grants`));
    }
    const wrong = buildReceipt(
      railsExport,
      analysis,
      ctx({ acceptFirstBacking: { ...FIXTURE_FIRST_BACKING, rails_gift: 2 } }),
    );
    assert.match(
      wrong.gate.failures.join(),
      /--accept-first-backing rails_gift=2 but the plan grants 1/,
    );
    assert.equal(buildReceipt(railsExport, analysis, CTX).gate.pass, true);
    // With a previous receipt the growth alarm takes over; no acceptance needed.
    const previous = { rails_gift: 1, rails_managed_subscription: 1, rails_legacy_subscription: 1 };
    assert.equal(
      buildReceipt(railsExport, analysis, ctx({ acceptFirstBacking: {} }, previous)).gate.pass,
      true,
    );
  });

  void test("#2.1: a pro holder's legacy subscription 45+ days past its period end is held, by sha", () => {
    assert.equal(opFor(analysis.plan.ops, "entitlement_grant", staleRow), undefined);
    assert.deepEqual(analysis.plan.heldLegacySubscriptions, [
      {
        railsSourceId: "7704",
        railsUserId: "123",
        currentPeriodEnd: "2026-09-01T00:00:00.000Z",
        reason: "period_end_stale",
      },
    ]);
    const unaccepted = buildReceipt(railsExport, analysis, ctx({ acceptStaleLegacy: null }));
    assert.equal(unaccepted.heldLegacySubscriptions.sha256, FIXTURE_STALE_LEGACY_SHA);
    assert.match(unaccepted.gate.failures.join(), /1 legacy subscriptions held as stale/);
    // 123 is not bare: the stale subscription has its own list.
    assert.deepEqual(unaccepted.proCrossCheck.bareProHolders.railsUserIds, []);
    // A wider window grants it; no period end at all is held too.
    const wide = analyze(railsExport, julySnapshot(), NOW_MS, { legacyStaleDays: 90 });
    assert.ok(opFor(wide.plan.ops, "entitlement_grant", staleRow));
    // An undated subscription is held too (133 holds `pro`, nothing else grants).
    const undated = exportWith([
      JSON.stringify(railsUser("133")),
      proLine("133", null),
      JSON.stringify(backingGrant("legacy_subscription", "7705", "133")),
    ]);
    assert.deepEqual(
      analyze(undated, julySnapshot(), NOW_MS).plan.heldLegacySubscriptions.map((held) => [
        held.railsSourceId,
        held.reason,
      ]),
      [
        ["7704", "period_end_stale"],
        ["7705", "no_period_end"],
      ],
    );
  });

  void test("r6: a stale-only holder signed in within the window is granted bare-active, not held", () => {
    const recent = parseRailsAccessExport(
      exportText(
        novemberData().map((value) =>
          value === JSON.stringify(proHolder("123")) ? proLine("123", "2026-10-01") : value,
        ),
      ),
    );
    const result = analyze(recent, julySnapshot(), NOW_MS);
    const row = projectionIds.entitlement("rails_bare_pro_active:123");
    const grant = opFor(result.plan.ops, "entitlement_grant", row);
    assert.ok(grant && grant.kind === "entitlement_grant");
    assert.deepEqual(grant.entitlement.metadata["staleLegacySubscriptionIds"], ["7704"]);
    assert.equal(opFor(result.plan.ops, "entitlement_grant", staleRow), undefined);
    assert.deepEqual(result.plan.heldLegacySubscriptions, []);
    const receipt = buildReceipt(recent, result, ctx({ acceptStaleLegacy: null }));
    assert.equal(receipt.heldLegacySubscriptions.count, 0);
    assert.equal(receipt.heldLegacySubscriptions.grantedInWindow, 1);
    assert.equal(receipt.backingGrants.bySourceType.rails_bare_pro_active, 1);
    assert.match(receipt.gate.failures.join(), /first run: 1 rails_bare_pro_active grants/);
    assert.equal(
      buildReceipt(
        recent,
        result,
        ctx({
          acceptStaleLegacy: null,
          acceptFirstBacking: { ...FIXTURE_FIRST_BACKING, rails_bare_pro_active: 1 },
        }),
      ).gate.pass,
      true,
    );
  });

  void test("r6: one list per person; stale buckets cover stale-only holders, bare buckets the rest", () => {
    const receipt = buildReceipt(railsExport, analysis, CTX);
    // 123 never signed in: held on the stale list, not the bare list.
    assert.equal(receipt.heldLegacySubscriptions.count, 1);
    assert.deepEqual(receipt.heldLegacySubscriptions.holderSignIn, {
      within90Days: 0,
      within1Year: 0,
      within3Years: 0,
      older: 0,
      never: 1,
    });
    assert.deepEqual(receipt.proCrossCheck.bareProHolders.railsUserIds, []);
    assert.equal(
      Object.values(receipt.proCrossCheck.bareProSignIn).reduce((sum, n) => sum + n, 0),
      0,
    );
    // A stale subscription for someone granted another way (101's seat) is on no list.
    const seated = exportWith([
      JSON.stringify(
        backingGrant("legacy_subscription", "7706", "101", { currentPeriodEnd: "2025-01-01" }),
      ),
    ]);
    const seatedReceipt = buildReceipt(seated, analyze(seated, julySnapshot(), NOW_MS), CTX);
    assert.deepEqual(
      seatedReceipt.heldLegacySubscriptions.subscriptions.map((held) => held.railsSourceId),
      ["7704"],
    );
  });

  void test("r6: staleLegacyReconciliation puts every stale-subscription user in exactly one bucket", () => {
    const mixed = exportWith([
      staleLegacyLine("7706", "101"), // seat
      staleLegacyLine("7707", "108"), // lifetime role (also a pro holder in this test)
      proLine("108", "2026-10-01"),
      staleLegacyLine("7708", "114"), // basic, no pro_holder line
      JSON.stringify(railsUser("130")),
      proLine("130", "2026-10-01"),
      staleLegacyLine("7709", "130"), // stale-only, signed in recently
      proLine("134", "2026-10-01"),
      staleLegacyLine("7710", "134"), // no user line: orphan
    ]);
    const result = analyze(mixed, julySnapshot(), NOW_MS);
    const receipt = buildReceipt(mixed, result, CTX);
    const recon = receipt.staleLegacyReconciliation;
    assert.equal(recon.users, 6, "123, 101, 108, 114, 130, 134");
    assert.equal(recon.held, 1);
    assert.equal(recon.grantedInWindow, 1);
    assert.equal(recon.orphan, 1);
    assert.equal(recon.grantedAnotherWay, 3);
    assert.equal(recon.other, 0);
    assert.equal(
      recon.held + recon.grantedInWindow + recon.orphan + recon.grantedAnotherWay + recon.other,
      recon.users,
    );
    assert.equal(recon.grantedAnotherWayByFirstReason["role"], 1);
    assert.equal(recon.grantedAnotherWayByFirstReason["basic"], 1);
    assert.equal(recon.grantedAnotherWayByFirstReason["seat"], 1);
    assert.equal(recon.grantedAnotherWaySignedInWithinWindow, 1, "108 signed in recently");
    assert.equal(recon.grantedAnotherWayWithoutProLine, 1, "114");
    assert.equal(recon.grantedAnotherWayWithoutAllAccess, 0);
  });

  void test("r7: held means nothing revoked: a dormant bare holder keeps their June seat, seat row and org row", () => {
    // 102 lost the seat in Rails but still holds `pro`, never signed in: held bare.
    const held = exportWith([proLine("102", null)]);
    const result = analyze(held, julySnapshot(), NOW_MS);
    assert.deepEqual(
      result.plan.barePro.held.map((holder) => holder.railsUserId),
      ["102"],
    );
    for (const id of [
      ids.membership("8002"),
      ids.seatEntitlement("9002", "8002"),
      ids.subOrgEntitlement("9002", "7002"),
    ]) {
      assert.ok(noOpNames(result.plan.ops, id), id);
    }
    assert.ok(result.plan.heldMembershipIds.has(ids.membership("8002")));
    assert.ok(result.plan.heldEntitlementIds.has(ids.seatEntitlement("9002", "8002")));
    assert.ok(result.plan.heldEntitlementIds.has(ids.subOrgEntitlement("9002", "7002")));
    const receipt = buildReceipt(held, result, CTX);
    assert.deepEqual(receipt.revokesOnHeldUsers, {
      heldUsers: 2,
      ops: 0,
      users: 0,
      byKind: {},
      missingTargets: 0,
    });
    assert.doesNotMatch(receipt.gate.failures.join(), /over-granted|held users/);
    assert.match(receipt.gate.failures.join(), /1 bare pro holders/);
    // Without the hold, the same seat is revoked: the receipt join catches it.
    const unheld = analyze(railsExport, julySnapshot(), NOW_MS);
    assert.ok(!noOpNames(unheld.plan.ops, ids.membership("8002")));
    const join = revokesOnHeldUsers(
      {
        ops: unheld.plan.ops,
        heldManagedSubscriptions: result.plan.heldManagedSubscriptions,
        managedEnds: result.plan.managedEnds,
        barePro: result.plan.barePro,
        heldLegacySubscriptions: result.plan.heldLegacySubscriptions,
      },
      julySnapshot(),
    );
    assert.equal(join.users, 1);
    // The seat row by its user; the organization row through 102's granting seat.
    assert.deepEqual(join.byKind, { membership_revoke: 1, entitlement_revoke: 2 });
    // A plan that did revoke them fails the gate.
    const leaky = buildReceipt(
      held,
      { ...result, plan: { ...result.plan, ops: unheld.plan.ops } },
      CTX,
    );
    assert.match(leaky.gate.failures.join(), /ops revoke, expire or clear a seat for 1 held users/);
  });

  void test("r7: a held user's row is found through their linked CourseBuilder user too", () => {
    // An owned row with no railsUserId in its metadata, on 102's linked user.
    const snapshot = julySnapshot();
    const row = "eh_ent_unlabelled_102";
    const unlabelled: CbSnapshot = {
      ...snapshot,
      // The store reads 102 by Rails id; the default-export snapshot does not.
      users: [
        ...snapshot.users.filter((user) => user.id !== ids.user("102")),
        {
          id: ids.user("102"),
          email: "u102@example.test",
          legacyRailsUserId: "102",
          matchedExportEmails: [],
        },
      ],
      entitlements: [
        ...snapshot.entitlements,
        liveRow({
          id: row,
          entitlementType: "egghead_all_access_subscription",
          userId: ids.user("102"),
          sourceType: "rails_gift",
          sourceId: "7790",
          metadata: {},
          expiresAt: null,
        }),
      ],
    };
    const held = exportWith([proLine("102", null)]);
    const result = analyze(held, unlabelled, NOW_MS);
    assert.ok(noOpNames(result.plan.ops, row));
    assert.ok(result.plan.heldEntitlementIds.has(row));
    assert.equal(buildReceipt(held, result, CTX).revokesOnHeldUsers.ops, 0);
    // The receipt join finds the same user through the link.
    const revoke: DeltaOp = {
      kind: "entitlement_revoke",
      key: `6:entitlement_revoke:${row}`,
      entitlementId: row,
    };
    assert.equal(
      revokesOnHeldUsers(
        {
          ops: [revoke],
          heldManagedSubscriptions: result.plan.heldManagedSubscriptions,
          managedEnds: result.plan.managedEnds,
          barePro: result.plan.barePro,
          heldLegacySubscriptions: result.plan.heldLegacySubscriptions,
        },
        unlabelled,
      ).users,
      1,
    );
  });

  void test("r7: a held member's seat-flag clear is held too (membership_update)", () => {
    // 105 loses account_member but keeps `pro` and never signed in: held bare.
    const lines = novemberData().map((value) =>
      value.includes('"railsAccountSubscriptionId":"9004"')
        ? value.replace(
            '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":true',
            '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":false',
          )
        : value,
    );
    const held = parseRailsAccessExport(exportText(lines));
    const result = analyze(held, julySnapshot(), NOW_MS);
    assert.ok(result.plan.barePro.held.some((holder) => holder.railsUserId === "105"));
    assert.ok(noOpNames(result.plan.ops, ids.membership("8005")));
    assert.ok(noOpNames(result.plan.ops, ids.seatEntitlement("9004", "8005")));
    assert.equal(
      buildReceipt(held, result, CTX).revokesOnHeldUsers.ops,
      1,
      "the org row gains a paid boundary; the conservative held-user guard requires review",
    );
  });

  void test("r7: a held stale-only holder's rows are kept and they get no user ops", () => {
    // 123 (stale-only, never signed in) has a June row for an older subscription Rails
    // no longer lists: kept, and no user_create.
    const snapshot = julySnapshot();
    const row = "eh_ent_june_123";
    const june: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements,
        liveRow({
          id: row,
          entitlementType: "egghead_all_access_subscription",
          userId: ids.user("123"),
          sourceType: "rails_legacy_subscription",
          sourceId: "7799",
          metadata: { railsUserId: "123", railsSubscriptionId: "7799" },
          expiresAt: null,
        }),
      ],
    };
    const result = analyze(railsExport, june, NOW_MS);
    assert.ok(noOpNames(result.plan.ops, row));
    assert.ok(result.plan.heldEntitlementIds.has(row));
    assert.ok(!result.plan.ops.some((op) => op.kind === "user_create" && op.railsUserId === "123"));
    assert.equal(buildReceipt(railsExport, result, CTX).revokesOnHeldUsers.ops, 0);
  });

  void test("r7: rails_bare_pro_active metadata carries no sign-in date", () => {
    const bare = exportWith([JSON.stringify(railsUser("135")), proLine("135", "2026-10-01")]);
    const result = analyze(bare, julySnapshot(), NOW_MS);
    const grant = opFor(
      result.plan.ops,
      "entitlement_grant",
      projectionIds.entitlement("rails_bare_pro_active:135"),
    );
    assert.ok(grant && grant.kind === "entitlement_grant");
    assert.equal("lastSignInOn" in grant.entitlement.metadata, false);
    assert.equal(result.plan.barePro.active[0]?.lastSignInOn, "2026-10-01");
  });

  void test("r8: --previous-receipt needs this format, a strictly earlier export, the same target and a passing gate", () => {
    const at = railsExport.manifest.exportedAt;
    const earlier = "2026-11-01T00:00:00.000Z";
    const problems = (json: unknown) => previousReceiptProblems(json, at, CTX.target).join();
    assert.equal(problems(receiptStub(RECEIPT_FORMAT, earlier)), "");
    assert.match(problems(receiptStub(RECEIPT_FORMAT, at)), /not earlier than this one/);
    assert.match(problems(receiptStub(RECEIPT_FORMAT, "2026-11-20T00:00:00.000Z")), /not earlier/);
    assert.match(problems(receiptStub("egghead-access-delta-receipt/v0", earlier)), /format/);
    assert.match(
      problems(
        receiptStub(RECEIPT_FORMAT, earlier, {
          target: Object.assign({}, CTX.target, { databaseUserSha256: "other" }),
        }),
      ),
      /another target/,
    );
    assert.match(
      problems(receiptStub(RECEIPT_FORMAT, earlier, { gate: { pass: false } })),
      /gate did not pass/,
    );
    assert.match(problems({ format: RECEIPT_FORMAT }), /no export/);
    assert.equal(previousReceiptProblems(null, at, CTX.target).length, 4);
  });

  void test("r8 D3: a non-local URL without a database user is refused", () => {
    assert.match(databaseUserProblem("production", "") ?? "", /no user name/);
    assert.match(databaseUserProblem("beta", "") ?? "", /no user name/);
    assert.equal(databaseUserProblem("local", ""), null);
    assert.equal(databaseUserProblem("production", "main-user"), null);
  });

  void test("r8 D3: --resume refuses a plan reviewed as another database user", () => {
    const sha = planSha256(analysis.plan.ops);
    const refusals = applyRefusals({
      expectPlan: sha,
      reviewedPlan: {
        planSha256: sha,
        exportSha256: railsExport.sha256,
        database: "egghead",
        hostSha256: "h",
        databaseUserSha256: databaseUserSha256("branch-user"),
      },
      exportSha256: railsExport.sha256,
      database: "egghead",
      hostSha256: "h",
      databaseUserSha256: databaseUserSha256("main-user"),
      exportedAtMs: NOW_MS,
      nowMs: NOW_MS,
      maxExportAgeMs: 3_600_000,
      exhaustedCapturedAtMs: null,
      freshPlanSha256: "anything: resume compares ops, not the sha",
      keptForWriter: { reviewed: "k", now: "k" },
      keyMark: { reviewed: "m", now: "m" },
      resume: { freshOpsOutsidePlan: 0 },
      gate: { pass: true, failures: [] },
    });
    assert.equal(refusals.length, 1);
    assert.match(refusals.join(), /different database user/);
  });

  void test("r8 G1: co-members kept only by a held member's org row are counted and gate by sha", () => {
    // 102 (held bare) holds a granting seat in 7002; 140 holds a native seat there
    // and Rails grants 140 nothing, so the held org row over-grants 140.
    const snapshot = julySnapshot();
    const seat = snapshot.memberships.find((row) => row.id === ids.membership("8002"));
    assert.ok(seat);
    const shared: CbSnapshot = {
      ...snapshot,
      users: [
        ...snapshot.users.filter((user) => user.id !== ids.user("102")),
        {
          id: ids.user("102"),
          email: "u102@example.test",
          legacyRailsUserId: "102",
          matchedExportEmails: [],
        },
        {
          id: ids.user("140"),
          email: "u140@example.test",
          legacyRailsUserId: "140",
          matchedExportEmails: [],
        },
      ],
      memberships: [
        ...snapshot.memberships,
        // A CourseBuilder-native seat: the delta never revokes it.
        Object.assign({}, seat, {
          id: "eh_orgmem_140_on_7002",
          userId: ids.user("140"),
          fields: { source: "coursebuilder_invite", hasAccountMemberRole: true },
        }),
      ],
    };
    const held = exportWith([proLine("102", null), JSON.stringify(railsUser("140"))]);
    const result = analyze(held, shared, NOW_MS);
    const orgRow = ids.subOrgEntitlement("9002", "7002");
    assert.ok(result.plan.heldForMemberEntitlementIds.has(orgRow));
    const receipt = buildReceipt(held, result, CTX);
    assert.deepEqual(receipt.heldOrganizationReach.ids, ["140"]);
    assert.match(
      receipt.gate.failures.join(),
      /1 users keep all access only through an organization row/,
    );
    const accepted = buildReceipt(
      held,
      result,
      ctx({ acceptHeldOrgReach: receipt.heldOrganizationReach.sha256 }),
    );
    assert.doesNotMatch(accepted.gate.failures.join(), /organization row held/);
    // Without a co-member the list is empty.
    assert.equal(
      buildReceipt(held, analyze(held, julySnapshot(), NOW_MS), CTX).heldOrganizationReach.count,
      0,
    );
  });

  void test("r8 G2: an id both held and orphaned refuses to plan", () => {
    // A pro holder with a grant line and no user line is an orphan; nothing holds orphans.
    const orphanPro = exportWith([proLine("150", null), staleLegacyLine("7798", "150")]);
    assert.deepEqual(orphanPro.orphanRailsUserIds, ["150"]);
    const result = analyze(orphanPro, julySnapshot(), NOW_MS);
    assert.ok(!result.plan.barePro.held.some((holder) => holder.railsUserId === "150"));
    assert.ok(!result.plan.heldLegacySubscriptions.some((entry) => entry.railsUserId === "150"));
    assert.doesNotThrow(() => assertHeldNotOrphaned(new Set(["102"]), new Set(["150"])));
    assert.throws(
      () => assertHeldNotOrphaned(new Set(["102", "150"]), new Set(["150"])),
      /both held and orphaned: 150/,
    );
  });

  void test("r8 D2/R2: the join fails on a missing target and catches moves and earlier expiries", () => {
    const held = exportWith([proLine("102", null)]);
    const result = analyze(held, julySnapshot(), NOW_MS);
    const scope = {
      heldManagedSubscriptions: result.plan.heldManagedSubscriptions,
      managedEnds: result.plan.managedEnds,
      barePro: result.plan.barePro,
      heldLegacySubscriptions: result.plan.heldLegacySubscriptions,
    };
    const seatRow = julySnapshot().entitlements.find(
      (row) => row.id === ids.seatEntitlement("9002", "8002"),
    );
    assert.ok(seatRow);
    const missing: DeltaOp = {
      kind: "entitlement_revoke",
      key: "6:entitlement_revoke:eh_ent_gone",
      entitlementId: "eh_ent_gone",
    };
    const join = (ops: DeltaOp[]) => revokesOnHeldUsers({ ...scope, ops }, julySnapshot());
    assert.equal(join([missing]).missingTargets, 1);
    const leaky = buildReceipt(held, { ...result, plan: { ...result.plan, ops: [missing] } }, CTX);
    assert.match(leaky.gate.failures.join(), /1 ops target rows not in the CourseBuilder snapshot/);
    // Typed shells from the plan's own expected rows, retargeted at 102's seat.
    const expectedRow = [...result.plan.expected.entitlements.values()][0];
    const expectedSeat = [...result.plan.expected.memberships.values()][0];
    assert.ok(expectedRow && expectedSeat);
    const update = (change: {
      userId?: string;
      expiresAt?: string;
      metadata?: Record<string, string>;
    }): DeltaOp => ({
      kind: "entitlement_update",
      key: `6:entitlement_update:${seatRow.id}`,
      entitlement: Object.assign(
        {},
        expectedRow,
        {
          id: seatRow.id,
          userId: seatRow.userId,
          organizationId: seatRow.organizationId,
          expiresAt: seatRow.expiresAt,
        },
        change,
      ),
      reasons: ["test"],
    });
    assert.equal(join([update({ userId: ids.user("101") })]).users, 1, "moved to another user");
    assert.equal(
      join([update({ expiresAt: "2026-01-01T00:00:00.000Z" })]).users,
      1,
      "expiry brought forward",
    );
    assert.equal(join([update({ metadata: { note: "only metadata" } })]).ops, 0);
    const seat = julySnapshot().memberships.find((row) => row.id === ids.membership("8002"));
    assert.ok(seat);
    const moveSeat: DeltaOp = {
      kind: "membership_update",
      key: `3:membership_update:${seat.id}`,
      membership: Object.assign({}, expectedSeat, {
        id: seat.id,
        userId: seat.userId,
        organizationId: ids.org("7001"),
        role: seat.role,
        fields: seat.fields,
      }),
      reasons: ["organization_changed"],
    };
    assert.equal(join([moveSeat]).users, 1, "a seat moved to another organization");
  });

  void test("r8 D1: a held seat flag keeps the flag and its role but applies other field changes", () => {
    // 105 loses account_member and gains owner while still held bare.
    const lines = novemberData().map((value) =>
      value.includes('"railsAccountSubscriptionId":"9004"')
        ? value.replace(
            '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":true,"hasOwnerRole":false',
            '"railsAccountUserId":"8005","railsUserId":"105","hasMemberRole":false,"hasOwnerRole":true',
          )
        : value,
    );
    const changed = parseRailsAccessExport(exportText(lines));
    const result = analyze(changed, julySnapshot(), NOW_MS);
    assert.ok(result.plan.barePro.held.some((holder) => holder.railsUserId === "105"));
    const update = opFor(result.plan.ops, "membership_update", ids.membership("8005"));
    assert.ok(
      update && update.kind === "membership_update",
      JSON.stringify(result.plan.ops.filter((op) => op.key.includes("8005"))),
    );
    assert.equal(update.membership.fields["hasAccountMemberRole"], true);
    assert.equal(update.membership.role, "member");
    assert.equal(update.membership.fields["hasAccountOwnerRole"], true);
    assert.equal(
      buildReceipt(changed, result, CTX).revokesOnHeldUsers.ops,
      1,
      "the conservative hold guard flags an unbounded org grant acquiring a paid boundary",
    );
    const simulated = simulateApply(julySnapshot(), result.plan.ops, NOW_ISO);
    assert.deepEqual(analyze(changed, simulated, NOW_MS).plan.ops, []);
  });

  void test("r6: a stale-only holder's bare-active row from an earlier run stays outside the window", () => {
    const row = projectionIds.entitlement("rails_bare_pro_active:123");
    const snapshot = julySnapshot();
    const earlier: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements,
        liveRow({
          id: row,
          entitlementType: "egghead_all_access_subscription",
          userId: ids.user("123"),
          sourceType: "rails_bare_pro_active",
          sourceId: "123",
          metadata: { railsUserId: "123" },
          expiresAt: null,
        }),
      ],
    };
    const result = analyze(railsExport, earlier, NOW_MS);
    assert.equal(opFor(result.plan.ops, "entitlement_revoke", row), undefined);
    assert.deepEqual(result.plan.heldLegacySubscriptions, []);
    assert.deepEqual(
      result.plan.barePro.kept.map((holder) => holder.railsUserId),
      ["123"],
    );
  });

  void test("#2.1: a held legacy row from an earlier run is kept, not revoked, and its over-grant is the hold's", () => {
    const snapshot = julySnapshot();
    const earlier: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements,
        liveRow({
          id: staleRow,
          entitlementType: "egghead_all_access_subscription",
          userId: ids.user("123"),
          sourceType: "rails_legacy_subscription",
          sourceId: "7704:123",
          metadata: { railsUserId: "123" },
          expiresAt: null,
        }),
      ],
    };
    const result = analyze(railsExport, earlier, NOW_MS);
    assert.ok(noOpNames(result.plan.ops, staleRow));
    assert.equal(result.plan.revokeHeldForStaleLegacy, 1);
    const receipt = buildReceipt(railsExport, result, CTX);
    assert.equal(receipt.overGrantAcceptedByHold, 1);
    assert.equal(receipt.gate.pass, true, receipt.gate.failures.join());
  });

  void test("backing grants only users Rails grants as pro today; the rest is counted", () => {
    // 109 has a playlist purchase but no `pro`: a gift alone does not grant.
    const gifted = exportWith([JSON.stringify(backingGrant("gift", "7790", "109"))]);
    const result = analyze(gifted, julySnapshot(), NOW_MS);
    assert.equal(
      opFor(
        result.plan.ops,
        "entitlement_grant",
        ids.backingEntitlement("rails_gift", "7790", "109"),
      ),
      undefined,
    );
    const receipt = buildReceipt(gifted, result, CTX);
    assert.equal(receipt.backingGrants.backedWithoutPro.rails_gift, 1);
    assert.equal(receipt.backingGrants.bySourceType.rails_gift, 1, "only 120's gift");
    assert.equal(receipt.gate.pass, true, receipt.gate.failures.join());
    // `basic` counts as pro for Rails' Ability: 114's gift grants.
    const basic = exportWith([JSON.stringify(backingGrant("gift", "7791", "114"))]);
    assert.ok(
      opFor(
        analyze(basic, julySnapshot(), NOW_MS).plan.ops,
        "entitlement_grant",
        ids.backingEntitlement("rails_gift", "7791", "114"),
      ),
    );
  });

  void test("bare pro: signed in within 365 days is granted lenient; dormant holders are held and never touched", () => {
    const bare = exportWith([
      JSON.stringify(railsUser("130")),
      proLine("130", "2026-06-01"),
      JSON.stringify(railsUser("131")),
      proLine("131", "2020-01-01"),
      JSON.stringify(railsUser("132")),
      proLine("132", null),
    ]);
    const result = analyze(bare, julySnapshot(), NOW_MS);
    const row = projectionIds.entitlement("rails_bare_pro_active:130");
    const grant = opFor(result.plan.ops, "entitlement_grant", row);
    assert.ok(grant && grant.kind === "entitlement_grant");
    assert.equal(grant.entitlement.sourceType, "rails_bare_pro_active");
    assert.equal(grant.entitlement.expiresAt, null);
    assert.equal(grant.entitlement.metadata["accessLaw"], "lenient_status_v1");
    assert.ok(opFor(result.plan.ops, "user_create", ids.user("130")));
    for (const dormant of ["131", "132"]) {
      assert.ok(noOpNames(result.plan.ops, ids.user(dormant)), `${dormant} is out of scope`);
    }
    const receipt = buildReceipt(bare, result, CTX);
    assert.deepEqual(receipt.proCrossCheck.bareProHolders.railsUserIds, ["131", "132"]);
    assert.deepEqual(receipt.proCrossCheck.bareProActive.railsUserIds, ["130"]);
    assert.deepEqual(receipt.proCrossCheck.bareProSignIn, {
      within90Days: 0,
      within1Year: 1,
      within3Years: 0,
      older: 1,
      never: 1,
    });
    assert.match(receipt.gate.failures.join("\n"), /first run: 1 rails_bare_pro_active grants/);
    assert.match(receipt.gate.failures.join("\n"), /2 bare pro holders/);
    const accepted = buildReceipt(
      bare,
      result,
      ctx({
        acceptFirstBacking: { ...FIXTURE_FIRST_BACKING, rails_bare_pro_active: 1 },
        acceptBarePro: railsIdListSha256(["131", "132"]),
      }),
    );
    assert.equal(accepted.gate.pass, true, accepted.gate.failures.join());
    assert.equal(analysis.after.summary.underGrantUsers, 0);
    // A zero-day window holds 130 as well.
    const closed = analyze(bare, julySnapshot(), NOW_MS, { bareProActiveDays: 0 });
    assert.equal(opFor(closed.plan.ops, "entitlement_grant", row), undefined);
  });

  void test("bare pro: an earlier run's row stays while Rails keeps pro, and goes when pro goes", () => {
    const row = projectionIds.entitlement("rails_bare_pro_active:131");
    const snapshot = julySnapshot();
    const earlier: CbSnapshot = {
      ...snapshot,
      users: [
        ...snapshot.users,
        {
          id: ids.user("131"),
          email: "u131@example.test",
          legacyRailsUserId: "131",
          matchedExportEmails: [],
        },
      ],
      entitlements: [
        ...snapshot.entitlements,
        liveRow({
          id: row,
          entitlementType: "egghead_all_access_subscription",
          userId: ids.user("131"),
          sourceType: "rails_bare_pro_active",
          sourceId: "131",
          metadata: { railsUserId: "131" },
          expiresAt: null,
        }),
      ],
    };
    const dormant = exportWith([JSON.stringify(railsUser("131")), proLine("131", "2020-01-01")]);
    const kept = analyze(dormant, earlier, NOW_MS);
    assert.equal(opFor(kept.plan.ops, "entitlement_revoke", row), undefined);
    assert.deepEqual(
      kept.plan.barePro.kept.map((holder) => holder.railsUserId),
      ["131"],
    );
    const receipt = buildReceipt(dormant, kept, CTX);
    assert.equal(receipt.proCrossCheck.bareProActive.keptFromEarlierRun, 1);
    assert.deepEqual(receipt.proCrossCheck.bareProHolders.railsUserIds, []);
    // Rails removed the role: the row goes.
    const stripped = exportWith([JSON.stringify(railsUser("131"))]);
    assert.ok(opFor(analyze(stripped, earlier, NOW_MS).plan.ops, "entitlement_revoke", row));
  });

  void test("#2.11: basic holders and membership purchasers are never bare", () => {
    const lines = [
      proLine("114", null),
      proLine("113", null),
      JSON.stringify({
        kind: "purchase",
        railsSellablePurchaseId: "6113",
        railsUserId: "113",
        railsApplicationId: "10",
        sellableType: "Resource::Membership",
        sellableId: "1",
        purchaseState: "paid",
        bulk: false,
        restrictedToCountry: null,
        expiresAt: null,
        createdAt: "2026-10-01 00:00:00",
      }),
    ];
    const result = analyze(exportWith(lines), julySnapshot(), NOW_MS);
    const receipt = buildReceipt(exportWith(lines), result, CTX);
    assert.equal(receipt.proCrossCheck.bareProHolders.count, 0);
    assert.equal(receipt.proCrossCheck.exportHasRailsLacks, 0);
    assert.deepEqual(spreadSample(["1", "2", "3"], 20), ["1", "2", "3"]);
    const many = Array.from({ length: 100 }, (_, index) => String(index));
    const sample = spreadSample(many);
    assert.equal(sample.length, 20);
    assert.equal(sample[0], "0");
    assert.equal(sample[19], "99");
  });

  void test("rails_legacy_pro_role quarantine rows survive every hold: bare, backed and stale", () => {
    const variants = {
      bare: [proLine("104", null)],
      backed: [
        proLine("104", null),
        JSON.stringify(backingGrant("gift", "7792", "104", { expiresAt: "2027-01-01 00:00:00" })),
      ],
      stale: [
        proLine("104", null),
        JSON.stringify(
          backingGrant("legacy_subscription", "7793", "104", { currentPeriodEnd: "2026-01-01" }),
        ),
      ],
    };
    for (const [name, lines] of Object.entries(variants)) {
      const result = analyze(exportWith(lines), julySnapshot(), NOW_MS);
      assert.ok(noOpNames(result.plan.ops, QUARANTINE_ENTITLEMENT), name);
      const simulated = simulateApply(julySnapshot(), result.plan.ops, NOW_ISO);
      const row = simulated.entitlements.find((entry) => entry.id === QUARANTINE_ENTITLEMENT);
      assert.equal(row?.deletedAt, null, name);
    }
  });

  void test("#1.1: an orphan Rails user (deleted in Rails) is revoked: rows and seat go, counted", () => {
    const lines = novemberData().filter((value) => !value.includes('"railsUserId":"101","email"'));
    const orphaned = parseRailsAccessExport(exportText(lines));
    assert.deepEqual(orphaned.orphanRailsUserIds, ["101"]);
    const result = analyze(orphaned, julySnapshot(), NOW_MS);
    const revoking = (id: string) =>
      result.plan.ops.some(
        (op) =>
          op.key.endsWith(`:${id}`) &&
          (op.kind === "entitlement_revoke" ||
            op.kind === "entitlement_expire" ||
            op.kind === "membership_revoke"),
      );
    for (const id of [ids.seatEntitlement("9001", "8001"), ids.membership("8001")]) {
      assert.ok(revoking(id), id);
    }
    assert.equal(result.plan.heldMembershipIds.has(ids.membership("8001")), false);
    const receipt = buildReceipt(orphaned, result, CTX);
    assert.deepEqual(receipt.orphanGrants.railsUserIds, ["101"]);
    assert.equal(receipt.orphanGrants.count, 1);
    assert.ok(receipt.orphanGrants.rowsRevoked >= 2, String(receipt.orphanGrants.rowsRevoked));
    assert.match(receipt.gate.failures.join(), /1 Rails users have grant lines but no user line/);
    const accepted = buildReceipt(
      orphaned,
      result,
      ctx({ acceptOrphanGrants: railsIdListSha256(["101"]) }),
    );
    assert.doesNotMatch(accepted.gate.failures.join(), /no user line/);
  });

  void test("#2.3: keep accepts only the kept seat's over-grant, not the same user's other held seat", () => {
    const snapshot = julySnapshot();
    const seat = snapshot.memberships.find((row) => row.id === ids.membership("8007"));
    assert.ok(seat);
    const nativeRow = (id: string) =>
      liveRow({
        id,
        entitlementType: "egghead_all_access_subscription",
        userId: null,
        sourceType: "stripe_subscription",
        sourceId: id,
        metadata: {},
        expiresAt: "2026-12-31T00:00:00.000Z",
      });
    const twoSeats: CbSnapshot = {
      ...snapshot,
      memberships: [
        ...snapshot.memberships,
        Object.assign({}, seat, { id: "eh_orgmem_107_on_7010", organizationId: ids.org("7001") }),
      ],
      entitlements: [
        ...snapshot.entitlements,
        Object.assign(nativeRow("stripe_ent_team_7004"), {
          organizationId: ids.org("7004"),
        }),
        Object.assign(nativeRow("stripe_ent_team_7010"), {
          organizationId: ids.org("7001"),
        }),
      ],
    };
    const keepOne = analyze(railsExport, twoSeats, NOW_MS, {
      seatFlagRulings: new Map([[ids.membership("8007"), "keep"]]),
    });
    const one = buildReceipt(railsExport, keepOne, CTX);
    assert.equal(one.overGrantAcceptedBySeatFlagKeep, 0);
    assert.match(one.gate.failures.join(), /1 users would still be over-granted/);
    const keepBoth = analyze(railsExport, twoSeats, NOW_MS, {
      seatFlagRulings: new Map([
        [ids.membership("8007"), "keep"],
        ["eh_orgmem_107_on_7010", "keep"],
      ]),
    });
    const both = buildReceipt(railsExport, keepBoth, CTX);
    assert.equal(both.overGrantAcceptedBySeatFlagKeep, 1);
    assert.equal(both.gate.pass, true, both.gate.failures.join());
  });

  void test("#2.4: ShadowResult.users is the full list; the gate refuses a summary that disagrees", () => {
    for (const shadow of [analysis.before, analysis.after]) {
      assert.equal(
        shadow.users.filter((user) => user.overGrant.length > 0).length,
        shadow.summary.overGrantUsers,
      );
      assert.equal(
        shadow.users.filter((user) => user.underGrant.length > 0).length,
        shadow.summary.underGrantUsers,
      );
    }
    assert.equal(analysis.before.summary.overGrantUsers, 3);
    // 30 new learners: more under-granted users than any sample holds, all listed.
    const crowd = exportWith(
      Array.from({ length: 30 }, (_, index) =>
        learnerLines(String(150 + index), `crowd${index}@example.test`, String(800 + index)),
      ).flat(),
    );
    const crowded = analyze(crowd, julySnapshot(), NOW_MS);
    assert.ok(crowded.before.summary.underGrantUsers >= 30);
    assert.equal(
      crowded.before.users.filter((user) => user.underGrant.length > 0).length,
      crowded.before.summary.underGrantUsers,
    );
    const doctored: DeltaAnalysis = {
      ...analysis,
      after: {
        ...analysis.after,
        summary: {
          ...analysis.after.summary,
          overGrantUsers: analysis.after.summary.overGrantUsers + 1,
        },
      },
    };
    assert.match(
      buildReceipt(railsExport, doctored, CTX).gate.failures.join(),
      /shadow summary disagrees with its user list/,
    );
  });

  void test("#2.5: gate inputs are compared field by field, record key order ignored", () => {
    const base = CTX.gateInputs;
    assert.deepEqual(gateInputsDiff(base, base), []);
    assert.deepEqual(
      gateInputsDiff(base, Object.assign({}, base, { allowLargeRevoke: true, acceptBarePro: "x" })),
      ["allowLargeRevoke", "acceptBarePro"],
    );
    const reordered = Object.assign({}, base, {
      acceptFirstBacking: {
        rails_managed_subscription: 1,
        rails_legacy_subscription: 1,
        rails_gift: 1,
      },
    });
    assert.deepEqual(gateInputsDiff(base, reordered), []);
    // Only this yes may come after the review, and it can't be changed or dropped.
    const yes = (acceptNoBlockListMatch: string | null) =>
      Object.assign({}, base, { acceptNoBlockListMatch });
    assert.deepEqual(gateInputsDiff(base, yes("a")), []);
    assert.deepEqual(gateInputsDiff(yes("a"), yes("a")), []);
    assert.deepEqual(gateInputsDiff(yes("a"), yes("b")), ["acceptNoBlockListMatch"]);
    assert.deepEqual(gateInputsDiff(yes("a"), base), ["acceptNoBlockListMatch"]);
    const text = serializePlan({
      exportSha256: railsExport.sha256,
      database: "fixture_test",
      hostSha256: hostSha256("127.0.0.1"),
      databaseUserSha256: databaseUserSha256("root"),
      pass: "full",
      gateInputs: base,
      generatedAt: NOW_ISO,
      ops: analysis.plan.ops,
    });
    assert.deepEqual(parsePlan(text).gateInputs, base);
  });

  void test("#2.6: identity ops over --max-identity-ops, or any colliding identity write, fail either pass", () => {
    const lines = novemberData().map((value) =>
      value.includes('"railsUserId":"101","email"')
        ? value.replace('"u101@example.test"', '"moved101@example.test"')
        : value,
    );
    const moved = parseRailsAccessExport(exportText(lines));
    const identity = analyze(moved, julySnapshot(), NOW_MS, { pass: "identity" });
    assert.equal(identity.identityOps.count, 2, "101's email update and 111's link");
    assert.equal(buildReceipt(moved, identity, CTX).gate.pass, true);
    const capped = buildReceipt(moved, identity, ctx({ maxIdentityOps: 0 }));
    assert.match(capped.gate.failures.join(), /2 identity ops .* exceed --max-identity-ops 0/);
    const collided: DeltaAnalysis = {
      ...identity,
      identityOps: {
        ...identity.identityOps,
        collisions: { sameTarget: 1, targetHeld: 0, linkConflicts: 0, total: 1 },
      },
    };
    assert.match(
      buildReceipt(moved, collided, CTX).gate.failures.join(),
      /identity writes collide/,
    );

    const users = [
      { id: "a", email: "a@example.test", legacyRailsUserId: "1", matchedExportEmails: [] },
      { id: "b", email: "b@example.test", legacyRailsUserId: null, matchedExportEmails: [] },
    ];
    assert.deepEqual(
      emailMoveCollisions(
        [
          emailUpdateOp("a", "B@example.test"),
          emailUpdateOp("c", "new@example.test"),
          emailUpdateOp("d", "new@example.test"),
          linkOp("b", "2"),
          linkOp("b", "3"),
          linkOp("a", "4"),
        ],
        { users, exportEmailKeys: {} },
      ),
      { sameTarget: 1, targetHeld: 1, linkConflicts: 2, total: 4 },
    );
    assert.equal(emailMoveCollisions(analysis.plan.ops, julySnapshot()).total, 0);
  });

  void test("#2.7: type and organization changes count as access moves", () => {
    const snapshot = julySnapshot();
    const seat = ids.seatEntitlement("9001", "8001");
    const org = ids.subOrgEntitlement("9001", "7001");
    const changed: CbSnapshot = {
      ...snapshot,
      entitlements: [
        ...snapshot.entitlements.filter((row) => row.id !== seat && row.id !== org),
        ...snapshot.entitlements
          .filter((row) => row.id === seat)
          .map(
            (row): CbEntitlement =>
              Object.assign({}, row, { entitlementType: "egghead_lifetime_access" }),
          ),
        ...snapshot.entitlements
          .filter((row) => row.id === org)
          .map((row): CbEntitlement => Object.assign({}, row, { organizationId: ids.org("7003") })),
      ],
    };
    const result = analyze(railsExport, changed, NOW_MS);
    const reasons = (id: string) => {
      const op = opFor(result.plan.ops, "entitlement_update", id);
      return op && op.kind === "entitlement_update" ? op.reasons : [];
    };
    assert.ok(reasons(seat).includes("entitlementType_changed"));
    assert.ok(reasons(org).includes("organizationId_changed"));
    assert.equal(result.largeRevoke.entitlementMoves, 2);
  });

  void test("#3.5: a gift past MySQL's 2038 limit never expires, as purchases do", () => {
    const longGift = exportWith([
      JSON.stringify(backingGrant("gift", "7794", "101", { expiresAt: "2050-01-01 00:00:00" })),
    ]);
    const op = opFor(
      analyze(longGift, julySnapshot(), NOW_MS).plan.ops,
      "entitlement_grant",
      ids.backingEntitlement("rails_gift", "7794", "101"),
    );
    assert.ok(op && op.kind === "entitlement_grant");
    assert.equal(op.entitlement.expiresAt, null);
  });
});

void describe(
  "MySQL fixture: dry run, apply, idempotent re-run, resume",
  { skip: mysqlUrl ? false : "set ACCESS_DELTA_MYSQL_URL" },
  () => {
    type Store = typeof import("../apps/web/src/access/rails-access-delta-store");
    type Run = typeof import("./access-delta-run");
    type Adapter = typeof import("../apps/web/src/db/adapter");
    type Docker = typeof import("../apps/web/src/db/local-docker");
    type Evaluate = typeof import("../apps/web/src/access/evaluate");
    let store: Store;
    let run: Run;
    let db: ReturnType<Adapter["getEggheadDatabase"]>;
    let docker: Docker;
    let evaluate: Evaluate;
    const railsExport = parseRailsAccessExport(novemberExportText());
    const now = () => new Date(NOW_MS);
    // Tiny pages and chunks so keyset paging and chunked lookups really run.
    const SMALL = { pageSize: 3, chunkSize: 2, concurrency: 4, consistent: true };

    async function query(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
      if (sql.startsWith("CHECKSUM TABLE ")) {
        // Vitess does not implement CHECKSUM TABLE. Compare complete ordered
        // row images on both engines, including generated and timestamp fields.
        return Promise.all(
          FIXTURE_TABLES.map(async (table) => {
            const [rows] = await docker
              .getEggheadMysqlPool()
              .query(
                `SELECT * FROM \`${table}\` ORDER BY ${{ egghead_ErasureSuppression: "hmac", GrantSubscriptionMap: "stripeSubscriptionId" }[table] ?? "id"}`,
              );
            return { table, rows };
          }),
        );
      }
      const [rows] = await docker.getEggheadMysqlPool().query(sql, params);
      if (!Array.isArray(rows)) return []; // INSERT/UPDATE return a result header
      const list: unknown[] = rows;
      return list.filter(
        (row): row is Record<string, unknown> =>
          typeof row === "object" && row !== null && !Array.isArray(row),
      );
    }

    async function resetToJuly() {
      const pool = docker.getEggheadMysqlPool();
      // No foreign keys join these tables, so each step can run in parallel.
      await Promise.all(
        FIXTURE_TABLES.map((table) => pool.query(`DROP TABLE IF EXISTS \`${table}\``)),
      );
      await Promise.all(FIXTURE_DDL.map((ddl) => pool.query(ddl)));
      const july = julyCourseBuilder();
      await Promise.all([
        ...july.users.map((user) =>
          pool.query(
            "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, ?, ?, ?)",
            [user.id, user.email, user.name, user.role, JSON.stringify(user.fields)],
          ),
        ),
        ...july.organizations.map((org) =>
          pool.query("INSERT INTO egghead_Organization (id, name, fields) VALUES (?, ?, ?)", [
            org.id,
            org.name,
            JSON.stringify(org.fields),
          ]),
        ),
        ...july.memberships.map((membership) =>
          pool.query(
            "INSERT INTO egghead_OrganizationMembership (id, organizationId, userId, invitedById, role, fields) VALUES (?, ?, ?, ?, ?, ?)",
            [
              membership.id,
              membership.organizationId,
              membership.userId,
              membership.invitedById,
              membership.role,
              JSON.stringify(membership.fields),
            ],
          ),
        ),
        ...july.entitlements.map((row) =>
          pool.query(
            `INSERT INTO egghead_Entitlement
               (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt, deletedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              row.id,
              row.entitlementType,
              row.userId,
              row.organizationId,
              row.organizationMembershipId,
              row.sourceType,
              row.sourceId,
              JSON.stringify(row.metadata),
              row.expiresAt ? new Date(row.expiresAt) : null,
              row.deletedAt ? new Date(row.deletedAt) : null,
            ],
          ),
        ),
      ]);
    }

    /**
     * The app's own runtime access read for one user, against the fixture, on a
     * database clock pinned to the suite's NOW_ISO. The read compares expiresAt
     * with CURRENT_TIMESTAMP(3); on the server's real clock every fixture expiry
     * is a date bomb (user 103's 2026-12-15 period end turned main red that day).
     * This runs the app's SQL and verdict exactly as readAccessEntitlementsForUser
     * and evaluateContentAccessForUser do; only the session clock differs.
     */
    async function runtimeAccess(userId: string, legacyRailsPlaylistId = 555, clockMs = NOW_MS) {
      const connection = await docker.createEggheadMysqlConnection();
      try {
        await connection.query("SET TIMESTAMP = ?", [clockMs / 1000]);
        const [clock] = await connection.query(
          "SELECT CAST(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000 AS SIGNED) AS ms",
        );
        // Fail loudly if the server ignored the pin (some proxies drop SET TIMESTAMP).
        assert.deepEqual(
          Array.isArray(clock)
            ? clock.map((row) => Number("ms" in row ? row["ms"] : Number.NaN))
            : [],
          [clockMs],
          "the database clock is pinned",
        );
        const [rows] = await connection.execute<AccessEntitlementRow[]>(
          evaluate.ACCESS_ENTITLEMENT_ROWS_SQL,
          [userId, userId, userId],
        );
        return evaluate.evaluateAccessEntitlementRows(rows, { legacyRailsPlaylistId });
      } finally {
        await connection.end();
      }
    }

    async function applyAll(
      ops: readonly DeltaOp[],
      cursor: ApplyCursor,
      options: {
        batchSize: number;
        maxBatches?: number;
        blockedRailsUserIds?: readonly string[];
        saveCursor?: (next: ApplyCursor) => Promise<void>;
      },
      exportFor?: typeof railsExport,
    ) {
      const saved: ApplyCursor[] = [];
      const { saveCursor, ...rest } = options;
      const result = await run.applyAndVerify(db, exportFor ?? railsExport, ops, cursor, {
        ...rest,
        now,
        analysisNowMs: NOW_MS,
        readOptions: SMALL,
        saveCursor: async (next) => {
          saved.push(next);
          await saveCursor?.(next);
        },
      });
      return { ...result, saved };
    }

    const database = new URL(mysqlUrl ?? "mysql://x/none").pathname.slice(1);

    /** The CLI with the fixture's first-run acceptances (dry run and apply must match). */
    function cli(args: readonly string[]) {
      return cliRaw([...args, ...FIXTURE_ACCEPT_ARGS]);
    }

    /** The CLI with flags as given, plus that empty list where a full import needs one. */
    async function cliRaw(
      args: readonly string[],
      env: Record<string, string> = {},
      script = "scripts/access-delta.ts",
    ) {
      const exportFile = args[args.indexOf("--export") + 1];
      const needsList =
        script === "scripts/access-delta.ts" &&
        !args.includes("--exhausted") &&
        !args.includes("--identity-pass") &&
        exportFile !== undefined;
      // Nobody in these fixtures is on the block list, so an undo asks whether the key is right.
      const more = needsList
        ? ["--exhausted", await emptyExhaustedList(exportFile)]
        : script === "scripts/access-delta-rollback.ts"
          ? ["--block-list-key-checked", await markOf("synthetic-access-fixture-key")]
          : [];
      return cliAsGiven([...args, ...more], env, script);
    }

    /** The CLI as a child process against the fixture database, exactly these flags. */
    function cliAsGiven(
      args: readonly string[],
      env: Record<string, string> = {},
      script = "scripts/access-delta.ts",
    ) {
      return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", script, ...args], {
          env: {
            ...process.env,
            TZ: "UTC",
            TSX_TSCONFIG_PATH: "apps/web/tsconfig.json",
            DATABASE_URL: mysqlUrl,
            EGGHEAD_RUNTIME: process.env["ACCESS_DELTA_MYSQL_FIXTURE_USER_SHA256"]
              ? "production"
              : "local",
            ...env,
          },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stderr }));
      });
    }

    function apply(file: string, out: string, extra: readonly string[]) {
      return cli([
        "--export",
        file,
        "--out",
        out,
        "--apply",
        "--confirm-database",
        database,
        ...extra,
      ]);
    }

    function resume(file: string, out: string, extra: readonly string[]) {
      return cli([
        "--export",
        file,
        "--out",
        out,
        "--resume",
        "--confirm-database",
        database,
        ...extra,
      ]);
    }

    function cursorFor(ops: readonly DeltaOp[]) {
      return newCursor(
        {
          exportSha256: railsExport.sha256,
          database: "fixture_test",
          planSha256: planSha256(ops),
          ops,
        },
        NOW_ISO,
      );
    }

    before(async () => {
      process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = "synthetic-access-fixture-key";
      process.env["DATABASE_URL"] = mysqlUrl;
      process.env["EGGHEAD_RUNTIME"] = process.env["ACCESS_DELTA_MYSQL_FIXTURE_USER_SHA256"]
        ? "production"
        : "local";
      docker = await import("../apps/web/src/db/local-docker");
      const safety = docker.assertDatabaseUrlForRuntime(mysqlUrl);
      const fixtureBranch =
        safety.productionDatabaseAllowed &&
        process.env["ACCESS_DELTA_MYSQL_FIXTURE_USER_SHA256"] ===
          databaseUserSha256(decodeURIComponent(safety.url.username));
      if (!fixtureBranch && (!safety.localDockerOnly || !safety.database.endsWith("_test"))) {
        throw new Error(`Refusing a non-disposable access-delta test database: ${safety.database}`);
      }
      docker.assertCommerceWritesAllowed(mysqlUrl);
      store = await import("../apps/web/src/access/rails-access-delta-store");
      run = await import("./access-delta-run");
      evaluate = await import("../apps/web/src/access/evaluate");
      db = (await import("../apps/web/src/db/adapter")).getEggheadDatabase();
    });

    after(async () => {
      await docker?.getEggheadMysqlPool().end();
    });

    /** The grants mirror maps team 9004's Stripe subscription long before any adoption. */
    async function mapAdoptedTeam() {
      await query(
        "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
        [ADOPTED_STRIPE, ADOPTED_SUB],
      );
    }

    /**
     * Do in MySQL what S5's adoption does for team 9004 (see adoptedSnapshot), in
     * S5's lock order: the map row, the merchant subscription, then the imported
     * grants and memberships, all before any write. `runOn` is a session; the
     * default autocommits each statement.
     */
    async function adoptTeamInDatabase(
      runOn: SessionStatement = async (statement, params) => {
        await query(statement, params);
      },
      afterLocks: () => Promise<void> = async () => undefined,
    ) {
      await runOn(
        "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? FOR UPDATE",
        [ADOPTED_STRIPE],
      );
      await runOn("SELECT id FROM egghead_MerchantSubscription WHERE identifier = ? FOR UPDATE", [
        ADOPTED_STRIPE,
      ]);
      await runOn(
        "SELECT id FROM egghead_Entitlement WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND deletedAt IS NULL ORDER BY id FOR UPDATE",
        [ADOPTED_SUB],
      );
      await runOn(
        "SELECT id FROM egghead_OrganizationMembership WHERE organizationId = ? ORDER BY id FOR UPDATE",
        [ADOPTED_ORG],
      );
      await afterLocks();
      await runOn(
        "UPDATE egghead_Entitlement SET deletedAt = ? WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND deletedAt IS NULL",
        [new Date(ADOPTED_AT), ADOPTED_SUB],
      );
      await runOn(
        "UPDATE egghead_OrganizationMembership SET fields = JSON_SET(COALESCE(fields, JSON_OBJECT()), '$.hasAccountMemberRole', CAST('false' AS JSON)) WHERE organizationId = ?",
        [ADOPTED_ORG],
      );
      await runOn(
        `INSERT INTO egghead_Entitlement
           (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt)
         VALUES (?, 'egghead_all_access_subscription', ?, ?, ?, 'stripe_subscription', 'cb-team-subscription', '{}', ?)`,
        [
          CB_TEAM_GRANT,
          ids.user("105"),
          ADOPTED_ORG,
          ids.membership("8005"),
          new Date("2026-12-31T00:00:00.000Z"),
        ],
      );
      await runOn(
        "INSERT INTO egghead_MerchantSubscription (id, identifier, merchantAccountId, merchantCustomerId, merchantProductId) VALUES ('msub-adopted-7004', ?, 'macct-fixture', 'mcus-fixture', 'mprod-fixture')",
        [ADOPTED_STRIPE],
      );
      await runOn(
        "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES ('cb_sub_adopted_7004', ?, 'product-team', 'msub-adopted-7004', 'active', ?)",
        [ADOPTED_ORG, JSON.stringify({ seats: 5, handover: handoverMarker("adopted") })],
      );
    }

    /**
     * Do in MySQL what S5's handback does for team 9004, in its lock order
     * (handover-store.ts): the merchant subscription and the subscription row
     * (`existingRow`), then the team's grants, then its memberships, all before
     * any write. Then: close CourseBuilder's grant, reopen the imported grants,
     * restore the member flags adoption cleared, and mark the row released.
     */
    async function handBackInDatabase(
      runOn: SessionStatement,
      flaggedBeforeAdoption: readonly string[],
      afterRowLock: () => Promise<void> = async () => undefined,
    ) {
      await runOn("SELECT id FROM egghead_MerchantSubscription WHERE identifier = ? FOR UPDATE", [
        ADOPTED_STRIPE,
      ]);
      await runOn(
        "SELECT id FROM egghead_Subscription WHERE merchantSubscriptionId = 'msub-adopted-7004' FOR UPDATE",
      );
      await afterRowLock();
      await runOn(
        "SELECT id FROM egghead_Entitlement WHERE organizationId = ? OR (sourceType = 'rails_account_subscription' AND sourceId = ?) ORDER BY id FOR UPDATE",
        [ADOPTED_ORG, ADOPTED_SUB],
      );
      await runOn(
        "SELECT id FROM egghead_OrganizationMembership WHERE organizationId = ? ORDER BY id FOR UPDATE",
        [ADOPTED_ORG],
      );
      await runOn("UPDATE egghead_Entitlement SET deletedAt = ? WHERE id = ?", [
        new Date(Date.parse(ADOPTED_AT) + 1000),
        CB_TEAM_GRANT,
      ]);
      await runOn(
        "UPDATE egghead_Entitlement SET deletedAt = NULL WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND deletedAt = ?",
        [ADOPTED_SUB, new Date(ADOPTED_AT)],
      );
      if (flaggedBeforeAdoption.length > 0)
        await runOn(
          `UPDATE egghead_OrganizationMembership SET fields = JSON_SET(fields, '$.hasAccountMemberRole', CAST('true' AS JSON)) WHERE id IN (${flaggedBeforeAdoption.map(() => "?").join(", ")})`,
          [...flaggedBeforeAdoption],
        );
      await runOn(
        "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.handover', CAST(? AS JSON)) WHERE id = 'cb_sub_adopted_7004'",
        [JSON.stringify(handoverMarker("released"))],
      );
    }

    /** Memberships on team 9004 whose Rails member flag is set. */
    async function flaggedMemberships() {
      return (
        await query(
          "SELECT id FROM egghead_OrganizationMembership WHERE organizationId = ? AND JSON_EXTRACT(fields, '$.hasAccountMemberRole') = true ORDER BY id",
          [ADOPTED_ORG],
        )
      ).map((row) => String(row["id"]));
    }

    /** Every row of the adopted team, whole, ordered. */
    async function teamRows() {
      return {
        entitlements: await query(
          "SELECT * FROM egghead_Entitlement WHERE organizationId = ? OR (sourceType = 'rails_account_subscription' AND sourceId = ?) ORDER BY id",
          [ADOPTED_ORG, ADOPTED_SUB],
        ),
        memberships: await query(
          "SELECT * FROM egghead_OrganizationMembership WHERE organizationId = ? ORDER BY id",
          [ADOPTED_ORG],
        ),
        subscriptions: await query("SELECT * FROM egghead_Subscription ORDER BY id"),
      };
    }

    void test("R5: the real import after an adoption leaves the team exactly as adoption left it", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      await adoptTeamInDatabase();
      const teamBefore = await teamRows();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-r5-"));
      try {
        const file = await writeExportIn(dir, "november.jsonl", novemberData(), 60_000);
        const out = path.join(dir, "run");
        const dry = await cli(["--export", file, "--out", out]);
        assert.equal(dry.code, 0, dry.stderr);
        assert.match(dry.stderr, /gate pass/);
        const applied = await apply(file, out, ["--expect-plan", await planShaIn(out)]);
        assert.equal(applied.code, 0, applied.stderr);
        const receipt: unknown = JSON.parse(await readFile(path.join(out, "receipt.json"), "utf8"));
        assert.ok(typeof receipt === "object" && receipt !== null && "handedOver" in receipt);
        // r1: the totals on disk are the withheld ops, counted (the pure plan on the same rows).
        const withheld = analyze(railsExport, adoptedSnapshot(), NOW_MS).plan.handedOver;
        assert.deepEqual(receipt.handedOver, withheld);
        assert.ok(
          withheld.teams === 1 && withheld.entitlementOps > 0 && withheld.membershipOps > 0,
        );
        // The team, byte for byte: closed imported grants, cleared flags, CourseBuilder's grant.
        assert.deepEqual(await teamRows(), teamBefore);
        // The import did run: 101's July seat (no expiry) now carries Rails' period end.
        const renewed = await query(
          "SELECT DATE_FORMAT(expiresAt, '%Y-%m-%d') AS at FROM egghead_Entitlement WHERE id = ?",
          [ids.seatEntitlement("9001", "8001")],
        );
        const renewedAt = renewed[0]?.["at"];
        assert.ok(typeof renewedAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(renewedAt));
        // Access is CourseBuilder's roster: 105 kept, 107 removed, 106 never added.
        assert.equal((await runtimeAccess(ids.user("105"))).granted, true);
        assert.equal((await runtimeAccess(ids.user("107"))).granted, false);
        assert.equal((await runtimeAccess(ids.user("106"))).granted, false);
        // A second run plans nothing.
        const again = await cli(["--export", file, "--out", path.join(dir, "again")]);
        assert.match(again.stderr, /dry-run: 0 changes/);

        // A handback hands the team back: the import owns it again.
        await query(
          "UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.handover.state', 'released') WHERE id = 'cb_sub_adopted_7004'",
        );
        // r1: the released plan is applied, and Rails drives the team again.
        const back = path.join(dir, "handback");
        // Its plan has a map row and no open grant, so somebody rules on it after a look at Stripe.
        const unruled = await cli(["--export", file, "--out", path.join(dir, "unruled")]);
        assert.match(unruled.stderr, /gate FAIL/);
        const ruling = ["--mapped-plan", "9004=rails"];
        const backDry = await cli(["--export", file, "--out", back, ...ruling]);
        assert.equal(backDry.code, 0, backDry.stderr);
        const backPlan = ["--expect-plan", await planShaIn(back)];
        const backApplied = await apply(file, back, [...backPlan, ...ruling]);
        assert.equal(backApplied.code, 0, backApplied.stderr);
        const backReceipt: unknown = JSON.parse(
          await readFile(path.join(back, "receipt.json"), "utf8"),
        );
        assert.ok(
          typeof backReceipt === "object" && backReceipt !== null && "handedOver" in backReceipt,
        );
        assert.deepEqual(backReceipt.handedOver, {
          teams: 0,
          entitlementOps: 0,
          membershipOps: 0,
          organizationOps: 0,
        });
        const flag = await query(
          "SELECT JSON_EXTRACT(fields, '$.hasAccountMemberRole') AS member FROM egghead_OrganizationMembership WHERE id = ?",
          [ids.membership("8005")],
        );
        assert.equal(flag[0]?.["member"], true);
        // 106's Rails seat lands; 107's stays gone, as Rails says.
        assert.equal((await runtimeAccess(ids.user("106"))).granted, true);
        assert.equal((await runtimeAccess(ids.user("107"))).granted, false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("R5: an adoption that commits between plan and apply rolls the whole batch back", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      const plan = run.analyze(
        railsExport,
        await store.readCbSnapshot(db, railsExport, SMALL),
        NOW_MS,
      ).plan;
      assert.ok(plan.ops.some((op) => inAdoptedTeam(op, adoptedSnapshot())));
      await adoptTeamInDatabase();
      const checksum = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const rowsBefore = await checksum();
      await assert.rejects(
        applyAll(plan.ops, cursorFor(plan.ops), { batchSize: 10_000 }),
        (error: unknown) => error instanceof Error && error.name === "HandedOverConflictError",
      );
      assert.deepEqual(await checksum(), rowsBefore);
    });

    void test("R5 r1 B1: a stale grant on an adopted source is refused in another organization or none", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      const plan = run.analyze(
        railsExport,
        await store.readCbSnapshot(db, railsExport, SMALL),
        NOW_MS,
        // The plan has a map row: the new seat arrives only on a ruling for Rails.
        { writerPlans: { exhausted: new Set(), rulings: new Map([["9004", "rails"]]) } },
      ).plan;
      const seat = opFor(plan.ops, "entitlement_grant", ids.seatEntitlement("9004", "8006"));
      assert.ok(seat && seat.kind === "entitlement_grant");
      await adoptTeamInDatabase();
      const checksum = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const rowsBefore = await checksum();
      // Neither organization is adopted: only the source names the team.
      const stale = [null, ids.org("7001")].map(
        (organizationId): DeltaOp =>
          Object.assign({}, seat, {
            entitlement: Object.assign({}, seat.entitlement, { organizationId }),
          }),
      );
      const refused = async (op: DeltaOp) => {
        await assert.rejects(
          applyAll([op], cursorFor([op]), { batchSize: 10 }),
          (error: unknown) => error instanceof Error && error.name === "HandedOverConflictError",
        );
        assert.deepEqual(await checksum(), rowsBefore);
      };
      const [noOrganization, otherOrganization] = stale;
      assert.ok(noOrganization && otherOrganization);
      await refused(noOrganization);
      await refused(otherOrganization);
    });

    void test("R5 r1 B2: an op whose existing row moved into an adopted team after the plan is refused", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      const plan = run.analyze(
        railsExport,
        await store.readCbSnapshot(db, railsExport, SMALL),
        NOW_MS,
      ).plan;
      const seatId = ids.seatEntitlement("9001", "8001");
      const renew = plan.ops.filter(
        (op) => entitlementOpId(op) === seatId && !inAdoptedTeam(op, adoptedSnapshot()),
      );
      assert.equal(renew.length, 1);
      await adoptTeamInDatabase();
      await query("UPDATE egghead_Entitlement SET organizationId = ? WHERE id = ?", [
        ADOPTED_ORG,
        seatId,
      ]);
      const checksum = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const rowsBefore = await checksum();
      await assert.rejects(
        applyAll(renew, cursorFor(renew), { batchSize: 10 }),
        (error: unknown) => error instanceof Error && error.name === "HandedOverConflictError",
      );
      assert.deepEqual(await checksum(), rowsBefore);
    });

    void test("R5 r1 B3: a released marker on another organization's row refuses the snapshot read", async () => {
      await resetToJuly();
      await query(
        "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES ('cb_sub_moved', ?, 'p', 'm', 'active', ?)",
        [ids.org("7001"), JSON.stringify({ handover: handoverMarker("released") })],
      );
      await assert.rejects(store.readCbSnapshot(db, railsExport, SMALL), HandoverMarkerError);
    });

    /** A second session, for adoption racing an apply. */
    async function adoptionSession() {
      const connection = await docker.getEggheadMysqlPool().getConnection();
      try {
        await connection.beginTransaction();
      } catch (error) {
        connection.release();
        throw error;
      }
      const runOn: SessionStatement = async (statement, params = []) => {
        await connection.query(statement, params);
      };
      return { connection, run: runOn };
    }

    /**
     * True once a statement matching `pattern` is blocked on a row lock another
     * transaction holds (r3: an InnoDB lock wait, not merely a running statement).
     */
    async function lockWaiting(pattern: string) {
      const rows = await query(
        "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_INFO LIKE ?",
        [pattern],
      );
      return Number(rows[0]?.["n"]) > 0;
    }

    /** What must hold after any adoption: no live Rails grant or seat flag on the team. */
    async function assertAdoptionHolds() {
      const live = await query(
        "SELECT id FROM egghead_Entitlement WHERE deletedAt IS NULL AND sourceType = 'rails_account_subscription' AND (sourceId = ? OR organizationId = ?)",
        [ADOPTED_SUB, ADOPTED_ORG],
      );
      assert.deepEqual(live, []);
      const flagged = await query(
        "SELECT id FROM egghead_OrganizationMembership WHERE organizationId = ? AND JSON_EXTRACT(fields, '$.hasAccountMemberRole') = true",
        [ADOPTED_ORG],
      );
      assert.deepEqual(flagged, []);
      assert.equal((await runtimeAccess(ids.user("105"))).granted, true);
      assert.equal((await runtimeAccess(ids.user("106"))).granted, false, "106");
      assert.equal((await runtimeAccess(ids.user("107"))).granted, false, "107");
    }

    void test("R5 race (a): an adoption waits for an apply that holds the team, then closes what it wrote", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      const plan = run.analyze(
        railsExport,
        await store.readCbSnapshot(db, railsExport, SMALL),
        NOW_MS,
      ).plan;
      assert.ok(plan.ops.some((op) => inAdoptedTeam(op, adoptedSnapshot())));
      const holding = gate();
      const commitGate = gate();
      let cursorSaves = 0;
      // The first cursor save runs inside the batch transaction, after its writes.
      const applying = applyAll(plan.ops, cursorFor(plan.ops), {
        batchSize: 10_000,
        saveCursor: async () => {
          cursorSaves++;
          if (cursorSaves > 1) return;
          holding.open();
          await commitGate.promise;
        },
      });
      await holding.promise;
      // r3: release the parked importer whatever fails, the session open included.
      try {
        const adoption = await adoptionSession();
        // r2: one finally owns the session, so a failed wait can't leak its locks.
        try {
          const adopting = adoptTeamInDatabase(adoption.run).then(
            () => null,
            (error: unknown) => error,
          );
          try {
            await waitFor(() =>
              lockWaiting(
                "SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId%FOR UPDATE",
              ),
            );
          } finally {
            commitGate.open();
          }
          assert.equal((await applying).verify.remainingOps, 0);
          assert.equal(await adopting, null);
          await adoption.connection.commit();
        } finally {
          await adoption.connection.rollback();
          adoption.connection.release();
        }
      } finally {
        commitGate.open();
      }
      // The adoption's locked reads saw every apply write on the team and closed it.
      await assertAdoptionHolds();
    });

    void test("R5 race (b): an apply waits for an adoption that holds the team, then rolls back whole", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      const plan = run.analyze(
        railsExport,
        await store.readCbSnapshot(db, railsExport, SMALL),
        NOW_MS,
      ).plan;
      assert.ok(plan.ops.some((op) => inAdoptedTeam(op, adoptedSnapshot())));
      const adoption = await adoptionSession();
      try {
        await adoptTeamInDatabase(adoption.run);
      } catch (error) {
        await adoption.connection.rollback();
        adoption.connection.release();
        throw error;
      }
      const applying = applyAll(plan.ops, cursorFor(plan.ops), { batchSize: 10_000 }).then(
        () => null,
        (error: unknown) => error,
      );
      try {
        await waitFor(() =>
          lockWaiting(
            "SELECT stripeSubscriptionId FROM GrantSubscriptionMap WHERE stripeSubscriptionId IN%FOR SHARE",
          ),
        );
      } finally {
        // Commit even on a failed wait: the apply behind it must not hang.
        await adoption.connection.commit();
        adoption.connection.release();
      }
      // Committed state right after the adoption; the waiting apply has written nothing visible.
      const adopted = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const outcome = await applying;
      assert.ok(outcome instanceof Error && outcome.name === "HandedOverConflictError");
      assert.deepEqual(await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`), adopted);
      await assertAdoptionHolds();
    });

    void test("R5 r2 B2: a marker in string-encoded fields is read: a malformed one refuses, a good one is adopted", async () => {
      await resetToJuly();
      await query(
        "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES ('cb_sub_string_bad', ?, 'p', 'm', 'active', JSON_QUOTE(?))",
        [ADOPTED_ORG, JSON.stringify({ handover: { state: "adopted" } })],
      );
      await assert.rejects(store.readCbSnapshot(db, railsExport, SMALL), HandoverMarkerError);
      await query("DELETE FROM egghead_Subscription WHERE id = 'cb_sub_string_bad'");
      await query(
        "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES ('cb_sub_string_good', ?, 'p', 'm', 'active', JSON_QUOTE(?))",
        [ADOPTED_ORG, JSON.stringify({ seats: 5, handover: handoverMarker("adopted") })],
      );
      const [type] = await query(
        "SELECT JSON_TYPE(fields) AS t FROM egghead_Subscription WHERE id = 'cb_sub_string_good'",
      );
      assert.equal(type?.["t"], "STRING");
      assert.deepEqual((await store.readCbSnapshot(db, railsExport, SMALL)).handedOver, [
        { sourceId: ADOPTED_SUB, organizationId: ADOPTED_ORG },
      ]);
    });

    void test("R5 r3 B1: a string-encoded marker under an escaped key is still read, and refuses", async () => {
      await resetToJuly();
      const escaped = String.raw`{"\u0068andover":{"state":"adopted"}}`;
      await query(
        "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES ('cb_sub_string_escaped', ?, 'p', 'm', 'active', JSON_QUOTE(?))",
        [ADOPTED_ORG, escaped],
      );
      const [stored] = await query(
        "SELECT JSON_TYPE(fields) AS t, LOCATE('handover', JSON_UNQUOTE(fields)) AS at FROM egghead_Subscription WHERE id = 'cb_sub_string_escaped'",
      );
      // Stored as a string with no literal "handover" in it: a text match misses it.
      assert.equal(stored?.["t"], "STRING");
      assert.equal(Number(stored?.["at"]), 0);
      await assert.rejects(
        store.readCbSnapshot(db, railsExport, SMALL),
        (error: unknown) =>
          error instanceof HandoverMarkerError &&
          error.message === "Handover marker does not parse",
      );
    });

    /** The plan's membership ops on team 9004, at least one on an existing row. */
    async function membershipOnlyBatch() {
      const plan = run.analyze(
        railsExport,
        await store.readCbSnapshot(db, railsExport, SMALL),
        NOW_MS,
      ).plan;
      const ops = plan.ops.filter(
        (op) => isMembershipOp(op) && inAdoptedTeam(op, adoptedSnapshot()),
      );
      const existing = new Set(
        (
          await query("SELECT id FROM egghead_OrganizationMembership WHERE organizationId = ?", [
            ADOPTED_ORG,
          ])
        ).map((row) => String(row["id"])),
      );
      assert.ok(ops.length > 0 && ops.every(isMembershipOp));
      assert.ok(ops.some((op) => existing.has(membershipOpId(op))));
      return ops;
    }

    void test("R5 r2 B3: a membership-only batch waits for an adoption holding the team's memberships, then refuses", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      const ops = await membershipOnlyBatch();
      const locksHeld = gate();
      const resumeAdoption = gate();
      const adoption = await adoptionSession();
      try {
        // Paused after taking every lock (memberships included), before any write.
        const adopting = adoptTeamInDatabase(adoption.run, async () => {
          locksHeld.open();
          await resumeAdoption.promise;
        }).then(
          () => null,
          (error: unknown) => error,
        );
        await locksHeld.promise;
        const applying = applyAll(ops, cursorFor(ops), { batchSize: 10_000 }).then(
          () => null,
          (error: unknown) => error,
        );
        try {
          await waitFor(() =>
            lockWaiting("select `organizationId` from `egghead_OrganizationMembership`%for update"),
          );
        } finally {
          resumeAdoption.open();
          assert.equal(await adopting, null);
          await adoption.connection.commit();
        }
        const adopted = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
        const outcome = await applying;
        // Consistent lock order: the batch waits, then sees the marker. No deadlock.
        assert.ok(
          outcome instanceof Error && outcome.name === "HandedOverConflictError",
          String(outcome),
        );
        assert.ok(isSafeRefusal(outcome));
        assert.deepEqual(await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`), adopted);
        await assertAdoptionHolds();
      } finally {
        await adoption.connection.rollback();
        adoption.connection.release();
      }
    });

    void test("R5 r2 B3: an adoption waits for a membership-only batch holding the team, then clears what it wrote", async () => {
      await resetToJuly();
      await mapAdoptedTeam();
      const ops = await membershipOnlyBatch();
      const holding = gate();
      const commitGate = gate();
      let cursorSaves = 0;
      // The first cursor save runs inside the batch transaction, after its writes.
      const applying = applyAll(ops, cursorFor(ops), {
        batchSize: 10_000,
        saveCursor: async () => {
          cursorSaves++;
          if (cursorSaves > 1) return;
          holding.open();
          await commitGate.promise;
        },
      }).then(
        (result) => result,
        (error: unknown) => error,
      );
      await holding.promise;
      // r3: release the parked importer whatever fails, the session open included.
      try {
        const adoption = await adoptionSession();
        try {
          const adopting = adoptTeamInDatabase(adoption.run).then(
            () => null,
            (error: unknown) => error,
          );
          try {
            await waitFor(() =>
              lockWaiting(
                "SELECT id FROM egghead_OrganizationMembership WHERE organizationId%FOR UPDATE",
              ),
            );
          } finally {
            commitGate.open();
          }
          const applied = await applying;
          assert.ok(!(applied instanceof Error), String(applied));
          assert.equal(await adopting, null);
          await adoption.connection.commit();
        } finally {
          await adoption.connection.rollback();
          adoption.connection.release();
        }
      } finally {
        commitGate.open();
      }
      // The adoption's locked reads saw the batch's membership writes and cleared them.
      await assertAdoptionHolds();
    });

    void test("PR 186: a membership-only batch racing a handback deadlocks safely: one side rolls back whole, the handback finishes", async (context) => {
      // The handback locks the subscription row before memberships; the batch
      // locks memberships before the organization's subscription rows (the
      // order first adoption needs). Kept on purpose: InnoDB rolls one side back.
      // Every row of every fixture table, less the insert-time stamps, which
      // differ between the two runs below.
      const checksum = async () =>
        (await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`)).map((entry) => ({
          table: entry["table"],
          rows: (Array.isArray(entry["rows"]) ? entry["rows"] : []).map((row: unknown) =>
            Object.fromEntries(
              (typeof row === "object" && row !== null ? Object.entries(row) : []).filter(
                ([column]) => column !== "createdAt" && column !== "updatedAt",
              ),
            ),
          ),
        }));
      // The handback alone, for the expected final state.
      await resetToJuly();
      await mapAdoptedTeam();
      const flagged = await flaggedMemberships();
      assert.ok(flagged.length > 0);
      await adoptTeamInDatabase();
      const alone = await adoptionSession();
      try {
        await handBackInDatabase(alone.run, flagged);
        await alone.connection.commit();
      } finally {
        await alone.connection.rollback();
        alone.connection.release();
      }
      const expected = await checksum();

      await resetToJuly();
      await mapAdoptedTeam();
      const ops = await membershipOnlyBatch();
      assert.deepEqual(await flaggedMemberships(), flagged);
      await adoptTeamInDatabase();
      const rowLocked = gate();
      const resumeHandback = gate();
      let handbackAttempts = 0;
      // S5's handback retries a deadlock or lock wait timeout, three attempts.
      const attemptHandback = async (): Promise<unknown> => {
        handbackAttempts++;
        const session = await adoptionSession();
        const outcome = await handBackInDatabase(
          session.run,
          flagged,
          handbackAttempts === 1
            ? async () => {
                rowLocked.open();
                await resumeHandback.promise;
              }
            : undefined,
        )
          .then(async () => {
            await session.connection.commit();
            return null;
          })
          .catch((error: unknown) => error)
          .finally(async () => {
            await session.connection.rollback();
            session.connection.release();
          });
        const errno = Reflect.get(Object(outcome), "errno");
        if (outcome !== null && (errno === 1213 || errno === 1205) && handbackAttempts < 3)
          return attemptHandback();
        return outcome;
      };
      const handingBack = attemptHandback();
      let applying: Promise<unknown> = Promise.resolve(null);
      try {
        await rowLocked.promise;
        applying = applyAll(ops, cursorFor(ops), { batchSize: 10_000 }).then(
          () => null,
          (error: unknown) => error,
        );
        // The batch holds the team's memberships and waits on its subscription row.
        await waitFor(() =>
          lockWaiting(
            "%from `egghead_Subscription` where `egghead_Subscription`.`organizationId` = %for share",
          ),
        );
      } finally {
        resumeHandback.open();
      }
      const outcome = await applying;
      assert.equal(await handingBack, null, "the handback finishes");
      const report = run.lockConflictReport(new run.ApplyBatchError(outcome));
      if (report) {
        // The batch was the deadlock victim: retryable, nothing written.
        assert.equal(report.exitCode, 75);
        assert.match(report.message, /wrote nothing/);
        context.diagnostic("deadlock: the batch rolled back (exit 75)");
      } else {
        // The handback was the victim (or there was no deadlock): the batch saw
        // the adopted marker and refused; the handback's retry then finished.
        assert.ok(
          outcome instanceof Error && outcome.name === "HandedOverConflictError",
          String(outcome),
        );
        context.diagnostic(`handback attempts: ${String(handbackAttempts)}`);
      }
      // Exactly the handback's state: the batch wrote nothing.
      assert.deepEqual(await checksum(), expected);
      const marker = await query(
        "SELECT JSON_UNQUOTE(JSON_EXTRACT(fields, '$.handover.state')) AS state FROM egghead_Subscription WHERE id = 'cb_sub_adopted_7004'",
      );
      assert.equal(marker[0]?.["state"], "released");
      assert.deepEqual(await flaggedMemberships(), flagged);
    });

    for (const { when, size, args } of [
      { when: "in the first batch writes nothing", size: 100, args: ["--batch-size", "100"] },
      { when: "in a later batch keeps the ones before it", size: 10, args: [] },
    ]) {
      void test(`R5 r2 B3: a lock conflict in the real CLI ${when}, is reported retryable, and --resume finishes`, async (context) => {
        if (process.env["ACCESS_DELTA_MYSQL_FIXTURE_USER_SHA256"]) {
          // SET GLOBAL needs a local server; the fixture branch can't take it.
          context.skip("local MySQL only");
          return;
        }
        await resetToJuly();
        const dir = await mkdtemp(path.join(tmpdir(), "access-delta-r5-lock-"));
        const pool = docker.getEggheadMysqlPool();
        const holder = await pool.getConnection();
        const [timeoutRows] = await holder.query("SELECT @@GLOBAL.innodb_lock_wait_timeout AS t");
        const previous = Number(
          Array.isArray(timeoutRows) ? Reflect.get(timeoutRows[0] ?? {}, "t") : Number.NaN,
        );
        assert.ok(Number.isInteger(previous) && previous > 0);
        try {
          const file = await writeExportIn(dir, "november.jsonl", novemberData(), 60_000);
          const out = path.join(dir, "run");
          const dry = await cli(["--export", file, "--out", out]);
          assert.equal(dry.code, 0, dry.stderr);
          const sha = await planShaIn(out);
          const plan = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
          const ordered = plan.ops.toSorted((a, b) => (a.key < b.key ? -1 : 1));
          // Another writer holds this row. The batch that writes it must stop. A batch before it
          // that locks other grants may stop too: MySQL can count a table this small wrong, and
          // then it reads the whole index to find a few ids, and waits for every row on the way.
          const held = ids.seatEntitlement("9001", "8001");
          const heldAt = ordered.findIndex(
            (op) =>
              ("entitlement" in op && op.entitlement.id === held) ||
              ("entitlementId" in op && op.entitlementId === held),
          );
          assert.ok(heldAt >= 0, "the plan writes the held row");
          const batchOf = (index: number) => Math.floor(index / size) * size;
          const firstGrant = ordered.findIndex(
            (op) => "entitlement" in op || "entitlementId" in op,
          );
          const [least, most] = [batchOf(firstGrant), batchOf(heldAt)];
          assert.equal(least > 0, size === 10, "the batch the title says");
          const storedRows = async (ops: readonly DeltaOp[]) =>
            new Map(
              await Promise.all(
                undoForOps(plan.undoRows ?? [], ops).map(
                  async ({ table, id }) =>
                    [
                      `${table} ${id}`,
                      await query(`SELECT * FROM ${table} WHERE id = ?`, [id]),
                    ] as const,
                ),
              ),
            );
          const rowsAtStart = await storedRows(ordered);
          await holder.beginTransaction();
          await holder.query("SELECT id FROM egghead_Entitlement WHERE id = ? FOR UPDATE", [held]);
          await holder.query("SET GLOBAL innodb_lock_wait_timeout = 1");
          const checksum = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
          const rowsBefore = await checksum();
          const refused = await apply(file, out, ["--expect-plan", sha, ...args]);
          await holder.query(`SET GLOBAL innodb_lock_wait_timeout = ${previous}`);
          await holder.rollback();
          assert.equal(refused.code, 75, refused.stderr);
          assert.match(refused.stderr, /lock conflict \(MySQL 1205\); retryable/);
          assert.match(refused.stderr, /--resume/);
          const { appliedOps, totalOps } = z
            .object({ appliedOps: z.number(), totalOps: z.number() })
            .parse(JSON.parse(await readFile(path.join(out, "cursor.json"), "utf8")));
          assert.equal(totalOps, ordered.length);
          assert.equal(appliedOps, batchOf(appliedOps), "whole batches only");
          assert.ok(
            least <= appliedOps && appliedOps <= most,
            `${appliedOps} applied, not ${least} to ${most}`,
          );
          for (const [row, stored] of await storedRows(ordered.slice(0, appliedOps)))
            assert.notDeepEqual(stored, rowsAtStart.get(row), `${row}: the batches before it stay`);
          for (const [row, stored] of await storedRows(ordered.slice(appliedOps)))
            assert.deepEqual(
              stored,
              rowsAtStart.get(row),
              `${row}: nothing from the stopped batch on`,
            );
          if (appliedOps === 0) assert.deepEqual(await checksum(), rowsBefore);
          const resumed = await resume(file, out, ["--expect-plan", sha]);
          assert.equal(resumed.code, 0, resumed.stderr);
          // r3 B2: exit 76's advice. --resume on a complete cursor writes nothing and verifies again.
          const rowsApplied = await checksum();
          const verified = await resume(file, out, ["--expect-plan", sha]);
          assert.equal(verified.code, 0, verified.stderr);
          assert.deepEqual(await checksum(), rowsApplied);
        } finally {
          await holder.query(`SET GLOBAL innodb_lock_wait_timeout = ${previous}`);
          await holder.rollback();
          holder.release();
          await rm(dir, { recursive: true, force: true });
        }
      });
    }

    void test("an apply that stopped partway finishes with smaller batches", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-smaller-"));
      try {
        const file = await writeExportIn(dir, "november.jsonl", novemberData(), 60_000);
        const out = path.join(dir, "run");
        const dry = await cli(["--export", file, "--out", out]);
        assert.equal(dry.code, 0, dry.stderr);
        const sha = await planShaIn(out);
        const cursor = async () =>
          z
            .object({ appliedOps: z.number(), totalOps: z.number(), complete: z.boolean() })
            .parse(JSON.parse(await readFile(path.join(out, "cursor.json"), "utf8")));
        const stopped = await apply(file, out, [
          "--expect-plan",
          sha,
          "--batch-size",
          "20",
          "--max-batches",
          "1",
        ]);
        assert.equal(stopped.code, 3, stopped.stderr);
        const { totalOps } = await cursor();
        assert.ok(totalOps > 20, "something is left");
        assert.deepEqual(await cursor(), { appliedOps: 20, totalOps, complete: false });
        // Exit 0 says that a fresh read plans no more changes.
        const resumed = await resume(file, out, ["--expect-plan", sha, "--batch-size", "10"]);
        assert.equal(resumed.code, 0, resumed.stderr);
        assert.deepEqual(await cursor(), { appliedOps: totalOps, totalOps, complete: true });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("R5 r3 B2: a lock conflict in verification is a VerificationReadError, reported as writes committed", async () => {
      await resetToJuly();
      let transactions = 0;
      const timedOut = new Proxy(db, {
        get(target, property, receiver) {
          if (property !== "transaction") return Reflect.get(target, property, receiver);
          return () => {
            transactions++;
            return Promise.reject(
              Object.assign(new Error("Lock wait timeout exceeded; try restarting transaction"), {
                errno: 1205,
              }),
            );
          };
        },
      });
      const checksum = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const rowsBefore = await checksum();
      // No ops: the only transaction is verification's consistent snapshot read.
      const error = await run
        .applyAndVerify(timedOut, railsExport, [], cursorFor([]), {
          batchSize: 10,
          now,
          analysisNowMs: NOW_MS,
          readOptions: SMALL,
          saveCursor: async () => undefined,
        })
        .then(
          () => assert.fail("verification read the snapshot"),
          (caught: unknown) => caught,
        );
      assert.equal(transactions, 1);
      assert.ok(error instanceof run.VerificationReadError, String(error));
      assert.equal(error.message, "Lock wait timeout exceeded; try restarting transaction");
      assert.equal(run.lockConflictReport(error)?.exitCode, 76);
      assert.deepEqual(await checksum(), rowsBefore);
    });

    void test("R5 r4: a verification lock timeout after committed batches exits 76; --resume verifies without reapplying", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-r5-verify-"));
      try {
        const file = await writeExportIn(dir, "november.jsonl", novemberData(), 60_000);
        const out = path.join(dir, "run");
        const dry = await cli(["--export", file, "--out", out]);
        assert.equal(dry.code, 0, dry.stderr);
        const sha = await planShaIn(out);
        const plan = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        const batchSize = 3;
        const batches = Math.ceil(plan.ops.length / batchSize);
        assert.ok(batches >= 2, `need at least two batches, have ${String(batches)}`);
        const cursorPath = path.join(out, "cursor.json");
        const cursor = newCursor(plan, NOW_ISO);
        await writeFile(cursorPath, `${JSON.stringify(cursor)}\n`);
        // Every batch's transaction passes through; the next one, verification's
        // snapshot read, times out on a lock.
        let transactions = 0;
        const timedOutAfterBatches = new Proxy(db, {
          get(target, property, receiver) {
            const value: unknown = Reflect.get(target, property, receiver);
            if (property !== "transaction" || typeof value !== "function") return value;
            return (...args: unknown[]) => {
              transactions++;
              if (transactions <= batches) return Reflect.apply(value, target, args);
              return Promise.reject(
                Object.assign(new Error("Lock wait timeout exceeded; try restarting transaction"), {
                  errno: 1205,
                }),
              );
            };
          },
        });
        const error = await run
          .applyAndVerify(timedOutAfterBatches, railsExport, plan.ops, cursor, {
            batchSize,
            undoRows: plan.undoRows ?? [],
            now,
            analysisNowMs: NOW_MS,
            readOptions: SMALL,
            saveCursor: (next) => writeFile(cursorPath, `${JSON.stringify(next)}\n`),
          })
          .then(
            () => assert.fail("verification read the snapshot"),
            (caught: unknown) => caught,
          );
        assert.equal(transactions, batches + 1);
        assert.ok(error instanceof run.VerificationReadError, String(error));
        const report = run.lockConflictReport(error);
        assert.equal(report?.exitCode, 76);
        assert.match(report?.message ?? "", /Every batch that ran committed/);
        // cursor.json records every committed batch.
        const saved = parseCursor(await readFile(cursorPath, "utf8"));
        assert.equal(saved.batches, batches);
        assert.equal(saved.appliedOps, plan.ops.length);
        assert.equal(saved.complete, true);
        assert.equal(
          saved.lastKey,
          plan.ops
            .map((op) => op.key)
            .toSorted()
            .at(-1),
        );
        const committed = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
        const resumed = await resume(file, out, ["--expect-plan", sha]);
        assert.equal(resumed.code, 0, resumed.stderr);
        // Nothing reapplied; verification found nothing left.
        assert.deepEqual(await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`), committed);
        const resumedCursor = parseCursor(await readFile(cursorPath, "utf8"));
        assert.equal(resumedCursor.batches, batches);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("R5: a malformed handover marker refuses the snapshot read", async () => {
      await resetToJuly();
      await query(
        "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, status, fields) VALUES ('cb_sub_bad', ?, 'p', 'm', 'active', ?)",
        [ADOPTED_ORG, JSON.stringify({ handover: { state: "adopted" } })],
      );
      await assert.rejects(store.readCbSnapshot(db, railsExport, SMALL), HandoverMarkerError);
    });

    for (const side of ["source", "target"]) {
      void test(`access refuses crossed-address identity when ${side} is suppressed`, async () => {
        await resetToJuly();
        const sourceEmail = "different-rails@example.test";
        const targetEmail = "u101@example.test";
        const hash = await suppressionHmac(
          side === "source" ? sourceEmail : targetEmail,
          "synthetic-access-fixture-key",
        );
        await query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
          hash,
        ]);
        const rowsBefore = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
        const source = exportWithEmail("101", sourceEmail);
        const ops = [linkOp(ids.user("101"), "101")];
        await assert.rejects(
          applyAll(ops, cursorFor(ops), { batchSize: 5 }, source),
          /Erasure suppression/,
        );
        assert.deepEqual(await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`), rowsBefore);
      });
    }

    async function selfServiceFixture() {
      await resetToJuly();
      const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
      assert.ok(key);
      const email = "self-sign-in-fixture@example.test";
      const hmac = await suppressionHmac(email, key);
      await query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
        hmac,
      ]);
      await query(
        "CREATE TABLE IF NOT EXISTS egghead_VerificationToken (identifier varchar(255) NOT NULL, token varchar(255) NOT NULL, expires timestamp NOT NULL, createdAt timestamp(3) DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY(identifier, token))",
      );
      await query("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [email]);
      const { createMysqlSelfServiceStore } =
        await import("../apps/web/src/db/erasure-self-service");
      return {
        repository: createMysqlSelfServiceStore(db),
        email,
        hmac,
        key,
        at: new Date(NOW_MS),
        expiresAt: new Date(NOW_MS + 900_000),
        rateLimitBefore: new Date(NOW_MS - 86_400_000),
        nonce: "synthetic-request-capability",
      };
    }
    void test("self sign-in allowance quota is atomic and an expired allowance does not reset the daily limit", async () => {
      const f = await selfServiceFixture();
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          f.repository.reserve({ ...f, nonce: `synthetic-${index}` }),
        ),
      );
      assert.equal(results.filter((value) => value === "reserved").length, 1);
      assert.equal(results.filter((value) => value === "limited").length, 7);
      assert.equal(
        await f.repository.reserve({
          ...f,
          at: f.expiresAt,
          rateLimitBefore: new Date(f.expiresAt.getTime() - 86_400_000),
        }),
        "limited",
      );
      assert.equal(
        await f.repository.reserve({
          ...f,
          at: new Date(NOW_MS + 86_400_000),
          expiresAt: new Date(NOW_MS + 87_300_000),
          rateLimitBefore: f.at,
        }),
        "reserved",
      );
    });
    void test("self sign-in token claim and insert are atomic and reject a second token", async () => {
      const f = await selfServiceFixture();
      assert.equal(await f.repository.reserve(f), "reserved");
      const results = await Promise.allSettled(
        ["one", "two"].map((token) =>
          f.repository.createToken({
            ...f,
            token: { identifier: f.email, token, expires: f.expiresAt },
          }),
        ),
      );
      assert.equal(results.filter((value) => value.status === "fulfilled").length, 1);
      assert.equal(
        (await query("SELECT token FROM egghead_VerificationToken WHERE identifier = ?", [f.email]))
          .length,
        1,
      );
    });
    void test("a failed token insert rolls back its allowance claim; expiry refuses all token writes", async () => {
      const f = await selfServiceFixture();
      assert.equal(await f.repository.reserve(f), "reserved");
      const token = { identifier: f.email, token: "synthetic-collision", expires: f.expiresAt };
      await query(
        "INSERT INTO egghead_VerificationToken (identifier, token, expires) VALUES (?, ?, ?)",
        [f.email, token.token, token.expires],
      );
      await assert.rejects(f.repository.createToken({ ...f, token }));
      assert.equal(
        (
          await query("SELECT selfSignInTokenHash FROM egghead_ErasureSuppression WHERE hmac = ?", [
            f.hmac,
          ])
        )[0]?.["selfSignInTokenHash"],
        null,
      );
      await assert.rejects(
        f.repository.createToken({ ...f, at: f.expiresAt, token: { ...token, token: "expired" } }),
        /allowance unavailable/,
      );
      assert.equal(
        (await query("SELECT token FROM egghead_VerificationToken WHERE identifier = ?", [f.email]))
          .length,
        1,
      );
    });
    void test("verified self sign-in lifts access while preserving the audit row and send/import suppression", async () => {
      const f = await selfServiceFixture();
      const { mysqlSuppressionLookup, runtimeSuppressionCheck } =
        await import("../apps/web/src/access/erasure-suppression");
      const heldByImports = () =>
        mysqlSuppressionLookup(docker.getEggheadMysqlPool()).check(f.email);
      const { createErasureSelfService } =
        await import("../apps/web/src/coursebuilder/erasure-self-service");
      assert.equal(await heldByImports(), true);
      const logs: object[] = [];
      const service = createErasureSelfService({
        store: f.repository,
        key: () => f.key,
        nonce: () => f.nonce,
        now: () => f.at,
        log: (event) => logs.push(event),
      });
      await service.complete(f.email);
      await service.complete(f.email);
      const rows = await query(
        "SELECT hmac, source, liftedAt, liftedSource FROM egghead_ErasureSuppression WHERE hmac = ?",
        [f.hmac],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.["source"], "fixture");
      assert.equal(rows[0]?.["liftedSource"], "self sign-in");
      assert.ok(rows[0]?.["liftedAt"]);
      assert.equal(logs.length, 1);
      assert.ok(!JSON.stringify(logs).includes(f.email) && !JSON.stringify(logs).includes(f.hmac));
      assert.equal(await heldByImports(), true);
      assert.equal(await runtimeSuppressionCheck("access")(f.email), false);
      assert.equal(await runtimeSuppressionCheck("send")(f.email), true);
      assert.equal(await runtimeSuppressionCheck("import")(f.email), true);
    });

    void test("dry run reads July state through the adapter and plans the matrix without writing", async () => {
      await resetToJuly();
      const countBefore = await query(
        "SELECT COUNT(*) AS n, MAX(updatedAt) AS u FROM egghead_Entitlement",
      );
      // #26: every table the delta writes, not just entitlements.
      const checksum = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const checksumBefore = await checksum();
      assert.equal(checksumBefore.length, FIXTURE_TABLES.length);
      const analysis = await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL);
      assert.deepEqual(classCounts(analysis.plan.ops), EXPECTED_CLASSES);
      assert.equal(analysis.before.summary.underGrantUsers, 9);
      assert.equal(analysis.before.summary.overGrantUsers, 3);
      const countAfter = await query(
        "SELECT COUNT(*) AS n, MAX(updatedAt) AS u FROM egghead_Entitlement",
      );
      assert.deepEqual(countAfter, countBefore);
      assert.deepEqual(await checksum(), checksumBefore);
      assert.equal((await query("SELECT COUNT(*) AS n FROM egghead_User"))[0]?.["n"], 10);
    });

    void test("apply converges, the app's runtime access read agrees, and CourseBuilder rows survive", async () => {
      await resetToJuly();
      const analysis = await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL);
      const result = await applyAll(analysis.plan.ops, cursorFor(analysis.plan.ops), {
        batchSize: 5,
      });
      assert.equal(result.cursor.complete, true);
      assert.equal(result.cursor.appliedOps, EXPECTED_TOTAL);
      assert.equal(result.saved.findLast((cursor) => cursor.lastKey !== null)?.complete, true);
      assert.equal(result.saved.length, 2 * Math.ceil(EXPECTED_TOTAL / 5));
      assert.deepEqual(result.verify, {
        remainingOps: 0,
        remainingByClass: {},
        underGrantUsers: 0,
        overGrantUsers: 0,
        missingIdentityUsers: 0,
        coveredClosed: 0,
        coveredChecked: 0,
        coveredWithoutAccountGrant: [],
        activeWithoutAccess: { count: 0, sha256: run.railsIdListSha256([]) },
        carriedWithoutGrant: [],
        carryProblems: [],
      });

      // Runtime verdicts from the app's own read (its SQL and verdict) at NOW_ISO.
      // 120 gift, 121 managed subscription, 122 legacy subscription (backed pro).
      const granted = ["101", "103", "105", "106", "108", "114", "120", "121", "122"].map(ids.user);
      const verdicts = await Promise.all(
        [...granted, ...["102", "104", "107", "110", "115"].map(ids.user)].map(async (userId) => [
          userId,
          (await runtimeAccess(userId)).granted,
        ]),
      );
      assert.deepEqual(verdicts, [
        ...granted.map((userId) => [userId, true]),
        ...["102", "104", "107", "110", "115"].map((rails) => [ids.user(rails), false]),
      ]);
      assert.equal(
        (await runtimeAccess(ids.user("109"))).reason,
        "granted:egghead_playlist_access",
      );
      assert.equal((await runtimeAccess(ids.user("113"))).granted, false, "bulk buyer");
      // #6: the runtime treats the basic legacy grant as full access.
      assert.equal(
        (await runtimeAccess(ids.user("114"))).reason,
        "granted:egghead_basic_legacy_access",
      );
      // The linked beta signup's playlist, checked with its own playlist id.
      const linkedAccess = await runtimeAccess(CB_NATIVE_LINK_USER, 556);
      assert.equal(linkedAccess.reason, "granted:egghead_playlist_access");
      const expired = await query(
        "SELECT deletedAt, JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.revokedReason')) AS why FROM egghead_Entitlement WHERE id = ?",
        [ids.purchaseEntitlement("6009")],
      );
      assert.notEqual(expired[0]?.["deletedAt"], null);
      assert.equal(expired[0]?.["why"], "expired");
      assert.equal(
        (await runtimeAccess(CB_NATIVE_STRIPE_USER)).granted,
        true,
        "CourseBuilder-native subscriber",
      );
      assert.equal(
        (
          await query("SELECT deletedAt FROM egghead_Entitlement WHERE id IN (?, ?)", [
            STRIPE_NATIVE_ENTITLEMENT,
            QUARANTINE_ENTITLEMENT,
          ])
        ).every((row) => row["deletedAt"] === null),
        true,
      );

      const linked = await query("SELECT legacyRailsUserId FROM egghead_User WHERE id = ?", [
        CB_NATIVE_LINK_USER,
      ]);
      assert.equal(linked[0]?.["legacyRailsUserId"], "111");
      const seatFlag = await query(
        "SELECT JSON_UNQUOTE(JSON_EXTRACT(fields, '$.hasAccountMemberRole')) AS flag FROM egghead_OrganizationMembership WHERE id = ?",
        [ids.membership("8007")],
      );
      assert.equal(seatFlag[0]?.["flag"], "false");
      const lapsed = await query(
        "SELECT expiresAt, JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.status')) AS status FROM egghead_Entitlement WHERE id = ?",
        [ids.seatEntitlement("9010", "8010")],
      );
      assert.deepEqual({ ...lapsed[0] }, { expiresAt: null, status: "active" });
      const lapsedRow = await query("SELECT deletedAt FROM egghead_Entitlement WHERE id = ?", [
        ids.seatEntitlement("9010", "8010"),
      ]);
      assert.ok(lapsedRow[0]?.["deletedAt"]);
    });

    void test("re-running is idempotent: a fresh plan is empty and replaying the old plan changes nothing", async () => {
      await resetToJuly();
      const original = (await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL)).plan.ops;
      await applyAll(original, cursorFor(original), { batchSize: 50 });
      const once = await store.readCbSnapshot(db, railsExport, SMALL);

      const fresh = await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL);
      assert.equal(fresh.plan.ops.length, 0, "second dry run finds nothing to do");

      const replayed = await applyAll(original, cursorFor(original), { batchSize: 50 });
      assert.equal(replayed.verify.remainingOps, 0);
      const twice = await store.readCbSnapshot(db, railsExport, SMALL);
      assert.deepEqual(twice, once, "replaying every op leaves the same rows");
      const users = await query("SELECT COUNT(*) AS n FROM egghead_User");
      assert.equal(users[0]?.["n"], 10 + EXPECTED_CLASSES.user_create, "no duplicate users");
    });

    void test("resume: a stopped run continues from its cursor, and a replayed batch is harmless", async () => {
      await resetToJuly();
      const ops = (await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL)).plan.ops;
      const first = await applyAll(ops, cursorFor(ops), { batchSize: 4, maxBatches: 2 });
      assert.equal(first.cursor.complete, false);
      assert.equal(first.cursor.appliedOps, 8);
      assert.equal(first.cursor.lastKey, ops[7]?.key);
      assert.ok(first.verify.remainingOps > 0);

      // Crash after commit but before advancing the second batch cursor:
      // the prepared proof is durable, while lastKey still names batch one.
      const staleCursor = first.saved[2];
      assert.ok(staleCursor);
      const resumed = await applyAll(ops, staleCursor, { batchSize: 4 });
      assert.equal(resumed.cursor.complete, true);
      assert.equal(resumed.cursor.appliedOps, EXPECTED_TOTAL);
      assert.equal(resumed.saved[1]?.lastKey, ops[7]?.key, "the replayed batch re-applies ops 5-8");
      assert.equal(resumed.verify.remainingOps, 0);
      assert.equal(resumed.verify.underGrantUsers, 0);
      assert.equal(resumed.verify.overGrantUsers, 0);
    });

    void test("#3: tiny pages, chunked lookups and the consistent read return the same snapshot", async () => {
      await resetToJuly();
      const small = await store.readCbSnapshot(db, railsExport, SMALL);
      const defaults = await store.readCbSnapshot(db, railsExport, {
        ...store.DEFAULT_READ_OPTIONS,
        consistent: false,
      });
      assert.ok(small.entitlements.length > SMALL.pageSize * 3, "several pages ran");
      assert.ok(railsExport.users.length > SMALL.chunkSize * 3, "several chunks ran");
      assert.deepEqual(small, defaults);
    });

    void test("restore through SQL clears the revoke marker", async () => {
      await resetToJuly();
      const seat = ids.seatEntitlement("9004", "8005");
      await query(
        "UPDATE egghead_Entitlement SET deletedAt = CURRENT_TIMESTAMP(3), metadata = JSON_SET(metadata, '$.revokedBy', 'rails_access_delta', '$.revokedReason', 'not_granted_by_rails') WHERE id = ?",
        [seat],
      );
      const ops = (await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL)).plan.ops;
      await applyAll(ops, cursorFor(ops), { batchSize: 50 });
      const rows = await query(
        "SELECT deletedAt, JSON_EXTRACT(metadata, '$.revokedBy') AS revokedBy, JSON_EXTRACT(metadata, '$.revokedReason') AS why FROM egghead_Entitlement WHERE id = ?",
        [seat],
      );
      assert.deepEqual({ ...rows[0] }, { deletedAt: null, revokedBy: null, why: null });
    });

    for (const keepLegacyLinks of [false, true]) {
      void test(`mixed apply completes eligible members without mutating null, empty or whitespace source identities, keepLegacyLinks=${keepLegacyLinks}`, async () => {
        await resetToJuly();
        const heldSources = new Map<string, string | null>([
          ["105", null],
          ["106", ""],
          ["103", " \t\r\n"],
        ]);
        const heldUserIds = [...heldSources.keys()].map(ids.user);
        if (!keepLegacyLinks)
          await query(
            "UPDATE egghead_User SET fields = JSON_REMOVE(fields, '$.legacyRailsUserId') WHERE id IN (?, ?)",
            [ids.user("105"), ids.user("106")],
          );
        const lines = novemberExportLines().map((value) => {
          for (const [railsId, email] of heldSources) {
            if (value.includes(`"railsUserId":"${railsId}","email"`)) {
              return value.replace(
                JSON.stringify(`u${railsId}@example.test`),
                JSON.stringify(email),
              );
            }
          }
          return value;
        });
        const mixedExport = parseRailsAccessExport(lines.join("\n"));
        const readHeldRows = () =>
          Promise.all([
            query("SELECT * FROM egghead_User WHERE id IN (?, ?, ?) ORDER BY id", heldUserIds),
            query(
              "SELECT * FROM egghead_OrganizationMembership WHERE userId IN (?, ?, ?) ORDER BY id",
              heldUserIds,
            ),
            query(
              "SELECT * FROM egghead_Entitlement WHERE userId IN (?, ?, ?) ORDER BY id",
              heldUserIds,
            ),
          ]);
        const rowsBefore = await readHeldRows();
        assert.equal(
          rowsBefore[0]?.length,
          2,
          "two held identities already have CourseBuilder rows",
        );
        if (keepLegacyLinks) {
          assert.deepEqual(
            rowsBefore[0]?.map((row) => String(row["legacyRailsUserId"])).toSorted(),
            ["105", "106"],
            "both blank-source users remain linked before apply",
          );
        }
        assert.ok((rowsBefore[1]?.length ?? 0) > 0, "a held seat exists before apply");
        assert.ok((rowsBefore[2]?.length ?? 0) > 0, "a held grant exists before apply");
        const analysis = await run.analyzeDatabase(db, mixedExport, NOW_MS, SMALL);
        const eligibleUserId = ids.user("109");
        assert.ok(
          analysis.plan.ops.some(
            (op) => op.kind === "user_create" && op.user.id === eligibleUserId,
          ),
        );
        const result = await applyAll(
          analysis.plan.ops,
          cursorFor(analysis.plan.ops),
          { batchSize: 5 },
          mixedExport,
        );
        assert.equal(result.cursor.complete, true);
        assert.equal(result.cursor.appliedOps, analysis.plan.ops.length);
        assert.equal(result.verify.remainingOps, 0);
        assert.equal((await runtimeAccess(eligibleUserId)).granted, true);
        assert.deepEqual(await readHeldRows(), rowsBefore);
        assert.equal(
          (await query("SELECT id FROM egghead_User WHERE id = ?", [ids.user("103")])).length,
          0,
        );
      });
    }

    void test("#7: an unresolved member keeps their seat row and seat flag through a real apply", async () => {
      await resetToJuly();
      await query(
        "UPDATE egghead_User SET fields = JSON_REMOVE(fields, '$.legacyRailsUserId') WHERE id = ?",
        [ids.user("105")],
      );
      const lines = novemberExportLines().map((value) =>
        value.includes('"railsUserId":"105","email"')
          ? value.replace('"u105@example.test"', '""')
          : value,
      );
      const unresolvedExport = parseRailsAccessExport(lines.join("\n"));
      const analysis = await run.analyzeDatabase(db, unresolvedExport, NOW_MS, SMALL);
      assert.equal(analysis.plan.membershipRevokeHeldForIdentity, 1);
      await applyAll(
        analysis.plan.ops,
        cursorFor(analysis.plan.ops),
        { batchSize: 50 },
        unresolvedExport,
      );
      const flag = await query(
        "SELECT JSON_UNQUOTE(JSON_EXTRACT(fields, '$.hasAccountMemberRole')) AS flag FROM egghead_OrganizationMembership WHERE id = ?",
        [ids.membership("8005")],
      );
      assert.equal(flag[0]?.["flag"], "true");
      const seat = await query("SELECT deletedAt FROM egghead_Entitlement WHERE id = ?", [
        ids.seatEntitlement("9004", "8005"),
      ]);
      assert.equal(seat[0]?.["deletedAt"], null);
      assert.equal((await runtimeAccess(ids.user("105"))).granted, true);
    });

    void test("a plan bought here stays exactly as it is when the import gives its buyer their Rails id", async () => {
      await resetToJuly();
      // Three accounts made here, each with a plan and a seat. Rails knows the first
      // from a course purchase and the second from a plan that is over; the third it
      // doesn't know at all.
      const made = [
        { id: CB_NATIVE_LINK_USER, email: "linked@example.test" },
        { id: "made-here-160", email: "u160@example.test" },
        { id: CB_NATIVE_STRIPE_USER, email: "stripe-native@example.test" },
      ];
      const ends = "2027-10-01 00:00:00.000";
      await mapInOrder(made, async ({ id, email }) => {
        await query(
          "INSERT IGNORE INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, 'Made here', 'user', '{}')",
          [id, email],
        );
        await query("INSERT INTO egghead_Organization (id, name, fields) VALUES (?, ?, '{}')", [
          `org-${id}`,
          `egghead-personal:${id}`,
        ]);
        await query(
          "INSERT INTO egghead_OrganizationMembership (id, organizationId, role, invitedById, userId, fields) VALUES (?, ?, 'user', ?, ?, '{}')",
          [`seat-${id}`, `org-${id}`, id, id],
        );
        await query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, userId, organizationId, organizationMembershipId, sourceType, sourceId, metadata, expiresAt) VALUES (?, 'egghead_all_access_subscription', ?, ?, ?, 'stripe_subscription', ?, ?, ?)",
          [
            `plan-${id}`,
            id,
            `org-${id}`,
            `seat-${id}`,
            `local-${id}`,
            JSON.stringify({ status: "active", stripeSubscriptionId: `sub_${id}` }),
            ends,
          ],
        );
      });
      const people = exportWith([
        JSON.stringify(railsUser("160")),
        JSON.stringify(
          subscription("9160", "7160", "canceled", 1, "2026-08-01T00:00:00.000Z", [
            member("8160", "160", { member: true, owner: true }),
          ]),
        ),
      ]);
      /** Each buyer's plan, seat and organization, byte for byte. */
      const bought = () =>
        Promise.all(
          ["Entitlement", "OrganizationMembership", "Organization"].map((table, index) =>
            query(
              `SELECT * FROM egghead_${table} WHERE id IN (?, ?, ?) ORDER BY id`,
              made.map(({ id }) => `${["plan", "seat", "org"][index]}-${id}`),
            ),
          ),
        );
      const railsIds = async () =>
        (
          await query(
            "SELECT legacyRailsUserId FROM egghead_User WHERE id IN (?, ?, ?) ORDER BY FIELD(id, ?, ?, ?)",
            [...made, ...made].map(({ id }) => id),
          )
        ).map((row) => row["legacyRailsUserId"]);
      const access = async () =>
        (await Promise.all(made.map(({ id }) => runtimeAccess(id)))).map((row) => row.granted);
      const untouched = await bought();
      assert.deepEqual(
        untouched.map((rows) => rows.length),
        [3, 3, 3],
      );
      assert.deepEqual(await railsIds(), [null, null, null]);
      assert.deepEqual(await access(), [true, true, true]);

      const first = (await run.analyzeDatabase(db, people, NOW_MS, SMALL)).plan.ops;
      await applyAll(first, cursorFor(first), { batchSize: 50 }, people);
      assert.deepEqual(await railsIds(), ["111", "160", null]);
      assert.deepEqual(await bought(), untouched);
      assert.deepEqual(await access(), [true, true, true]);

      // From now on they have a Rails id. The next import has nothing left to do.
      const second = await run.analyzeDatabase(db, people, NOW_MS, SMALL);
      assert.equal(second.plan.ops.length, 0);
      assert.deepEqual(await bought(), untouched);
    });

    void test("#9: a signup between plan and apply fails the batch loudly; the next dry run links", async () => {
      await resetToJuly();
      const ops = (await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL)).plan.ops;
      await query(
        "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, ?, 'user', '{}')",
        ["cb-signup-103", "U103@example.test", "Signup"],
      );
      const entitlementsBefore = await query("SELECT COUNT(*) AS n FROM egghead_Entitlement");
      await assert.rejects(
        applyAll(ops, cursorFor(ops), { batchSize: 50 }),
        (error: unknown) =>
          error instanceof store.UserCreateCollisionError &&
          /Dry-run into a NEW --out folder/.test(error.message),
      );
      assert.deepEqual(
        await query("SELECT COUNT(*) AS n FROM egghead_Entitlement"),
        entitlementsBefore,
      );
      assert.equal(
        (await query("SELECT id FROM egghead_User WHERE id = ?", [ids.user("103")])).length,
        0,
      );

      const again = await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL);
      const link = opFor(again.plan.ops, "user_link", "cb-signup-103");
      assert.ok(link && link.kind === "user_link");
      assert.equal(link.railsUserId, "103");
      await applyAll(again.plan.ops, cursorFor(again.plan.ops), { batchSize: 50 });
      assert.equal((await runtimeAccess("cb-signup-103")).granted, true);
    });

    void test("#8: the store weighs Rails emails by the column collation, so ß/ss twins never collide on apply", async () => {
      await resetToJuly();
      const twins = exportWith([
        ...learnerLines("130", "straße@example.test", "600"),
        ...learnerLines("131", "strasse@example.test", "601"),
      ]);
      const analysis = await run.analyzeDatabase(db, twins, NOW_MS, SMALL);
      const keys = analysis.snapshot.exportEmailKeys;
      assert.ok(keys["straße@example.test"]);
      assert.equal(keys["straße@example.test"], keys["strasse@example.test"]);
      assert.notEqual(keys["u101@example.test"], keys["u103@example.test"]);
      assert.equal(keys["linked@example.test"], undefined, "keys are per export email as written");
      assert.ok(keys["Linked@Example.test"]);
      assert.deepEqual(analysis.plan.identities.get("131"), {
        kind: "unresolved",
        reason: "duplicate_rails_email",
      });
      // The plan applies cleanly: no second create hits the unique key.
      const result = await applyAll(
        analysis.plan.ops,
        cursorFor(analysis.plan.ops),
        { batchSize: 50 },
        twins,
      );
      assert.equal(result.cursor.complete, true);
      assert.equal(result.verify.remainingOps, 0);
    });

    void test("#9: an email drift applies through SQL, and a raced address fails the batch", async () => {
      await resetToJuly();
      const renamed = exportWithEmail("101", "renamed101@example.test");
      const analysis = await run.analyzeDatabase(db, renamed, NOW_MS, SMALL);
      const op = opFor(analysis.plan.ops, "user_email_update", ids.user("101"));
      assert.ok(op);

      await query(
        "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, ?, 'user', '{}')",
        ["cb-racer", "Renamed101@example.test", "Racer"],
      );
      const untouched = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      await assert.rejects(
        applyAll(analysis.plan.ops, cursorFor(analysis.plan.ops), { batchSize: 100 }, renamed),
        (error: unknown) => error instanceof store.UserWriteConflictError,
      );
      assert.deepEqual(await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`), untouched);
      await query("DELETE FROM egghead_User WHERE id = 'cb-racer'");

      const result = await applyAll(
        analysis.plan.ops,
        cursorFor(analysis.plan.ops),
        { batchSize: 100 },
        renamed,
      );
      assert.equal(result.verify.remainingOps, 0);
      const row = await query("SELECT email FROM egghead_User WHERE id = ?", [ids.user("101")]);
      assert.equal(row[0]?.["email"], "renamed101@example.test");
      assert.equal((await runtimeAccess(ids.user("101"))).granted, true);
    });

    void test("the store finds a recorded email change by the member and the old address's hash", async () => {
      await resetToJuly();
      const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
      assert.ok(key);
      // 101 was moved off this address, and the export still has it.
      const renamed = exportWithEmail("101", " Renamed101@Example.TEST ");
      const planned = async () => {
        const analysis = await run.analyzeDatabase(db, renamed, NOW_MS, SMALL);
        return {
          movedOff: analysis.snapshot.movedOffExportEmail,
          updates: Boolean(opFor(analysis.plan.ops, "user_email_update", ids.user("101"))),
        };
      };
      const free = { movedOff: [], updates: true };
      const held = { movedOff: [ids.user("101")], updates: false };
      // No table until its reviewed DDL runs: no recorded changes.
      await query("DROP TABLE IF EXISTS egghead_MemberEmailChange");
      assert.deepEqual(await planned(), free);
      const ddl = await readFile(
        new URL("../apps/web/src/signup/migrations/0004-member-email-change.sql", import.meta.url),
        "utf8",
      );
      await query(ddl.replace(/^--.*$/gm, "").replace(/;\s*$/, ""));
      try {
        const record = (id: string, userId: string, oldHmac: string) =>
          query(
            "INSERT INTO egghead_MemberEmailChange (id, userId, oldHmac, newHmac, state) VALUES (?, ?, ?, ?, 'done')",
            [id, userId, oldHmac, "0".repeat(64)],
          );
        const old = await suppressionHmac("renamed101@example.test", key);
        // Someone else's change, and 101's change off another address, don't count.
        await record("other-user", ids.user("103"), old);
        await record("other-address", ids.user("101"), "1".repeat(64));
        assert.deepEqual(await planned(), free);
        await record("this-change", ids.user("101"), old);
        assert.deepEqual(await planned(), held);
        const state = (value: string) =>
          query("UPDATE egghead_MemberEmailChange SET state = ? WHERE id = 'this-change'", [value]);
        await state("stripe_pending");
        assert.deepEqual(await planned(), held);
        // An undo gives the address back.
        await state("undo_pending");
        assert.deepEqual(await planned(), free);
        await state("undone");
        assert.deepEqual(await planned(), free);
        // Nor does the undo's own row hold the address it moved the member off.
        await state("moved_back");
        assert.deepEqual(await planned(), free);
        // Somebody else has the address now, so it still never goes back on 101.
        await state("released");
        assert.deepEqual(await planned(), held);
        // Rows it can't read are never "no changes".
        await query("ALTER TABLE egghead_MemberEmailChange RENAME COLUMN oldHmac TO unreadable");
        try {
          await assert.rejects(planned(), { errno: 1054 });
        } finally {
          await query("ALTER TABLE egghead_MemberEmailChange RENAME COLUMN unreadable TO oldHmac");
        }
        Reflect.deleteProperty(process.env, "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY");
        await assert.rejects(planned(), /recorded email changes unreadable/);
      } finally {
        process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = key;
        await query("DROP TABLE IF EXISTS egghead_MemberEmailChange");
      }
    });

    void test("#18: a user_link raced by another link fails the batch loudly", async () => {
      await resetToJuly();
      const analysis = await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL);
      assert.ok(opFor(analysis.plan.ops, "user_link", CB_NATIVE_LINK_USER));
      await query(
        "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyRailsUserId', '999') WHERE id = ?",
        [CB_NATIVE_LINK_USER],
      );
      await assert.rejects(
        applyAll(analysis.plan.ops, cursorFor(analysis.plan.ops), { batchSize: 100 }),
        (error: unknown) =>
          error instanceof store.UserWriteConflictError &&
          /linked to Rails user 999/.test(error.message),
      );
      const grants = await query("SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE userId = ?", [
        CB_NATIVE_LINK_USER,
      ]);
      assert.equal(grants[0]?.["n"], 0, "no grant landed on the wrong person");
    });

    void test("a dry run writes nothing into the folder of an import, halfway or finished", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-folder-"));
      try {
        const file = await writeExportIn(dir, "export.jsonl", novemberData(), 60_000);
        const out = path.join(dir, "out");
        const dry = (folder: string) => cli(["--export", file, "--out", folder]);
        // A folder with nothing but an earlier dry run can be used again.
        assert.equal((await dry(out)).code, 0);
        const again = await dry(out);
        assert.equal(again.code, 0, again.stderr);
        const sha = ["--expect-plan", await planShaIn(out)];
        const everything = async () => {
          const names = (await readdir(out)).toSorted();
          const texts = await Promise.all(
            names.map((name) => readFile(path.join(out, name), "utf8")),
          );
          return names.map((name, index) => [name, texts[index]]);
        };
        const refuses = async (state: string) => {
          const kept = await everything();
          const names = new Set(kept.map(([name]) => name));
          assert.ok(names.has("plan.json") && names.has("cursor.json"));
          const refused = await dry(out);
          assert.equal(refused.code, 64, refused.stderr);
          assert.ok(
            refused.stderr.includes(
              `${out} holds ${state} apply (cursor.json); dry-run into a NEW --out folder`,
            ),
            refused.stderr,
          );
          assert.deepEqual(await everything(), kept);
        };
        const stopped = await apply(file, out, [...sha, ...oneByOne("1")]);
        assert.equal(stopped.code, 3, stopped.stderr);
        await refuses("an unfinished");
        const done = await resume(file, out, sha);
        assert.equal(done.code, 0, done.stderr);
        await refuses("a finished");
        const other = await dry(path.join(dir, "other"));
        assert.equal(other.code, 0, other.stderr);
        assert.match(other.stderr, /: 0 changes;/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("a cursor.json that can't be read is never taken for no import", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-cursor-"));
      try {
        const file = await writeExportIn(dir, "export.jsonl", novemberData(), 60_000);
        const out = path.join(dir, "out");
        const cursor = path.join(out, "cursor.json");
        const dry = () => cli(["--export", file, "--out", out]);
        const first = await dry();
        assert.equal(first.code, 0, first.stderr);
        const sha = ["--expect-plan", await planShaIn(out)];
        const plan = await readFile(path.join(out, "plan.json"), "utf8");
        const names = [...(await readdir(out)), "cursor.json"].toSorted();
        const refusesAll = () =>
          mapInOrder(
            [dry, () => apply(file, out, sha), () => resume(file, out, sha)],
            async (command) => {
              const refused = await command();
              assert.equal(refused.code, 64, refused.stderr);
              assert.ok(
                refused.stderr.includes(`${cursor} is there but can't be read`),
                refused.stderr,
              );
              assert.ok(!refused.stderr.includes("private words"), refused.stderr);
              assert.equal(await readFile(path.join(out, "plan.json"), "utf8"), plan);
              assert.deepEqual((await readdir(out)).toSorted(), names);
            },
          );
        // Reading a folder fails for everybody, also for root.
        await mkdir(cursor);
        await refusesAll();
        assert.ok((await stat(cursor)).isDirectory());
        await rm(cursor, { recursive: true });
        await mapInOrder(["private words", "{}"], async (text) => {
          await writeFile(cursor, text);
          await refusesAll();
          assert.equal(await readFile(cursor, "utf8"), text);
        });
        await rm(cursor);
        const applied = await apply(file, out, sha);
        assert.equal(applied.code, 0, applied.stderr);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("#4: the CLI refuses --apply without the plan sha, on a stale export, a failing gate or a large revoke", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-cli-"));
      const writeExport = (name: string, lines: readonly string[], ageMs: number) =>
        writeExportIn(dir, name, lines, ageMs);
      try {
        // Stale export: the dry run is fine, --apply refuses.
        const stale = await writeExport("stale.jsonl", novemberData(), 3 * 3_600_000);
        const staleOut = path.join(dir, "stale");
        const dry = await cli(["--export", stale, "--out", staleOut]);
        assert.equal(dry.code, 0, dry.stderr);
        assert.match(dry.stderr, /gate pass/);
        const staleSha = await planShaIn(staleOut);
        const noSha = await apply(stale, staleOut, []);
        assert.equal(noSha.code, 1);
        assert.match(noSha.stderr, /needs --expect-plan/);
        const old = await apply(stale, staleOut, ["--expect-plan", staleSha]);
        assert.equal(old.code, 1);
        assert.match(old.stderr, /minutes old, over --max-export-age 120 minutes/);

        // Failing gate: an empty Rails email leaves a learner unresolved.
        const blank = await writeExport(
          "blank.jsonl",
          novemberData().map((value) => value.replace('"email":"u103@example.test"', '"email":""')),
          60_000,
        );
        const blankOut = path.join(dir, "blank");
        assert.match((await cli(["--export", blank, "--out", blankOut])).stderr, /gate FAIL/);
        const gated = await apply(blank, blankOut, ["--expect-plan", await planShaIn(blankOut)]);
        assert.equal(gated.code, 1);
        assert.match(gated.stderr, /gate: 1 users would still be under-granted/);

        // Large revoke: 60 owned rows Rails no longer grants.
        await Promise.all(
          Array.from({ length: 60 }, (_, index) =>
            query(
              `INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata)
               VALUES (?, 'egghead_playlist_access', ?, 'rails_sellable_purchase', ?, '{}')`,
              [`eh_entitlement_cli_stale_${index}`, ids.user("101"), `cli-stale-${index}`],
            ),
          ),
        );
        const fresh = await writeExport("fresh.jsonl", novemberData(), 60_000);
        const freshOut = path.join(dir, "fresh");
        assert.match((await cli(["--export", fresh, "--out", freshOut])).stderr, /gate FAIL/);
        const sha = await planShaIn(freshOut);
        const alarmed = await apply(fresh, freshOut, ["--expect-plan", sha]);
        assert.equal(alarmed.code, 1);
        assert.match(alarmed.stderr, /exceed the alarm threshold/);
        // #2.5: the allowance must be in the reviewed dry run, not added at apply.
        const added = await apply(fresh, freshOut, ["--expect-plan", sha, "--allow-large-revoke"]);
        assert.equal(added.code, 1);
        assert.match(
          added.stderr,
          /gate inputs differ from the reviewed dry run \(allowLargeRevoke\)/,
        );
        const reviewed = await cli(["--export", fresh, "--out", freshOut, "--allow-large-revoke"]);
        assert.match(reviewed.stderr, /gate pass/);
        const allowed = await apply(fresh, freshOut, [
          "--expect-plan",
          sha,
          "--allow-large-revoke",
        ]);
        assert.equal(allowed.code, 0, allowed.stderr);
        const again = await cli(["--export", fresh, "--out", path.join(dir, "again")]);
        assert.match(again.stderr, /dry-run: 0 changes/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("#11: an identity pass then a full pass clears an X->Y move plus a new signup on X", async () => {
      await resetToJuly();
      const lines = novemberData().map((value) =>
        value.includes('"railsUserId":"101","email"')
          ? value.replace('"u101@example.test"', '"moved101@example.test"')
          : value,
      );
      const chain = parseRailsAccessExport(
        exportText([...lines, ...learnerLines("140", "u101@example.test", "700")]),
      );
      const identity = await run.analyzeDatabase(db, chain, NOW_MS, SMALL, { pass: "identity" });
      assert.deepEqual(
        identity.plan.ops.map((op) => op.kind),
        ["user_email_update", "user_link"],
      );
      await applyAll(identity.plan.ops, cursorFor(identity.plan.ops), { batchSize: 10 }, chain);
      const full = await run.analyzeDatabase(db, chain, NOW_MS, SMALL);
      const receipt = run.buildReceipt(chain, full, CTX);
      assert.equal(receipt.gate.pass, true, receipt.gate.failures.join());
      const result = await applyAll(
        full.plan.ops,
        cursorFor(full.plan.ops),
        { batchSize: 10 },
        chain,
      );
      assert.equal(result.verify.remainingOps, 0);
      assert.equal(result.timing.batches, Math.ceil(full.plan.ops.length / 10));
      const emails = await query(
        "SELECT id, email FROM egghead_User WHERE id IN (?, ?) ORDER BY id",
        [ids.user("101"), ids.user("140")],
      );
      assert.deepEqual(
        emails.map((row) => String(row["email"])).toSorted((a, b) => a.localeCompare(b)),
        ["moved101@example.test", "u101@example.test"],
      );
      assert.equal((await runtimeAccess(ids.user("101"))).granted, true);
    });

    void test("#13/#16/#11: CLI resume checks, the collision way out, the out folder guard and the identity pass", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-cli2-"));
      try {
        // #16: a folder inside the repo is refused; an existing loose folder becomes 0700.
        const fresh = await writeExportIn(dir, "fresh.jsonl", novemberData(), 60_000);
        const inside = await cli([
          "--export",
          fresh,
          "--out",
          path.join(process.cwd(), "out-here"),
        ]);
        assert.equal(inside.code, 64);
        assert.match(inside.stderr, /inside the git work tree/);
        const loose = path.join(dir, "loose");
        await mkdir(loose, { mode: 0o755 });
        await chmod(loose, 0o755);

        // #13: stop after one batch; --resume needs the sha and gets the same checks.
        const first = await cli(["--export", fresh, "--out", loose]);
        assert.equal(first.code, 0, first.stderr);
        assert.equal((await stat(loose)).mode & 0o777, 0o700);
        const sha = await planShaIn(loose);
        const stopped = await apply(fresh, loose, [
          "--expect-plan",
          sha,
          "--batch-size",
          "10",
          "--max-batches",
          "1",
        ]);
        assert.equal(stopped.code, 3, stopped.stderr);
        const resumeNoSha = await resume(fresh, loose, []);
        assert.equal(resumeNoSha.code, 1);
        assert.match(resumeNoSha.stderr, /refusing --resume:[\s\S]*needs --expect-plan/);
        const resumed = await resume(fresh, loose, ["--expect-plan", sha]);
        assert.equal(resumed.code, 0, resumed.stderr);

        // #13: an old export may start with a wider --max-export-age, but resume checks age again.
        await resetToJuly();
        const old = await writeExportIn(dir, "old.jsonl", novemberData(), 3 * 3_600_000);
        const oldOut = path.join(dir, "old");
        assert.equal((await cli(["--export", old, "--out", oldOut])).code, 0);
        const oldSha = await planShaIn(oldOut);
        const oldStart = await apply(old, oldOut, [
          "--expect-plan",
          oldSha,
          "--max-export-age",
          "4h",
          "--batch-size",
          "10",
          "--max-batches",
          "1",
        ]);
        assert.equal(oldStart.code, 3, oldStart.stderr);
        const oldResume = await resume(old, oldOut, ["--expect-plan", oldSha]);
        assert.equal(oldResume.code, 1);
        assert.match(oldResume.stderr, /minutes old, over --max-export-age 120 minutes/);
        // A drifted database also blocks resume: a new owned row the saved plan does not revoke.
        await query(
          `INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata)
           VALUES ('eh_entitlement_cli_drift', 'egghead_playlist_access', ?, 'rails_sellable_purchase', 'cli-drift', '{}')`,
          [ids.user("101")],
        );
        const drifted = await resume(old, oldOut, [
          "--expect-plan",
          oldSha,
          "--max-export-age",
          "4h",
        ]);
        assert.equal(drifted.code, 1);
        assert.match(drifted.stderr, /ops the saved plan does not have.*NEW --out folder/s);

        // So does a row of the batch that is written, put back to what it was: --resume
        // would skip its op.
        await query("DELETE FROM egghead_Entitlement WHERE id = 'eh_entitlement_cli_drift'");
        const goOn = () => resume(old, oldOut, ["--expect-plan", oldSha, "--max-export-age", "4h"]);
        const half = parseCursor(await readFile(path.join(oldOut, "cursor.json"), "utf8"));
        const putBack = half.undoRows?.find(
          (row) => row.table === "egghead_User" && row.before === null,
        );
        assert.ok(putBack);
        await query("DELETE FROM egghead_User WHERE id = ?", [putBack.id]);
        const skipped = await goOn();
        assert.equal(skipped.code, 1);
        assert.match(skipped.stderr, /\(1 ops the saved plan does not have\)/);

        // And an undo, by the file it leaves. Without that file the check above still refuses.
        const undone = await cliRaw(
          [
            "--plan",
            path.join(oldOut, "plan.json"),
            "--applied",
            path.join(oldOut, "cursor.json"),
            "--apply",
            "--expect-plan",
            oldSha,
            "--confirm-database",
            database,
          ],
          {},
          "scripts/access-delta-rollback.ts",
        );
        // A seat in a team whose grant this half never reached stays.
        assert.equal(undone.code, 2, undone.stderr);
        assert.match(undone.stderr, /Left alone: 1 of .*: in_use 1\./);
        const afterUndo = await goOn();
        assert.equal(afterUndo.code, 64);
        assert.match(afterUndo.stderr, /an undo of this import was started.*NEW --out folder/s);
        await rm(path.join(oldOut, "cursor.json.rollback.json"));
        const withoutFile = await goOn();
        assert.equal(withoutFile.code, 1);
        assert.match(withoutFile.stderr, /ops the saved plan does not have/);

        // The collision way out: a NEW --out dry run, then apply that plan.
        await resetToJuly();
        const collisionExport = await writeExportIn(dir, "collide.jsonl", novemberData(), 60_000);
        const plannedOut = path.join(dir, "planned");
        assert.equal((await cli(["--export", collisionExport, "--out", plannedOut])).code, 0);
        await query(
          "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, ?, 'user', '{}')",
          ["cb-cli-signup-103", "u103@example.test", "Signup"],
        );
        const collided = await apply(collisionExport, plannedOut, [
          "--expect-plan",
          await planShaIn(plannedOut),
        ]);
        assert.equal(collided.code, 1);
        assert.match(collided.stderr, /changed since the reviewed dry run.*NEW --out folder/s);
        const retryOut = path.join(dir, "planned-2");
        const retryDry = await cli(["--export", collisionExport, "--out", retryOut]);
        assert.match(retryDry.stderr, /gate pass/);
        const retried = await apply(collisionExport, retryOut, [
          "--expect-plan",
          await planShaIn(retryOut),
        ]);
        assert.equal(retried.code, 0, retried.stderr);
        const receipt: unknown = JSON.parse(
          await readFile(path.join(retryOut, "apply-receipt.json"), "utf8"),
        );
        const applied =
          typeof receipt === "object" && receipt !== null ? Reflect.get(receipt, "apply") : null;
        // No --batch-size: ten ops a transaction, so PlanetScale's 20 seconds are enough.
        const written = z
          .object({
            batchSize: z.number(),
            cursor: z.object({ totalOps: z.number() }),
            timing: z.object({ perBatch: z.array(z.object({ ops: z.number() })) }),
          })
          .parse(applied);
        assert.equal(written.batchSize, 10);
        assert.ok(written.cursor.totalOps > 10, "the plan needs more than one batch");
        const sizes = written.timing.perBatch.map(({ ops }) => ops);
        assert.deepEqual(new Set(sizes.slice(0, -1)), new Set([10]));
        assert.equal(sizes.length, Math.ceil(written.cursor.totalOps / 10));
        assert.equal(
          sizes.reduce((sum, ops) => sum + ops, 0),
          written.cursor.totalOps,
        );

        // #11: an X->Y move plus a new signup on X fails the full gate; the identity pass clears it.
        await resetToJuly();
        const moved = novemberData().map((value) =>
          value.includes('"railsUserId":"101","email"')
            ? value.replace('"u101@example.test"', '"moved101@example.test"')
            : value,
        );
        const chain = await writeExportIn(
          dir,
          "chain.jsonl",
          [...moved, ...learnerLines("140", "u101@example.test", "700")],
          60_000,
        );
        assert.match(
          (await cli(["--export", chain, "--out", path.join(dir, "chain-full")])).stderr,
          /gate FAIL/,
        );
        const identityOut = path.join(dir, "chain-identity");
        const identityDry = await cli(["--export", chain, "--out", identityOut, "--identity-pass"]);
        assert.match(identityDry.stderr, /dry-run \(identity pass\): 2 changes.*gate pass/);
        const identitySha = await planShaIn(identityOut);
        const wrongPass = await apply(chain, identityOut, ["--expect-plan", identitySha]);
        assert.match(wrongPass.stderr, /identity pass; add --identity-pass/);
        const identityApply = await apply(chain, identityOut, [
          "--expect-plan",
          identitySha,
          "--identity-pass",
        ]);
        assert.equal(identityApply.code, 0, identityApply.stderr);
        const fullOut = path.join(dir, "chain-full-2");
        assert.match((await cli(["--export", chain, "--out", fullOut])).stderr, /gate pass/);
        const fullApply = await apply(chain, fullOut, ["--expect-plan", await planShaIn(fullOut)]);
        assert.equal(fullApply.code, 0, fullApply.stderr);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("#2.2: the runtime denies an expired rails_gift row and grants a live one (by source type)", async () => {
      await resetToJuly();
      const user = ids.user("104");
      assert.equal((await runtimeAccess(user)).granted, false, "104 starts with no access");
      const insert = (id: string, sourceType: string, expiresAt: string) =>
        query(
          `INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata, expiresAt)
           VALUES (?, 'egghead_all_access_subscription', ?, ?, ?, ?, ?)`,
          [
            id,
            user,
            sourceType,
            id,
            JSON.stringify({ accessLaw: "lenient_status_v1" }),
            new Date(expiresAt),
          ],
        );
      await insert("eh_entitlement_gift_expired", "rails_gift", "2026-01-01T00:00:00.000Z");
      assert.equal((await runtimeAccess(user)).granted, false, "an expired gift grants nothing");
      await insert("eh_entitlement_gift_live", "rails_gift", "2037-01-01T00:00:00.000Z");
      assert.equal((await runtimeAccess(user)).granted, true, "a live gift grants");
    });

    void test("held pro holders keep their rails_legacy_pro_role row byte for byte through a real apply", async () => {
      await resetToJuly();
      const quarantine = () =>
        query("SELECT * FROM egghead_Entitlement WHERE id = ?", [QUARANTINE_ENTITLEMENT]);
      const quarantineBefore = JSON.stringify(await quarantine());
      // 104 holds `pro` with a gift (backed) on one run, bare on the next.
      const backed = exportWith([
        JSON.stringify({ kind: "pro_holder", railsUserId: "104", lastSignInOn: null }),
        JSON.stringify(backingGrant("gift", "7795", "104", { expiresAt: "2027-01-01 00:00:00" })),
      ]);
      const first = await run.analyzeDatabase(db, backed, NOW_MS, SMALL);
      assert.ok(!first.plan.ops.some((op) => op.key.endsWith(`:${QUARANTINE_ENTITLEMENT}`)));
      await applyAll(first.plan.ops, cursorFor(first.plan.ops), { batchSize: 10 }, backed);
      assert.equal((await runtimeAccess(ids.user("104"))).granted, true);
      const bare = exportWith([
        JSON.stringify({ kind: "pro_holder", railsUserId: "104", lastSignInOn: null }),
      ]);
      const second = await run.analyzeDatabase(db, bare, NOW_MS, SMALL);
      assert.ok(!second.plan.ops.some((op) => op.key.endsWith(`:${QUARANTINE_ENTITLEMENT}`)));
      await applyAll(second.plan.ops, cursorFor(second.plan.ops), { batchSize: 10 }, bare);
      assert.equal(JSON.stringify(await quarantine()), quarantineBefore);
    });

    void test("rails_bare_pro_active: apply, re-read, a fresh plan is empty, and the runtime grants it", async () => {
      await resetToJuly();
      const bare = exportWith([JSON.stringify(railsUser("135")), proLine("135", "2026-10-01")]);
      const row = projectionIds.entitlement("rails_bare_pro_active:135");
      const analysis = await run.analyzeDatabase(db, bare, NOW_MS, SMALL);
      assert.ok(opFor(analysis.plan.ops, "entitlement_grant", row));
      const result = await applyAll(
        analysis.plan.ops,
        cursorFor(analysis.plan.ops),
        { batchSize: 7 },
        bare,
      );
      assert.equal(result.cursor.complete, true);
      assert.equal(result.verify.remainingOps, 0);
      assert.equal(result.verify.underGrantUsers, 0);
      assert.equal(result.verify.overGrantUsers, 0);
      const stored = await query(
        "SELECT userId, sourceType, sourceId, metadata, expiresAt, deletedAt FROM egghead_Entitlement WHERE id = ?",
        [row],
      );
      assert.equal(stored.length, 1);
      assert.equal(stored[0]?.["userId"], ids.user("135"));
      assert.equal(stored[0]?.["sourceType"], "rails_bare_pro_active");
      assert.equal(stored[0]?.["sourceId"], "135");
      assert.equal(stored[0]?.["expiresAt"], null);
      assert.equal(stored[0]?.["deletedAt"], null);
      assert.doesNotMatch(JSON.stringify(stored[0]?.["metadata"]), /lastSignInOn/);
      const fresh = await run.analyzeDatabase(db, bare, NOW_MS, SMALL);
      assert.deepEqual(fresh.plan.ops, []);
      assert.equal((await runtimeAccess(ids.user("135"))).granted, true);
    });

    void test("#2.5 and CLI paths: gate inputs bind the plan; --previous-receipt, default --out and flag errors", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-cli3-"));
      try {
        const file = await writeExportIn(dir, "fresh.jsonl", novemberData(), 60_000);
        const first = path.join(dir, "first");
        const dry = await cli(["--export", file, "--out", first]);
        assert.equal(dry.code, 0, dry.stderr);
        assert.match(dry.stderr, /gate pass/);
        const plan = parsePlan(await readFile(path.join(first, "plan.json"), "utf8"));
        assert.deepEqual(plan.gateInputs.acceptFirstBacking, FIXTURE_FIRST_BACKING);
        assert.equal(plan.gateInputs.acceptStaleLegacy, FIXTURE_STALE_LEGACY_SHA);
        const sha = plan.planSha256;
        // A flag the dry run did not have refuses the apply.
        const extra = await apply(file, first, ["--expect-plan", sha, "--allow-large-revoke"]);
        assert.equal(extra.code, 1);
        assert.match(
          extra.stderr,
          /gate inputs differ from the reviewed dry run \(allowLargeRevoke\)/,
        );
        // Leaving off an acceptance refuses too (the gate inputs differ before the gate runs).
        const missing = await cliRaw([
          "--export",
          file,
          "--out",
          first,
          "--apply",
          "--confirm-database",
          database,
          "--expect-plan",
          sha,
        ]);
        assert.equal(missing.code, 1);
        assert.match(missing.stderr, /acceptStaleLegacy, acceptFirstBacking/);

        // --previous-receipt replaces the first-run acceptance and is bound by its sha.
        // It must come from a strictly earlier export: a later one stands in for the next run.
        const second = path.join(dir, "second");
        const receiptFile = path.join(first, "receipt.json");
        const later = await writeExportIn(dir, "later.jsonl", novemberData(), 30_000);
        const sameExport = await cliRaw([
          "--export",
          file,
          "--out",
          path.join(dir, "same"),
          "--previous-receipt",
          receiptFile,
        ]);
        assert.equal(sameExport.code, 64);
        assert.match(sameExport.stderr, /not earlier than this one/);
        const withPrevious = await cliRaw([
          "--export",
          later,
          "--out",
          second,
          "--previous-receipt",
          receiptFile,
          "--accept-stale-legacy",
          FIXTURE_STALE_LEGACY_SHA,
        ]);
        assert.equal(withPrevious.code, 0, withPrevious.stderr);
        assert.match(withPrevious.stderr, /gate pass/);
        const secondPlan = parsePlan(await readFile(path.join(second, "plan.json"), "utf8"));
        assert.equal(
          secondPlan.gateInputs.previousReceiptSha256,
          createHash("sha256")
            .update(await readFile(receiptFile, "utf8"))
            .digest("hex"),
        );

        // No --out: a new 0700 folder under $XDG_STATE_HOME.
        const state = path.join(dir, "state");
        const defaulted = await cliRaw(["--export", file, ...FIXTURE_ACCEPT_ARGS], {
          XDG_STATE_HOME: state,
        });
        assert.equal(defaulted.code, 0, defaulted.stderr);
        const receiptPath = /receipt (\S+receipt\.json)/.exec(defaulted.stderr)?.[1] ?? "";
        assert.ok(
          receiptPath.startsWith(path.join(state, "egghead-access-delta", "run-")),
          receiptPath,
        );
        assert.equal((await stat(path.dirname(receiptPath))).mode & 0o777, 0o700);

        // A non-local URL with no user name is refused before anything connects.
        const noUser = await cliRaw(["--export", file], {
          EGGHEAD_RUNTIME: "production",
          DATABASE_URL: "mysql://example.connect.psdb.cloud/egghead",
        });
        assert.equal(noUser.code, 64);
        assert.match(noUser.stderr, /has no user name/);

        // --now is for dry runs only.
        const nowApply = await cli([
          "--export",
          file,
          "--out",
          first,
          "--apply",
          "--confirm-database",
          database,
          "--now",
          NOW_ISO,
        ]);
        assert.equal(nowApply.code, 64);
        assert.match(nowApply.stderr, /--now is for dry runs only/);
        // A previous receipt from a newer export is not an earlier run.
        const older = await writeExportIn(dir, "older.jsonl", novemberData(), 90 * 60_000);
        const backwards = await cliRaw([
          "--export",
          older,
          "--out",
          path.join(dir, "backwards"),
          "--previous-receipt",
          receiptFile,
        ]);
        assert.equal(backwards.code, 64);
        assert.match(backwards.stderr, /not earlier than this one/);

        // Writes need an explicit --out; malformed flags are usage errors.
        const noOut = await cliRaw(["--export", file, "--apply", "--confirm-database", database]);
        assert.equal(noOut.code, 64);
        assert.match(noOut.stderr, /--apply and --resume need --out/);
        const badRuling = await cli([
          "--export",
          file,
          "--out",
          first,
          "--held-seat-flag",
          "x=maybe",
        ]);
        assert.equal(badRuling.code, 64);
        assert.match(badRuling.stderr, /expected <membershipId>=clear/);
        const badBacking = await cliRaw([
          "--export",
          file,
          "--out",
          first,
          "--accept-first-backing",
          "rails_gold=1",
        ]);
        assert.equal(badBacking.code, 64);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("top-up: CLI canary apply, guarded rollback, and apply again", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-canary-"));
      const beforeCanary = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      try {
        const file = await writeExportIn(dir, "rails.jsonl", novemberData(), 0);
        const onlyFile = path.join(dir, "only.txt");
        await writeFile(onlyFile, "121\n");
        const out = path.join(dir, "plan");
        const dry = await cli(["--export", file, "--out", out, "--only-users", onlyFile]);
        assert.equal(dry.code, 0, dry.stderr);
        const sha = await planShaIn(out);
        const plan = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        assert.equal(plan.ops.length, 2);
        // The reviewed receipt is about the chosen people too, not everybody.
        const reviewed: unknown = JSON.parse(
          await readFile(path.join(out, "receipt.json"), "utf8"),
        );
        assert.ok(typeof reviewed === "object" && reviewed !== null && "changes" in reviewed);
        assert.ok(typeof reviewed.changes === "object" && reviewed.changes !== null);
        assert.ok("total" in reviewed.changes && "planSha256" in reviewed.changes);
        assert.deepEqual([reviewed.changes.total, reviewed.changes.planSha256], [2, sha]);
        const changedFile = path.join(dir, "changed.txt");
        await writeFile(changedFile, "122\n");
        const refused = await apply(file, out, ["--expect-plan", sha, "--only-users", changedFile]);
        assert.equal(refused.code, 1);
        assert.match(refused.stderr, /only-users differs/);
        const applied = await apply(file, out, ["--expect-plan", sha, "--only-users", onlyFile]);
        assert.equal(applied.code, 0, applied.stderr);
        const rollbackArgs = [
          "--plan",
          path.join(out, "plan.json"),
          "--applied",
          path.join(out, "cursor.json"),
          "--only-users",
          onlyFile,
        ];
        const rollback = (extra: string[]) =>
          cliRaw([...rollbackArgs, ...extra], {}, "scripts/access-delta-rollback.ts");
        const afterCanary = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
        assert.equal((await rollback([])).code, 0);
        assert.deepEqual(await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`), afterCanary);
        const wrong = await rollback([
          "--apply",
          "--expect-plan",
          sha,
          "--confirm-database",
          "wrong",
        ]);
        assert.equal(wrong.code, 1);
        const rolled = await rollback([
          "--apply",
          "--expect-plan",
          sha,
          "--confirm-database",
          database,
        ]);
        assert.equal(rolled.code, 0, rolled.stderr);
        // The account stays without the grant. Everything else is as before.
        const afterUndo = await query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
        assert.deepEqual(thoseIn(beforeCanary, afterUndo), beforeCanary);
        assert.equal(
          (await query("SELECT id FROM egghead_User WHERE id = ?", [ids.user("121")])).length,
          1,
        );
        assert.equal((await rollback([])).code, 0, "a second look finds nothing to do");
        // That plan would create the account again, so it takes a new dry run.
        const stale = await apply(file, out, ["--expect-plan", sha, "--only-users", onlyFile]);
        assert.equal(stale.code, 64);
        assert.match(
          stale.stderr,
          /--apply: an undo of this import was started.*NEW --out folder/s,
        );
        const next = path.join(dir, "plan-2");
        assert.equal(
          (await cli(["--export", file, "--out", next, "--only-users", onlyFile])).code,
          0,
        );
        const again = await apply(file, next, [
          "--expect-plan",
          await planShaIn(next),
          "--only-users",
          onlyFile,
        ]);
        assert.equal(again.code, 0, again.stderr);
        const grants = await query("SELECT id FROM egghead_Entitlement WHERE userId = ?", [
          ids.user("121"),
        ]);
        assert.equal(grants.length, 1);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("one grant per plan: the CLI closes the covered grant on its own approval, and rollback restores it exactly", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-covered-"));
      const images = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const covered = ids.backingEntitlement("rails_legacy_subscription", "7801", "103");
      const accept = FIXTURE_ACCEPT_ARGS.map((arg) =>
        arg === "rails_legacy_subscription=1" ? "rails_legacy_subscription=2" : arg,
      );
      const runCli = (file: string, out: string, extra: readonly string[]) =>
        cliRaw(["--export", file, "--out", out, ...extra]);
      const write = ["--apply", "--confirm-database", database];
      const july = await images();
      try {
        // As it is today: member 103 holds the account grant and the old one.
        const clock = Date.now();
        const first = await writeExportIn(
          dir,
          "first.jsonl",
          [...novemberData(), oldPlanLine({})],
          0,
          () => clock,
        );
        const firstOut = path.join(dir, "first");
        const dry = await runCli(first, firstOut, accept);
        assert.equal(dry.code, 0, dry.stderr);
        const applied = await runCli(first, firstOut, [
          ...accept,
          ...write,
          "--expect-plan",
          await planShaIn(firstOut),
        ]);
        assert.equal(applied.code, 0, applied.stderr);
        const both = await images();

        const second = await writeExportIn(
          dir,
          "second.jsonl",
          [
            ...novemberData(),
            oldPlanLine({ railsAccountIds: ["7003"], accountSubscriptionOnRecord: true }),
          ],
          0,
          () => clock,
        );
        const out = path.join(dir, "second");
        const reviewed = await cli(["--export", second, "--out", out]);
        assert.equal(reviewed.code, 0, reviewed.stderr);
        assert.match(reviewed.stderr, /gate FAIL/);
        assert.match(reviewed.stderr, /covered_by_account_grant 1 \(these people keep Pro/);
        assert.match(reviewed.stderr, /other access removals 0, 0 of them earlier end dates;/);
        assert.deepEqual(await images(), both, "a dry run writes nothing");
        const unapproved = await apply(second, out, [
          "--expect-plan",
          await planShaIn(out),
          "--allow-large-revoke",
        ]);
        assert.equal(unapproved.code, 1);
        assert.match(unapproved.stderr, /check that list against Stripe/);
        const receipt: unknown = JSON.parse(await readFile(path.join(out, "receipt.json"), "utf8"));
        const sha = /"coveredByAccountGrant":\{"count":1,"sha256":"([0-9a-f]{64})"/.exec(
          JSON.stringify(receipt),
        )?.[1];
        assert.ok(sha);

        const approval = ["--accept-covered-by-account-grant", sha];
        const approved = path.join(dir, "approved");
        const ready = await cli(["--export", second, "--out", approved, ...approval]);
        assert.match(ready.stderr, /gate pass/);
        const planSha = await planShaIn(approved);
        const plan = parsePlan(await readFile(path.join(approved, "plan.json"), "utf8"));
        assert.deepEqual(
          plan.ops.map((op) => [op.kind, op.kind === "entitlement_revoke" ? op.reason : null]),
          [["entitlement_revoke", "covered_by_account_grant"]],
        );
        const done = await apply(second, approved, ["--expect-plan", planSha, ...approval]);
        assert.equal(done.code, 0, done.stderr);
        const [row] = await query(
          "SELECT deletedAt, metadata FROM egghead_Entitlement WHERE id = ?",
          [covered],
        );
        assert.ok(row?.["deletedAt"]);
        assert.match(JSON.stringify(row["metadata"]), /"revokedReason":"covered_by_account_grant"/);
        assert.match(
          JSON.stringify(
            JSON.parse(await readFile(path.join(approved, "apply-receipt.json"), "utf8")),
          ),
          /"coveredClosed":1,"coveredChecked":1,"coveredWithoutAccountGrant":\[\]/,
          "checked again on the rows after the run",
        );

        // A second run with the same facts changes nothing.
        const closed = await images();
        const again = path.join(dir, "again");
        const repeat = await cli(["--export", second, "--out", again]);
        assert.match(repeat.stderr, /: 0 changes;/);
        assert.match(repeat.stderr, /covered_by_account_grant 0 /);
        assert.deepEqual(await images(), closed);

        const rolled = await cliRaw(
          [
            "--plan",
            path.join(approved, "plan.json"),
            "--applied",
            path.join(approved, "cursor.json"),
            "--expect-plan",
            planSha,
            ...write,
          ],
          {},
          "scripts/access-delta-rollback.ts",
        );
        assert.equal(rolled.code, 0, rolled.stderr);
        assert.deepEqual(await images(), both, "every column as it was before the run");

        // The first plan, saved as a file from before this rule: it knows none
        // of the new inputs, and it still rolls back.
        const saved: unknown = JSON.parse(await readFile(path.join(firstOut, "plan.json"), "utf8"));
        assert.ok(typeof saved === "object" && saved !== null);
        const inputs: unknown = Reflect.get(saved, "gateInputs");
        assert.ok(typeof inputs === "object" && inputs !== null);
        for (const key of [
          "acceptCoveredByAccountGrant",
          "acceptLegacyNotGiven",
          "giveLegacyGrants",
        ])
          assert.ok(Reflect.deleteProperty(inputs, key));
        const older = path.join(dir, "older-plan.json");
        await writeFile(older, JSON.stringify(saved), { mode: 0o600 });
        const undone = await cliRaw(
          [
            "--plan",
            older,
            "--applied",
            path.join(firstOut, "cursor.json"),
            "--expect-plan",
            await planShaIn(firstOut),
            ...write,
          ],
          {},
          "scripts/access-delta-rollback.ts",
        );
        assert.equal(undone.code, 0, undone.stderr);
        assert.deepEqual(
          thoseIn(july, await images()),
          july,
          "every row of before the first import, and no grant more",
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("one grant per plan: the app gives Pro until the account grant ends, and not after", async () => {
      await resetToJuly();
      const load = async (match: Parameters<typeof backingGrant>[4]) => {
        const source = exportWith([oldPlanLine(match)]);
        const analysis = await run.analyzeDatabase(db, source, NOW_MS, SMALL);
        await applyAll(analysis.plan.ops, cursorFor(analysis.plan.ops), { batchSize: 5 }, source);
      };
      await load({});
      const user = ids.user("103");
      const ends = Date.parse("2026-12-15T00:00:00.000Z");
      assert.equal((await runtimeAccess(user, 555, ends)).granted, true, "the bug: never ends");
      await load({ railsAccountIds: ["7003"], accountSubscriptionOnRecord: true });
      assert.equal((await runtimeAccess(user)).granted, true);
      assert.equal((await runtimeAccess(user, 555, ends - 1000)).granted, true);
      assert.equal((await runtimeAccess(user, 555, ends)).granted, false);
    });

    void test("managed end: a team that stops paying ends on its own approval, rollback restores it, and paying brings it back", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-managed-"));
      const images = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const id = ids.backingEntitlement("rails_managed_subscription", "7702", "121");
      const user = ids.user("121");
      const write = ["--apply", "--confirm-database", database];
      const clock = Date.now();
      const day = (days: number) => new Date(clock + days * 86_400_000).toISOString().slice(0, 10);
      const midnight = (days: number) => Date.parse(`${day(days)}T00:00:00.000Z`);
      /** November's export with team 7702 paid to that day. Its other dates move with the clock. */
      const exportTeam = async (name: string, paidTo: string, heldReason: string | null) => {
        const file = path.join(dir, name);
        const lines = novemberData().map((line) => {
          const value: unknown = JSON.parse(line);
          return line.includes('"managed_subscription"') && line.includes('"7702"')
            ? JSON.stringify(
                Object.assign({}, value, { currentPeriodEnd: "2026-11-19", heldReason }),
              )
            : line;
        });
        const text = shiftFixtureDates(lines, clock).map((line) =>
          line.includes('"managed_subscription"') && line.includes('"7702"')
            ? line.replace(/"currentPeriodEnd":"[^"]+"/, `"currentPeriodEnd":"${paidTo}"`)
            : line,
        );
        await writeFile(file, exportText(text, new Date(clock).toISOString()));
        return file;
      };
      const endOf = async () => {
        const [row] = await query(
          "SELECT CAST(UNIX_TIMESTAMP(expiresAt) * 1000 AS SIGNED) AS ends, deletedAt FROM egghead_Entitlement WHERE id = ?",
          [id],
        );
        assert.equal(row?.["deletedAt"], null);
        return row["ends"] === null ? null : Number(row["ends"]);
      };
      const load = async (name: string, file: string, accept: readonly string[]) => {
        const out = path.join(dir, name);
        const dry = await cliRaw(["--export", file, "--out", out, ...accept]);
        assert.match(dry.stderr, /gate pass/);
        const sha = await planShaIn(out);
        const done = await cliRaw([
          "--export",
          file,
          "--out",
          out,
          "--expect-plan",
          sha,
          ...accept,
          ...write,
        ]);
        assert.equal(done.code, 0, done.stderr);
        return { out, sha, stderr: dry.stderr };
      };
      try {
        const paid = await exportTeam("paid.jsonl", day(20), null);
        await load("first", paid, FIXTURE_ACCEPT_ARGS);
        assert.equal(await endOf(), midnight(51), "30 days after the paid-to day");
        // As it is in CourseBuilder today: no end date.
        await query("UPDATE egghead_Entitlement SET expiresAt = NULL WHERE id = ?", [id]);
        assert.equal((await runtimeAccess(user, 555, midnight(400))).granted, true);
        const open = await images();

        const stopped = await exportTeam("stopped.jsonl", day(-10), "cancelled");
        const out = path.join(dir, "stopped");
        const reviewed = await cli(["--export", stopped, "--out", out]);
        assert.match(reviewed.stderr, /gate FAIL/);
        assert.match(
          reviewed.stderr,
          /managed_team_not_paid 1 .*managed_team_dated 0 .*; 0 other removals for people on ended teams; 0 have their end already; 0 are kept/,
        );
        assert.match(
          reviewed.stderr,
          /managed_open_rows 1 without an end before this plan, 0 of them unexplained; 0 managed grants would never end/,
        );
        assert.deepEqual(await images(), open, "a dry run writes nothing");
        const unapproved = await apply(stopped, out, ["--expect-plan", await planShaIn(out)]);
        assert.equal(unapproved.code, 1);
        assert.match(unapproved.stderr, /--accept-managed-ends/);
        const sha = /managed_team_not_paid 1 .*sha256 ([0-9a-f]{64});/.exec(reviewed.stderr)?.[1];
        assert.ok(sha);
        // No managed grant is given any more, so the first-run count is 0.
        const accept = [
          ...FIXTURE_ACCEPT_ARGS.map((arg) =>
            arg === "rails_managed_subscription=1" ? "rails_managed_subscription=0" : arg,
          ),
          "--accept-managed-ends",
          sha,
        ];
        const ended = await load("ended", stopped, accept);
        assert.equal(await endOf(), midnight(-9));
        assert.equal((await runtimeAccess(user, 555, clock)).granted, false);

        const rolled = await cliRaw(
          [
            "--plan",
            path.join(ended.out, "plan.json"),
            "--applied",
            path.join(ended.out, "cursor.json"),
            "--expect-plan",
            ended.sha,
            ...write,
          ],
          {},
          "scripts/access-delta-rollback.ts",
        );
        assert.equal(rolled.code, 0, rolled.stderr);
        assert.deepEqual(await images(), open, "every column as it was before the run");

        await load("again", stopped, accept);
        assert.equal((await runtimeAccess(user, 555, clock)).granted, false);
        await load("back", await exportTeam("back.jsonl", day(25), null), FIXTURE_ACCEPT_ARGS);
        assert.equal(await endOf(), midnight(56));
        assert.equal((await runtimeAccess(user, 555, clock)).granted, true);
        assert.equal((await runtimeAccess(user, 555, midnight(56) - 1000)).granted, true);
        assert.equal((await runtimeAccess(user, 555, midnight(56))).granted, false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("the grant writer's date wins: an export that is a renewal behind takes nothing, and a given-up plan stays ended", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-writer-"));
      const images = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const clock = Date.now();
      const HOUR = 3_600_000;
      const at = (hours: number) => new Date(clock + hours * HOUR).toISOString();
      // One plan each: Rails is a renewal behind for the first two, Stripe still
      // retries the third, gave up on the fourth and the sixth, which has no map row,
      // and the export lacks the fifth.
      const [endsSoon, over, retrying, gaveUp, missing, unmapped, added] = [
        "471",
        "472",
        "473",
        "474",
        "475",
        "476",
        "477",
      ] as const;
      const line = (person: string, status: string, ends: string, more: readonly string[] = []) =>
        JSON.stringify(
          subscription(
            writerPlanOf(person),
            `7711${person}`,
            status,
            1 + more.length,
            ends,
            [person, ...more].map((id) =>
              member(`8711${id}`, id, { member: true, owner: id === person }),
            ),
          ),
        );
      const exportOf = async (name: string, plans: readonly string[]) => {
        const file = path.join(dir, name);
        const lines = [
          ...shiftFixtureDates(novemberData(), clock),
          ...[endsSoon, over, retrying, gaveUp, missing, unmapped, added].map((id) =>
            JSON.stringify(railsUser(id)),
          ),
          ...plans,
        ];
        await writeFile(file, exportText(lines, new Date(clock).toISOString()));
        return file;
      };
      const listOf = async (name: string, minutesOld: number, planIds: readonly string[]) => {
        const file = path.join(dir, name);
        const pairs = planIds.map((id) => ({
          stripeSubscriptionId: `sub_fixture${id}`,
          railsAccountSubscriptionId: id,
        }));
        const capturedAt = new Date(clock - minutesOld * 60_000).toISOString();
        await writeFile(file, JSON.stringify({ capturedAt, pairs }));
        return file;
      };
      const write = ["--apply", "--confirm-database", database, "--expect-plan"];
      const runCli = (file: string, out: string, extra: readonly string[]) =>
        cliAsGiven(["--export", file, "--out", out, ...FIXTURE_ACCEPT_ARGS, ...extra]);
      const load = async (name: string, file: string, extra: readonly string[]) => {
        const out = path.join(dir, name);
        const dry = await runCli(file, out, extra);
        assert.match(dry.stderr, /gate pass/, dry.stderr);
        const done = await runCli(file, out, [...extra, ...write, await planShaIn(out)]);
        assert.equal(done.code, 0, done.stderr);
        return dry.stderr;
      };
      /** The ends of the plan's grants, in hours from now. */
      const endsFor = async (person: string) => {
        const rows = await query(
          "SELECT CAST(UNIX_TIMESTAMP(expiresAt) * 1000 AS SIGNED) AS ends FROM egghead_Entitlement WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND deletedAt IS NULL ORDER BY id",
          [writerPlanOf(person)],
        );
        return rows.map((row) => (Number(row["ends"]) - clock) / HOUR);
      };
      const hasPro = async (person: string, hours: number) =>
        (await runtimeAccess(ids.user(person), 555, clock + hours * HOUR)).granted;
      try {
        const nobody = await listOf("nobody.json", 1, []);
        const first = await exportOf(
          "first.jsonl",
          [endsSoon, over, retrying, gaveUp, missing, unmapped].map((person) =>
            line(person, "active", at(600)),
          ),
        );
        await load("first", first, ["--exhausted", nobody]);
        // What the grant writer does from Stripe's events, and the map rows it needs.
        const written: readonly (readonly [string, number])[] = [
          [endsSoon, 8760],
          [over, 8760],
          [retrying, 48],
          [gaveUp, -1],
          [missing, 4800],
          [unmapped, -1],
        ];
        await Promise.all([
          ...written.map(([person, hours]) =>
            query(
              "UPDATE egghead_Entitlement SET expiresAt = ? WHERE sourceType = 'rails_account_subscription' AND sourceId = ?",
              [new Date(at(hours)), writerPlanOf(person)],
            ),
          ),
          ...[endsSoon, over, retrying, gaveUp, missing].map((person) =>
            query(
              "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
              [`sub_fixture${writerPlanOf(person)}`, writerPlanOf(person)],
            ),
          ),
        ]);
        const asWritten = await images();

        const behind = await exportOf("behind.jsonl", [
          line(endsSoon, "active", at(1), [added]),
          line(over, "active", at(-1)),
          line(retrying, "past_due", at(700)),
          line(gaveUp, "past_due", at(700)),
          line(unmapped, "past_due", at(700)),
        ]);
        const givenUp = [writerPlanOf(gaveUp), writerPlanOf(unmapped)];
        const list = await listOf("exhausted.json", 5, givenUp);

        const without = await runCli(behind, path.join(dir, "without"), []);
        assert.equal(without.code, 64);
        assert.match(without.stderr, /a full import needs --exhausted/);
        const old = await listOf("old.json", 121, givenUp);
        const stale = await runCli(behind, path.join(dir, "stale"), ["--exhausted", old]);
        assert.equal(stale.code, 1);
        assert.match(stale.stderr, /stale or future bridge evidence/);
        const later = await listOf("later.json", -1, []);
        const tooNew = await runCli(behind, path.join(dir, "later"), ["--exhausted", later]);
        assert.equal(tooNew.code, 1, "captured after the export");

        const swapped = path.join(dir, "swapped");
        await runCli(behind, swapped, ["--exhausted", list]);
        const refused = await runCli(behind, swapped, [
          "--exhausted",
          nobody,
          ...write,
          await planShaIn(swapped),
        ]);
        assert.equal(refused.code, 1);
        assert.match(
          refused.stderr,
          /gate inputs differ from the reviewed dry run \(exhaustedSha256\)/,
        );
        assert.deepEqual(await images(), asWritten, "nothing was written by any of these");

        // A renewal lands while the apply is about to give the new member the plan's
        // end. The writer locks the plan's grants, and the batch writes none of them.
        const raced = path.join(dir, "raced");
        await runCli(behind, raced, ["--exhausted", list]);
        const writer = await adoptionSession();
        const moveEnd = (hours: number) =>
          writer.run(
            "UPDATE egghead_Entitlement SET expiresAt = ? WHERE sourceType = 'rails_account_subscription' AND sourceId = ?",
            [new Date(at(hours)), writerPlanOf(endsSoon)],
          );
        try {
          await moveEnd(9000);
          const applying = runCli(behind, raced, [
            "--exhausted",
            list,
            ...write,
            await planShaIn(raced),
          ]);
          try {
            await waitFor(
              () => lockWaiting("select `expiresAt`, `deletedAt`%for update"),
              Date.now() + 60_000,
            );
          } finally {
            // Commit even on a failed wait: the apply behind it must not hang.
            await writer.connection.commit();
          }
          const lost = await applying;
          assert.equal(lost.code, 1, lost.stderr);
          assert.match(lost.stderr, /The grant writer moved the end of plan/);
          await moveEnd(8760);
          assert.deepEqual(await images(), asWritten, "the batch wrote nothing");
        } finally {
          writer.connection.release();
        }

        const stderr = await load("behind", behind, ["--exhausted", list]);
        assert.match(
          stderr,
          /renewal_exhausted 4 grants on 2 plans Stripe gave up on \(2 on the list\)/,
        );
        assert.match(stderr, /writer_wins 13 grants on 6 plans/);
        assert.deepEqual(await endsFor(endsSoon), [8760, 8760, 8760], "and the new member's");
        assert.deepEqual(await endsFor(over), [8760, 8760]);
        assert.deepEqual(await endsFor(retrying), [48, 48]);
        assert.deepEqual(await endsFor(gaveUp), [-1, -1]);
        assert.deepEqual(await endsFor(unmapped), [-1, -1]);
        assert.deepEqual(await endsFor(missing), [4800, 4800]);
        assert.equal(await hasPro(endsSoon, 8000), true);
        assert.equal(await hasPro(added, 8000), true);
        assert.equal(await hasPro(over, 8000), true);
        assert.equal(await hasPro(retrying, 47), true);
        assert.equal(await hasPro(retrying, 49), false);
        assert.equal(await hasPro(gaveUp, 0), false);
        assert.equal(await hasPro(unmapped, 0), false);
        assert.equal(await hasPro(missing, 4000), true);
        const settled = await images();
        await load("again", behind, ["--exhausted", list]);
        assert.deepEqual(await images(), settled, "a second run writes nothing");

        const setEnd = (person: string, hours: number) =>
          query(
            "UPDATE egghead_Entitlement SET expiresAt = ? WHERE sourceType = 'rails_account_subscription' AND sourceId = ? AND deletedAt IS NULL",
            [new Date(at(hours)), writerPlanOf(person)],
          );
        // The writer missed a renewal Rails knows about. The apply can run hours
        // after the export, so the grant has to last past that and a day more.
        const ahead = await exportOf("ahead.jsonl", [
          line(endsSoon, "active", at(1), [added]),
          line(over, "active", at(600)),
          line(retrying, "past_due", at(700)),
          line(gaveUp, "past_due", at(700)),
          line(unmapped, "past_due", at(700)),
        ]);
        const gateOf = async (name: string, extra: readonly string[] = []) =>
          (await runCli(ahead, path.join(dir, name), ["--exhausted", list, ...extra])).stderr;
        await setEnd(over, 0.3);
        assert.match(
          await gateOf("missed"),
          /gate FAIL[^]*1 people Rails calls paid would have no/,
        );
        await setEnd(over, 27);
        assert.match(await gateOf("lasts"), /gate pass/);
        assert.match(await gateOf("longer", ["--max-export-age", "4h"]), /gate FAIL/);
        await setEnd(over, 8760);

        // The writer ends a plan between the review and the apply. It is no op, but it was reviewed.
        const kept = path.join(dir, "kept");
        await runCli(behind, kept, ["--exhausted", list]);
        await setEnd(missing, -1);
        const moved = await runCli(behind, kept, [
          "--exhausted",
          list,
          ...write,
          await planShaIn(kept),
        ]);
        assert.equal(moved.code, 1);
        assert.match(moved.stderr, /left to the grant writer changed since the reviewed dry run/);
        await setEnd(missing, 4800);

        // Somebody checked Stripe: that plan did end.
        const ruling = ["--mapped-plan", `${writerPlanOf(missing)}=rails`];
        await load("ruled", behind, ["--exhausted", list, ...ruling]);
        assert.equal(await hasPro(missing, 0), false);
        assert.equal(await hasPro(over, 8000), true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("managed end: a stopped run for chosen people resumes on the same approval and clock", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-managed-resume-"));
      const clock = Date.now() - 60_000;
      const day = (days: number) => new Date(clock + days * 86_400_000).toISOString().slice(0, 10);
      /** Everybody here is on a managed team: 120 and 103 on one that will cancel, 122 and 121 on another. */
      const teams = [
        ["7702", "121"],
        ["7702", "122"],
        ["7705", "103"],
        ["7705", "120"],
      ] as const;
      const exportTeams = async (name: string, cancelled: boolean) => {
        const file = path.join(dir, name);
        const lines = shiftFixtureDates(novemberData(), clock).filter(
          (line) =>
            !line.includes('"managed_subscription"') &&
            !(cancelled && line.includes('"railsAccountSubscriptionId":"9003"')),
        );
        const managed = teams.map(([team, person]) =>
          JSON.stringify({
            ...backingGrant("managed_subscription", team, person, {
              currentPeriodEnd: team === "7705" && cancelled ? day(-10) : day(-29),
            }),
            heldReason: team === "7705" && cancelled ? "cancelled" : "period_end_stale",
          }),
        );
        await writeFile(file, exportText([...lines, ...managed], new Date(clock).toISOString()));
        return file;
      };
      const backing = (managed: number) =>
        FIXTURE_ACCEPT_ARGS.map((arg) =>
          arg === "rails_managed_subscription=1" ? `rails_managed_subscription=${managed}` : arg,
        );
      const write = ["--apply", "--confirm-database", database];
      const open = () =>
        query(
          "SELECT sourceId FROM egghead_Entitlement WHERE sourceType = 'rails_managed_subscription' AND expiresAt IS NULL AND deletedAt IS NULL ORDER BY sourceId",
        );
      try {
        const first = await exportTeams("first.jsonl", false);
        const firstOut = path.join(dir, "first");
        const load = ["--export", first, "--out", firstOut, ...backing(4)];
        assert.match((await cliRaw(load)).stderr, /gate pass/);
        const expected = ["--expect-plan", await planShaIn(firstOut)];
        const loaded = await cliRaw([...load, ...write, ...expected]);
        assert.equal(loaded.code, 0, loaded.stderr);
        // As it is in CourseBuilder today: none of them has an end date.
        await query(
          "UPDATE egghead_Entitlement SET expiresAt = NULL WHERE sourceType = 'rails_managed_subscription'",
        );
        assert.equal((await open()).length, 4);

        // One team cancels, and 103's own plan is gone too. 120 isn't chosen.
        const file = await exportTeams("second.jsonl", true);
        const onlyFile = path.join(dir, "only.txt");
        await writeFile(onlyFile, "103\n121\n122\n");
        const given = ["--export", file, "--only-users", onlyFile, ...backing(2)];
        const look = await cliRaw([...given, "--out", path.join(dir, "look")]);
        assert.match(look.stderr, /gate FAIL/);
        assert.match(look.stderr, /managed_team_not_paid 1 .*managed_team_dated 2 /);
        const sha = /sha256 ([0-9a-f]{64}); [1-9]\d* other removals for people/.exec(
          look.stderr,
        )?.[1];
        assert.ok(sha);
        const out = path.join(dir, "approved");
        const approvedRun = [...given, "--out", out, "--accept-managed-ends", sha];
        const dry = await cliRaw(approvedRun);
        assert.match(dry.stderr, /gate pass/);
        const approved = await managedEndsIn(out, "receipt.json");
        const planned = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        const kinds = planned.ops.map((op) => op.kind);
        assert.deepEqual(kinds, [
          "entitlement_update",
          "entitlement_update",
          "entitlement_update",
          "membership_revoke",
          "entitlement_revoke",
          "entitlement_revoke",
        ]);
        assert.equal(planned.managedOtherRemovals.length, 3);

        // Stopped after one date, and again after 103's seat is gone.
        const plan = ["--expect-plan", await planShaIn(out), "--confirm-database", database];
        const stopped = await cliRaw([...approvedRun, ...plan, "--apply", ...oneByOne("1")]);
        assert.equal(stopped.code, 3, stopped.stderr);
        const further = await cliRaw([...approvedRun, ...plan, "--resume", ...oneByOne("3")]);
        assert.equal(further.code, 3, further.stderr);
        const halfway = await managedEndsIn(out, "resume-receipt.json");
        const done = await cliRaw([...approvedRun, ...plan, "--resume"]);
        assert.equal(done.code, 0, done.stderr);
        const finished = await managedEndsIn(out, "resume-receipt.json");
        for (const receipt of [halfway, finished]) assert.deepEqual(receipt, approved);
        assert.equal(approved.clock, new Date(clock).toISOString(), "the export's own clock");
        assert.deepEqual(
          (await open()).map((row) => row["sourceId"]),
          ["7705:120"],
          "nobody else got a date",
        );
        assert.equal((await runtimeAccess(ids.user("103"), 555, clock)).granted, false);
        assert.equal((await runtimeAccess(ids.user("122"), 555, clock)).granted, true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("one grant per plan: the check after an apply reads the real rows", async () => {
      await resetToJuly();
      const both = exportWith([oldPlanLine({})]);
      const first = await run.analyzeDatabase(db, both, NOW_MS, SMALL);
      await applyAll(first.plan.ops, cursorFor(first.plan.ops), { batchSize: 50 }, both);
      const source = exportWith([
        oldPlanLine({ railsAccountIds: ["7003"], accountSubscriptionOnRecord: true }),
      ]);
      const { plan } = await run.analyzeDatabase(db, source, NOW_MS, SMALL);
      const done = await applyAll(plan.ops, cursorFor(plan.ops), { batchSize: 50 }, source);
      assert.equal(done.verify.coveredClosed, 1);
      assert.deepEqual(done.verify.coveredWithoutAccountGrant, []);
      // Something closes their account grant after the plan was checked.
      await query(
        "UPDATE egghead_Entitlement SET deletedAt = CURRENT_TIMESTAMP(3) WHERE sourceType = 'rails_account_subscription' AND userId = ?",
        [ids.user("103")],
      );
      const again = await applyAll(plan.ops, done.cursor, { batchSize: 50 }, source);
      assert.deepEqual(again.verify.coveredWithoutAccountGrant, [
        ids.backingEntitlement("rails_legacy_subscription", "7801", "103"),
      ]);
    });

    void test("one grant per plan: the check after an apply sees covered people who had no old grant to close", async () => {
      await resetToJuly();
      const row = ids.backingEntitlement("rails_legacy_subscription", "7801", "103");
      const source = exportWith([
        oldPlanLine({ railsAccountIds: ["7003"], accountSubscriptionOnRecord: true }),
      ]);
      const removeAccountGrant = () =>
        query(
          "DELETE FROM egghead_Entitlement WHERE sourceType = 'rails_account_subscription' AND userId = ?",
          [ids.user("103")],
        );
      await removeAccountGrant();
      const { plan } = await run.analyzeDatabase(db, source, NOW_MS, SMALL);
      // Stopped right before it writes their account grant: nothing to report yet.
      const stopAt = plan.ops.findIndex(
        (op) => op.kind === "entitlement_grant" && op.entitlement.userId === ids.user("103"),
      );
      assert.ok(stopAt > 0);
      const stopped = await applyAll(
        plan.ops,
        cursorFor(plan.ops),
        { batchSize: 1, maxBatches: stopAt },
        source,
      );
      assert.equal(stopped.cursor.complete, false);
      assert.deepEqual(stopped.verify.coveredWithoutAccountGrant, []);
      const done = await applyAll(plan.ops, stopped.cursor, { batchSize: 50 }, source);
      assert.deepEqual(
        [done.verify.coveredClosed, done.verify.coveredChecked, done.verify.remainingOps],
        [0, 1, 0],
      );
      assert.deepEqual(done.verify.coveredWithoutAccountGrant, []);
      await removeAccountGrant();
      const again = await applyAll(plan.ops, done.cursor, { batchSize: 50 }, source);
      assert.deepEqual(again.verify.coveredWithoutAccountGrant, [row]);
      // A run for chosen people answers for those people, and an identity pass for none.
      const check = async (options: Partial<Parameters<typeof run.applyAndVerify>[4]>) => {
        const checked = await run.applyAndVerify(db, source, plan.ops, done.cursor, {
          batchSize: 50,
          now,
          analysisNowMs: NOW_MS,
          readOptions: SMALL,
          saveCursor: async () => {},
          ...options,
        });
        return checked.verify.coveredWithoutAccountGrant;
      };
      assert.deepEqual(await check({ onlyUsers: ["103"] }), [row]);
      assert.deepEqual(await check({ onlyUsers: ["121"] }), []);
      assert.deepEqual(await check({ analyzeOptions: { pass: "identity" } }), []);
    });

    void test("one grant per plan: a resume checks the rows closed before the stop", async () => {
      await resetToJuly();
      const same = { railsAccountIds: ["7003"], accountSubscriptionOnRecord: true };
      const both = exportWith([oldPlanLine({}), oldPlanLine({}, "7805")]);
      const first = await run.analyzeDatabase(db, both, NOW_MS, SMALL);
      await applyAll(first.plan.ops, cursorFor(first.plan.ops), { batchSize: 50 }, both);
      const source = exportWith([oldPlanLine(same), oldPlanLine(same, "7805")]);
      const { plan } = await run.analyzeDatabase(db, source, NOW_MS, SMALL);
      assert.equal(plan.ops.length, 2);
      const stopped = await applyAll(
        plan.ops,
        cursorFor(plan.ops),
        { batchSize: 1, maxBatches: 1 },
        source,
      );
      assert.equal(stopped.cursor.complete, false);
      assert.equal(stopped.verify.coveredClosed, 1);
      assert.deepEqual(stopped.verify.coveredWithoutAccountGrant, []);
      await query(
        "UPDATE egghead_Entitlement SET deletedAt = CURRENT_TIMESTAMP(3) WHERE sourceType = 'rails_account_subscription' AND userId = ?",
        [ids.user("103")],
      );
      const resumed = await applyAll(plan.ops, stopped.cursor, { batchSize: 50 }, source);
      assert.deepEqual(
        resumed.verify.coveredWithoutAccountGrant.toSorted(),
        ["7801", "7805"]
          .map((id) => ids.backingEntitlement("rails_legacy_subscription", id, "103"))
          .toSorted(),
      );
    });

    void test("one grant per plan: the CLI resumes after a covered close and a named grant, and refuses if the account grant went away", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-resume-"));
      try {
        const clock = Date.now();
        const person = [
          railsUser("142"),
          { ...proHolder("142"), lastSignInOn: "2026-11-18" },
          backingGrant(
            "legacy_subscription",
            "78142",
            "142",
            { currentPeriodEnd: "2026-11-30" },
            { railsAccountIds: ["79142"], accountSubscriptionOnRecord: true },
          ),
        ].map((line) => JSON.stringify(line));
        const exportAs = (
          name: string,
          match: Parameters<typeof backingGrant>[4],
          more: readonly string[],
        ) =>
          writeExportIn(
            dir,
            name,
            [...novemberData(), oldPlanLine(match), oldPlanLine(match, "7805"), ...more],
            0,
            () => clock,
          );
        const accept = (count: number) =>
          FIXTURE_ACCEPT_ARGS.map((arg) =>
            arg === "rails_legacy_subscription=1" ? `rails_legacy_subscription=${count}` : arg,
          );
        const write = async (out: string) => [
          "--expect-plan",
          await planShaIn(out),
          "--confirm-database",
          database,
          "--batch-size",
          "1",
        ];
        const runCli = (file: string, out: string, extra: readonly string[]) =>
          cliRaw(["--export", file, "--out", out, ...extra]);
        // Member 103 holds the account grant and two old ones.
        const load = await exportAs("load.jsonl", {}, []);
        const loaded = path.join(dir, "loaded");
        await runCli(load, loaded, accept(3));
        const first = await runCli(load, loaded, [
          "--apply",
          ...accept(3),
          ...(await write(loaded)),
        ]);
        assert.equal(first.code, 0, first.stderr);

        // Now both old ones close, and 142's is given by name.
        const file = await exportAs(
          "both.jsonl",
          { railsAccountIds: ["7003"], accountSubscriptionOnRecord: true },
          person,
        );
        const named = ["--give-legacy-grant", "78142:142", ...accept(2)];
        const seen = await runCli(file, path.join(dir, "look"), named);
        const sha =
          /covered_by_account_grant 2 \(these people keep Pro; sha256 ([0-9a-f]{64})/.exec(
            seen.stderr,
          )?.[1];
        assert.ok(sha, seen.stderr);
        const approval = [...named, "--accept-covered-by-account-grant", sha];
        const out = path.join(dir, "approved");
        assert.match((await runCli(file, out, approval)).stderr, /gate pass/);
        const plan = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        assert.deepEqual(
          plan.ops.slice(-2).map((op) => op.kind),
          ["entitlement_revoke", "entitlement_revoke"],
        );
        const stopped = await runCli(file, out, [
          "--apply",
          ...approval,
          ...(await write(out)),
          "--max-batches",
          String(plan.ops.length - 1),
        ]);
        assert.equal(stopped.code, 3, stopped.stderr);

        // The account grant is gone before the resume: it writes nothing and asks for a new dry run.
        const setDeleted = (value: string) =>
          query(
            `UPDATE egghead_Entitlement SET deletedAt = ${value} WHERE sourceType = 'rails_account_subscription' AND userId = ?`,
            [ids.user("103")],
          );
        const goOn = async () =>
          runCli(file, out, ["--resume", ...approval, ...(await write(out))]);
        await setDeleted("CURRENT_TIMESTAMP(3)");
        const refused = await goOn();
        assert.equal(refused.code, 1, refused.stderr);
        assert.match(refused.stderr, /CourseBuilder changed since the reviewed dry run/);
        assert.doesNotMatch(refused.stderr, /--give-legacy-grant/);
        await setDeleted("NULL");
        const resumed = await goOn();
        assert.equal(resumed.code, 0, resumed.stderr);
        assert.match(
          JSON.stringify(JSON.parse(await readFile(path.join(out, "resume-receipt.json"), "utf8"))),
          /"coveredClosed":2,"coveredChecked":2,"coveredWithoutAccountGrant":\[\]/,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("one grant per plan: the CLI gives no old grant until somebody checked Stripe, and then only the named one", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-not-given-"));
      try {
        // Two people whose account plan ended, with no old grant in CourseBuilder.
        const people = ["141", "142"].flatMap((person) => [
          railsUser(person),
          { ...proHolder(person), lastSignInOn: "2026-11-18" },
          backingGrant(
            "legacy_subscription",
            `78${person}`,
            person,
            { currentPeriodEnd: "2026-11-30" },
            { railsAccountIds: [`79${person}`], accountSubscriptionOnRecord: true },
          ),
        ]);
        const clock = Date.now();
        const file = await writeExportIn(
          dir,
          "ended.jsonl",
          [...novemberData(), ...people.map((line) => JSON.stringify(line))],
          0,
          () => clock,
        );
        const unread = path.join(dir, "unread");
        const reviewed = await cli(["--export", file, "--out", unread]);
        assert.match(reviewed.stderr, /gate FAIL/);
        assert.match(reviewed.stderr, /2 of them not given until somebody checks Stripe/);
        assert.equal((await notGivenIn(unread)).count, 2);
        const refused = await apply(file, unread, ["--expect-plan", await planShaIn(unread)]);
        assert.equal(refused.code, 1);
        assert.match(refused.stderr, /check each one in Stripe/);

        // 142 pays through the old plan.
        const give = ["--give-legacy-grant", "78142:142"];
        const accept = FIXTURE_ACCEPT_ARGS.map((arg) =>
          arg === "rails_legacy_subscription=1" ? "rails_legacy_subscription=2" : arg,
        );
        const runCli = (out: string, extra: readonly string[]) =>
          cliRaw(["--export", file, "--out", out, ...accept, ...extra]);
        const named = path.join(dir, "named");
        await runCli(named, give);
        const { count, sha } = await notGivenIn(named);
        assert.equal(count, 1);
        // The other one signed in lately and gets nothing: that needs its own answer.
        const approval = [
          ...give,
          "--accept-legacy-not-given",
          sha,
          "--accept-active-without-access",
          run.railsIdListSha256(["141"]),
        ];
        const out = path.join(dir, "approved");
        const ready = await runCli(out, approval);
        assert.match(ready.stderr, /gate pass/);
        const write = [
          "--expect-plan",
          await planShaIn(out),
          "--confirm-database",
          database,
          "--batch-size",
          "1",
        ];
        const without = await runCli(out, ["--apply", ...write, "--accept-legacy-not-given", sha]);
        assert.equal(without.code, 1);
        assert.match(
          without.stderr,
          /gate inputs differ from the reviewed dry run \(.*giveLegacyGrants/,
        );

        // Stop once the named row is in: the resume still knows the name.
        const plan = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        const at = plan.ops.findIndex((op) => op.key.endsWith(`:${oldGrantId("142")}`));
        assert.ok(at >= 0 && at < plan.ops.length - 1);
        const stopped = await runCli(out, [
          "--apply",
          ...write,
          ...approval,
          "--max-batches",
          String(at + 1),
        ]);
        assert.equal(stopped.code, 3, stopped.stderr);
        const resumed = await runCli(out, ["--resume", ...write, ...approval]);
        assert.equal(resumed.code, 0, resumed.stderr);
        const live = await query(
          "SELECT id FROM egghead_Entitlement WHERE id IN (?, ?) AND deletedAt IS NULL",
          [oldGrantId("141"), oldGrantId("142")],
        );
        assert.deepEqual(
          live.map((row) => row["id"]),
          [oldGrantId("142")],
        );
        // The next import needs no name for a grant that is there.
        const next = await cli(["--export", file, "--out", path.join(dir, "next")]);
        assert.match(next.stderr, /: 0 changes;/);
        assert.match(next.stderr, /1 of them not given/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    const blockKey = "synthetic-access-fixture-key";
    async function block(email: string, lift: { to?: string; erasedAgain?: boolean } = {}) {
      const hmac = await suppressionHmac(email, blockKey);
      await query("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [hmac]);
      const lifted = lift.to === undefined ? null : new Date(Date.now() - 86_400_000);
      await query(
        "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt, railsReturnedAt, railsReturnedUserId, reErasedAt) VALUES (?, 'fixture', ?, ?, ?, ?)",
        [hmac, lifted, lifted, lift.to ?? null, lift.erasedAgain ? new Date() : null],
      );
    }
    /** Everything the database has for one learner. */
    async function rowsOf(person: string) {
      const id = ids.user(person);
      return Promise.all([
        query("SELECT * FROM egghead_User WHERE id = ?", [id]),
        query("SELECT * FROM egghead_OrganizationMembership WHERE userId = ? ORDER BY id", [id]),
        query("SELECT * FROM egghead_Entitlement WHERE userId = ? ORDER BY id", [id]),
      ]);
    }
    void test("--accept-carry-not-signed-in: the CLI gives exactly the people the yes names, also after a stop halfway", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-quiet-"));
      try {
        const people = ["153", "154", "155"];
        const lines = people.flatMap((person) => [
          railsUser(person),
          { ...proHolder(person), lastSignInOn: person === "153" ? "2020-01-02" : null },
        ]);
        const clock = Date.now();
        const file = await writeExportIn(
          dir,
          "quiet.jsonl",
          [...novemberData(), ...lines.map((line) => JSON.stringify(line))],
          0,
          () => clock,
        );
        const list = path.join(dir, "list.txt");
        await writeFile(list, "153\n154\n155\n", { mode: 0o600 });
        const dry = (out: string, extra: readonly string[]) =>
          cliRaw([
            "--export",
            file,
            "--out",
            path.join(dir, out),
            ...FIXTURE_ACCEPT_ARGS,
            ...extra,
          ]);
        const carry = [
          "--accept-first-backing",
          "rails_bare_pro_active=3",
          "--carry-bare-pro",
          list,
        ];
        const yes = (named: readonly string[]) => [
          "--accept-carry-not-signed-in",
          run.railsIdListSha256(named),
        ];
        const granted = () =>
          query(
            "SELECT sourceId FROM egghead_Entitlement WHERE sourceType = 'rails_bare_pro_active' AND deletedAt IS NULL ORDER BY sourceId",
          ).then((rows) => rows.map((row) => row["sourceId"]));

        assert.equal((await dry("alone", yes(people))).code, 64, "a yes without the list");
        const asked = await dry("asked", carry);
        assert.match(asked.stderr, /gate FAIL/);
        const sha = run.railsIdListSha256(people);
        assert.ok(asked.stderr.includes(`carry_not_signed_in 3 (sha256 ${sha})`), asked.stderr);
        assert.match((await dry("fewer", [...carry, ...yes(["153", "154"])])).stderr, /gate FAIL/);
        assert.match(
          (await dry("more", [...carry, ...yes([...people, "156"])])).stderr,
          /gate FAIL/,
        );

        const all = [...carry, ...yes(people)];
        const ready = await dry("out", all);
        assert.match(ready.stderr, /gate pass/, ready.stderr);
        const planSha = await planShaIn(path.join(dir, "out"));
        const write = (extra: readonly string[], mode = "--apply") =>
          dry("out", [
            mode,
            "--expect-plan",
            planSha,
            "--confirm-database",
            database,
            "--batch-size",
            "1",
            ...extra,
          ]);
        const without = await write(carry);
        assert.equal(without.code, 1);
        assert.match(without.stderr, /gate inputs differ .*acceptCarryNotSignedIn/);
        assert.deepEqual(await granted(), []);
        const accounts = () =>
          query("SELECT id FROM egghead_User WHERE id IN (?)", [
            people.map((person) => ids.user(person)),
          ]).then((rows) => rows.length);
        // One of them is erased after the dry run: nothing is written for anybody.
        const unblock = () => query("DELETE FROM egghead_ErasureSuppression");
        await block("u154@example.test");
        const late = await write(all);
        assert.equal(late.code, 1);
        assert.match(late.stderr, /erased_or_suppressed 1/);
        assert.deepEqual([await granted(), await accounts()], [[], 0]);
        await unblock();

        // Stop right after the first of the three grants.
        const plan = parsePlan(await readFile(path.join(dir, "out", "plan.json"), "utf8"));
        const firstGrant = plan.ops.findIndex(
          (op) =>
            op.kind === "entitlement_grant" &&
            people.some((person) => op.entitlement.metadata["railsUserId"] === person),
        );
        assert.ok(firstGrant >= 0);
        const stopped = await write([...all, "--max-batches", String(firstGrant + 1)]);
        assert.equal(stopped.code, 3, stopped.stderr);
        const [done, ...more] = await granted();
        assert.equal(more.length, 0);
        const waiting = people.find((person) => person !== done);
        assert.ok(typeof done === "string" && waiting);

        // A resume asks everything again, whichever of them it is about.
        const forgot = await write(carry, "--resume");
        assert.equal(forgot.code, 1);
        assert.match(forgot.stderr, /gate inputs differ .*acceptCarryNotSignedIn/);
        await block(`u${waiting}@example.test`);
        const erased = await write(all, "--resume");
        assert.equal(erased.code, 1);
        assert.match(erased.stderr, /erased_or_suppressed 1/);
        await unblock();
        await block(`u${done}@example.test`);
        assert.equal((await write(all, "--resume")).code, 1);
        await unblock();
        const buy = () =>
          query(
            "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata) VALUES ('stripe_ent_quiet', 'egghead_all_access_subscription', ?, 'stripe_subscription', 'fixture', '{}')",
            [ids.user(done)],
          );
        const refund = () => query("DELETE FROM egghead_Entitlement WHERE id = 'stripe_ent_quiet'");
        await buy();
        const bought = await write(all, "--resume");
        assert.equal(bought.code, 1);
        assert.match(bought.stderr, /has_other_access 1/);
        await refund();
        assert.deepEqual(await granted(), [done], "none of these wrote anything");

        const applied = await write(all, "--resume");
        assert.equal(applied.code, 0, applied.stderr);
        assert.deepEqual(await granted(), people);
        const every = await query(
          "SELECT userId FROM egghead_Entitlement WHERE userId IN (?) ORDER BY userId",
          [people.map((person) => ids.user(person))],
        );
        assert.deepEqual(
          every.map((row) => row["userId"]),
          people.map((person) => ids.user(person)).toSorted(),
          "one row each, open or closed",
        );
        // The check after the apply knows the yes, and says what changed while it ran.
        const source = parseRailsAccessExport(await readFile(file, "utf8"));
        const cursor = parseCursor(await readFile(path.join(dir, "out", "cursor.json"), "utf8"));
        const verified = async (named: readonly string[]) => {
          const { verify } = await run.applyAndVerify(db, source, plan.ops, cursor, {
            batchSize: 50,
            now: () => new Date(clock),
            analysisNowMs: clock,
            readOptions: SMALL,
            saveCursor: async () => {},
            analyzeOptions: {
              carryBarePro: parseCarryBarePro(people.join("\n")),
              acceptCarryNotSignedIn: run.railsIdListSha256(named),
            },
          });
          return [
            verify.remainingOps,
            verify.carriedWithoutGrant,
            verify.carryProblems.map((entry) => `${entry.railsUserId} ${entry.reason}`),
          ];
        };
        assert.deepEqual(await verified(people), [0, [], []]);
        const late3 = people.map((person) => `${person} not_signed_in_lately`);
        assert.deepEqual(await verified(["153"]), [0, [], late3]);
        await buy();
        assert.deepEqual(await verified(people), [0, [], [`${done} has_other_access`]]);
        await refund();
        const access = people.map((person) => runtimeAccess(ids.user(person), 555, clock));
        assert.ok((await Promise.all(access)).every((entry) => entry.granted));
        assert.match((await dry("again", all)).stderr, /: 0 changes;.*gate pass/);
        const next = await dry("next", carry.slice(0, 2));
        assert.match(next.stderr, /: 0 changes;.*gate pass/, "the next import keeps them");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("--carry-bare-pro: the CLI gives the checked people Pro, and an active one nobody looked at stops the run", async () => {
      await resetToJuly();
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-carry-"));
      const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
      assert.ok(key);
      try {
        // Two people on plans that ended long ago. Rails calls one active and one past due.
        const lines = ["151", "152"].flatMap((person) => [
          railsUser(person),
          { ...proHolder(person), lastSignInOn: "2026-11-18" },
          subscription(
            `95${person}`,
            `75${person}`,
            person === "151" ? "active" : "past_due",
            1,
            "2024-02-01T00:00:00.000Z",
            [member(`85${person}`, person, { member: true, owner: true })],
          ),
        ]);
        const clock = Date.now();
        const file = await writeExportIn(
          dir,
          "carry.jsonl",
          [...novemberData(), ...lines.map((line) => JSON.stringify(line))],
          0,
          () => clock,
        );
        // 152 has an old open grant today, which this import closes.
        await query(
          "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, ?, 'user', ?)",
          [
            ids.user("152"),
            "u152@example.test",
            "Learner 152",
            JSON.stringify({ legacyRailsUserId: "152" }),
          ],
        );
        const old = ids.backingEntitlement("rails_legacy_subscription", "78152", "152");
        await query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata) VALUES (?, 'egghead_all_access_subscription', ?, 'rails_legacy_subscription', '78152:152', ?)",
          [old, ids.user("152"), JSON.stringify({ railsUserId: "152" })],
        );
        const list = async (name: string, text: string) => {
          const at = path.join(dir, name);
          await writeFile(at, text, { mode: 0o600 });
          return at;
        };
        const both = await list("both.txt", "151\n152 95152\n");
        const one = await list("one.txt", "152 95152\n");
        const bare = await list("bare.txt", "151\n152\n");
        const dry = (out: string, extra: readonly string[], env = {}) =>
          cliRaw(
            ["--export", file, "--out", path.join(dir, out), ...FIXTURE_ACCEPT_ARGS, ...extra],
            env,
          );
        const failuresIn = async (out: string) => {
          const text = await readFile(path.join(dir, out, "receipt.json"), "utf8");
          const written: { gate: { failures: string[] } } = JSON.parse(text);
          return written.gate.failures.join("\n");
        };
        const first = ["--accept-first-backing", "rails_bare_pro_active=2"];

        const unseen = await dry("unseen", []);
        assert.match(unseen.stderr, /gate FAIL/);
        assert.match(
          unseen.stderr,
          /carry_bare_pro 0 on the list, 0 problems, 0 given, .*; active_without_access 2/,
        );
        const left = ["--accept-active-without-access", run.railsIdListSha256(["151"])];
        const partly = [
          "--accept-first-backing",
          "rails_bare_pro_active=1",
          "--carry-bare-pro",
          one,
        ];
        assert.match((await dry("half", partly)).stderr, /active_without_access 1/);
        assert.match((await dry("half", [...partly, ...left])).stderr, /gate pass/);

        // Nobody said what became of the past due plan.
        const unnamed = await dry("unnamed", [...first, "--carry-bare-pro", bare]);
        assert.match(unnamed.stderr, /gate FAIL/);
        assert.match(await failuresIn("unnamed"), /plan_not_over 1/);

        const blind = await dry("blind", [...first, "--carry-bare-pro", both], {
          EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "",
        });
        assert.match(blind.stderr, /gate FAIL/);
        assert.match(blind.stderr, /blocked_people not checked/);
        assert.match(await failuresIn("blind"), /nobody was looked up on the block list/);
        const pass = await dry("pass", ["--identity-pass", "--carry-bare-pro", both]);
        assert.equal(pass.code, 64);
        const broken = await list("broken.txt", "151, 152\n");
        assert.equal((await dry("broken", ["--carry-bare-pro", broken])).code, 1);

        // An erased address, whichever of the two it is.
        const hmac = await suppressionHmac("u151@example.test", key);
        await query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
          hmac,
        ]);
        const erased = await dry("erased", [...first, "--carry-bare-pro", both]);
        assert.match(erased.stderr, /gate FAIL/);
        assert.match(erased.stderr, /, 1 problems/);
        assert.match(erased.stderr, /blocked_people 1 left alone/);
        await query("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [hmac]);

        const carry = [...first, "--carry-bare-pro", both];
        const ready = await dry("out", carry);
        assert.match(ready.stderr, /gate pass/);
        const out = path.join(dir, "out");
        const write = (extra: readonly string[], mode = "--apply") =>
          planShaIn(out).then((sha) =>
            dry("out", [
              mode,
              "--expect-plan",
              sha,
              "--confirm-database",
              database,
              "--batch-size",
              "1",
              ...extra,
            ]),
          );
        // The same people in another order is another file.
        const swapped = await list("swapped.txt", "152 95152\n151\n");
        const refused = await write([...first, "--carry-bare-pro", swapped]);
        assert.equal(refused.code, 1);
        assert.match(refused.stderr, /gate inputs differ .*carryBareProSha256/);
        const without = await write(first);
        assert.equal(without.code, 1);
        assert.match(without.stderr, /carryBareProSha256, carryBareProCount/);
        const granted = () =>
          query(
            "SELECT id FROM egghead_Entitlement WHERE sourceType = 'rails_bare_pro_active' AND deletedAt IS NULL",
          ).then((rows) => rows.length);
        // Erased after the dry run: the apply looks again, and stops before it writes.
        const blockNow = () =>
          query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
            hmac,
          ]);
        await blockNow();
        const late = await write(carry);
        assert.equal(late.code, 1);
        assert.match(late.stderr, /erased_or_suppressed 1/);
        assert.equal(await granted(), 0);
        await query("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [hmac]);

        // Stop between the new grant and the end of the old one: both are there.
        const plan = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        const grant = plan.ops.findIndex(
          (op) => op.kind === "entitlement_grant" && op.entitlement.sourceId === "152",
        );
        const close = plan.ops.findIndex((op) => op.key.endsWith(`:${old}`));
        assert.ok(grant >= 0 && grant < close);
        const open = () =>
          query(
            "SELECT sourceType FROM egghead_Entitlement WHERE userId = ? AND deletedAt IS NULL ORDER BY sourceType",
            [ids.user("152")],
          ).then((rows) => rows.map((row) => row["sourceType"]));
        const stopped = await write([...carry, "--max-batches", String(close)]);
        assert.equal(stopped.code, 3, stopped.stderr);
        assert.deepEqual(await open(), ["rails_bare_pro_active", "rails_legacy_subscription"]);
        // A resume looks again too.
        await blockNow();
        const blocked = await write(carry, "--resume");
        assert.equal(blocked.code, 1);
        assert.match(blocked.stderr, /erased_or_suppressed 1/);
        assert.deepEqual(await open(), ["rails_bare_pro_active", "rails_legacy_subscription"]);
        await query("DELETE FROM egghead_ErasureSuppression WHERE hmac = ?", [hmac]);
        const resumed = await write(carry, "--resume");
        assert.equal(resumed.code, 0, resumed.stderr);
        assert.deepEqual(await open(), ["rails_bare_pro_active"]);
        assert.equal((await runtimeAccess(ids.user("151"), 555, clock)).granted, true);
        // Once more with the list, and as the next import does it, without.
        assert.match((await dry("again", carry)).stderr, /: 0 changes;.*gate pass/);
        assert.match((await dry("next", first)).stderr, /: 0 changes;.*gate pass/);

        // Somebody closes a grant behind the import's back. The check after an apply
        // reads the rows, and not what a new plan would make of them.
        const source = parseRailsAccessExport(await readFile(file, "utf8"));
        const cursor = parseCursor(await readFile(path.join(out, "cursor.json"), "utf8"));
        const verified = async (extra: Partial<Parameters<typeof run.applyAndVerify>[4]> = {}) => {
          const { verify } = await run.applyAndVerify(db, source, plan.ops, cursor, {
            batchSize: 50,
            now: () => new Date(clock),
            analysisNowMs: clock,
            readOptions: SMALL,
            saveCursor: async () => {},
            analyzeOptions: { carryBarePro: parseCarryBarePro("151\n152 95152") },
            ...extra,
          });
          return [
            verify.carriedWithoutGrant,
            verify.activeWithoutAccess.count,
            ...verify.carryProblems.map((entry) => `${entry.railsUserId} ${entry.reason}`),
          ];
        };
        assert.deepEqual(await verified(), [[], 0]);
        // Bought here while the apply ran: they have their grant, and that is still said.
        await query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata) VALUES ('stripe_ent_152', 'egghead_all_access_subscription', ?, 'stripe_subscription', 'fixture', '{}')",
          [ids.user("152")],
        );
        assert.deepEqual(await verified(), [[], 0, "152 has_other_access"]);
        const bought = await write(carry, "--resume");
        assert.equal(bought.code, 1);
        assert.match(bought.stderr, /has_other_access 1/);
        await query("DELETE FROM egghead_Entitlement WHERE id = 'stripe_ent_152'");
        await query(
          "UPDATE egghead_Entitlement SET deletedAt = CURRENT_TIMESTAMP(3) WHERE sourceType = 'rails_bare_pro_active' AND userId = ?",
          [ids.user("151")],
        );
        assert.deepEqual(await verified(), [["151"], 0]);
        assert.deepEqual(await verified({ onlyUsers: ["152"] }), [[], 0]);
        assert.deepEqual(await verified({ analyzeOptions: {} }), [[], 1]);
        assert.deepEqual(await verified({ analyzeOptions: { pass: "identity" } }), [[], 0]);

        // Blocked, and left alone by name: each run needs that yes, and the apply keeps to it.
        await block("u151@example.test");
        const rows = await rowsOf("151");
        const leave = [...partly, "--accept-blocked-people", run.railsIdListSha256(["151"])];
        assert.match((await dry("left", partly)).stderr, /gate FAIL/);
        assert.match(await failuresIn("left"), /1 people have an address on the block list/);
        const leaving = await dry("left", leave);
        assert.match(leaving.stderr, /blocked_people 1 left alone .*, 0 with a running plan/);
        assert.match(leaving.stderr, /gate pass/);
        assert.doesNotMatch(leaving.stderr, /block_list_no_match/);

        // With another key nobody is found, which looks like a list with nobody on it.
        const otherKey = { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "another-synthetic-key" };
        const lost = await dry("lost", partly, otherKey);
        assert.match(lost.stderr, /blocked_people 0 left alone/);
        assert.match(lost.stderr, /block_list_no_match .* has 1 entries; check the key/);
        const otherMark = await markOf("another-synthetic-key");
        assert.ok((await failuresIn("lost")).includes(keyChecked(otherMark).join(" ")));
        const yes = await dry("lost", [...partly, ...keyChecked(otherMark)], otherKey);
        assert.match(yes.stderr, /block_list_no_match .*; accepted, the key was checked/);
        assert.doesNotMatch(await failuresIn("lost"), /--accept-no-block-list-match/);
        // The yes was for the key somebody compared, and this is another one.
        const reused = await dry("lost", [...partly, ...keyChecked(await markOf(key))], otherKey);
        assert.match(reused.stderr, /block_list_no_match .*; check the key/);
        assert.match(await failuresIn("lost"), /was given for another EGGHEAD_ERASURE_/);

        const planned = path.join(dir, "left", "plan.json");
        const applyArgs = [
          ...leave,
          "--apply",
          "--expect-plan",
          await planShaIn(path.join(dir, "left")),
          "--confirm-database",
          database,
        ];
        const swappedKey = await dry("left", applyArgs, otherKey);
        assert.equal(swappedKey.code, 1);
        assert.match(swappedKey.stderr, /isn't the key the reviewed dry run/);
        // Never the key or its whole fingerprint.
        const saved = await readFile(planned, "utf8");
        const mark = parsePlan(saved).blockListKeyMark;
        assert.match(mark ?? "", /^[0-9a-f]{16}$/);
        assert.equal(saved.includes(key), false);
        assert.equal(saved.includes(await suppressionKeyFingerprint(key)), false);
        await writeFile(planned, saved.replace(`"blockListKeyMark":"${mark}"`, '"unknown":0'));
        const older = await dry("left", applyArgs);
        assert.equal(older.code, 1);
        assert.match(older.stderr, /older version, without a mark of the block list's key/);
        assert.deepEqual(await rowsOf("151"), rows);
        await writeFile(planned, saved);
        const done = await dry("left", applyArgs);
        assert.equal(done.code, 0, done.stderr);
        assert.deepEqual(await rowsOf("151"), rows);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    /** A team that pays until `ends`, and these people on it. 170 owns it. */
    const teamOf = (people: readonly string[], ends: string) =>
      exportWith(
        [
          ...people.map((person) => railsUser(person)),
          subscription(
            "95170",
            "75170",
            "active",
            people.length,
            ends,
            people.map((person) =>
              member(`85${person}`, person, { member: true, owner: person === "170" }),
            ),
          ),
        ].map((line) => JSON.stringify(line)),
      );
    const planFor = async (source: typeof railsExport) =>
      computeDeltaPlan(source, await store.readCbSnapshot(db, source, SMALL), NOW_MS);
    /** Everybody on the team has what the import gives them until 1 February. */
    async function teamInDatabase(people: readonly string[]) {
      await resetToJuly();
      const source = teamOf(people, "2027-02-01T00:00:00.000Z");
      const { ops } = await planFor(source);
      await applyAll(ops, cursorFor(ops), { batchSize: 50 }, source);
      return teamOf(people, "2027-03-01T00:00:00.000Z");
    }

    void test("blocked people: they keep what they have, lifted ones and the rest of the team go on", async () => {
      const blocked = ["171", "173", "174", "175"];
      const free = ["170", "172", "176"];
      const people = [...blocked, ...free].toSorted();
      const renewed = await teamInDatabase(people);
      // 175 and 176 have another address here than in Rails, and only that one is listed.
      await Promise.all(
        ["175", "176"].map((person) =>
          query("UPDATE egghead_User SET email = ? WHERE id = ?", [
            addressHere(person),
            ids.user(person),
          ]),
        ),
      );
      await Promise.all([
        block("u171@example.test"),
        block("u172@example.test", { to: "172" }),
        block("u173@example.test", { to: "172" }),
        block("u174@example.test", { to: "174", erasedAgain: true }),
        block(addressHere("175")),
        block(addressHere("176"), { to: "176" }),
      ]);
      const snapshot = await store.readCbSnapshot(db, renewed, SMALL);
      assert.deepEqual(snapshot.blocked, {
        checked: true,
        railsUserIds: blocked,
        liftedRailsUserIds: ["172", "176"],
        // The lifted ones too: each still blocks every other Rails account.
        entries: 6,
        keyMark: (await suppressionKeyFingerprint("synthetic-access-fixture-key")).slice(0, 16),
      });
      const { ops } = await planFor(renewed);
      for (const person of people)
        assert.equal(
          ops.some((op) => reaches(op, person)),
          free.includes(person),
          person,
        );
      const all = (list: readonly string[]) => Promise.all(list.map(rowsOf));
      const [blockedBefore, freeBefore] = [await all(blocked), await all(free)];
      const { verify } = await applyAll(
        ops,
        cursorFor(ops),
        { batchSize: 3, blockedRailsUserIds: blocked },
        renewed,
      );
      assert.equal(verify.remainingOps, 0);
      assert.deepEqual(await all(blocked), blockedBefore);
      const freeAfter = await all(free);
      for (const [index, rows] of freeAfter.entries()) assert.notDeepEqual(rows, freeBefore[index]);
      const [user176] = await query("SELECT email FROM egghead_User WHERE id = ?", [
        ids.user("176"),
      ]);
      assert.equal(user176?.["email"], "u176@example.test");
    });

    void test("blocked people: a resume can say yes to a list that got its first entry since", async () => {
      await teamInDatabase(["170", "171"]);
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-blocked-first-"));
      try {
        const clock = Date.now();
        const day = (days: number) => new Date(clock + days * 86_400_000).toISOString();
        const people = ["170", "171"];
        const lines = [
          ...people.map((person) => railsUser(person)),
          subscription(
            "95170",
            "75170",
            "active",
            2,
            day(60),
            people.map((person) =>
              member(`85${person}`, person, { member: true, owner: person === "170" }),
            ),
          ),
        ].map((line) => JSON.stringify(line));
        const file = await writeExportIn(
          dir,
          "renewed.jsonl",
          [...novemberData(), ...lines],
          0,
          () => clock,
        );
        const chosen = path.join(dir, "only.txt");
        await writeFile(chosen, "170\n171\n");
        const out = path.join(dir, "out");
        const go = (extra: readonly string[], env: Record<string, string> = {}) =>
          cliRaw(
            [
              "--export",
              file,
              "--only-users",
              chosen,
              ...FIXTURE_ACCEPT_ARGS,
              "--out",
              out,
              ...extra,
            ],
            env,
          );
        const dry = await go([]);
        assert.match(dry.stderr, /gate pass/, dry.stderr);
        const { ops } = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        assert.ok(ops.length > 1);
        const plan = ["--expect-plan", await planShaIn(out), "--confirm-database", database];
        const stopped = await go([...plan, "--apply", ...oneByOne("1")]);
        assert.equal(stopped.code, 3, stopped.stderr);

        // Erased now, and not in this export. The key is right, and nothing shows it.
        await block("somebody-else@example.test");
        const other = "another-synthetic-key";
        const [mark, otherMark] = await Promise.all([
          markOf("synthetic-access-fixture-key"),
          markOf(other),
        ]);
        const goOn = [...plan, "--resume"];
        const yes = (used: string) => [...goOn, ...keyChecked(used)];
        const refuses = async (
          args: readonly string[],
          env: Record<string, string>,
          whys: readonly RegExp[],
        ) => {
          const refused = await go(args, env);
          assert.equal(refused.code, 1, refused.stderr);
          for (const why of whys) assert.match(refused.stderr, why);
          assert.doesNotMatch(refused.stderr, /gate inputs differ/);
        };
        const lookedUpWith = { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: other };
        await refuses(goOn, {}, [new RegExp(`pass --accept-no-block-list-match ${mark}`)]);
        await refuses(yes(otherMark), {}, [/was given for another EGGHEAD_ERASURE_/]);
        // Another key stays refused, with the yes for that one too.
        await refuses(yes(otherMark), lookedUpWith, [
          /isn't the key the reviewed dry run .*If it had another one, dry-run into a NEW --out/,
        ]);
        const done = await go(yes(mark));
        assert.equal(done.code, 0, done.stderr);
        const cursor = parseCursor(await readFile(path.join(out, "cursor.json"), "utf8"));
        assert.deepEqual([cursor.complete, cursor.appliedOps], [true, ops.length]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("blocked people: a loss needs its own yes, and a resume after it still has it", async () => {
      await teamInDatabase(["170", "171"]);
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-blocked-loss-"));
      try {
        // 171 has the team's seat and nothing else, and the team is gone from Rails.
        await query(
          "UPDATE egghead_Entitlement SET deletedAt = ? WHERE sourceId = '95170' AND userId IS NOT NULL",
          [now()],
        );
        // Something of 170's that closes last, so a stop after the team's row leaves a rest.
        await query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId, metadata) VALUES ('eh_entitlement_zz', 'egghead_all_access_subscription', ?, 'rails_legacy_subscription', '78170:170', ?)",
          [ids.user("170"), JSON.stringify({ railsUserId: "170" })],
        );
        const clock = Date.now();
        await query("UPDATE egghead_Entitlement SET expiresAt = ? WHERE sourceId = '95170'", [
          new Date(clock + 40 * 86_400_000),
        ]);
        await block("u171@example.test");
        const lines = ["170", "171"].map((person) => JSON.stringify(railsUser(person)));
        const file = await writeExportIn(
          dir,
          "gone.jsonl",
          [...novemberData(), ...lines],
          0,
          () => clock,
        );
        const chosen = path.join(dir, "only.txt");
        await writeFile(chosen, "170\n171\n");
        const out = path.join(dir, "out");
        const yes = (...entries: string[]) => [
          "--accept-blocked-people",
          run.railsIdListSha256(entries),
        ];
        const go = (...extra: string[]) =>
          cliRaw([
            "--export",
            file,
            "--only-users",
            chosen,
            ...FIXTURE_ACCEPT_ARGS,
            "--out",
            out,
            ...extra,
          ]);
        const said = async (name: string) => {
          const written: {
            gate: { failures: string[] };
            proCrossCheck: { blocked: { access: { losses: unknown } } };
          } = JSON.parse(await readFile(path.join(out, name), "utf8"));
          return {
            failures: written.gate.failures.join(),
            losses: written.proCrossCheck.blocked.access.losses,
          };
        };
        assert.match((await go(...yes("171"))).stderr, /gate FAIL/);
        const asked = await said("receipt.json");
        assert.match(asked.failures, /1 lose Pro access by this plan .*: users 171 from 20[^ ]+Z;/);
        const accept = yes("171", "loses:171");
        assert.match((await go(...accept)).stderr, /gate pass/);

        // Stopped right after the team's own grant, which is what takes it.
        const { ops } = parsePlan(await readFile(path.join(out, "plan.json"), "utf8"));
        const [grant] = await query(
          "SELECT id FROM egghead_Entitlement WHERE sourceId = '95170' AND userId IS NULL",
        );
        const at = ops.findIndex((op) => opRow(op)?.id === grant?.["id"]);
        assert.ok(at >= 0 && at < ops.length - 1);
        const plan = ["--expect-plan", await planShaIn(out), "--confirm-database", database];
        const stopped = await go(...accept, ...plan, "--apply", ...oneByOne(String(at + 1)));
        assert.equal(stopped.code, 3, stopped.stderr);
        assert.equal(
          (await runtimeAccess(ids.user("171"), 555, Date.now() + 60_000)).granted,
          false,
        );
        const done = await go(...accept, ...plan, "--resume");
        assert.equal(done.code, 0, done.stderr);
        const resumed = await said("resume-receipt.json");
        assert.deepEqual(resumed, { failures: "", losses: asked.losses });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("blocked people: somebody new on the list stops the apply before it writes, and the next batch", async () => {
      const renewed = await teamInDatabase(["170", "171", "172"]);
      const { ops } = await planFor(renewed);
      const image = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const go = (cursor: ApplyCursor, held: readonly string[] = [], saveCursor = async () => {}) =>
        applyAll(ops, cursor, { batchSize: 1, blockedRailsUserIds: held, saveCursor }, renewed);
      // Between the dry run and the apply, by either address.
      const theirs = ops.filter((op) => reaches(op, "171")).length;
      assert.ok(theirs > 0);
      await block("u171@example.test");
      const untouched = await image();
      await assert.rejects(
        go(cursorFor(ops)),
        new RegExp(
          `1 people in the export .* doesn't hold them, ${theirs} ops .* refused before writes`,
        ),
      );
      // Also when the plan has nothing for them: it doesn't name them.
      const forOthers = ops.filter((op) => !reaches(op, "171"));
      await assert.rejects(
        applyAll(forOthers, cursorFor(forOthers), { batchSize: 1 }, renewed),
        /matched: 1 people .* them, 0 ops .* and 0 ops .* refused before writes/,
      );
      // A plan that holds them by name and writes for them anyway is refused too.
      await assert.rejects(
        go(cursorFor(ops), ["171"]),
        new RegExp(`matched: 0 people .* them, ${theirs} ops`),
      );
      const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
      Reflect.deleteProperty(process.env, "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY");
      try {
        assert.equal((await store.readCbSnapshot(db, renewed, SMALL)).blocked.checked, false);
        await assert.rejects(go(cursorFor(ops), ["171"]), /key missing/);
      } finally {
        process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = key;
      }
      assert.deepEqual(await image(), untouched);
      await query("DELETE FROM egghead_ErasureSuppression");
      // Nobody is on the list, and an account the plan writes for lost its address.
      await query("UPDATE egghead_User SET email = ' ' WHERE id = ?", [ids.user("171")]);
      const withoutAddress = await image();
      await assert.rejects(
        go(cursorFor(ops)),
        new RegExp(
          `matched: 0 people .* them, 0 ops .* and ${theirs} ops .* refused before writes`,
        ),
      );
      assert.deepEqual(await image(), withoutAddress);
      await query("UPDATE egghead_User SET email = 'u171@example.test' WHERE id = ?", [
        ids.user("171"),
      ]);

      // Between two batches: the batch with their op rolls back, the ones before it stay.
      const rows = await rowsOf("171");
      const first = ops.findIndex((op) => reaches(op, "171"));
      const saved: ApplyCursor[] = [];
      const others = [...ops.filter((op) => !reaches(op, "171")), ops[first]].filter(
        (op) => op !== undefined,
      );
      await assert.rejects(
        run.applyAndVerify(db, renewed, others, cursorFor(others), {
          batchSize: 1,
          now,
          analysisNowMs: NOW_MS,
          readOptions: SMALL,
          saveCursor: async (next) => {
            saved.push(next);
            if (next.appliedOps === 1 && saved.length === 2) await block("u171@example.test");
          },
        }),
        /matched; access batch rolled back/,
      );
      const position = others
        .map((op) => op.key)
        .toSorted()
        .indexOf(ops[first]?.key ?? "");
      assert.ok(position > 1);
      assert.equal(saved.at(-1)?.appliedOps, position);
      assert.deepEqual(await rowsOf("171"), rows);
      // A resume looks at everybody again, so it doesn't get that far.
      const cursor = saved.at(-1);
      assert.ok(cursor);
      await assert.rejects(
        run.applyAndVerify(db, renewed, others, cursor, {
          batchSize: 1,
          now,
          analysisNowMs: NOW_MS,
          readOptions: SMALL,
          saveCursor: async () => {},
        }),
        /refused before writes/,
      );
    });

    void test("blocked people: a lift opens an op for its own Rails account, and never one without an account", async () => {
      await teamInDatabase(["170", "171"]);
      const { ops } = await planFor(teamOf(["170", "171"], "2027-03-01T00:00:00.000Z"));
      const found = ops.find((op) => reaches(op, "171") && "entitlement" in op);
      assert.ok(found && "entitlement" in found);
      const writeFor = (railsUserId: string | null): DeltaOp => ({
        ...found,
        entitlement: {
          ...found.entitlement,
          metadata: Object.fromEntries(
            Object.entries(found.entitlement.metadata).flatMap(([name, value]) =>
              name === "railsUserId"
                ? railsUserId === null
                  ? []
                  : [[name, railsUserId]]
                : [[name, value]],
            ),
          ),
        },
      });
      const write = (op: DeltaOp) =>
        store.applyDeltaOps(db, [op], cursorFor([op]), {
          batchSize: 1,
          now,
          saveCursor: async () => {},
        });
      await block("u171@example.test", { to: "171" });
      const untouched = await rowsOf("171");
      await assert.rejects(write(writeFor(null)), /matched; access batch rolled back/);
      await assert.rejects(write(writeFor("170")), /matched; access batch rolled back/);
      await block("u171@example.test", { to: "171", erasedAgain: true });
      await assert.rejects(write(writeFor("171")), /matched; access batch rolled back/);
      assert.deepEqual(await rowsOf("171"), untouched);
      await block("u171@example.test", { to: "171" });
      await write(writeFor("171"));
      assert.notDeepEqual(await rowsOf("171"), untouched);
    });

    void test("blocked people: an old account isn't given to somebody who came back with a first one", async () => {
      await teamInDatabase(["170"]);
      // An account at 171's address that never had an old number.
      const first = ids.user("171");
      await query("INSERT INTO egghead_User (id, email, fields) VALUES (?, ?, JSON_OBJECT())", [
        first,
        "u171@example.test",
      ]);
      const paying = teamOf(["170", "171"], "2027-03-01T00:00:00.000Z");
      const opsFor171 = async () => {
        const { ops } = await planFor(paying);
        return ops.filter((op) => reaches(op, "171"));
      };
      // Without a block the import finds it by its address, and gives it the seat.
      const unblocked = await opsFor171();
      assert.ok(unblocked.length > 0);
      // The button lifted the block for them, and named no old account.
      await block("u171@example.test", { to: "171" });
      await query(
        "UPDATE egghead_ErasureSuppression SET railsReturnedAt = NULL, railsReturnedUserId = NULL WHERE hmac = ?",
        [await suppressionHmac("u171@example.test", blockKey)],
      );
      const untouched = await rowsOf("171");
      const { blocked } = await store.readCbSnapshot(db, paying, SMALL);
      assert.deepEqual([blocked.railsUserIds, blocked.liftedRailsUserIds], [["171"], []]);
      assert.deepEqual(await opsFor171(), []);
      // Nor does a plan from before the block write a thing.
      await assert.rejects(
        store.applyDeltaOps(db, unblocked, cursorFor(unblocked), {
          batchSize: 1,
          now,
          saveCursor: async () => {},
        }),
        /matched; access batch rolled back/,
      );
      assert.deepEqual(await rowsOf("171"), untouched);
    });

    void test("blocked people: the dry run already refuses what an apply would", async () => {
      const renewed = await teamInDatabase(["170", "171"]);
      const { ops } = await planFor(renewed);
      const op = ops.find((entry) => reaches(entry, "171") && "entitlement" in entry);
      assert.ok(op && "entitlement" in op);
      const nameless: DeltaOp = {
        ...op,
        entitlement: { ...op.entitlement, metadata: { plan: "without a Rails account" } },
      };
      const refused = (held: readonly string[], entry: DeltaOp = op) =>
        store.blockListRefusals(db, renewed, [entry], new Set(held), SMALL);
      const clear = { railsUserIds: [], opKeys: [], accountOpKeys: [] };
      assert.deepEqual(await refused([]), clear);
      assert.deepEqual(await refused([], nameless), clear, "nothing to lift, nothing to name");
      assert.deepEqual(await refused(["171"]), { ...clear, opKeys: [op.key] });

      await block("u171@example.test", { to: "171" });
      assert.deepEqual(await refused([]), clear);
      assert.deepEqual(await refused([], nameless), { ...clear, opKeys: [op.key] });
      await block("u171@example.test");
      assert.deepEqual(await refused([]), { ...clear, railsUserIds: ["171"], opKeys: [op.key] });

      // An account without an address: the first check and the batch say the same.
      await query("DELETE FROM egghead_ErasureSuppression");
      await query("UPDATE egghead_User SET email = ' ' WHERE id = ?", [ids.user("171")]);
      assert.deepEqual(await refused([]), { ...clear, accountOpKeys: [op.key] });
      await assert.rejects(
        store.applyDeltaOps(db, [op], cursorFor([op]), {
          batchSize: 1,
          now,
          saveCursor: async () => {},
        }),
        /or has no address; access batch rolled back/,
      );

      // A new account is checked by the address it is made with.
      const make: DeltaOp = {
        kind: "user_create",
        key: "1:made",
        railsUserId: "199",
        user: {
          id: "made",
          email: "made@example.test",
          name: "Made Up",
          role: "user",
          fields: {},
          emailVerified: null,
          image: null,
          createdAt: null,
        },
      };
      assert.deepEqual(await refused([], make), clear);
      await block("made@example.test");
      assert.deepEqual((await refused([], make))?.opKeys, [make.key]);
      const analysis = await run.analyzeDatabase(db, renewed, NOW_MS, SMALL);
      const theirKeys = analysis.plan.ops
        .filter((entry) => reaches(entry, "171"))
        .map((entry) => entry.key);
      assert.ok(theirKeys.length > 0);
      assert.deepEqual(
        analysis.refusedAtApply.accountOpKeys.toSorted(),
        theirKeys.toSorted(),
        "the dry run asks the same",
      );
    });

    void test("blocked people: every kind of op is seen before the first write and in its batch", async () => {
      const renewed = await teamInDatabase(["170", "171"]);
      const id = ids.user("171");
      const [grant] = await query("SELECT id FROM egghead_Entitlement WHERE userId = ?", [id]);
      const [seat] = await query(
        "SELECT id, organizationId FROM egghead_OrganizationMembership WHERE userId = ?",
        [id],
      );
      assert.ok(grant && seat);
      const [grantId, seatId] = [String(grant["id"]), String(seat["id"])];
      const opsFor = (
        person: string,
        rows: { grantId: string; seatId: string },
        madeEmail = "made@example.test",
      ) =>
        opsOfEveryKind({
          userId: ids.user(person),
          railsUserId: person,
          email: `u${person}@example.test`,
          ...rows,
          organizationId: String(seat["organizationId"]),
          madeEmail,
        });
      const every = (madeEmail: string) => opsFor("171", { grantId, seatId }, madeEmail);
      // Only the account is 171's, or only the row: each is enough.
      const byAccount = opsFor("171", { grantId: "new-grant", seatId: "new-seat" });
      const byRow = opsFor("170", { grantId, seatId }, "nobody@example.test");
      const image = () => query(`CHECKSUM TABLE ${FIXTURE_TABLES.join(", ")}`);
      const erased = "erased@users.invalid";
      type Seen = "blocked" | "account" | null;
      /** By kind: what both checks say. */
      const expectAll = async (
        what: string,
        ops: Readonly<Record<DeltaOpKind, DeltaOp>>,
        expected: (kind: DeltaOpKind) => Seen,
      ) => {
        const untouched = await image();
        await DELTA_OP_KINDS.reduce(async (previous, kind) => {
          await previous;
          const op = ops[kind];
          const seen = WHO_AN_OP_IS_ABOUT[kind] === "nobody" ? null : expected(kind);
          const found = await store.blockListRefusals(db, renewed, [op], new Set(), SMALL);
          assert.deepEqual(
            [found?.opKeys, found?.accountOpKeys],
            [seen === "blocked" ? [op.key] : [], seen === "account" ? [op.key] : []],
            `${what}: ${kind}`,
          );
          if (seen === null) return;
          await assert.rejects(
            store.applyDeltaOps(db, [op], cursorFor([op]), {
              batchSize: 1,
              now,
              saveCursor: async () => {},
            }),
            seen === "blocked" ? /matched; access batch rolled back/ : /or has no address; access/,
            `${what}: ${kind}`,
          );
        }, Promise.resolve());
        assert.deepEqual(await image(), untouched, `${what}: nothing written`);
      };
      const theirs = every("made@example.test");
      await expectAll("nobody listed", theirs, () => null);
      await expectAll("nobody listed, by the account", byAccount, () => null);
      await expectAll("nobody listed, by the row", byRow, () => null);
      await block("u171@example.test");
      await block("made@example.test");
      await expectAll("listed", theirs, () => "blocked");
      await expectAll("listed, by the account", byAccount, (kind) =>
        writesFor(kind) ? "blocked" : null,
      );
      await expectAll("listed, by the row", byRow, (kind) =>
        changesARow(kind) ? "blocked" : null,
      );
      await query("DELETE FROM egghead_ErasureSuppression");
      await query("UPDATE egghead_User SET email = ? WHERE id = ?", [erased, id]);
      await expectAll("emptied", every(erased), () => "account");
      // `made@example.test` is nobody's now, so the new account is fine.
      const madeAside = (kind: DeltaOpKind) => writesFor(kind) && kind !== "user_create";
      await expectAll("emptied, by the account", byAccount, (kind) =>
        madeAside(kind) ? "account" : null,
      );
      await expectAll("emptied, by the row", byRow, (kind) =>
        changesARow(kind) ? "account" : null,
      );

      // The rows an erasure keeps are on an account of their own, known by its id whatever
      // its address. 171 is an ordinary account here, so only that one can say no.
      const give = async (userId: string) => {
        await query("UPDATE egghead_Entitlement SET userId = ? WHERE id = ?", [userId, grantId]);
        await query("UPDATE egghead_OrganizationMembership SET userId = ? WHERE id = ?", [
          userId,
          seatId,
        ]);
      };
      await query("UPDATE egghead_User SET email = 'u171@example.test' WHERE id = ?", [id]);
      await query(
        "INSERT INTO egghead_User (id, email, name, role, fields) VALUES ('erased', 'kept@example.test', 'Erased', 'user', '{}')",
      );
      await give("erased");
      await expectAll("kept", theirs, (kind) => (changesARow(kind) ? "account" : null));

      // An erasure deletes the account. What is left of it may be closed, and nothing else.
      await give(id);
      await query("DELETE FROM egghead_User WHERE id = ?", [id]);
      await expectAll("deleted", every(erased), (kind) => (closes(kind) ? null : "account"));
      await expectAll("deleted, by the account", byAccount, (kind) =>
        madeAside(kind) ? "account" : null,
      );
      await expectAll("deleted, by the row", byRow, (kind) =>
        changesARow(kind) && !closes(kind) ? "account" : null,
      );
      await DELTA_OP_KINDS.filter(closes).reduce(async (previous, kind) => {
        await previous;
        const op = theirs[kind];
        const isOpen = async () => {
          const [row] =
            opRow(op)?.table === "membership"
              ? await query(
                  "SELECT JSON_EXTRACT(fields, '$.hasAccountMemberRole') = CAST('true' AS JSON) AS stillOpen FROM egghead_OrganizationMembership WHERE id = ?",
                  [seatId],
                )
              : await query(
                  "SELECT deletedAt IS NULL AND expiresAt > ? AS stillOpen FROM egghead_Entitlement WHERE id = ?",
                  [now(), grantId],
                );
          return row?.["stillOpen"] === 1;
        };
        await query(
          "UPDATE egghead_Entitlement SET deletedAt = NULL, expiresAt = '2027-02-01' WHERE id = ?",
          [grantId],
        );
        assert.equal(await isOpen(), true, `open before: ${kind}`);
        await store.applyDeltaOps(db, [op], cursorFor([op]), {
          batchSize: 1,
          now,
          saveCursor: async () => {},
        });
        assert.equal(await isOpen(), false, `closed: ${kind}`);
      }, Promise.resolve());
    });

    void test("blocked people: a grant moves neither from nor to somebody on the list", async () => {
      const renewed = await teamInDatabase(["170", "171"]);
      const [grant] = await query("SELECT id FROM egghead_Entitlement WHERE userId = ?", [
        ids.user("171"),
      ]);
      const { entitlement_update: op } = opsOfEveryKind({
        userId: ids.user("170"),
        railsUserId: "170",
        email: "",
        grantId: String(grant?.["id"]),
        seatId: "",
        organizationId: "",
        madeEmail: "",
      });
      const says = async (held: readonly string[] = []) => {
        const found = await store.blockListRefusals(db, renewed, [op], new Set(held), SMALL);
        return (found?.opKeys.length ?? 0) > 0;
      };
      assert.equal(await says(), false);
      assert.equal(await says(["171"]), true, "it is their grant now");
      await block("u171@example.test");
      assert.equal(await says(), true);
      // The row doesn't have to name the account: 171's own link does.
      await query("UPDATE egghead_Entitlement SET metadata = '{}' WHERE id = ?", [grant?.["id"]]);
      await block("u171@example.test", { to: "171" });
      assert.equal(await says(), false, "lifted for exactly them");
      assert.equal(await says(["171"]), true, "held by the plan, and only their account says so");
      await block("u171@example.test", { to: "170" });
      assert.equal(await says(), true);
      await query("DELETE FROM egghead_ErasureSuppression");
      await block("u170@example.test");
      assert.equal(await says(), true);
    });

    /** One op that gives 171 a later end, and what applies it alone. */
    async function renewalOf171() {
      const { ops } = await planFor(await teamInDatabase(["170", "171"]));
      const op = ops.find((entry) => reaches(entry, "171") && "entitlement" in entry);
      assert.ok(op && "entitlement" in op);
      const write = (beforeCommit = async () => {}) => {
        let called = false;
        return store
          .applyDeltaOps(db, [op], cursorFor([op]), {
            batchSize: 1,
            now,
            // The first call is inside the transaction, after the writes and before the commit.
            saveCursor: async () => {
              if (called) return;
              called = true;
              await beforeCommit();
            },
          })
          .then(
            () => null,
            (error: unknown) => error,
          );
      };
      return { write, rowId: op.entitlement.id };
    }
    const endAgain = "UPDATE egghead_ErasureSuppression SET reErasedAt = CURRENT_TIMESTAMP(3)";

    void test("blocked people: an erasure that is quicker than the batch's check stops the batch", async () => {
      const { write, rowId } = await renewalOf171();
      const untouched = await rowsOf("171");
      const other = await docker.createEggheadMysqlConnection();
      try {
        // The batch has begun and read, and now waits for a row somebody else holds.
        await other.beginTransaction();
        await other.query("SELECT id FROM egghead_Entitlement WHERE id = ? FOR UPDATE", [rowId]);
        const missing = write();
        await waitFor(() => lockWaiting("%egghead_Entitlement%for update%"));
        await block("u171@example.test");
        await other.rollback();
        assert.match(String(await missing), /matched; access batch rolled back/);

        // A new row that isn't committed yet: only a lock makes the batch wait for it.
        await query("DELETE FROM egghead_ErasureSuppression");
        await other.beginTransaction();
        await other.query(
          "INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')",
          [await suppressionHmac("u171@example.test", blockKey)],
        );
        const uncommitted = write();
        await waitFor(() => lockWaiting("%egghead_ErasureSuppression%for share%"));
        await other.commit();
        assert.match(String(await uncommitted), /matched; access batch rolled back/);

        // They get a new address while the batch waits, and that one is listed.
        await query("DELETE FROM egghead_ErasureSuppression");
        await other.beginTransaction();
        await other.query("SELECT id FROM egghead_Entitlement WHERE id = ? FOR UPDATE", [rowId]);
        const moved = write();
        await waitFor(() => lockWaiting("%egghead_Entitlement%for update%"));
        await block("moved171@example.test");
        await query("UPDATE egghead_User SET email = 'moved171@example.test' WHERE id = ?", [
          ids.user("171"),
        ]);
        await other.rollback();
        assert.match(String(await moved), /matched; access batch rolled back/);
        await query("UPDATE egghead_User SET email = 'u171@example.test' WHERE id = ?", [
          ids.user("171"),
        ]);

        // The same with a lift that ends, still uncommitted when the batch gets there.
        await block("u171@example.test", { to: "171" });
        await other.beginTransaction();
        await other.query(endAgain);
        const ended = write();
        await waitFor(() => lockWaiting("%egghead_ErasureSuppression%for share%"));
        await other.commit();
        assert.match(String(await ended), /matched; access batch rolled back/);
        assert.deepEqual(await rowsOf("171"), untouched);
      } finally {
        await other.end();
      }
    });

    for (const [name, lift, erase] of [
      ["a new row", null, () => block("u171@example.test")],
      ["the end of a lift", { to: "171" }, () => query(endAgain)],
    ] as const) {
      void test(`blocked people: an erasure after the batch's check waits for the commit and finds what it wrote: ${name}`, async () => {
        const { write, rowId } = await renewalOf171();
        const endNow = () =>
          query("SELECT expiresAt FROM egghead_Entitlement WHERE id = ?", [rowId]).then((rows) =>
            String(rows[0]?.["expiresAt"]),
          );
        const oldEnd = await endNow();
        if (lift !== null) await block("u171@example.test", lift);
        const seen: Promise<string>[] = [];
        const outcome = await write(async () => {
          seen.push(erase().then(endNow));
          await waitFor(() => lockWaiting("%egghead_ErasureSuppression%"));
          assert.equal(await endNow(), oldEnd, "not committed yet");
        });
        assert.equal(outcome, null);
        const [found] = await Promise.all(seen);
        assert.notEqual(found, undefined);
        assert.notEqual(found, oldEnd);
        assert.match(String(await write()), /matched; access batch rolled back/);
      });
    }

    void test("#9: the store pairs ß and ss the way the email column's collation does", async () => {
      await resetToJuly();
      await query(
        "INSERT INTO egghead_User (id, email, name, role, fields) VALUES (?, ?, ?, 'user', '{}')",
        ["cb-strasse", "strasse@example.test", "Strasse"],
      );
      const withStraße = exportWith(straßeLines());
      const analysis = await run.analyzeDatabase(db, withStraße, NOW_MS, SMALL);
      const link = opFor(analysis.plan.ops, "user_link", "cb-strasse");
      assert.ok(link && link.kind === "user_link", "linked, not a create that would collide");
      assert.equal(opFor(analysis.plan.ops, "user_create", ids.user("130")), undefined);
      const result = await applyAll(
        analysis.plan.ops,
        cursorFor(analysis.plan.ops),
        { batchSize: 50 },
        withStraße,
      );
      assert.equal(result.verify.remainingOps, 0);
    });
  },
);

// ---------------------------------------------------------------------------
// R5 (team-seats S5, ADR-0001 item 9): the import skips teams CourseBuilder adopted.

const ADOPTED_SUB = "9004";
const ADOPTED_ORG = ids.org("7004");
const ADOPTED_AT = "2026-11-18T00:00:00.000Z";
/** Team 9004's Stripe subscription, as the grants mirror maps it. */
const ADOPTED_STRIPE = "sub_adopted_7004";

/** One SQL statement on some session. */
type SessionStatement = (statement: string, params?: unknown[]) => Promise<void>;

/** A promise the test opens by hand. */
function gate() {
  const opener: { open: () => void } = { open: () => undefined };
  const promise = new Promise<void>((resolve) => {
    opener.open = resolve;
  });
  return { promise, open: () => opener.open() };
}

/** Poll until the check passes, up to ten seconds. */
async function waitFor(
  check: () => Promise<boolean>,
  deadline = Date.now() + 10_000,
): Promise<void> {
  if (await check()) return;
  if (Date.now() > deadline) throw new Error("timed out waiting");
  await new Promise((resolve) => setTimeout(resolve, 25));
  return waitFor(check, deadline);
}

/** A conflict refusal, or a deadlock victim: both roll back whole. */
function isSafeRefusal(outcome: unknown) {
  if (!(outcome instanceof Error)) return false;
  if (outcome.name === "HandedOverConflictError") return true;
  const errno =
    Reflect.get(outcome, "errno") ?? Reflect.get(Reflect.get(outcome, "cause") ?? {}, "errno");
  return errno === 1213;
}

/** The membership an op writes. */
function membershipOpId(op: DeltaOp) {
  if (op.kind === "membership_revoke") return op.membershipId;
  if (op.kind === "membership_create" || op.kind === "membership_update") return op.membership.id;
  return "";
}

/** The entitlement an op writes, if any. */
function entitlementOpId(op: DeltaOp) {
  if (op.kind === "entitlement_revoke" || op.kind === "entitlement_expire") return op.entitlementId;
  if (
    op.kind === "entitlement_grant" ||
    op.kind === "entitlement_extend" ||
    op.kind === "entitlement_update"
  )
    return op.entitlement.id;
  return null;
}
/** CourseBuilder's own grant for the member it kept (S5: 107 was removed in CourseBuilder). */
const CB_TEAM_GRANT = "eh_ent_cb_team_105";

/** The marker S5's `adoptHandedOver` writes into `egghead_Subscription.fields.handover`. */
function handoverMarker(state: "adopted" | "released") {
  return {
    state,
    source: "rails_account_subscription",
    sourceId: ADOPTED_SUB,
    organizationId: ADOPTED_ORG,
    adoptedAt: Date.parse(ADOPTED_AT),
    releasedAt: state === "released" ? Date.parse(ADOPTED_AT) + 1000 : null,
    closedGrantIds: [ids.subOrgEntitlement("9004", "7004"), ids.seatEntitlement("9004", "8005")],
    clearedMembershipIds: [ids.membership("8005"), ids.membership("8007")],
  };
}

function isMembershipOp(op: DeltaOp) {
  return op.kind.startsWith("membership_");
}

/** True when an op writes into the adopted team. */
function inAdoptedTeam(op: DeltaOp, snapshot: CbSnapshot) {
  const teamRows = new Set([
    ...snapshot.entitlements
      .filter(
        (row) =>
          row.organizationId === ADOPTED_ORG ||
          (row.sourceType === "rails_account_subscription" && row.sourceId === ADOPTED_SUB),
      )
      .map((row) => row.id),
    ...snapshot.memberships
      .filter((row) => row.organizationId === ADOPTED_ORG)
      .map((row) => row.id),
  ]);
  switch (op.kind) {
    case "membership_create":
    case "membership_update":
      return op.membership.organizationId === ADOPTED_ORG;
    case "entitlement_grant":
    case "entitlement_extend":
    case "entitlement_update":
      return (
        op.entitlement.organizationId === ADOPTED_ORG || op.entitlement.sourceId === ADOPTED_SUB
      );
    case "membership_revoke":
      return teamRows.has(op.membershipId);
    case "entitlement_revoke":
    case "entitlement_expire":
      return teamRows.has(op.entitlementId);
    case "organization_create":
      return op.organization.id === ADOPTED_ORG;
    default:
      return false;
  }
}

/** The July snapshot after S5 adopted team 9004: imported grants closed, flags cleared, 105 kept. */
function adoptedSnapshot(): CbSnapshot {
  const july = julySnapshot();
  return {
    ...july,
    entitlements: [
      ...july.entitlements.map((row) =>
        row.sourceType === "rails_account_subscription" && row.sourceId === ADOPTED_SUB
          ? Object.assign({}, row, { deletedAt: ADOPTED_AT })
          : row,
      ),
      {
        id: CB_TEAM_GRANT,
        entitlementType: "egghead_all_access_subscription",
        userId: ids.user("105"),
        organizationId: ADOPTED_ORG,
        organizationMembershipId: ids.membership("8005"),
        sourceType: "stripe_subscription",
        sourceId: "cb-team-subscription",
        metadata: {},
        expiresAt: "2026-12-31T00:00:00.000Z",
        deletedAt: null,
      },
    ],
    memberships: july.memberships.map((row) =>
      row.organizationId === ADOPTED_ORG
        ? Object.assign({}, row, {
            fields: Object.assign({}, row.fields, { hasAccountMemberRole: false }),
          })
        : row,
    ),
    handedOver: [{ sourceId: ADOPTED_SUB, organizationId: ADOPTED_ORG }],
  };
}

void describe("R5: the import skips teams CourseBuilder adopted (pure)", () => {
  const railsExport = parseRailsAccessExport(novemberExportText());
  const adopted = adoptedSnapshot();
  const unprotected: CbSnapshot = { ...adopted, handedOver: [] };

  void test("without the skip, one run after an adoption reopens Rails access and resets the member flag", () => {
    // The hazard R5 closes, shown on the same data.
    const ops = analyze(railsExport, unprotected, NOW_MS).plan.ops;
    const reopen = opFor(ops, "entitlement_update", ids.seatEntitlement("9004", "8005"));
    assert.ok(reopen ?? opFor(ops, "entitlement_grant", ids.seatEntitlement("9004", "8005")));
    const flag = ops.find(
      (op) => op.kind === "membership_update" && op.membership.id === ids.membership("8005"),
    );
    assert.ok(flag && flag.kind === "membership_update");
    assert.equal(flag.membership.fields["hasAccountMemberRole"], true);
  });

  void test("with the skip, no op touches the adopted team, every withheld op is counted, nothing else moves", () => {
    const protectedPlan = analyze(railsExport, adopted, NOW_MS).plan;
    const unprotectedPlan = analyze(railsExport, unprotected, NOW_MS).plan;
    assert.deepEqual(
      protectedPlan.ops.filter((op) => inAdoptedTeam(op, adopted)).map((op) => op.key),
      [],
    );
    const withheld = unprotectedPlan.ops.filter((op) => inAdoptedTeam(op, adopted));
    assert.deepEqual(protectedPlan.handedOver, {
      teams: 1,
      entitlementOps: withheld.filter((op) => op.kind.startsWith("entitlement_")).length,
      membershipOps: withheld.filter(isMembershipOp).length,
      organizationOps: withheld.filter((op) => op.kind === "organization_create").length,
    });
    assert.ok(protectedPlan.handedOver.entitlementOps > 0);
    assert.ok(protectedPlan.handedOver.membershipOps > 0);
    // No ruling is asked for: CourseBuilder's grant on the team holds no seat flag.
    assert.deepEqual(
      protectedPlan.heldSeatFlags.filter((held) => held.organizationId === ADOPTED_ORG),
      [],
    );
    // Every other op is the same, identities included.
    const others = unprotectedPlan.ops.filter((op) => !inAdoptedTeam(op, adopted));
    const kept = new Set(protectedPlan.ops.map((op) => op.key));
    assert.deepEqual(
      others.filter((op) => !kept.has(op.key)).map((op) => op.kind),
      [],
    );
    assert.equal(
      protectedPlan.ops.every((op) => others.some((other) => other.key === op.key)),
      true,
    );
  });

  void test("r1 B2: a grant whose existing row sits in the adopted team is withheld, not moved out", () => {
    const seatId = ids.seatEntitlement("9001", "8001");
    const moved: CbSnapshot = Object.assign({}, adopted, {
      entitlements: adopted.entitlements.map((row) =>
        row.id === seatId ? Object.assign({}, row, { organizationId: ADOPTED_ORG }) : row,
      ),
    });
    const base = analyze(railsExport, adopted, NOW_MS).plan;
    assert.equal(base.ops.filter((op) => entitlementOpId(op) === seatId).length, 1);
    const plan = analyze(railsExport, moved, NOW_MS).plan;
    assert.deepEqual(
      plan.ops.filter((op) => entitlementOpId(op) === seatId),
      [],
    );
    assert.equal(plan.handedOver.entitlementOps, base.handedOver.entitlementOps + 1);
  });

  void test("r1 B4: an adopted organization that is missing is not created, and the create is counted", () => {
    const gone: CbSnapshot = Object.assign({}, adopted, {
      organizationIds: adopted.organizationIds.filter((id) => id !== ADOPTED_ORG),
    });
    const plan = analyze(railsExport, gone, NOW_MS).plan;
    assert.deepEqual(
      plan.ops.filter(
        (op) => op.kind === "organization_create" && op.organization.id === ADOPTED_ORG,
      ),
      [],
    );
    assert.equal(plan.handedOver.organizationOps, 1);
    assert.equal(analyze(railsExport, adopted, NOW_MS).plan.handedOver.organizationOps, 0);
  });

  void test("the shadow drops Rails' seats on the adopted team, so the gate passes and counts handed_over", () => {
    const analysis = analyze(railsExport, adopted, NOW_MS);
    const receipt = buildReceipt(railsExport, analysis, CTX);
    assert.deepEqual(receipt.handedOver, analysis.plan.handedOver);
    assert.deepEqual(receipt.gate.failures, []);
    assert.equal(receipt.gate.pass, true);
    // 106 (Rails' new seat) and 107 (removed in CourseBuilder) are not under-granted.
    for (const rails of ["106", "107"]) {
      const user = analysis.after.users.find((row) => row.railsUserIds.includes(rails));
      assert.deepEqual(user?.underGrant ?? [], [], rails);
    }
  });

  void test("PR 186: the shadow also drops an adopted source whose Rails account maps to another organization", () => {
    // The adopted team's CourseBuilder organization is not the one Rails' account
    // projects to, so only the source ties Rails' seats on 9004 to the team.
    const elsewhere: CbSnapshot = {
      ...adopted,
      handedOver: [{ sourceId: ADOPTED_SUB, organizationId: ids.org("7999") }],
    };
    const shadowBefore = analyze(railsExport, elsewhere, NOW_MS).before;
    // No Rails seat on the adopted source is counted for anyone.
    const seatedOnAdopted = shadowBefore.users.filter((row) =>
      Object.values(row.railsSays)
        .flat()
        .some((why) => why.startsWith(`account subscription ${ADOPTED_SUB} `)),
    );
    assert.deepEqual(
      seatedOnAdopted.map((row) => row.railsUserIds),
      [],
    );
    // So 107, removed in CourseBuilder but still seated in Rails, is not under-granted.
    for (const rails of ["106", "107"]) {
      const user = shadowBefore.users.find((row) => row.railsUserIds.includes(rails));
      assert.deepEqual(user?.underGrant ?? [], [], rails);
    }
  });
});

void describe("R5: the handover marker (pure)", () => {
  void test("adopted is a team; released, absent or empty fields are not", () => {
    assert.deepEqual(adoptedTeam({ handover: handoverMarker("adopted") }, ADOPTED_ORG), {
      sourceId: ADOPTED_SUB,
      organizationId: ADOPTED_ORG,
    });
    assert.deepEqual(
      adoptedTeam(JSON.stringify({ handover: handoverMarker("adopted"), seats: 5 }), ADOPTED_ORG),
      { sourceId: ADOPTED_SUB, organizationId: ADOPTED_ORG },
    );
    assert.equal(adoptedTeam({ handover: handoverMarker("released") }, ADOPTED_ORG), null);
    assert.equal(adoptedTeam({ seats: 5 }, ADOPTED_ORG), null);
    assert.equal(adoptedTeam(null, null), null);
  });

  void test("a marker that does not parse, or names another organization, refuses (value-free)", () => {
    for (const fields of [
      { handover: { state: "adopted" } },
      { handover: { ...handoverMarker("adopted"), state: "maybe" } },
      { handover: { ...handoverMarker("adopted"), sourceId: "" } },
      "not json",
      [1, 2],
    ]) {
      assert.throws(
        () => adoptedTeam(fields, ADOPTED_ORG),
        (error: unknown) =>
          error instanceof HandoverMarkerError &&
          !error.message.includes(ADOPTED_SUB) &&
          !error.message.includes(ADOPTED_ORG),
      );
    }
    assert.throws(
      () => adoptedTeam({ handover: handoverMarker("adopted") }, ids.org("7001")),
      HandoverMarkerError,
    );
    // r1 B3: bound in every state; a released marker on the wrong row is never "absent".
    for (const rowOrganization of [ids.org("7001"), null])
      assert.throws(
        () => adoptedTeam({ handover: handoverMarker("released") }, rowOrganization),
        HandoverMarkerError,
      );
  });
});
