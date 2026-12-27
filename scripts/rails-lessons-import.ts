// pnpm lessons:import --source export.jsonl --created-by <CB user id> [--plan plan.json]
// Repeat with --apply (or --undo) --expect-plan <sha256> --confirm-database <db>.
// Keep the original private export and plan together for retries and undo.
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { RowDataPacket } from "mysql2";
import { z } from "zod";

import {
  assertDatabaseUrlForRuntime,
  getDatabaseReadOnlyMode,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { openUtcConnection } from "../apps/web/src/progress/import-db";
import { ImportError, lessonRows, readLessons, sha256 } from "./rails-lessons-input";
import { changeLesson, decision } from "./rails-lessons-store";

// Transactions share a connection and must finish in source order.
async function inOrder<T, U>(items: T[], visit: (item: T) => Promise<U>) {
  const results: U[] = [];
  await items.reduce<Promise<void>>(async (previous, item) => {
    await previous;
    results.push(await visit(item));
  }, Promise.resolve());
  return results;
}

function options(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      source: { type: "string" },
      plan: { type: "string" },
      "created-by": { type: "string" },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      undo: { type: "boolean" },
      "expect-plan": { type: "string" },
      "confirm-database": { type: "string" },
    },
  });
  if ([values["dry-run"], values.apply, values.undo].filter(Boolean).length > 1) {
    throw new ImportError("Choose one of --dry-run, --apply or --undo");
  }
  const mode = values.apply ? "apply" : values.undo ? "undo" : "dry-run";
  const createdById = values["created-by"];
  if (!values.source || !createdById)
    throw new ImportError("--source and --created-by are required");
  const expected = values["expect-plan"];
  const confirm = values["confirm-database"];
  if (mode !== "dry-run" && (!expected || !confirm)) {
    throw new ImportError("Writes require --expect-plan and --confirm-database");
  }
  return {
    mode,
    createdById,
    expected,
    confirm,
    source: values.source,
    plan: values.plan ?? `${values.source}.plan.json`,
  } as const;
}

export async function runImport(args: string[]) {
  const { mode, createdById, expected, confirm, source, plan } = options(args);
  const raw = await readFile(source, "utf8");
  const lines = readLessons(raw);
  const url = process.env["DATABASE_URL"];
  if (!url) throw new ImportError("DATABASE_URL is required");
  const { runtime } = assertDatabaseUrlForRuntime(url);
  if (mode !== "dry-run") {
    if (getDatabaseReadOnlyMode()) throw new ImportError("Database is read-only");
    if (
      runtime !== "local" &&
      process.env[`EGGHEAD_LESSONS_IMPORT_${runtime.toUpperCase()}_APPROVED`] !== "true"
    ) {
      throw new ImportError("Remote lesson writes need explicit approval for this runtime");
    }
  }
  const connection = mysqlConnectionOptionsFromUrl(url);
  const db = await openUtcConnection(connection);
  try {
    const [rows] = await db.query<Array<RowDataPacket & { db: string }>>("SELECT DATABASE() AS db");
    const database = rows[0]?.db;
    if (!database || (mode !== "dry-run" && database !== confirm))
      throw new ImportError("Database mismatch");
    const { host, port, user } = connection;
    const identity = {
      version: 1,
      targetSha256: sha256(JSON.stringify({ runtime, database, host, port, user, createdById })),
      sourceSha256: sha256(raw),
      // Bind approval to the actual mapping, excluding only the run stamp.
      rowsSha256: sha256(
        JSON.stringify(
          lines.map(({ lesson }) => lesson && lessonRows(lesson, createdById, "", new Date(0))),
        ),
      ),
    };
    if (mode !== "undo") {
      const [creator] = await db.execute<RowDataPacket[]>(
        "SELECT id FROM egghead_User WHERE BINARY id = ?",
        [createdById],
      );
      if (creator.length !== 1) throw new ImportError("Unknown --created-by user");
    }
    if (mode === "dry-run") {
      const actions = await inOrder(lines, async ({ line, lesson }) => ({
        line,
        action: lesson ? await decision(db, lesson) : "missing_or_invalid_mux",
      }));
      const json = JSON.stringify({ ...identity, actions }) + "\n";
      try {
        await writeFile(plan, json, { mode: 0o600, flag: "wx" });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        if ((await readFile(plan, "utf8")) !== json) {
          throw new ImportError(
            "Plan already exists with different content. Choose a new --plan path.",
          );
        }
      }
      return { mode, planSha256: sha256(json), actions };
    }

    // Replay only approved inserts. A skipped conflict disappearing cannot
    // enlarge the write set. Recheck every insert under its transaction.
    const receipt = await readFile(plan, "utf8");
    const { actions } = z
      .object({
        actions: z.array(z.object({ line: z.int(), action: z.string() })),
      })
      .parse(JSON.parse(receipt));
    const planSha256 = sha256(JSON.stringify({ ...identity, actions }) + "\n");
    if (
      actions.length !== lines.length ||
      actions.some((entry, index) => entry.line !== index + 1) ||
      planSha256 !== expected ||
      sha256(receipt) !== expected
    ) {
      throw new ImportError("Plan, source or target mismatch");
    }
    const results = await inOrder(lines, async ({ line, lesson }) => {
      const entry = actions[line - 1];
      if (entry?.line !== line) throw new ImportError("Invalid plan order");
      if (entry.action !== "insert" || !lesson) {
        return entry;
      }
      const action = await changeLesson(db, mode, { row: lesson, createdById, planSha256 });
      return { line, action };
    });
    return { mode, planSha256, actions: results };
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runImport(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (result.actions.some(({ action }) => action.startsWith("refused_"))) process.exitCode = 1;
  } catch (error) {
    // Driver and parser exceptions can contain SQL parameters or raw input.
    console.error(error instanceof ImportError ? error.message : "Lesson import failed");
    process.exitCode = 1;
  }
}
