import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runImport } from "./rails-lessons-import";

export function fixture(railsId: number, access: "pro" | "free" = "pro") {
  return {
    railsId,
    title: "Example lesson",
    slug: `sample-lesson-${railsId}`,
    state: "retired",
    duration: 90,
    summary: "Description",
    body: "Lesson body",
    instructor: { railsId: 42 },
    access,
    isPro: access === "pro",
    video: { muxPlaybackId: `syntheticPlayback${String(railsId).padStart(20, "0")}` },
    transcript: "Example transcript",
  };
}

export function fixtureUrl() {
  const raw = process.env["LESSONS_IMPORT_MYSQL_URL"];
  if (!raw) throw new Error("LESSONS_IMPORT_MYSQL_URL is required");
  const url = new URL(raw);
  if (
    url.protocol !== "mysql:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.pathname !== "/rails_lessons_test" ||
    url.search
  )
    throw new Error("Expected loopback rails_lessons_test");
  return raw;
}

export async function prepare(rows: unknown[], creator = "sample-creator") {
  const dir = await mkdtemp(join(tmpdir(), "lesson-import-"));
  const source = join(dir, "input.jsonl");
  await writeFile(source, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const args = ["--source", source, "--created-by", creator];
  const plan = await runImport(args);
  function run(
    mode: "--apply" | "--undo",
    hash = plan.planSha256,
    database = "rails_lessons_test",
  ) {
    return runImport([...args, mode, "--expect-plan", hash, "--confirm-database", database]);
  }
  return { dir, args, source, plan, run };
}
