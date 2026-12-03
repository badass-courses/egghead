// Paid-access delta: re-project Rails access into CourseBuilder (ADR-0006 lenient).
//
//   pnpm access:delta --export rails-access-export.jsonl --out <dir> [--user <id|email>]...
//   pnpm access:delta --export f.jsonl --out <dir> --apply --expect-plan <sha> --confirm-database <db>
//   pnpm access:delta --export f.jsonl --out <dir> --resume --expect-plan <sha> --confirm-database <db>
//
// Dry run is the default: it reads CourseBuilder, writes `<out>/receipt.json` and
// `<out>/plan.json`, and changes nothing. `--apply` writes exactly the reviewed
// `<out>/plan.json`: it refuses unless `--expect-plan` names that plan's sha256,
// the export is younger than `--max-export-age` (default 2h), a fresh read still
// produces the same plan, and the gate passes. It applies in batches with a
// cursor and verifies. `--resume` continues the saved plan from
// `<out>/cursor.json` after the same checks (its fresh read may only lack ops
// the stopped run already applied).
//
// `--identity-pass` plans only email updates and links. Run it (dry run, then
// apply) when the full gate fails on identity conflicts the plan's own email
// moves would free, then run the full dry run again.
//
// Every flag that moves the gate (acceptances, alarms, rulings, the previous
// receipt's sha, --max-identity-ops, --legacy-stale-days) is recorded in
// `plan.json`; `--apply` and `--resume` refuse unless they get the same values.
//
// `<out>` holds customer emails and names: it must be outside any git work
// tree, and it is set to mode 0700. Without `--out` the tool uses a new folder
// under `$XDG_STATE_HOME/egghead-access-delta` (default `~/.local/state`).
//
// The analysis clock defaults to the export's `exportedAt`, the moment Rails
// decided what had expired. `--now` overrides it (and the write timestamps).
//
// The CourseBuilder read runs in one read-only transaction only on the local
// runtime. PlanetScale caps transaction time, so beta and production read
// query by query (`--snapshot-transaction` forces the transaction).
//
// Database guards come from `apps/web/src/db/local-docker.ts`: dry runs need a
// URL the runtime accepts (local, approved beta, production); writes need
// `commerceWritesAllowed` plus `--confirm-database` naming the target database.
// The export comes from `scripts/sql/rails-access-export.sql`.
//
// Runs in UTC only (the package script sets TZ=UTC): mysql2 writes Date values as
// local wall-clock strings, and CourseBuilder runs in UTC.

import { createHash } from "node:crypto";
import { redactAccessReport } from "./access-report-privacy";
import { captureUndo } from "../apps/web/src/access/rails-access-delta-rollback";
import { parseOnlyUsers, selectUserOps } from "../apps/web/src/access/rails-access-delta-canary";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  BACKING_SOURCE_TYPES,
  BARE_PRO_ACTIVE_SOURCE_TYPE,
  DEFAULT_BARE_PRO_ACTIVE_DAYS,
  DEFAULT_LEGACY_STALE_DAYS,
  emailUniquenessKey,
  normalizeEmail,
  parseRailsAccessExport,
  type RailsAccessExport,
  type SeatFlagRuling,
} from "../apps/web/src/access/rails-access-delta";
import {
  gateInputsDiff,
  isErasureHoldReviewReference,
  hostSha256,
  databaseUserSha256,
  newCursor,
  parseCursor,
  parsePlan,
  planSha256,
  serializePlan,
  type ApplyCursor,
} from "../apps/web/src/access/rails-access-delta-plan";
import {
  findUserShadow,
  type ShadowResult,
  type UserShadow,
} from "../apps/web/src/access/rails-access-shadow";
import {
  DEFAULT_READ_OPTIONS,
  findCbUsersByEmail,
} from "../apps/web/src/access/rails-access-delta-store";
import { getEggheadDatabase } from "../apps/web/src/db/adapter";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
  getEggheadMysqlPool,
} from "../apps/web/src/db/local-docker";
import {
  analysisClockMs,
  analyzeDatabase,
  applyAndVerify,
  applyRefusals,
  buildReceipt,
  DEFAULT_MAX_EXPORT_AGE_MS,
  DEFAULT_MAX_IDENTITY_OPS,
  defaultGateInputs,
  parseDurationMs,
  previousReceiptProblems,
  databaseUserProblem,
  type DeltaAnalysis,
  type DeltaPass,
} from "./access-delta-run";

function usage(message?: string): never {
  if (message) console.error(`access-delta: ${message}`);
  console.error(
    "usage: access-delta --export <file.jsonl> [--out <dir>] [--user <railsUserId|cbUserId|email>]... " +
      "[--identity-pass] [--apply|--resume] [--expect-plan <sha256>] [--confirm-database <db>] " +
      "[--batch-size N] [--max-batches N] [--allow-large-revoke] [--accept-bare-pro <sha256>] [--accept-erasure-org-holds <sha256>] [--erasure-hold-review <ratking:id|sha256:receipt>] [--held-revocations-report <private-file>] " +
      "[--previous-receipt <receipt.json>] [--allow-backing-growth] [--held-seat-flag <membershipId>=clear|keep]... " +
      "[--accept-first-backing <sourceType>=<count>]... [--accept-stale-legacy <sha256>] [--accept-stale-managed <sha256>] [--only-users <file>] [--accept-orphan-grants <sha256>] [--accept-held-org-reach <sha256>] " +
      "[--max-identity-ops 50] [--legacy-stale-days 45] [--bare-pro-active-days 365] " +
      "[--max-export-age 2h] [--now <iso>] [--snapshot-transaction|--no-snapshot-transaction] [--json]",
  );
  process.exit(64);
}

function positiveInt(value: string | undefined, name: string, fallback: number, min = 1) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) usage(`${name} must be an integer >= ${min}`);
  return parsed;
}

/** `sourceType=count` pairs from repeated `--accept-first-backing`, sorted by type. */
function firstBackingAcceptances(values: readonly string[]) {
  const known = new Set<string>([
    ...Object.values(BACKING_SOURCE_TYPES),
    BARE_PRO_ACTIVE_SOURCE_TYPE,
  ]);
  const accepted: Record<string, number> = {};
  for (const value of values) {
    const match = /^([a-z_]+)=(\d+)$/.exec(value);
    if (!match?.[1] || !match[2] || !known.has(match[1])) {
      usage(
        `--accept-first-backing ${value}: expected <sourceType>=<count>, sourceType one of ${[...known].join(", ")}`,
      );
    }
    accepted[match[1]] = Number(match[2]);
  }
  return Object.fromEntries(
    Object.entries(accepted).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

async function writePrivate(file: string, content: string) {
  const temp = `${file}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, file);
}

/** The git work tree `dir` sits in, or null. Walks up to the filesystem root. */
async function gitWorkTreeOf(dir: string): Promise<string | null> {
  const found = await stat(path.join(dir, ".git")).then(
    () => true,
    () => false,
  );
  if (found) return dir;
  const parent = path.dirname(dir);
  return parent === dir ? null : gitWorkTreeOf(parent);
}

function defaultOutDir(generatedAt: string) {
  const state = process.env["XDG_STATE_HOME"] || path.join(homedir(), ".local", "state");
  return path.join(state, "egghead-access-delta", `run-${generatedAt.replace(/[:.]/g, "-")}`);
}

/** `id=clear|keep` pairs from repeated `--held-seat-flag`. */
function seatFlagRulings(values: readonly string[]) {
  const rulings = new Map<string, SeatFlagRuling>();
  for (const value of values) {
    const match = /^([^=\s]+)=(clear|keep)$/.exec(value);
    if (!match?.[1] || (match[2] !== "clear" && match[2] !== "keep")) {
      usage(`--held-seat-flag ${value}: expected <membershipId>=clear or <membershipId>=keep`);
    }
    rulings.set(match[1], match[2]);
  }
  return rulings;
}

/** `backingGrants.bySourceType` from an earlier receipt (and the file's sha256), without trusting its shape. */
async function previousBackingCounts(file: string | undefined) {
  if (file === undefined) return null;
  const text = await readFile(file, "utf8");
  const sha256 = createHash("sha256").update(text).digest("hex");
  const json: unknown = JSON.parse(text);
  const backing =
    typeof json === "object" && json !== null ? Reflect.get(json, "backingGrants") : null;
  const bySource =
    typeof backing === "object" && backing !== null ? Reflect.get(backing, "bySourceType") : null;
  if (typeof bySource !== "object" || bySource === null) {
    usage(`--previous-receipt ${file} has no backingGrants.bySourceType`);
  }
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(bySource)) {
    if (typeof value === "number") counts[key] = value;
  }
  return { counts, sha256, json };
}

function describeUser(
  label: string,
  shadow: ShadowResult,
  query: string,
  context: Parameters<typeof findUserShadow>[2],
  analysis: DeltaAnalysis,
) {
  const railsId = analysis.plan.identities.has(query)
    ? query
    : context.railsUserIdByEmailKey.get(emailUniquenessKey(query));
  const identity = railsId ? analysis.plan.identities.get(railsId) : undefined;
  if (railsId && identity?.kind === "pending_identity") {
    const opaqueId = analysis.reportPrivacy.reference?.("rails-user", railsId);
    const pending = analysis.plan.erasurePendingIdentities.items.find(
      (item) => item.opaqueId === opaqueId,
    );
    return {
      label,
      verdict: "pending_identity",
      reason: identity.reason,
      eligibleGrants: pending?.eligibleGrants ?? 0,
      opaqueId: opaqueId ?? "erasure_subject",
    };
  }
  const found: UserShadow | null = findUserShadow(shadow, query, context, emailUniquenessKey);
  if (!found)
    return { label, verdict: "neither Rails nor CourseBuilder grants this user anything" };
  const verdict =
    found.underGrant.length > 0
      ? `UNDER-GRANT: Rails grants ${found.underGrant.join(", ")} but CourseBuilder does not`
      : found.overGrant.length > 0
        ? `OVER-GRANT: CourseBuilder grants ${found.overGrant.join(", ")} from Rails rows Rails no longer backs`
        : "match";
  return {
    label,
    cbUserId: found.cbUserId,
    railsUserIds: found.railsUserIds,
    identity: found.identity,
    railsSays: found.railsSays,
    cbSays: found.cbSays,
    cbNativeOnly: found.cbNativeOnly,
    verdict,
  };
}

function lookupContext(
  railsExport: RailsAccessExport,
  analysis: DeltaAnalysis,
  extraCbUsers: readonly { id: string; email: string }[],
) {
  return {
    railsUserIdByEmailKey: new Map(
      railsExport.users
        .filter((user) => normalizeEmail(user.email))
        .map((user) => [emailUniquenessKey(user.email), user.railsUserId]),
    ),
    cbUserIdByEmailKey: new Map(
      [...extraCbUsers, ...analysis.snapshot.users].map((user) => [
        emailUniquenessKey(user.email),
        user.id,
      ]),
    ),
  };
}

async function main() {
  if (new Date().getTimezoneOffset() !== 0) usage("refusing to run outside UTC (set TZ=UTC)");

  const { values } = parseArgs({
    options: {
      export: { type: "string" },
      out: { type: "string" },
      user: { type: "string", multiple: true },
      apply: { type: "boolean", default: false },
      resume: { type: "boolean", default: false },
      "identity-pass": { type: "boolean", default: false },
      "confirm-database": { type: "string" },
      "batch-size": { type: "string" },
      "max-batches": { type: "string" },
      "allow-large-revoke": { type: "boolean", default: false },
      "accept-bare-pro": { type: "string" },
      "accept-erasure-org-holds": { type: "string" },
      "erasure-hold-review": { type: "string" },
      "held-revocations-report": { type: "string" },
      "previous-receipt": { type: "string" },
      "allow-backing-growth": { type: "boolean", default: false },
      "held-seat-flag": { type: "string", multiple: true },
      "accept-first-backing": { type: "string", multiple: true },
      "accept-stale-legacy": { type: "string" },
      "accept-stale-managed": { type: "string" },
      "only-users": { type: "string" },
      "accept-orphan-grants": { type: "string" },
      "accept-held-org-reach": { type: "string" },
      "max-identity-ops": { type: "string" },
      "legacy-stale-days": { type: "string" },
      "bare-pro-active-days": { type: "string" },
      "expect-plan": { type: "string" },
      "snapshot-transaction": { type: "boolean", default: false },
      "no-snapshot-transaction": { type: "boolean", default: false },
      "max-export-age": { type: "string" },
      now: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  const exportPath = values.export;
  if (!exportPath) usage("--export is required");
  if (values.apply && values.resume) usage("--apply and --resume are exclusive");
  const writing = values.apply || values.resume;
  if (
    values["erasure-hold-review"] !== undefined &&
    !isErasureHoldReviewReference(values["erasure-hold-review"])
  )
    usage(
      "--erasure-hold-review requires ratking:<decision-id> or sha256:<review-receipt>; never a person identifier",
    );
  const onlyUsers = values["only-users"]
    ? parseOnlyUsers(await readFile(values["only-users"], "utf8"))
    : undefined;
  const pass: DeltaPass = values["identity-pass"] ? "identity" : "full";
  const batchSize = positiveInt(values["batch-size"], "--batch-size", 100);
  const maxBatches =
    values["max-batches"] === undefined
      ? undefined
      : positiveInt(values["max-batches"], "--max-batches", 1);
  const nowOverride = values.now === undefined ? null : Date.parse(values.now);
  if (nowOverride !== null && Number.isNaN(nowOverride)) usage("--now must be an ISO timestamp");
  // --now moves the analysis clock and so the plan; a write uses the export's.
  if (nowOverride !== null && writing)
    usage("--now is for dry runs only; drop it from --apply and --resume");
  const now = () => (nowOverride === null ? new Date() : new Date(nowOverride));
  if (values["snapshot-transaction"] && values["no-snapshot-transaction"]) {
    usage("--snapshot-transaction and --no-snapshot-transaction are exclusive");
  }
  const maxExportAgeMs =
    values["max-export-age"] === undefined
      ? DEFAULT_MAX_EXPORT_AGE_MS
      : parseDurationMs(values["max-export-age"]);
  if (maxExportAgeMs === null) usage("--max-export-age must look like 90m, 2h or 1d");
  const rulings = seatFlagRulings(values["held-seat-flag"] ?? []);
  const rulingsRecord = Object.fromEntries(
    [...rulings].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const previousBacking = await previousBackingCounts(values["previous-receipt"]);
  const legacyStaleDays = positiveInt(
    values["legacy-stale-days"],
    "--legacy-stale-days",
    DEFAULT_LEGACY_STALE_DAYS,
  );
  const bareProActiveDays = positiveInt(
    values["bare-pro-active-days"],
    "--bare-pro-active-days",
    DEFAULT_BARE_PRO_ACTIVE_DAYS,
    0,
  );
  const gateInputs = defaultGateInputs({
    allowLargeRevoke: values["allow-large-revoke"],
    acceptBarePro: values["accept-bare-pro"] ?? null,
    acceptErasureOrgHolds: values["accept-erasure-org-holds"] ?? null,
    erasureHoldReview: values["erasure-hold-review"] ?? null,
    acceptStaleLegacy: values["accept-stale-legacy"] ?? null,
    acceptStaleManaged: values["accept-stale-managed"] ?? null,
    acceptOrphanGrants: values["accept-orphan-grants"] ?? null,
    acceptHeldOrgReach: values["accept-held-org-reach"] ?? null,
    acceptFirstBacking: firstBackingAcceptances(values["accept-first-backing"] ?? []),
    previousReceiptSha256: previousBacking?.sha256 ?? null,
    allowBackingGrowth: values["allow-backing-growth"],
    seatFlagRulings: rulingsRecord,
    maxIdentityOps: positiveInt(
      values["max-identity-ops"],
      "--max-identity-ops",
      DEFAULT_MAX_IDENTITY_OPS,
      0,
    ),
    legacyStaleDays,
    bareProActiveDays,
  });

  const safety = writing ? assertCommerceWritesAllowed() : assertDatabaseUrlForRuntime();
  if (writing && values["confirm-database"] !== safety.database) {
    usage(`writes need --confirm-database ${safety.database} (the target database name)`);
  }
  const readOptions = {
    ...DEFAULT_READ_OPTIONS,
    consistent: values["snapshot-transaction"]
      ? true
      : values["no-snapshot-transaction"]
        ? false
        : safety.runtime === "local",
  };
  const targetHost = hostSha256(safety.host);
  const databaseUser = decodeURIComponent(safety.url.username);
  const userProblem = databaseUserProblem(safety.runtime, databaseUser);
  if (userProblem) usage(userProblem);
  const targetUser = databaseUserSha256(databaseUser);
  const target = {
    runtime: safety.runtime,
    hostSha256: targetHost,
    databaseUserSha256: targetUser,
    database: safety.database,
  };

  const railsExport = parseRailsAccessExport(await readFile(exportPath, "utf8"));
  if (previousBacking) {
    const problems = previousReceiptProblems(
      previousBacking.json,
      railsExport.manifest.exportedAt,
      target,
    );
    if (problems.length > 0)
      usage(`--previous-receipt ${values["previous-receipt"]}: ${problems.join("; ")}`);
  }
  const generatedAt = now().toISOString();
  if (writing && values.out === undefined)
    usage("--apply and --resume need --out <dry-run folder>");
  const outDir = path.resolve(values.out ?? defaultOutDir(generatedAt));
  // The plan holds customer emails and names: never inside a work tree.
  const workTree = await gitWorkTreeOf(outDir);
  if (workTree !== null) {
    usage(
      `--out ${outDir} is inside the git work tree ${workTree}; use a private folder outside it`,
    );
  }
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await chmod(outDir, 0o700);

  const mode = values.resume ? "resume" : values.apply ? "apply" : "dry-run";
  const heldReportPath = path.resolve(
    values["held-revocations-report"] ?? path.join(outDir, `${mode}-held-revocations.json`),
  );
  if (await gitWorkTreeOf(heldReportPath))
    usage(
      "--held-revocations-report must be outside a git work tree; use the private --out folder",
    );
  const receiptPath = path.join(
    outDir,
    mode === "dry-run" ? "receipt.json" : `${mode}-receipt.json`,
  );
  const planPath = path.join(outDir, "plan.json");
  const cursorPath = path.join(outDir, "cursor.json");
  const existingCursor = await readFile(cursorPath, "utf8").then(parseCursor, () => null);
  if (mode === "dry-run" && existingCursor && !existingCursor.complete) {
    usage(`${outDir} holds an unfinished apply (cursor.json); dry-run into a NEW --out folder`);
  }
  if (mode === "apply" && existingCursor && !existingCursor.complete) {
    usage(
      `${outDir} holds an unfinished apply; continue it with --resume, or dry-run into a NEW --out folder`,
    );
  }
  if (mode === "resume" && !existingCursor) usage(`--resume: no cursor.json in ${outDir}`);
  const reviewedPlan = writing ? parsePlan(await readFile(planPath, "utf8")) : null;
  if (reviewedPlan && reviewedPlan.analysisNowMs !== analysisClockMs(railsExport, null))
    usage(
      "reviewed analysis clock differs from the frozen export; --now plans are what-if only; create a new dry run without --now",
    );
  const analysisNowMs = reviewedPlan?.analysisNowMs ?? analysisClockMs(railsExport, nowOverride);
  const analyzeOptions = { pass, seatFlagRulings: rulings, legacyStaleDays, bareProActiveDays };
  const db = getEggheadDatabase();

  try {
    const analysis = await analyzeDatabase(
      db,
      railsExport,
      analysisNowMs,
      readOptions,
      analyzeOptions,
    );
    const selectedPlanOps = selectUserOps(analysis.plan.ops, analysis.snapshot, onlyUsers);
    const built = buildReceipt(
      railsExport,
      { ...analysis, plan: { ...analysis.plan, ops: selectedPlanOps } },
      {
        mode,
        generatedAt,
        target,
        gateInputs,
        previousBackingCounts: previousBacking?.counts ?? null,
      },
    );
    let finalGate = built.gate;
    let reportPrivacy = analysis.reportPrivacy;
    let erasureHolds = built.erasureOrgHolds;
    const receipt: Record<string, unknown> = {
      ...built,
      analysisClock: new Date(analysisNowMs).toISOString(),
      snapshotTransaction: readOptions.consistent,
    };

    const userQueries = values.user ?? [];
    if (userQueries.length > 0) {
      const extra = await findCbUsersByEmail(
        db,
        userQueries.filter((query) => query.includes("@")),
      );
      const context = lookupContext(railsExport, analysis, extra);
      for (const query of userQueries) {
        console.log(
          JSON.stringify(
            redactAccessReport(
              {
                query,
                before: describeUser(
                  "Rails vs CourseBuilder now",
                  analysis.before,
                  query,
                  context,
                  analysis,
                ),
                afterSimulatedApply: describeUser(
                  "Rails vs CourseBuilder after apply",
                  analysis.after,
                  query,
                  context,
                  analysis,
                ),
              },
              reportPrivacy,
            ),
          ),
        );
      }
    }

    let exitCode = 0;
    if (!writing) {
      await writePrivate(
        planPath,
        serializePlan({
          exportSha256: railsExport.sha256,
          database: safety.database,
          hostSha256: targetHost,
          databaseUserSha256: targetUser,
          pass,
          gateInputs,
          generatedAt,
          analysisNowMs,
          ops: selectUserOps(analysis.plan.ops, analysis.snapshot, onlyUsers),
          undoRows: await captureUndo(
            db,
            selectUserOps(analysis.plan.ops, analysis.snapshot, onlyUsers),
          ),
          ...(onlyUsers ? { onlyUsers } : {}),
          runtime: safety.runtime,
        }),
      );
      receipt["planFile"] = planPath;
    } else {
      const plan = reviewedPlan;
      if (!plan) throw new Error("Missing reviewed plan; refusing writes");
      if (JSON.stringify(plan.onlyUsers) !== JSON.stringify(onlyUsers))
        throw new Error("--only-users differs from reviewed plan");
      if (plan.runtime !== safety.runtime) throw new Error("plan runtime differs from target");
      if (!plan.undoRows) throw new Error("plan has no rollback images; create a new dry run");
      const selectedOps = selectUserOps(analysis.plan.ops, analysis.snapshot, onlyUsers);
      const pending =
        existingCursor && existingCursor.lastKey !== null
          ? plan.ops.filter((op) => op.key > (existingCursor.lastKey ?? ""))
          : plan.ops;
      const pendingJson = new Set(pending.map((op) => JSON.stringify(op)));
      const refusals = applyRefusals({
        expectPlan: values["expect-plan"],
        reviewedPlan: plan,
        exportSha256: railsExport.sha256,
        database: safety.database,
        hostSha256: targetHost,
        databaseUserSha256: targetUser,
        exportedAtMs: analysisClockMs(railsExport, null),
        nowMs: Date.now(),
        maxExportAgeMs,
        freshPlanSha256: planSha256(selectedOps),
        ...(mode === "resume"
          ? {
              resume: {
                freshOpsOutsidePlan: selectedOps.filter(
                  (op) => !pendingJson.has(JSON.stringify(op)),
                ).length,
              },
            }
          : {}),
        gate: built.gate,
      });
      if (plan.pass !== pass) {
        refusals.push(
          `the saved plan is a ${plan.pass} pass; ${plan.pass === "identity" ? "add" : "drop"} --identity-pass`,
        );
      }
      const changed = gateInputsDiff(plan.gateInputs, gateInputs);
      if (changed.length > 0) {
        refusals.push(
          `gate inputs differ from the reviewed dry run (${changed.join(", ")}); ` +
            "pass the same acceptances, alarms, rulings and --previous-receipt the dry run used",
        );
      }
      if (existingCursor && existingCursor.planSha256 !== plan.planSha256) {
        refusals.push("cursor.json belongs to a different plan; dry-run into a NEW --out folder");
      }
      if (refusals.length > 0) {
        throw new Error(`refusing --${mode}:\n  - ${refusals.join("\n  - ")}`);
      }
      let cursor: ApplyCursor;
      if (mode === "resume" && existingCursor) {
        cursor = existingCursor;
      } else {
        cursor = newCursor(plan, generatedAt);
        await writePrivate(cursorPath, `${JSON.stringify(cursor)}\n`);
      }
      const result = await applyAndVerify(db, railsExport, plan.ops, cursor, {
        batchSize,
        undoRows: plan.undoRows,
        ...(onlyUsers ? { onlyUsers } : {}),
        ...(maxBatches === undefined ? {} : { maxBatches }),
        now,
        analysisNowMs,
        readOptions,
        analyzeOptions,
        saveCursor: (next) => writePrivate(cursorPath, `${JSON.stringify(next)}\n`),
      });
      const { undoRows: privateUndoRows, ...publicCursor } = result.cursor;
      const verifiedReceipt = buildReceipt(railsExport, result.verifyAnalysis, {
        mode,
        generatedAt,
        target,
        gateInputs,
        previousBackingCounts: previousBacking?.counts ?? null,
      });
      erasureHolds = verifiedReceipt.erasureOrgHolds;
      const reference = reportPrivacy.reference ?? result.verifyAnalysis.reportPrivacy.reference;
      reportPrivacy = {
        railsUserIds: new Set([
          ...reportPrivacy.railsUserIds,
          ...result.verifyAnalysis.reportPrivacy.railsUserIds,
        ]),
        cbUserIds: new Set([
          ...reportPrivacy.cbUserIds,
          ...result.verifyAnalysis.reportPrivacy.cbUserIds,
        ]),
        ...(reference ? { reference } : {}),
      };
      finalGate = {
        ...verifiedReceipt.gate,
        complete:
          verifiedReceipt.gate.complete &&
          result.cursor.complete &&
          result.verify.remainingOps === 0,
        completionState:
          result.cursor.complete && result.verify.remainingOps === 0
            ? verifiedReceipt.gate.completionState
            : "blocked",
      };
      receipt["gate"] = finalGate;
      receipt["pendingIdentity"] = verifiedReceipt.pendingIdentity;
      receipt["erasureSourceRecordsExcluded"] = verifiedReceipt.erasureSourceRecordsExcluded;
      receipt["reviewedErasureHolds"] = built.erasureOrgHolds;
      receipt["erasureOrgHolds"] = erasureHolds;
      receipt["apply"] = {
        cursor: publicCursor,
        rollbackRows: privateUndoRows?.length ?? 0,
        cursorFile: cursorPath,
        planFile: planPath,
        batchSize,
        timing: result.timing,
        verify: result.verify,
        erasureExclusions: result.verifyAnalysis.liftedErasureExclusions,
        erasureOrgHolds: erasureHolds,
      };
      const freshHold = erasureHolds;
      const freshHoldsPresent = freshHold.count > 0 || freshHold.heldRevocations.count > 0;
      if (
        freshHoldsPresent ||
        built.erasureOrgHolds.count > 0 ||
        built.erasureOrgHolds.heldRevocations.count > 0
      ) {
        finalGate = {
          ...finalGate,
          erasure_held_revocations: {
            count: freshHold.heldRevocations.count,
            scopeSha256: freshHold.scopeSha256,
            accepted: !freshHoldsPresent || freshHold.accepted,
            reviewReference: freshHold.reviewReference,
          },
        };
        receipt["gate"] = finalGate;
      }
      if (freshHoldsPresent && !freshHold.accepted) {
        console.error(
          "access-delta: erasure_org_holds changed during apply; writes to that scope were held. Replan and review --accept-erasure-org-holds before continuing",
        );
        finalGate = {
          ...finalGate,
          pass: false,
          failures: [
            ...built.gate.failures,
            ...verifiedReceipt.gate.failures.filter((failure) => failure.startsWith("erasure_")),
            "erasure_org_holds / erasure_held_revocations changed during apply; a new reviewed acceptance is required",
          ],
        };
        receipt["gate"] = finalGate;
        exitCode = 2;
      }
      if (!result.cursor.complete) {
        console.error(
          `access-delta: stopped at ${result.cursor.appliedOps}/${result.cursor.totalOps}; ${finalGate.pass ? "continue with --resume" : "dry-run into a NEW --out folder and review the erasure organization holds"}`,
        );
        exitCode = finalGate.pass ? 3 : 2;
      } else if (result.verify.remainingOps > 0) {
        console.error(
          `access-delta: ${result.verify.remainingOps} ops remain after apply; dry-run into a NEW --out folder and review it`,
        );
        exitCode = 2;
      }
    }

    const heldReport = {
      format: "egghead-erasure-held-revocations/v1",
      generatedAt,
      analysisClock: new Date(analysisNowMs).toISOString(),
      scopeSha256: erasureHolds.scopeSha256,
      count: erasureHolds.heldRevocations.count,
      items: erasureHolds.heldRevocations.items,
      reviewReference: erasureHolds.reviewReference,
      decision: erasureHolds.decision,
      heldScopeWritesAuthorized: false,
    };
    await mkdir(path.dirname(heldReportPath), { recursive: true, mode: 0o700 });
    await writePrivate(heldReportPath, `${JSON.stringify(heldReport, null, 2)}\n`);
    receipt["heldRevocationsReport"] = heldReportPath;
    const publicReceipt = redactAccessReport(receipt, reportPrivacy);
    await writePrivate(receiptPath, `${JSON.stringify(publicReceipt, null, 2)}\n`);
    const gate = analysis.after.summary;
    if (values.json) console.log(JSON.stringify(publicReceipt, null, 2));
    console.error(
      `access-delta ${mode}${pass === "identity" ? " (identity pass)" : ""}: ${analysis.plan.ops.length} changes; ` +
        `before under=${analysis.before.summary.underGrantUsers} over=${analysis.before.summary.overGrantUsers}; ` +
        `after under=${gate.underGrantUsers} over=${gate.overGrantUsers}; gate ${finalGate.pass ? "pass" : "FAIL"}; completion=${finalGate.completionState}; pending_identity=${finalGate.pending_identity.count}; ` +
        `plan ${built.changes.planSha256}; receipt ${receiptPath}`,
    );
    process.exitCode = exitCode;
  } finally {
    await getEggheadMysqlPool().end();
  }
}

main().catch((error: unknown) => {
  console.error(`access-delta: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
