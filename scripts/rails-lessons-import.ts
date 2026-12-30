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
import {
  checkPublicText,
  ImportError,
  lessonRows,
  readLessons,
  sha256,
} from "./rails-lessons-input";
import { changeLesson, decision, readCatalog } from "./rails-lessons-store";

// Transactions share a connection and must finish in source order.
async function inOrder<T extends { line: number }, U>(items: T[], visit: (item: T) => Promise<U>) {
  const results: U[] = [];
  await items.reduce<Promise<void>>(async (previous, item) => {
    await previous;
    try {
      results.push(await visit(item));
    } catch (cause) {
      throw new ImportError(`Lesson import failed on line ${item.line}`, { cause });
    }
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
      "allow-different-login": { type: "boolean" },
      "expect-plan": { type: "string" },
      "confirm-database": { type: "string" },
    },
  });
  if ([values["dry-run"], values.apply, values.undo].filter(Boolean).length > 1) {
    throw new ImportError("Choose one of --dry-run, --apply or --undo");
  }
  const mode = values.apply ? "apply" : values.undo ? "undo" : "dry-run";
  const allowDifferentLogin = values["allow-different-login"] ?? false;
  if (allowDifferentLogin && mode !== "undo") {
    throw new ImportError("--allow-different-login requires --undo");
  }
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
    allowDifferentLogin,
    createdById,
    expected,
    confirm,
    source: values.source,
    plan: values.plan ?? `${values.source}.plan.json`,
  } as const;
}

// Separate branches can share a host and database name. A new login
// needs operator confirmation, and an empty branch cannot prove removal.
export function undoPolicy(loginChanged: boolean, allowDifferentLogin: boolean) {
  if (loginChanged && !allowDifferentLogin) {
    throw new ImportError("Login changed. Verify the branch before using --allow-different-login");
  }
  return {
    loginChanged,
    failed: (action: string) =>
      action.startsWith("refused_") || (loginChanged && action === "absent"),
  };
}

type Outcome = { line: number; action: string };

export async function runImport(args: string[], onCommit?: (result: Outcome) => void) {
  const { mode, allowDifferentLogin, createdById, expected, confirm, source, plan } = options(args);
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
      version: 2,
      targetSha256: sha256(JSON.stringify({ runtime, database, host, port, createdById })),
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
    const loginSha256 = sha256(user);
    async function checkedCatalog() {
      const catalog = await readCatalog(db);
      checkPublicText(lines, catalog.allPlaybackIds);
      return catalog;
    }
    if (mode === "dry-run") {
      const catalog = await checkedCatalog();
      const actions = await inOrder(lines, async ({ line, lesson }) => ({
        line,
        action: lesson ? await decision(db, lesson, catalog) : "missing_mux",
      }));
      const inserts = lines.flatMap(({ line, lesson }) =>
        lesson && actions[line - 1]?.action === "insert" ? [lesson] : [],
      );
      const freeRailsIds = inserts.filter((row) => !row.isPro).map((row) => row.railsId);
      const summary = {
        free: freeRailsIds.length,
        paid: inserts.length - freeRailsIds.length,
        freeRailsIds,
      };
      const json = JSON.stringify({ ...identity, loginSha256, actions }) + "\n";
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
      return { mode, planSha256: sha256(json), actions, summary, failed: false } as const;
    }

    // Replay only approved inserts. A skipped conflict disappearing cannot
    // enlarge the write set. Recheck every insert under its transaction.
    const receipt = await readFile(plan, "utf8");
    const { actions, loginSha256: approvedLogin } = z
      .object({
        loginSha256: z.string().regex(/^[a-f0-9]{64}$/),
        actions: z.array(z.object({ line: z.int(), action: z.string() })),
      })
      .parse(JSON.parse(receipt));
    // A renewed login may undo only the original stamped rows on the same
    // target. Apply stays bound to the login that selected the reviewed branch.
    const planSha256 = sha256(
      JSON.stringify({ ...identity, loginSha256: approvedLogin, actions }) + "\n",
    );
    if (
      (mode === "apply" && loginSha256 !== approvedLogin) ||
      actions.length !== lines.length ||
      actions.some((entry, index) => entry.line !== index + 1) ||
      planSha256 !== expected ||
      sha256(receipt) !== expected
    ) {
      throw new ImportError("Plan, source or target mismatch");
    }
    const operation =
      mode === "apply"
        ? ({ mode, catalog: await checkedCatalog() } as const)
        : ({ mode, ...undoPolicy(loginSha256 !== approvedLogin, allowDifferentLogin) } as const);
    if (operation.mode === "undo" && operation.loginChanged) {
      console.error(JSON.stringify({ mode, loginChanged: true }));
    }
    let failed = false;
    const results = await inOrder(lines, async ({ line, lesson }) => {
      const entry = actions[line - 1];
      if (entry?.line !== line) throw new ImportError("Invalid plan order");
      if (entry.action !== "insert" || !lesson) {
        return entry;
      }
      const action = await changeLesson(db, operation, { row: lesson, createdById, planSha256 });
      const result = { line, action };
      onCommit?.(result);
      if (
        operation.mode === "apply"
          ? action !== "inserted" && action !== "already_imported"
          : operation.failed(action)
      )
        failed = true;
      return result;
    });
    return { mode, planSha256, actions: results, failed } as const;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runImport(process.argv.slice(2), (entry) =>
      console.error(JSON.stringify(entry)),
    );
    console.log(JSON.stringify(result));
    if (result.failed) process.exitCode = 1;
  } catch (error) {
    // Driver and parser exceptions can contain SQL parameters or raw input.
    console.error(error instanceof ImportError ? error.message : "Lesson import failed");
    process.exitCode = 1;
  }
}
