// Dry-run by default. Uses the same target/write guards as access:delta. The exit codes
// are in scripts/access-delta.md, "Undo an import".
import { readFile, writeFile, rename, chmod } from "node:fs/promises";
import { parseArgs } from "node:util";
import { parseOnlyUsers } from "../apps/web/src/access/rails-access-delta-canary";
import {
  databaseUserSha256,
  hostSha256,
  parseCursor,
  parsePlan,
} from "../apps/web/src/access/rails-access-delta-plan";
import { undoForOps, rowHash } from "../apps/web/src/access/rails-access-delta-rollback";
import { HandedOverConflictError } from "../apps/web/src/access/rails-access-delta-store";
import {
  checkUndo,
  UNDO_BATCH_SIZE,
  undoImport,
  type UndoCheck,
  type UndoProgress,
} from "../apps/web/src/access/rails-access-delta-undo";
import { getEggheadDatabase } from "../apps/web/src/db/adapter";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
  getEggheadMysqlPool,
} from "../apps/web/src/db/local-docker";
import { errorChain } from "./access-delta-run";

/** Lock wait, deadlock, and a statement or transaction that ran out of time. */
const RETRY_ERRNOS = new Set<unknown>([1205, 1213, 1317, 3024]);
const RETRY_CODES = new Set<unknown>(["PROTOCOL_CONNECTION_LOST", "ECONNRESET", "ETIMEDOUT"]);

/** The database ended it. What is left is read again on the next run, so that is safe. */
function isRetryable(error: unknown) {
  return errorChain(error).some(
    (link) =>
      RETRY_ERRNOS.has(Reflect.get(link, "errno")) ||
      RETRY_CODES.has(Reflect.get(link, "code")) ||
      /exceeded timeout/.test(String(Reflect.get(link, "sqlMessage"))),
  );
}

/** A database error's own text holds the statement with its values, so only its number. */
function describeError(error: unknown) {
  const errno = errorChain(error)
    .map((link) => Reflect.get(link, "errno"))
    .find((value) => value !== undefined);
  if (errno !== undefined) return `database error ${String(errno)}`;
  return error instanceof Error ? error.message : String(error);
}

async function writePrivate(file: string, value: unknown) {
  await writeFile(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(`${file}.tmp`, 0o600);
  await rename(`${file}.tmp`, file);
}

/** Counts only: the ids are in the private file. */
function counts(check: UndoCheck) {
  const { blocked, stay, refused, ...rest } = check;
  const reasons: Record<string, number> = {};
  for (const { reason } of refused) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return {
    ...rest,
    blocked: blocked.length,
    blockedNotRestored: blocked.filter((row) => row.restored === "nothing").length,
    stay: {
      people: stay.filter((row) => row.table === "egghead_User").length,
      teams: stay.filter((row) => row.table === "egghead_Organization").length,
    },
    refused: reasons,
  };
}

/** Everything is as before the import, apart from the people and teams that stay. */
function isAsBefore(check: UndoCheck) {
  return (
    check.refused.length === 0 &&
    Object.values(check.open).every((count) => count === 0) &&
    check.blocked.every((row) => row.restored === "less")
  );
}

async function main() {
  if (new Date().getTimezoneOffset() !== 0) throw new Error("set TZ=UTC");
  const { values } = parseArgs({
    options: {
      plan: { type: "string" },
      applied: { type: "string" },
      apply: { type: "boolean", default: false },
      "only-users": { type: "string" },
      "expect-plan": { type: "string" },
      "confirm-database": { type: "string" },
      "batch-size": { type: "string" },
      "max-batches": { type: "string" },
    },
    strict: true,
  });
  if (!values.plan || !values.applied)
    throw new Error(
      "usage: access:delta:rollback --plan <plan.json> --applied <cursor.json> [--apply --expect-plan <sha> --confirm-database <db>] [--only-users <file>] [--batch-size 10] [--max-batches N]",
    );
  const batchSize = positiveInt(values["batch-size"], "--batch-size") ?? UNDO_BATCH_SIZE;
  const maxBatches = positiveInt(values["max-batches"], "--max-batches");
  const plan = parsePlan(await readFile(values.plan, "utf8"));
  const cursor = parseCursor(await readFile(values.applied, "utf8"));
  const safety = values.apply ? assertCommerceWritesAllowed() : assertDatabaseUrlForRuntime();
  if (
    plan.database !== safety.database ||
    plan.runtime !== safety.runtime ||
    plan.hostSha256 !== hostSha256(safety.host) ||
    plan.databaseUserSha256 !== databaseUserSha256(decodeURIComponent(safety.url.username))
  )
    throw new Error("rollback target identity differs from reviewed plan");
  if (
    values.apply &&
    (values["expect-plan"] !== plan.planSha256 || values["confirm-database"] !== safety.database)
  )
    throw new Error("rollback writes need --expect-plan and --confirm-database matching the plan");
  if (
    cursor.planSha256 !== plan.planSha256 ||
    cursor.exportSha256 !== plan.exportSha256 ||
    cursor.database !== plan.database ||
    cursor.totalOps !== plan.ops.length
  )
    throw new Error("applied cursor belongs to another plan");
  const onlyUsers = values["only-users"]
    ? parseOnlyUsers(await readFile(values["only-users"], "utf8"))
    : undefined;
  if (JSON.stringify(onlyUsers) !== JSON.stringify(plan.onlyUsers))
    throw new Error("--only-users must match the reviewed canary plan");
  if (!plan.undoRows || !cursor.undoRows)
    throw new Error("no rollback images/proof; refusing to guess");
  const allowed = undoForOps(plan.undoRows, plan.ops);
  for (const row of cursor.undoRows) {
    const baseline = allowed.find((entry) => entry.table === row.table && entry.id === row.id);
    if (!baseline || rowHash(baseline.before) !== rowHash(row.before))
      throw new Error("cursor undo image differs from reviewed plan");
  }
  const db = getEggheadDatabase();
  const about = { mode: values.apply ? "rollback" : "dry-run", planSha256: plan.planSha256 };
  const report = (result: object) => {
    console.log(JSON.stringify({ ...about, ...result }));
  };
  const file = `${values.applied}.${values.apply ? "rollback" : "rollback-check"}.json`;
  const save = (result: object) =>
    writePrivate(file, { ...about, at: new Date().toISOString(), ...result });
  let progress: UndoProgress | null = null;
  try {
    if (!values.apply) {
      const check = await checkUndo(db, cursor.undoRows, { batchSize });
      await save({ start: check });
      report({ start: counts(check) });
      if (check.refused.length > 0) refuse(check, file);
      return;
    }
    const result = await undoImport(db, cursor.undoRows, {
      batchSize,
      ...(maxBatches === undefined ? {} : { maxBatches }),
      onProgress: async (next) => {
        progress = next;
        await save({ progress });
      },
    });
    await save(result);
    const { batches, written, left } = result.progress;
    report({
      start: counts(result.start),
      batches: batches.length,
      longestBatchMs: Math.max(0, ...batches.map((batch) => batch.ms)),
      written,
      left,
      ...(result.end === null ? {} : { end: counts(result.end) }),
    });
    if (result.start.refused.length > 0) {
      refuse(result.start, file);
    } else if (result.end === null) {
      console.error(`access-delta-rollback: stopped by --max-batches with ${left} rows left`);
      process.exitCode = 3;
    } else if (!isAsBefore(result.end)) {
      console.error(
        `access-delta-rollback: finished, but not every row is as before the import; see ${file}`,
      );
      process.exitCode = 2;
    }
  } catch (error) {
    const batches = progress === null ? 0 : committed(progress);
    if (isRetryable(error)) {
      console.error(
        `access-delta-rollback: ${describeError(error)}; retryable. ${batches} batches of this run are written. Run the same command again`,
      );
      process.exitCode = 75;
      return;
    }
    // Before the first batch: the start check itself failed.
    if (progress === null) throw error;
    const why =
      error instanceof HandedOverConflictError
        ? "CourseBuilder took over a team while the undo ran"
        : describeError(error);
    console.error(
      `access-delta-rollback: stopped after ${batches} batches of this run: ${why}. ` +
        "Dry-run to see what is left and what stands in the way",
    );
    process.exitCode = 3;
  } finally {
    await getEggheadMysqlPool().end();
  }
}

const committed = (progress: UndoProgress) => progress.batches.length;

function refuse(check: UndoCheck, file: string) {
  console.error(
    `access-delta-rollback: refused, nothing written: ${check.refused.length} problems, every one of them in ${file}`,
  );
  process.exitCode = 1;
}

function positiveInt(value: string | undefined, flag: string) {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,5}$/.test(value)) throw new Error(`${flag} must be a positive integer`);
  return Number(value);
}

main().catch((error: unknown) => {
  console.error(`access-delta-rollback: ${describeError(error)}`);
  process.exitCode = 1;
});
