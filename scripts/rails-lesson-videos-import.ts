// pnpm lesson-videos:import --source <private.json> --created-by <user> [--plan <file>]
// Repeat with --apply or --undo plus --expect-plan <sha256> --confirm-database <db>.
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
  readVideos,
  sha256,
  type Video,
  videoRows,
  VideoImportError,
} from "./rails-lesson-videos-input";
import {
  changeVideo,
  conflicts,
  directReferences,
  inspectLesson,
} from "./rails-lesson-videos-store";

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
      "allow-different-login": { type: "boolean" },
    },
  });
  const createdById = values["created-by"];
  if (!createdById || !values.source)
    throw new VideoImportError("Require --source and --created-by");
  if ([values.apply, values.undo, values["dry-run"]].filter(Boolean).length > 1)
    throw new VideoImportError("Choose one operation");
  if (values["allow-different-login"] && !values.undo)
    throw new VideoImportError("--allow-different-login requires --undo");
  const mode = values.apply ? "apply" : values.undo ? "undo" : "dry-run";
  if (mode !== "dry-run" && (!values["expect-plan"] || !values["confirm-database"]))
    throw new VideoImportError("Writes require --expect-plan and --confirm-database");
  return {
    ...values,
    mode,
    createdById,
    source: values.source,
    plan: values.plan ?? values.source + ".plan.json",
  } as const;
}

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const receipt = z.object({
  loginSha256: hash,
  inserts: z.array(
    z.object({
      index: z.int(),
      parentsSha256: hash,
      links: z.int().positive(),
    }),
  ),
});

async function savePlan(path: string, body: string) {
  try {
    await writeFile(path, body, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    if ((await readFile(path, "utf8")) !== body)
      throw new VideoImportError("Plan differs. Choose a new --plan path");
  }
}

// Serialize transactions on the one UTC connection. Report only safe indices,
// including the last attempted lesson if a driver or readback check fails.
async function inOrder<T>(rows: Video[], visit: (row: Video) => Promise<T>) {
  const results: T[] = [];
  await rows.reduce<Promise<void>>(async (previous, row) => {
    await previous;
    try {
      results.push(await visit(row));
    } catch (error) {
      const reason = error instanceof VideoImportError ? error.message : "Video operation failed";
      throw new VideoImportError(`${reason} at index ${row.index}`);
    }
  }, Promise.resolve());
  return results;
}

export async function runImport(args: string[]) {
  const opts = options(args);
  const { mode, source, plan, createdById } = opts;
  const raw = await readFile(source, "utf8");
  const videos = readVideos(raw);
  const privateSources = videos.map((row) => row.playback ?? row.hls);
  const url = process.env["DATABASE_URL"];
  if (!url) throw new VideoImportError("DATABASE_URL is required");
  const { runtime } = assertDatabaseUrlForRuntime(url);
  if (
    mode !== "dry-run" &&
    (getDatabaseReadOnlyMode() ||
      (runtime !== "local" &&
        process.env[`EGGHEAD_LESSON_VIDEOS_IMPORT_${runtime.toUpperCase()}_APPROVED`] !== "true"))
  )
    throw new VideoImportError("Database writes are not approved");
  const connection = mysqlConnectionOptionsFromUrl(url);
  const db = await openUtcConnection(connection);
  try {
    const [rows] = await db.query<Array<RowDataPacket & { db: string }>>("SELECT DATABASE() AS db");
    const database = rows[0]?.db;
    if (!database || (mode !== "dry-run" && database !== opts["confirm-database"]))
      throw new VideoImportError("Database mismatch");
    const { host, port, user } = connection;
    const loginSha256 = sha256(user);
    const identity = {
      version: 1,
      targetSha256: sha256(JSON.stringify({ runtime, database, host, port, createdById })),
      sourceSha256: sha256(raw),
      // Bind the field mapping as well as the source. Actual link endpoints
      // are hashed per lesson, and the import time is fixed only at insert.
      mappingSha256: sha256(
        JSON.stringify(
          videos.map((row) => videoRows(row, ["parent"], createdById, "", new Date(0))),
        ),
      ),
    };
    if (mode !== "undo") {
      const [creator] = await db.execute<RowDataPacket[]>(
        "SELECT id FROM egghead_User WHERE id = ? AND BINARY id = ?",
        [createdById, createdById],
      );
      if (creator.length !== 1) throw new VideoImportError("Unknown creator");
    }
    if (mode === "dry-run") {
      const blocked = await conflicts(db, videos);
      const inserts = await inOrder(videos, async (row) => {
        const decision = await inspectLesson(db, row, blocked, privateSources);
        if (decision.action !== "insert") throw new VideoImportError(decision.action);
        return {
          index: row.index,
          parentsSha256: decision.parentsSha256,
          links: decision.parents.length,
        };
      });
      const body = JSON.stringify({ ...identity, loginSha256, inserts }) + "\n";
      await savePlan(plan, body);
      const linksByLessonRowCount: Record<string, number> = {};
      for (const { links } of inserts)
        linksByLessonRowCount[links] = (linksByLessonRowCount[links] ?? 0) + links;
      const mux = videos.filter((row) => row.host === "mux").length;
      return {
        mode,
        planSha256: sha256(body),
        failed: false,
        summary: {
          mux,
          old: videos.length - mux,
          videos: videos.length,
          links: inserts.reduce((sum, item) => sum + item.links, 0),
          linksByLessonRowCount,
        },
      };
    }

    const body = await readFile(plan, "utf8");
    const planSha256 = sha256(body);
    if (planSha256 !== opts["expect-plan"]) throw new VideoImportError("Plan hash mismatch");
    const approved = receipt.parse(JSON.parse(body));
    if (
      JSON.stringify({ ...identity, ...approved }) + "\n" !== body ||
      approved.inserts.length !== videos.length ||
      approved.inserts.some((entry, index) => entry.index !== index)
    )
      throw new VideoImportError("Plan, source or target mismatch");
    const loginChanged = loginSha256 !== approved.loginSha256;
    if (loginChanged) {
      if (!opts["allow-different-login"])
        throw new VideoImportError("Login changed. Verify the target before undo");
      console.error(JSON.stringify({ mode, loginChanged }));
    }
    const operation =
      mode === "apply"
        ? ({ mode, blocked: await conflicts(db, videos), privateSources } as const)
        : ({ mode, pointers: await directReferences(db) } as const);
    const results = await inOrder(videos, async (row) => {
      const entry = approved.inserts[row.index];
      if (!entry) throw new VideoImportError("Missing plan entry");
      const action = await changeVideo(
        db,
        row,
        { createdById, planSha256, parentsSha256: entry.parentsSha256 },
        operation,
      );
      const result = { index: row.index, action };
      console.error(JSON.stringify(result));
      return result;
    });
    const failed = results.some(({ action }) =>
      mode === "apply"
        ? action !== "inserted" && action !== "already_imported"
        : action !== "removed" && (loginChanged || action !== "absent"),
    );
    return { mode, planSha256, loginChanged, results, failed };
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runImport(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (result.failed) process.exitCode = 1;
  } catch (error) {
    // Parser, filesystem and driver errors may quote the source or SQL.
    console.error(error instanceof VideoImportError ? error.message : "Video import failed");
    process.exitCode = 1;
  }
}
