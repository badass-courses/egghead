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
import { captureUndo } from "../apps/web/src/access/rails-access-delta-rollback";
import { parseOnlyUsers, selectUserOps } from "../apps/web/src/access/rails-access-delta-canary";
import { chmod, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  BACKING_SOURCE_TYPES,
  BARE_PRO_ACTIVE_SOURCE_TYPE,
  COVERED_BY_ACCOUNT_GRANT,
  MANAGED_TEAM_NOT_PAID,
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
  hostSha256,
  databaseUserSha256,
  newCursor,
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
import { exhaustedPlanIds, exhaustedSchema } from "../apps/web/src/access/access-bridge-model";
import { parseCarryBarePro } from "../apps/web/src/access/bare-pro-carry";
import type { PlanRuling } from "../apps/web/src/access/writer-plans";
import { getEggheadDatabase } from "../apps/web/src/db/adapter";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
  getEggheadMysqlPool,
} from "../apps/web/src/db/local-docker";
import {
  analysisClockMs,
  analyzeDatabase,
  ApplyBatchError,
  analysisForUsers,
  applyAndVerify,
  lockConflictReport,
  VerificationReadError,
  applyRefusals,
  assembleCliReceipt,
  buildReceipt,
  cliApplyRecord,
  DEFAULT_MAX_EXPORT_AGE_MS,
  DEFAULT_MAX_IDENTITY_OPS,
  defaultGateInputs,
  parseDurationMs,
  previousReceiptProblems,
  databaseUserProblem,
  type CliReceiptOutcome,
  type CliReceiptRun,
  type DeltaAnalysis,
  type DeltaPass,
  MANAGED_TEAM_DATED,
} from "./access-delta-run";
import {
  existingImport,
  saveImportCursor,
  undoFileOf,
  undoHasStarted,
  writePrivate,
} from "./access-delta-files";

function usage(message?: string): never {
  if (message) console.error(`access-delta: ${message}`);
  console.error(
    "usage: access-delta --export <file.jsonl> [--out <dir>] [--user <railsUserId|cbUserId|email>]... " +
      "[--identity-pass] [--apply|--resume] [--expect-plan <sha256>] [--confirm-database <db>] " +
      "[--batch-size 10] [--max-batches N] [--allow-large-revoke] [--accept-bare-pro <sha256>] " +
      "[--previous-receipt <receipt.json>] [--allow-backing-growth] [--held-seat-flag <membershipId>=clear|keep]... " +
      "[--accept-first-backing <sourceType>=<count>]... [--accept-stale-legacy <sha256>] [--accept-stale-managed <sha256>] [--only-users <file>] [--accept-orphan-grants <sha256>] [--accept-held-org-reach <sha256>] [--accept-covered-by-account-grant <sha256>] [--accept-managed-ends <sha256>] " +
      "[--accept-legacy-not-given <sha256>] [--give-legacy-grant <legacySubscriptionId>:<railsUserId>]... " +
      "[--exhausted <exhausted-retry.json>] [--mapped-plan <railsAccountSubscriptionId>=rails|writer]... " +
      "[--carry-bare-pro <file>] [--accept-carry-not-signed-in <sha256>] [--accept-active-without-access <sha256>] [--accept-blocked-people <sha256>] [--accept-changed-by-hand <sha256>] [--accept-no-block-list-match <key mark>] " +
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

/** `id=rails|writer` pairs from repeated `--mapped-plan`. */
function mappedPlanRulings(values: readonly string[]) {
  const rulings = new Map<string, PlanRuling>();
  for (const value of values) {
    const match = /^([1-9]\d*)=(rails|writer)$/.exec(value);
    if (!match?.[1] || (match[2] !== "rails" && match[2] !== "writer")) {
      usage(`--mapped-plan ${value}: expected <railsAccountSubscriptionId>=rails or =writer`);
    }
    const before = rulings.get(match[1]);
    if (before !== undefined && before !== match[2]) {
      usage(`--mapped-plan names plan ${match[1]} twice, with different answers`);
    }
    rulings.set(match[1], match[2]);
  }
  return rulings;
}

/** The exhausted-retry file the bridge also reads, and the sha256 of its bytes. */
async function readExhausted(file: string) {
  const text = await readFile(file, "utf8");
  return {
    list: exhaustedSchema.parse(JSON.parse(text)),
    sha256: createHash("sha256").update(text).digest("hex"),
  };
}

/** The people `--carry-bare-pro` names, and the sha256 of the file's bytes. */
async function readCarryBarePro(file: string) {
  const text = await readFile(file, "utf8");
  return {
    list: parseCarryBarePro(text),
    sha256: createHash("sha256").update(text).digest("hex"),
  };
}

/** `<legacySubscriptionId>:<railsUserId>` names from repeated `--give-legacy-grant`, sorted. */
function legacyGives(values: readonly string[]) {
  for (const value of values) {
    if (!/^[1-9]\d*:[1-9]\d*$/.test(value)) {
      usage(`--give-legacy-grant ${value}: expected <legacySubscriptionId>:<railsUserId>`);
    }
  }
  return [...new Set(values)].toSorted();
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
) {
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
      "previous-receipt": { type: "string" },
      "allow-backing-growth": { type: "boolean", default: false },
      "held-seat-flag": { type: "string", multiple: true },
      "accept-first-backing": { type: "string", multiple: true },
      "accept-stale-legacy": { type: "string" },
      "accept-stale-managed": { type: "string" },
      "only-users": { type: "string" },
      "accept-orphan-grants": { type: "string" },
      "accept-held-org-reach": { type: "string" },
      "accept-covered-by-account-grant": { type: "string" },
      "accept-managed-ends": { type: "string" },
      "accept-legacy-not-given": { type: "string" },
      "give-legacy-grant": { type: "string", multiple: true },
      exhausted: { type: "string" },
      "mapped-plan": { type: "string", multiple: true },
      "carry-bare-pro": { type: "string" },
      "accept-carry-not-signed-in": { type: "string" },
      "accept-active-without-access": { type: "string" },
      "accept-blocked-people": { type: "string" },
      "accept-changed-by-hand": { type: "string" },
      "accept-no-block-list-match": { type: "string" },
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
  const onlyUsers = values["only-users"]
    ? parseOnlyUsers(await readFile(values["only-users"], "utf8"))
    : undefined;
  const pass: DeltaPass = values["identity-pass"] ? "identity" : "full";
  // PlanetScale ends a transaction after 20 seconds, and 100 ops ran past that.
  const batchSize = positiveInt(values["batch-size"], "--batch-size", 10);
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
  const giveLegacyGrants = legacyGives(values["give-legacy-grant"] ?? []);
  if (pass === "full" && values.exhausted === undefined) {
    usage(
      "a full import needs --exhausted <exhausted-retry.json>, captured from Stripe just before the Rails export; " +
        "without it, it could give access back after Stripe gave up on a renewal",
    );
  }
  if (pass === "identity" && (values.exhausted !== undefined || values["mapped-plan"])) {
    usage("--identity-pass writes no grants; drop --exhausted and --mapped-plan");
  }
  if (pass === "identity" && values["carry-bare-pro"] !== undefined) {
    usage("--identity-pass writes no grants; drop --carry-bare-pro");
  }
  const acceptCarryNotSignedIn = values["accept-carry-not-signed-in"] ?? null;
  if (acceptCarryNotSignedIn !== null && values["carry-bare-pro"] === undefined) {
    usage("--accept-carry-not-signed-in is about people on --carry-bare-pro; pass that file too");
  }
  const carry =
    values["carry-bare-pro"] === undefined
      ? null
      : await readCarryBarePro(values["carry-bare-pro"]);
  const exhausted = values.exhausted === undefined ? null : await readExhausted(values.exhausted);
  const planRulings = mappedPlanRulings(values["mapped-plan"] ?? []);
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
    acceptStaleLegacy: values["accept-stale-legacy"] ?? null,
    acceptStaleManaged: values["accept-stale-managed"] ?? null,
    acceptOrphanGrants: values["accept-orphan-grants"] ?? null,
    acceptHeldOrgReach: values["accept-held-org-reach"] ?? null,
    acceptCoveredByAccountGrant: values["accept-covered-by-account-grant"] ?? null,
    acceptManagedEnds: values["accept-managed-ends"] ?? null,
    acceptLegacyNotGiven: values["accept-legacy-not-given"] ?? null,
    giveLegacyGrants,
    exhaustedSha256: exhausted?.sha256 ?? null,
    mappedPlanRulings: Object.fromEntries(planRulings),
    carryBareProSha256: carry?.sha256 ?? null,
    carryBareProCount: carry?.list.size ?? 0,
    acceptCarryNotSignedIn,
    acceptActiveWithoutAccess: values["accept-active-without-access"] ?? null,
    acceptBlockedPeople: values["accept-blocked-people"] ?? null,
    acceptChangedByHand: values["accept-changed-by-hand"] ?? null,
    acceptNoBlockListMatch: values["accept-no-block-list-match"] ?? null,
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
  // By the export's clock here; an apply checks the list's age against the wall clock too.
  const exhaustedPlans =
    exhausted === null
      ? new Set<string>()
      : exhaustedPlanIds(
          exhausted.list,
          railsExport.manifest.exportedAt,
          Date.parse(railsExport.manifest.exportedAt),
          maxExportAgeMs,
        );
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
  const receiptPath = path.join(
    outDir,
    mode === "dry-run" ? "receipt.json" : `${mode}-receipt.json`,
  );
  const planPath = path.join(outDir, "plan.json");
  const cursorPath = path.join(outDir, "cursor.json");
  const existingCursor = await existingImport(cursorPath);
  if (existingCursor === "unreadable") {
    usage(
      `${cursorPath} is there but can't be read, and an undo needs what is in it. Nothing was written. Keep the folder as it is; dry-run into a NEW --out folder`,
    );
  }
  // Its plan would be written over, and only with that one can the import be resumed or undone.
  if (mode === "dry-run" && existingCursor) {
    usage(
      `${outDir} holds ${existingCursor.complete ? "a finished" : "an unfinished"} apply (cursor.json); dry-run into a NEW --out folder`,
    );
  }
  if (mode === "apply" && existingCursor && !existingCursor.complete) {
    usage(
      `${outDir} holds an unfinished apply; continue it with --resume, or dry-run into a NEW --out folder`,
    );
  }
  if (mode === "resume" && !existingCursor) usage(`--resume: no cursor.json in ${outDir}`);
  if (mode !== "dry-run" && (await undoHasStarted(cursorPath))) {
    usage(
      `--${mode}: an undo of this import was started (${undoFileOf(cursorPath)}); dry-run into a NEW --out folder`,
    );
  }
  const analysisNowMs = analysisClockMs(railsExport, nowOverride);
  const analyzeOptions = {
    pass,
    seatFlagRulings: rulings,
    legacyStaleDays,
    bareProActiveDays,
    giveLegacyGrants: new Set(giveLegacyGrants),
    writerPlans: { exhausted: exhaustedPlans, rulings: planRulings },
    ...(carry === null ? {} : { carryBarePro: carry.list, acceptCarryNotSignedIn }),
    maxExportAgeMs,
  };
  const db = getEggheadDatabase();

  try {
    const analysis = await analyzeDatabase(
      db,
      railsExport,
      analysisNowMs,
      readOptions,
      analyzeOptions,
    );
    const resumedAfter = existingCursor?.lastKey ?? null;
    const resumed = mode === "resume" ? parsePlan(await readFile(planPath, "utf8")) : null;
    const appliedOps =
      resumed !== null && resumedAfter !== null
        ? resumed.ops.filter((op) => op.key <= resumedAfter)
        : [];
    const built = buildReceipt(railsExport, analysisForUsers(analysis, onlyUsers), {
      mode,
      generatedAt,
      target,
      gateInputs,
      previousBackingCounts: previousBacking?.counts ?? null,
      appliedOps,
      reviewedOtherRemovals: resumed?.managedOtherRemovals ?? [],
      reviewedBlockedLosses: resumed?.blockedLosses ?? [],
    });
    const run: CliReceiptRun = {
      analysisClock: new Date(analysisNowMs).toISOString(),
      snapshotTransaction: readOptions.consistent,
    };
    let outcome: CliReceiptOutcome;

    const userQueries = values.user ?? [];
    if (userQueries.length > 0) {
      const extra = await findCbUsersByEmail(
        db,
        userQueries.filter((query) => query.includes("@")),
      );
      const context = lookupContext(railsExport, analysis, extra);
      for (const query of userQueries) {
        console.log(
          JSON.stringify({
            query,
            before: describeUser("Rails vs CourseBuilder now", analysis.before, query, context),
            afterSimulatedApply: describeUser(
              "Rails vs CourseBuilder after apply",
              analysis.after,
              query,
              context,
            ),
          }),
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
          ops: selectUserOps(analysis.plan.ops, analysis.snapshot, onlyUsers),
          undoRows: await captureUndo(
            db,
            selectUserOps(analysis.plan.ops, analysis.snapshot, onlyUsers),
          ),
          ...(onlyUsers ? { onlyUsers } : {}),
          runtime: safety.runtime,
          managedOtherRemovals: built.backingGrants.managedEnds.otherRemovals.ops,
          keptForWriterSha256: built.writerPlans.kept.sha256,
          blockedRailsUserIds: analysis.snapshot.blocked.railsUserIds,
          blockListKeyMark: analysis.snapshot.blocked.keyMark,
          blockedLosses: built.proCrossCheck.blocked.access.losses,
        }),
      );
      outcome = { planFile: planPath };
    } else {
      const plan = parsePlan(await readFile(planPath, "utf8"));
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
        exhaustedCapturedAtMs: exhausted === null ? null : Date.parse(exhausted.list.capturedAt),
        freshPlanSha256: planSha256(selectedOps),
        keptForWriter: {
          reviewed: plan.keptForWriterSha256,
          now: built.writerPlans.kept.sha256,
        },
        keyMark: {
          reviewed: plan.blockListKeyMark,
          now: analysis.snapshot.blocked.keyMark,
        },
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
        await saveImportCursor(cursorPath, cursor);
      }
      const result = await applyAndVerify(db, railsExport, plan.ops, cursor, {
        batchSize,
        undoRows: plan.undoRows,
        blockedRailsUserIds: plan.blockedRailsUserIds,
        ...(onlyUsers ? { onlyUsers } : {}),
        ...(maxBatches === undefined ? {} : { maxBatches }),
        now,
        analysisNowMs,
        readOptions,
        analyzeOptions,
        saveCursor: (next) => saveImportCursor(cursorPath, next),
      }).catch((error: unknown) => {
        // R5 r3 B2: tag the phase so a lock conflict reports the right rerun.
        throw error instanceof VerificationReadError ? error : new ApplyBatchError(error);
      });
      const { undoRows: privateUndoRows, ...publicCursor } = result.cursor;
      outcome = {
        apply: cliApplyRecord({
          cursor: publicCursor,
          rollbackRows: privateUndoRows?.length ?? 0,
          cursorFile: cursorPath,
          planFile: planPath,
          batchSize,
          timing: result.timing,
          verify: result.verify,
        }),
      };
      if (!result.cursor.complete) {
        console.error(
          `access-delta: stopped at ${result.cursor.appliedOps}/${result.cursor.totalOps}; continue with --resume`,
        );
        exitCode = 3;
      } else if (result.verify.remainingOps > 0) {
        console.error(
          `access-delta: ${result.verify.remainingOps} ops remain after apply; dry-run into a NEW --out folder and review it`,
        );
        exitCode = 2;
      }
      const uncovered = result.verify.coveredWithoutAccountGrant.length;
      if (uncovered > 0) {
        console.error(
          `access-delta: ${uncovered} old grants are closed or left out, but the account grant in their place is not there ` +
            "(apply.verify.coveredWithoutAccountGrant); roll this plan back or fix those people now",
        );
        exitCode = 2;
      }
      const missing = result.verify.carriedWithoutGrant.length;
      if (result.cursor.complete && missing > 0) {
        console.error(
          `access-delta: ${missing} people on --carry-bare-pro don't have their grant ` +
            "(apply.verify.carriedWithoutGrant); dry-run into a NEW --out folder and fix those people now",
        );
        exitCode = 2;
      }
      const refused = result.verify.carryProblems;
      if (refused.length > 0) {
        console.error(
          `access-delta: ${refused.length} problems with people on --carry-bare-pro as the database is now ` +
            "(apply.verify.carryProblems); dry-run into a NEW --out folder, look at proCrossCheck.carried.problems there and settle each one",
        );
        exitCode = 2;
      }
      const lockedOut = result.verify.activeWithoutAccess;
      if (
        pass === "full" &&
        result.cursor.complete &&
        lockedOut.count > 0 &&
        lockedOut.sha256 !== gateInputs.acceptActiveWithoutAccess
      ) {
        console.error(
          `access-delta: ${lockedOut.count} active Pro holders have no access now, and that is not the accepted list ` +
            "(apply.verify.activeWithoutAccess); dry-run into a NEW --out folder, look at proCrossCheck.activeWithoutAccess there and fix those people now",
        );
        exitCode = 2;
      }
    }

    // One serialized shape, shared with the handover runner's check (PR 189 M2).
    const receipt = assembleCliReceipt(built, run, outcome);
    await writePrivate(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    const gate = analysis.after.summary;
    if (values.json) console.log(JSON.stringify(receipt, null, 2));
    console.error(
      `access-delta ${mode}${pass === "identity" ? " (identity pass)" : ""}: ${analysis.plan.ops.length} changes; ` +
        `before under=${analysis.before.summary.underGrantUsers} over=${analysis.before.summary.overGrantUsers}; ` +
        `after under=${gate.underGrantUsers} over=${gate.overGrantUsers}; gate ${built.gate.pass ? "pass" : "FAIL"}; ` +
        `plan ${built.changes.planSha256}; receipt ${receiptPath}`,
    );
    const {
      coveredByAccountGrant: covered,
      managedEnds: ends,
      openManagedRows: openRows,
      endlessManagedGrants: endless,
      legacyAccountReview: review,
      legacyNotGiven: withheld,
    } = built.backingGrants;
    const onPaidTeams = ends.grants.filter(
      (grant) => grant.reason === "paid" || grant.reason === "in_grace",
    ).length;
    console.error(
      `access-delta: ${COVERED_BY_ACCOUNT_GRANT} ${covered.count} (these people keep Pro; sha256 ${covered.sha256}), ${covered.noLiveGrant.count} covered without a live old grant, ${covered.withoutUser.count} covered without a CourseBuilder user; ` +
        `other access removals ${analysis.largeRevoke.revokes}, ${analysis.largeRevoke.datesMovedEarlier} of them earlier end dates; ${review.count} legacy subscriptions beside an account plan to look at, ` +
        `${withheld.count} of them not given until somebody checks Stripe (sha256 ${withheld.sha256})`,
    );
    console.error(
      `access-delta: ${MANAGED_TEAM_NOT_PAID} ${ends.count - onPaidTeams} (first or earlier ends because the team cancelled or stopped paying), ` +
        `${MANAGED_TEAM_DATED} ${onPaidTeams} (the same on teams that pay or are in the grace), sha256 ${ends.sha256}; ` +
        `${ends.otherRemovals.count} other removals for people on ended teams; ${ends.alreadyEnded.count} have their end already; ` +
        `${built.heldManagedSubscriptions.count} are kept as they are, without a date or without a row`,
    );
    console.error(
      `access-delta: managed_open_rows ${openRows.count} without an end before this plan, ${openRows.byOutcome["unexplained"] ?? 0} of them unexplained; ${endless.count} managed grants would never end`,
    );
    const { blocked, carried, activeWithoutAccess: withoutAccess } = built.proCrossCheck;
    console.error(
      blocked.checked
        ? `access-delta: blocked_people ${blocked.count} left alone (sha256 ${blocked.sha256}), ${blocked.withRunningPlan} with a running plan, ${blocked.onPaidManagedTeams.count} on paid managed teams, ${blocked.activePro} active pro; ${blocked.lifted.count} more are lifted for their account`
        : "access-delta: blocked_people not checked, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY isn't set",
    );
    if (blocked.noneMatches)
      console.error(
        `access-delta: block_list_no_match 0 people of the export are on the block list, which has ${blocked.entries} entries; ` +
          (blocked.acceptedNoneMatches ? "accepted, the key was checked" : "check the key"),
      );
    const { changedByHand } = built.proCrossCheck;
    if (changedByHand.count > 0)
      console.error(
        `access-delta: changed_by_hand ${changedByHand.count} left alone (pnpm old-team:member), ` +
          `${changedByHand.missed.length} other changes in Rails don't reach them (sha256 ${changedByHand.sha256})`,
      );
    if (pass === "full") {
      console.error(
        `access-delta: carry_bare_pro ${carried.count} on the list${carried.sha256 === null ? "" : ` (sha256 ${carried.sha256})`}, ${carried.problems.count} problems, ${carried.given} given, ${carried.unknownPlans.count} named plans the import doesn't know; ` +
          `carry_not_signed_in ${carried.notSignedIn.count} (sha256 ${carried.notSignedIn.sha256}); ` +
          `active_without_access ${withoutAccess.count} (sha256 ${withoutAccess.sha256}); ` +
          `partly_served ${built.proCrossCheck.partlyServed.count} with access on one account of theirs and none on another`,
      );
      const { differences, exhausted: gaveUp, closed, paidWithoutAccess } = built.writerPlans;
      console.error(
        `access-delta: writer_wins ${differences.count} grants on ${differences.plans} plans left as they are although Rails says something else; ` +
          `${closed.count} grants of mapped plans closed; ${paidWithoutAccess.count} people Rails calls paid would have no access`,
      );
      console.error(
        `access-delta: renewal_exhausted ${gaveUp.grants} grants on ${gaveUp.plans} plans Stripe gave up on (${exhaustedPlans.size} on the list): not given and not extended`,
      );
    }
    process.exitCode = exitCode;
  } finally {
    await getEggheadMysqlPool().end();
  }
}

main().catch((error: unknown) => {
  // R5 r2 B3, r3 B2: a lock conflict with a concurrent writer (for example a
  // team adoption) is retryable; the report says what was written and what to rerun.
  const conflict = lockConflictReport(error);
  if (conflict) {
    console.error(conflict.message);
    process.exitCode = conflict.exitCode;
    return;
  }
  console.error(`access-delta: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
