// pnpm old-addresses FILE [FILE...]
//   Compares the files with egghead_OldAddress. Changes nothing. Prints the plan's hash.
// pnpm old-addresses FILE [FILE...] --apply --expect-plan <sha256> --confirm-database <db>
//   First writes what the table holds to a new file next to the first FILE, then makes
//   the table hold exactly what the files say. To undo, load that new file the same way.
//   When rows go away, it also wants their number: --expect-remove <n>
//   One person at a time: nothing locks the table, and two loads at once would mix.
//
// One row per line, no header: old address, tab, path on this site.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { RowDataPacket } from "mysql2";
import type { Connection } from "mysql2/promise";

import {
  assertDatabaseUrlForRuntime,
  getDatabaseReadOnlyMode,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { openUtcConnection } from "../apps/web/src/progress/import-db";
import { isOldAddress, isOldAddressTarget, isStandIn } from "../apps/web/src/routing/old-address";
import { sequence } from "./erasure-cb-sequence";

export class OldAddressError extends Error {}
type Rows = Map<string, string>;

const AT_ONCE = 500;
const inParts = <T>(all: T[]) =>
  Array.from({ length: Math.ceil(all.length / AT_ONCE) }, (_, part) =>
    all.slice(part * AT_ONCE, (part + 1) * AT_ONCE),
  );
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const toText = (rows: Rows) =>
  [...rows]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([source, target]) => `${source}\t${target}\n`)
    .join("");

/** Refuses all files when one line is wrong, and names the line, never what it says. */
export function readRows(files: readonly string[]): Rows {
  const rows: Rows = new Map();
  const place = new Map<string, string>();
  for (const [fileIndex, text] of files.entries()) {
    if (text !== "" && !text.endsWith("\n"))
      throw new OldAddressError(`File ${fileIndex + 1} ends in the middle of a line`);
    for (const [index, line] of text.split("\n").slice(0, -1).entries()) {
      const at = `file ${fileIndex + 1}, line ${index + 1}`;
      const [source, target, ...rest] = line.split("\t");
      if (rest.length > 0 || target === undefined)
        throw new OldAddressError(`Not two columns: ${at}`);
      if (!isOldAddress(source)) throw new OldAddressError(`Not an old address: ${at}`);
      if (!isOldAddressTarget(target)) throw new OldAddressError(`Not a path on this site: ${at}`);
      const before = place.get(source);
      if (before) throw new OldAddressError(`The same old address twice: ${before} and ${at}`);
      place.set(source, at);
      rows.set(source, target);
    }
  }
  // A talk's page looks for its old name among the lessons. A lesson that became a talk
  // of the same name finds its own row there, and the page then stays.
  for (const [source, target] of rows) {
    const asLesson = target.replace(/^\/talks\//, "/lessons/");
    if (rows.has(target) || (asLesson !== source && rows.has(asLesson)))
      throw new OldAddressError(`Leads to another old address: ${place.get(source)}`);
  }
  return rows;
}

async function readTable(db: Connection): Promise<Rows> {
  const [rows] = await db.query<(RowDataPacket & { source: string; target: string })[]>(
    "SELECT source, target FROM egghead_OldAddress ORDER BY source",
  );
  return new Map(rows.map(({ source, target }) => [source, target]));
}

// The same plan again, after an undo, finds its own file there with the same rows.
async function save(path: string, text: string) {
  try {
    await writeFile(path, text, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    if ((await readFile(path, "utf8")) !== text)
      throw new OldAddressError(`Nothing written: ${path} exists and holds something else`);
  }
}

/** Another error's text can quote a row or the address of the database. Its code can't. */
function reason(error: unknown) {
  if (error instanceof OldAddressError) return error.message;
  return `Failed (${error instanceof Error && "code" in error ? String(error.code) : "no code"})`;
}

/** The saved file is the undo. A row somebody put in by hand could make it useless. */
function undoCheck(nowText: string) {
  try {
    readRows([nowText]);
    return "what the table holds now can be loaded again";
  } catch (error) {
    return `NO: what the table holds now can't be loaded again. In the saved file: ${reason(error)}`;
  }
}

function options(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      apply: { type: "boolean", default: false },
      "expect-plan": { type: "string" },
      "confirm-database": { type: "string" },
      "expect-remove": { type: "string" },
    },
  });
  if (positionals.length === 0) throw new OldAddressError("Name at least one file");
  const given = [values.apply, values["expect-plan"], values["confirm-database"]].filter(Boolean);
  if (given.length % 3 !== 0)
    throw new OldAddressError(
      "--apply, --expect-plan and --confirm-database only work as a set of three",
    );
  return { ...values, files: positionals };
}

export async function run(args: string[]) {
  const opts = options(args);
  const wanted = readRows(await Promise.all(opts.files.map((file) => readFile(file, "utf8"))));

  const url = process.env["DATABASE_URL"];
  if (!url) throw new OldAddressError("DATABASE_URL is required");
  const { runtime } = assertDatabaseUrlForRuntime(url);
  if (
    opts.apply &&
    (getDatabaseReadOnlyMode() ||
      (runtime !== "local" &&
        process.env[`EGGHEAD_OLD_ADDRESSES_${runtime.toUpperCase()}_APPROVED`] !== "true"))
  )
    throw new OldAddressError("Writing isn't approved for this database");

  const db = await openUtcConnection(mysqlConnectionOptionsFromUrl(url));
  try {
    const [names] = await db.query<(RowDataPacket & { name: string | null })[]>(
      "SELECT DATABASE() AS name",
    );
    const database = names[0]?.name;
    if (!database || (opts.apply && database !== opts["confirm-database"]))
      throw new OldAddressError("This isn't the database you confirmed");

    const now = await readTable(db);
    const put = [...wanted].filter(([source, target]) => now.get(source) !== target);
    const remove = [...now.keys()].filter((source) => !wanted.has(source));
    const added = put.filter(([source]) => !now.has(source)).length;
    const nowText = toText(now);
    const wantedText = toText(wanted);
    // The hash covers the table as it is, so a plan ends when somebody else changes a row.
    // It covers the server, too: two databases can have the same name and both be empty.
    const { host, username } = new URL(url);
    const plan = sha256(
      JSON.stringify([runtime, host, username, database, sha256(nowText), sha256(wantedText)]),
    );
    const report = {
      database,
      inTable: now.size,
      inFiles: wanted.size,
      add: added,
      change: put.length - added,
      remove: remove.length,
      toHomeOrSearch: [...wanted.values()].filter(isStandIn).length,
      undo: undoCheck(nowText),
      wantedSha256: sha256(wantedText),
      planSha256: plan,
    };
    if (!opts.apply) return { mode: "dry-run", ...report };
    if (plan !== opts["expect-plan"])
      throw new OldAddressError("The files or the table changed since that plan. Nothing written");
    if ((opts["expect-remove"] ?? "0") !== String(remove.length))
      throw new OldAddressError(
        `This removes ${remove.length} rows. Is a file missing? If not, add --expect-remove ${remove.length}. Nothing written`,
      );

    const saved = `${opts.files[0]}.before-${plan.slice(0, 12)}.tsv`;
    await save(saved, nowText);

    try {
      // Each statement stands alone. After a stop in the middle, a new dry run shows the rest.
      await sequence(inParts(put), async (part) => {
        await db.query(
          "INSERT INTO egghead_OldAddress (source, target) VALUES ? ON DUPLICATE KEY UPDATE target = VALUES(target)",
          [part],
        );
      });
      await sequence(inParts(remove), async (part) => {
        await db.query("DELETE FROM egghead_OldAddress WHERE source IN (?)", [part]);
      });
      if (toText(await readTable(db)) !== wantedText)
        throw new OldAddressError("The table doesn't hold what the files say");
    } catch (error) {
      throw new OldAddressError(
        `${reason(error)}. Part of it may be written. What the table held before is in ${saved}`,
        { cause: error },
      );
    }
    return { mode: "applied", saved, ...report };
  } finally {
    // A connection that broke can't be closed. That mustn't hide why it stopped.
    await db.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await run(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(`${reason(error)}. Do a new dry run before a retry.`);
    process.exitCode = 1;
  }
}
