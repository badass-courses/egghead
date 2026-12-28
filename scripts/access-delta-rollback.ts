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
import {
  checkUndo,
  UNDO_BATCH_SIZE,
  UNDO_MAX_GROUP,
  undoImport,
  UndoStoppedError,
  type UndoCheck,
  type UndoProgress,
} from "../apps/web/src/access/rails-access-delta-undo";
import { getEggheadDatabase } from "../apps/web/src/db/adapter";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
  getEggheadMysqlPool,
} from "../apps/web/src/db/local-docker";
import { describeError, isRetryable } from "./access-delta-errors";

async function writePrivate(file: string, value: unknown) {
  await writeFile(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await chmod(`${file}.tmp`, 0o600);
  await rename(`${file}.tmp`, file);
}

function byReason(rows: readonly { readonly reason: string }[]) {
  const reasons: Record<string, number> = {};
  for (const { reason } of rows) reasons[reason] = (reasons[reason] ?? 0) + 1;
  return reasons;
}

const percent = (part: number, all: number) =>
  all === 0 ? "0" : ((part / all) * 100).toFixed(1).replace(/\.0$/, "");

/** The first thing to look at: a large share means the wrong cursor, plan or database. */
function leftAlone({ left, kept, people, rows }: UndoCheck) {
  const count = left.length + kept.length;
  const reasons = Object.entries({
    ...byReason(left),
    ...(kept.length === 0 ? {} : { connected: kept.length }),
  });
  return (
    `Left alone: ${count} of ${rows} rows (${percent(count, rows)}%), ` +
    `${people.leftAlone} of ${people.all} people (${percent(people.leftAlone, people.all)}%)` +
    (reasons.length === 0
      ? "."
      : `: ${reasons.map(([reason, rowCount]) => `${reason} ${rowCount}`).join(", ")}.`)
  );
}

const seatsToEnd = ({ blockedSeats }: UndoCheck) =>
  blockedSeats.length === 0
    ? ""
    : `End by hand: ${blockedSeats.length} seats of people on the block list, in teams whose grant comes back for the others (blockedSeats). `;

/** Counts only, each one named here: the ids are in the private file. */
function counts(check: UndoCheck) {
  const { left, blocked, stay } = check;
  return {
    blockedSeats: check.blockedSeats.length,
    left: byReason(left),
    leftThatGaveMore: left.filter((row) => row.gaveMore).length,
    leftOfBlocked: left.filter((row) => row.blocked).length,
    kept: check.kept.length,
    people: { all: check.people.all, leftAlone: check.people.leftAlone },
    rows: check.rows,
    done: check.done,
    open: {
      give: check.open.give,
      swap: check.open.swap,
      rest: check.open.rest,
      remove: check.open.remove,
    },
    endedSince: check.endedSince.length,
    blocked: blocked.length,
    blockedNotRestored: blocked.filter((row) => row.restored === "nothing").length,
    stay: {
      people: stay.filter((row) => row.table === "egghead_User").length,
      teams: stay.filter((row) => row.table === "egghead_Organization").length,
    },
    refused: byReason(check.refused),
    largestGroup: check.largestGroup,
  };
}

/** Everything is as before the import, apart from the people and teams that stay. */
function isAsBefore(check: UndoCheck) {
  return (
    check.refused.length + check.left.length + check.kept.length + check.blockedSeats.length ===
      0 &&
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
  if (batchSize > UNDO_MAX_GROUP)
    throw new Error(
      `--batch-size can be ${UNDO_MAX_GROUP} at most: a larger batch can run into the 20-second limit every time`,
    );
  const maxBatches = positiveInt(values["max-batches"], "--max-batches");
  const plan = parsePlan(await readFile(values.plan, "utf8"));
  const applied = values.applied;
  const cursorText = await readFile(applied, "utf8");
  const cursor = parseCursor(cursorText);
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
  const file = `${applied}.${values.apply ? "rollback" : "rollback-check"}.json`;
  const save = (result: object) =>
    writePrivate(file, { ...about, at: new Date().toISOString(), ...result });
  const importedAt = Date.parse(plan.generatedAt);
  let start: UndoCheck | null = null;
  let progress: UndoProgress | null = null;
  try {
    if (!values.apply) {
      const check = await checkUndo(db, cursor.undoRows, { batchSize, importedAt });
      await save({ start: check });
      console.log(seatsToEnd(check) + leftAlone(check));
      report({ start: counts(check) });
      if (check.refused.length > 0) refuse(check, file);
      return;
    }
    const result = await undoImport(db, cursor.undoRows, {
      batchSize,
      importedAt,
      ...(maxBatches === undefined ? {} : { maxBatches }),
      onStart: (check) => {
        start = check;
        console.log(seatsToEnd(check) + leftAlone(check));
      },
      onProgress: async (next) => {
        progress = next;
        await save({ start, progress });
        // An import that still runs, or goes on, would write behind this undo's back.
        if ((await readFile(applied, "utf8")) !== cursorText)
          throw new UndoStoppedError(
            "the cursor changed, so the import is still writing. Stop that first",
          );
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
        `access-delta-rollback: finished, but not everybody has their access of before the import. ` +
          `${seatsToEnd(result.end)}${leftAlone(result.end)} Look at "end" in ${file}`,
      );
      process.exitCode = 2;
    }
  } catch (error) {
    const batches = progress === null ? 0 : committed(progress);
    if (isRetryable(error)) {
      console.error(
        `access-delta-rollback: ${describeError(error)}; retryable. At least ${batches} batches of this run are written. Run the same command again`,
      );
      process.exitCode = 75;
      return;
    }
    // Before the first batch: the start check itself failed.
    if (progress === null) throw error;
    const why = error instanceof UndoStoppedError ? error.message : describeError(error);
    console.error(
      `access-delta-rollback: failed after ${batches} batches of this run: ${why}. ` +
        "The undo can be complete all the same: dry-run to see what is left",
    );
    process.exitCode = 3;
  } finally {
    // Closing a broken connection can fail, and that says nothing about the undo.
    await getEggheadMysqlPool()
      .end()
      .catch(() => undefined);
  }
}

const committed = (progress: UndoProgress) => progress.batches.length;

function refuse(check: UndoCheck, file: string) {
  console.error(
    `access-delta-rollback: refused, nothing written by this run: ${check.refused.length} rows would have to change at once, more than fit in one transaction. They are in ${file}`,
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
