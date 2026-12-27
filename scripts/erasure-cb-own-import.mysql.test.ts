// Progress rows our Rails import wrote after somebody's deletion. The rows come
// from the real import and the real member writes. Native fixture only; never
// consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { z } from "zod";
import type { CbContentCatalog } from "../apps/web/src/progress/import-catalog";
import { memoryRailsProgressSource } from "../apps/web/src/progress/import-source";
import { runProgressImport } from "../apps/web/src/progress/import";
import { PROGRESS_WRITES } from "../apps/web/src/progress/progress-writer";
import { sequence } from "./erasure-cb-sequence";
import { queryRows } from "./erasure-cb-store";
import { emit, fixture, http, key, runCli } from "./fixtures/erasure-cb/cli-fixture";
import { count, usersNamed, type Fixture } from "./fixtures/erasure-cb/writers";

// The import looks up the block list with the key the site uses.
process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = key;

const LESSON = "lesson-imported";
const RAILS_ID = 17;
// The fixture's deletion is 2023-01-01, so the import (today) comes after it.
const BEFORE_DELETION = new Date("2021-05-04T10:00:00.000Z");
const AFTER_DELETION = new Date("2023-05-04T10:00:00.000Z");
const catalog: CbContentCatalog = {
  lessonByRailsId: new Map([[1, LESSON]]),
  lessonBySlug: new Map(),
  courseByRailsPlaylistId: new Map(),
  courseBySlug: new Map(),
  stats: {
    lessonRows: 1,
    lessonRowsWithRailsId: 1,
    duplicateLessonRowsForRailsId: 0,
    courseRows: 0,
    courseRowsWithRailsPlaylistId: 0,
  },
};

/** The real import. It skips blocked people, so the block is lifted out for it. */
async function importHistory(f: Fixture, completedAt: Date) {
  const blocked = await queryRows(f.db, "SELECT * FROM egghead_ErasureSuppression", []);
  await f.db.query("DELETE FROM egghead_ErasureSuppression");
  await f.db.execute("UPDATE egghead_User SET fields=? WHERE id='target'", [
    JSON.stringify({ source: "rails_access_delta", legacyRailsUserId: String(RAILS_ID) }),
  ]);
  const db = await mysql.createConnection({ uri: f.raw, timezone: "Z" });
  try {
    await db.query("SET time_zone='+00:00'");
    const receipt = await runProgressImport({
      db,
      apply: true,
      catalog,
      source: memoryRailsProgressSource([
        {
          railsUserId: RAILS_ID,
          email: "erase@example.invalid",
          lastActiveAt: completedAt,
          lessons: [{ railsLessonId: 1, slug: LESSON, completedAt }],
          series: [],
        },
      ]),
    });
    assert.equal(receipt.rows.toInsert + receipt.rows.toUpdate, 1);
  } finally {
    await db.end();
  }
  await sequence(blocked, async (row) => {
    await f.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,?,?)",
      [z.string().parse(row["hmac"]), "fixture", "2023-01-01 00:00:00"],
    );
  });
}
const importedRow = async (f: Fixture) =>
  z
    .object({
      createdAt: z.string(),
      updatedAt: z.string(),
      completedAt: z.string().nullable(),
      fields: z
        .string()
        .transform((text) => z.record(z.string(), z.unknown()).parse(JSON.parse(text))),
    })
    .parse((await queryRows(f.db, "SELECT * FROM egghead_ResourceProgress", []))[0]);
const receiptSchema = z.object({
  targets: z.array(z.object({ group: z.string(), ignoredImportRows: z.number().optional() })),
});
const targetOf = async (f: Fixture) =>
  receiptSchema.parse(JSON.parse(await readFile(f.out, "utf8"))).targets[0];
/** The dry run's group for the one person. */
async function groupOf(f: Fixture) {
  await runCli([...f.args, "--out", f.out], f.env, { http, emit });
  return (await targetOf(f))?.group;
}

void test("a row only the import wrote after the deletion doesn't hold the person, and it goes with them", async () =>
  fixture(async (f) => {
    await importHistory(f, BEFORE_DELETION);
    const row = await importedRow(f);
    assert.ok(row.createdAt > "2023-01-01" && row.updatedAt > "2023-01-01");
    assert.equal(row.completedAt, "2021-05-04 10:00:00.000");
    await f.dry();
    // The receipt says that something was left out.
    assert.equal((await targetOf(f))?.ignoredImportRows, 1);
    assert.equal(await runCli((await f.applyArgs()).argv, f.env, { http, emit }), 0);
    assert.equal(await usersNamed(f, "target"), 0);
    assert.equal(await count(f, "SELECT COUNT(*) AS n FROM egghead_ResourceProgress"), 0);
  }));

void test("a lesson finished after the deletion still holds, though only the import wrote the row", async () =>
  fixture(async (f) => {
    await importHistory(f, AFTER_DELETION);
    assert.equal(await groupOf(f), "returned");
  }));

void test("whatever the member does on top of an imported row holds them", async () => {
  // What the lesson page and the course review store (lesson-progress-sources.ts, course-progress.ts).
  const writes: [keyof typeof PROGRESS_WRITES, string[]][] = [
    ["complete", ["target", LESSON, '{"source":"lesson_page"}']],
    ["uncomplete", ['{"source":"lesson_page"}', "target", LESSON]],
    ["review", ['{"source":"course_review_submission"}', "target", LESSON]],
    // Not something the site sends: the time alone is enough to notice it.
    ["complete", ["target", LESSON, "{}"]],
    ["uncomplete", ["{}", "target", LESSON]],
    ["review", ["{}", "target", LESSON]],
  ];
  await sequence(writes, async ([name, values]) =>
    fixture(async (f) => {
      await importHistory(f, BEFORE_DELETION);
      const before = await importedRow(f);
      const [result] = await f.db.execute<mysql.ResultSetHeader>(PROGRESS_WRITES[name], values);
      assert.ok(result.affectedRows > 0);
      const after = await importedRow(f);
      // The import's own mark stays in the row, so it alone would clear the person.
      assert.deepEqual(after.fields["railsImport"], before.fields["railsImport"]);
      assert.notEqual(after.updatedAt, before.updatedAt);
      assert.equal(await groupOf(f), "returned", `${name} ${values.join(" ")}`);
    }),
  );
});

void test("a member's write between the dry run and the delete holds them", async () =>
  fixture(async (f) => {
    await importHistory(f, BEFORE_DELETION);
    await f.dry();
    const { argv } = await f.applyArgs();
    assert.equal(
      await runCli(argv, f.env, {
        http,
        emit,
        beforeTransaction: async () => {
          await f.db.execute(PROGRESS_WRITES.review, ["{}", "target", LESSON]);
        },
      }),
      2,
    );
    assert.equal(await usersNamed(f, "target"), 1);
    assert.equal(await count(f, "SELECT COUNT(*) AS n FROM egghead_ResourceProgress"), 1);
  }));

void test("a row that was there before the import still holds", async () =>
  fixture(async (f) => {
    // Opened on the new site after the deletion and never finished. The import then
    // fills in the completion Rails has and keeps the old state under `prior`. It
    // leaves the row's own source, so this row gets the import's from the start.
    await f.db.query(
      `INSERT INTO egghead_ResourceProgress (userId,resourceId,fields,createdAt,updatedAt) VALUES ('target','${LESSON}','{"source":"rails_progress_import"}','2023-04-01 00:00:00','2023-04-01 00:00:00')`,
    );
    await importHistory(f, BEFORE_DELETION);
    const { fields, updatedAt } = await importedRow(f);
    const stamp = z.record(z.string(), z.unknown()).parse(fields["railsImport"]);
    assert.equal(fields["source"], "rails_progress_import");
    assert.equal(stamp["at"], updatedAt);
    assert.ok(Object.hasOwn(stamp, "prior"));
    assert.equal(await groupOf(f), "returned");
  }));

void test("the import's name without its time still holds", async () =>
  fixture(async (f) => {
    await f.db.query(
      `INSERT INTO egghead_ResourceProgress (userId,resourceId,fields,completedAt,createdAt,updatedAt) VALUES ('target','${LESSON}','{"source":"rails_progress_import"}','2021-05-04 10:00:00','2026-11-21 21:06:53.600','2026-11-21 21:06:53.433')`,
    );
    assert.equal(await groupOf(f), "returned");
  }));
