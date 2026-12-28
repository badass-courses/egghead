// Dry-run by default. Uses the same target/write guards as access:delta. The exit codes
// are in scripts/access-delta.md, "Undo an import".
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { blockListKeyMark } from "../apps/web/src/access/blocked-people";
import { parseOnlyUsers } from "../apps/web/src/access/rails-access-delta-canary";
import {
  databaseUserSha256,
  hostSha256,
  parseCursor,
  parsePlan,
  type ApplyCursor,
  type DeltaPlanFile,
} from "../apps/web/src/access/rails-access-delta-plan";
import { undoForOps, rowHash } from "../apps/web/src/access/rails-access-delta-rollback";
import { SUPPRESSION_KEY } from "../apps/web/src/access/rails-access-delta-store";
import {
  checkUndo,
  UNDO_BATCH_SIZE,
  UNDO_MAX_GROUP,
  undoExitCode,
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
import { undoFileOf, writePrivate } from "./access-delta-files";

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
    ...(kept.length === 0 ? {} : { kept: kept.length }),
  });
  return (
    `Left alone: ${count} of ${rows} rows (${percent(count, rows)}%), ` +
    `${people.leftAlone} of ${people.all} people (${percent(people.leftAlone, people.all)}%)` +
    (reasons.length === 0
      ? "."
      : `: ${reasons.map(([reason, rowCount]) => `${reason} ${rowCount}`).join(", ")}.`)
  );
}

/** What still lets people on the block list in once the undo is through. Empty: nothing. */
const stillLetsIn = ({ blockedSeats, blockedStillIn }: UndoCheck) =>
  blockedSeats.length + blockedStillIn.length === 0
    ? ""
    : `${blockedSeats.length + blockedStillIn.length} seats and grants of people on the block list ` +
      `(blockedSeats ${blockedSeats.length}, blockedStillIn ${blockedStillIn.length})`;

const toEndNow = (check: UndoCheck) =>
  stillLetsIn(check) === "" ? "" : `To be ended now, by the desk: ${stillLetsIn(check)}. `;

/** Which import this is comes first. Two imports in two folders look the same otherwise. */
const importIn = (plan: DeltaPlanFile, cursor: ApplyCursor) =>
  `Import planned ${plan.generatedAt}, ${cursor.appliedOps} of ${plan.ops.length} changes written. `;

/** Before the undo they have to stay: ended now, one counts as a row somebody changed. */
const firstLook = (which: string, check: UndoCheck) =>
  which +
  leftAlone(check) +
  (stillLetsIn(check) === ""
    ? ""
    : ` After the undo, the desk has to end ${stillLetsIn(check)}. Don't do it yet.`);

/** Counts only, each one named here: the ids are in the private file. */
function counts(check: UndoCheck) {
  const { left, blocked, stay } = check;
  return {
    blockedPeople: check.blockedPeople.length,
    blockedSeats: check.blockedSeats.length,
    blockedStillIn: check.blockedStillIn.length,
    left: byReason(left),
    leftThatGaveMore: left.filter((row) => row.gaveMore).length,
    leftOfBlocked: left.filter((row) => row.blocked).length,
    kept: check.kept.length,
    keptOfBlocked: check.kept.filter((row) => row.blocked).length,
    people: { all: check.people.all, leftAlone: check.people.leftAlone },
    rows: check.rows,
    done: check.done,
    open: {
      close: check.open.close,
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

/**
 * Another key than the list was written with finds nobody, and then people on it get
 * back what they had. The import's own key can be the wrong one, so a person decides.
 * Only an import that found somebody on the list shows that its key was the right one.
 * The yes names the key it is for: the next command can run in a shell with another one.
 */
async function assertKeyOfImport(
  { blockListKeyMark: reviewed, blockedRailsUserIds }: DeltaPlanFile,
  checked: string | undefined,
) {
  const key = process.env[SUPPRESSION_KEY];
  // Without a key the undo itself refuses.
  if (!key) return;
  const mark = await blockListKeyMark(key);
  if (checked === mark) return;
  if (checked === undefined && mark === reviewed && blockedRailsUserIds.length > 0) return;
  const why =
    checked !== undefined
      ? `--block-list-key-checked was given for another ${SUPPRESSION_KEY} than this run has`
      : mark === reviewed
        ? `${SUPPRESSION_KEY} is the import's key, but the import left nobody alone for the block list, so nothing shows that it is the right one`
        : reviewed === null
          ? "the plan doesn't say which key the import looked up the block list with"
          : `${SUPPRESSION_KEY} isn't the key the import looked up the block list with`;
  throw new Error(
    `${why}. First compare it with the live site's key (scripts/access-delta.md says how). ` +
      "If it is another one, set the live one and run the same command again. " +
      `Only if it is the same, pass --block-list-key-checked ${mark}`,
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
      "block-list-key-checked": { type: "string" },
    },
    strict: true,
  });
  if (!values.plan || !values.applied)
    throw new Error(
      "usage: access:delta:rollback --plan <plan.json> --applied <cursor.json> [--apply --expect-plan <sha> --confirm-database <db>] [--only-users <file>] [--batch-size 10] [--max-batches N] [--block-list-key-checked <key mark>]",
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
  // Which part differs, never its value.
  const user = databaseUserSha256(decodeURIComponent(safety.url.username));
  const differs = Object.entries({
    database: plan.database !== safety.database,
    runtime: plan.runtime !== safety.runtime,
    host: plan.hostSha256 !== hostSha256(safety.host),
    "database user": plan.databaseUserSha256 !== user,
  }).flatMap(([part, isOther]) => (isOther ? [part] : []));
  if (differs.length > 0)
    throw new Error(`the import went to another target than this one: ${differs.join(", ")}`);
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
  await assertKeyOfImport(plan, values["block-list-key-checked"]);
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
  // An import refuses to go on once the first of these is there. So a refused undo, which
  // wrote nothing, says why in the second.
  const undoFile = undoFileOf(applied);
  const checkFile = `${applied}.rollback-check.json`;
  const save = (file: string, result: object) =>
    writePrivate(
      file,
      `${JSON.stringify({ ...about, at: new Date().toISOString(), ...result }, null, 2)}\n`,
    );
  /** An import that still runs, or goes on, would write behind this undo's back. */
  const assertImportStopped = async () => {
    if ((await readFile(applied, "utf8")) !== cursorText)
      throw new UndoStoppedError(
        "the cursor changed, so the import is still writing. Stop that first",
      );
  };
  const importedAt = Date.parse(plan.generatedAt);
  const { ops } = plan;
  const which = importIn(plan, cursor);
  let start: UndoCheck | null = null;
  let progress: UndoProgress | null = null;
  try {
    if (!values.apply) {
      const check = await checkUndo(db, cursor.undoRows, { ops, batchSize, importedAt });
      await save(checkFile, { start: check });
      console.log(firstLook(which, check));
      report({ start: counts(check) });
      process.exitCode = undoExitCode(check, "check");
      if (process.exitCode === 1) sayRefused(check, checkFile);
      return;
    }
    const result = await undoImport(db, cursor.undoRows, {
      ops,
      batchSize,
      importedAt,
      ...(maxBatches === undefined ? {} : { maxBatches }),
      onStart: (check) => {
        start = check;
        console.log(firstLook(which, check));
      },
      onProgress: async (next) => {
        progress = next;
        await save(undoFile, { start, progress });
        await assertImportStopped();
      },
    });
    const isRefused = undoExitCode(result.start, result.end) === 1;
    await save(isRefused ? checkFile : undoFile, result);
    // Once more: it can have written after the last batch.
    if (!isRefused) await assertImportStopped();
    const { batches, written, left } = result.progress;
    report({
      start: counts(result.start),
      batches: batches.length,
      longestBatchMs: Math.max(0, ...batches.map((batch) => batch.ms)),
      written,
      left,
      ...(result.end === null ? {} : { end: counts(result.end) }),
    });
    process.exitCode = undoExitCode(result.start, result.end);
    if (process.exitCode === 1) {
      sayRefused(result.start, checkFile);
    } else if (result.end === null) {
      console.error(`access-delta-rollback: stopped by --max-batches with ${left} rows left`);
    } else if (process.exitCode === 2) {
      console.error(
        `access-delta-rollback: finished, but not everybody has their access of before the import. ` +
          `${leftAlone(result.end)} ${toEndNow(result.end)}Look at "end" in ${undoFile}`,
      );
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

function sayRefused(check: UndoCheck, file: string) {
  console.error(
    `access-delta-rollback: refused, nothing written by this run: ${check.refused.length} rows would have to change at once, more than fit in one transaction. They are in ${file}`,
  );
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
