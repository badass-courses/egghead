import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { runImport } from "./rails-lesson-videos-import";
import { sha256 } from "./rails-lesson-videos-input";

const url = new URL(process.env["VIDEO_MYSQL_TEST_URL"] ?? "");
if (
  url.protocol !== "mysql:" ||
  url.hostname !== "127.0.0.1" ||
  url.pathname !== "/lesson_videos_test" ||
  url.search ||
  url.username !== "root"
)
  throw new Error("Require disposable loopback lesson_videos_test");
process.env["DATABASE_URL"] = url.href;
const db = await mysql.createConnection(url.href);
const dir = await mkdtemp(join(tmpdir(), "lesson-videos-"));
const source = join(dir, "source.json");
const args = ["--source", source, "--created-by", "fixture"];
const playback = "syntheticPrivatePlayback".repeat(2);
const mux = {
  railsId: 910000001,
  slug: "synthetic-mux",
  pro: true,
  duration: 42,
  host: "mux",
  hls: `https://stream.mux.com/${playback}.m3u8`,
};
const old = {
  ...mux,
  railsId: 910000002,
  slug: "synthetic-old",
  host: "old",
  hls: "https://d2c5owlt6rorc3.cloudfront.net/synthetic/private.m3u8",
};
const raw = JSON.stringify([mux, old]);
const video = `rails-lesson-video-${mux.railsId}`;
const other = new URL(url);
other.username = "video_undo";
other.password = randomUUID();

function checkPrivate(text: string) {
  for (const secret of [
    playback,
    old.hls,
    mux.slug,
    old.slug,
    String(mux.railsId),
    String(old.railsId),
  ])
    assert.equal(text.includes(secret), false, "Private value escaped");
}
function cli(extra: string[], code = 0, login = url) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/rails-lesson-videos-import.ts", ...args, ...extra],
    { encoding: "utf8", env: { ...process.env, DATABASE_URL: login.href } },
  );
  checkPrivate(stdout + stderr);
  assert.equal(status, code, stderr);
  return { stdout, stderr };
}
async function lessons() {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT * FROM egghead_ContentResource WHERE type IN ('post','lesson') ORDER BY id",
  );
  return rows;
}

before(async () => {
  await writeFile(source, raw);
  await db.query("CREATE USER 'video_undo'@'%' IDENTIFIED BY ?", [other.password]);
  await db.query("GRANT SELECT, DELETE ON lesson_videos_test.* TO 'video_undo'@'%'");
  await db.query(
    "INSERT INTO egghead_User (id, name, email) VALUES ('fixture','Fixture','fixture@example.invalid')",
  );
  await db.query("INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ?", [
    [mux, old, old, old].map((row, i) => [
      `parent-${i}`,
      i === 2 ? "post" : "lesson",
      "fixture",
      JSON.stringify({
        slug: row.slug,
        postType: "lesson",
        legacyRailsId: row.railsId,
        isProContent: row.pro,
        state: "published",
        visibility: i === 3 ? "private" : "pro",
      }),
    ]),
  ]);
});
after(async () => {
  await db.end();
  await rm(dir, { recursive: true });
});

for (const parent of ["parent-0", "parent-3"]) {
  void test(`refuse an existing soft-deleted video on ${parent}`, async () => {
    await db.query(
      "INSERT INTO egghead_ContentResource (id,type,createdById,deletedAt) VALUES ('existing','videoResource','fixture',NOW())",
    );
    await db.execute(
      "INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES (?, 'existing')",
      [parent],
    );
    await assert.rejects(runImport(args), /existing_link/);
    await db.execute("DELETE FROM egghead_ContentResourceResource WHERE resourceOfId = ?", [
      parent,
    ]);
    await db.query("DELETE FROM egghead_ContentResource WHERE id='existing'");
  });
}
for (const fields of [
  { legacyRailsLessonId: mux.railsId },
  { muxPlaybackId: playback },
  { currentVideoHlsUrl: old.hls },
]) {
  void test(`refuse an unlinked video with matching ${Object.keys(fields)[0]}`, async () => {
    await db.execute(
      "INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('existing','videoResource','fixture',?)",
      [JSON.stringify(fields)],
    );
    await assert.rejects(runImport(args), /identity_conflict/);
    await db.query("DELETE FROM egghead_ContentResource WHERE id='existing'");
  });
}

void test("refuse missing lessons and invalid JSON without echoing sources", async () => {
  await writeFile(source, JSON.stringify([{ ...mux, slug: "missing", railsId: 910000009 }]));
  await assert.rejects(runImport(args), /missing_lesson/);
  await writeFile(source, raw + playback);
  assert.match(cli([], 1).stderr, /Invalid JSON/);
  await writeFile(source, raw);
});
for (const [patch, reason] of [
  [{ legacyRailsLessonId: mux.railsId }, /identity_conflict|ambiguous_lesson/],
  [{ isProContent: false }, /access_mismatch/],
  [{ title: playback }, /public_source/],
  [{ body: old.hls }, /public_source/],
] as const) {
  void test(`refuse conflicting or leaking ${Object.keys(patch)[0]}`, async () => {
    await db.execute(
      "UPDATE egghead_ContentResource SET fields=JSON_MERGE_PATCH(fields,?) WHERE id='parent-3'",
      [JSON.stringify(patch)],
    );
    await assert.rejects(runImport(args), reason);
    await db.query(
      "UPDATE egghead_ContentResource SET fields=JSON_SET(JSON_REMOVE(fields,'$.legacyRailsLessonId','$.title','$.body'),'$.isProContent',true) WHERE id='parent-3'",
    );
  });
}

void test("hash approval, readback, retries, login changes, edited rows and exact undo", async () => {
  const beforeRows = await lessons();
  const dry = cli([]).stdout;
  assert.equal(cli([]).stdout, dry);
  const plan = await readFile(source + ".plan.json", "utf8");
  checkPrivate(plan);
  const { planSha256, summary } = z
    .object({ planSha256: z.string(), summary: z.unknown() })
    .parse(JSON.parse(dry));
  assert.equal(sha256(plan), planSha256);
  assert.deepEqual(summary, {
    mux: 1,
    old: 1,
    videos: 2,
    links: 4,
    linksByLessonRowCount: { 1: 1, 3: 3 },
  });
  const confirm = ["--confirm-database", "lesson_videos_test", "--expect-plan", planSha256];
  const apply = ["--apply", ...confirm];
  const undo = ["--undo", ...confirm];
  const renewed = [...undo, "--allow-different-login"];
  assert.match(
    cli(["--apply", "--expect-plan", planSha256, "--confirm-database", "wrong_test"], 1).stderr,
    /Database mismatch/,
  );
  assert.match(cli([...apply.slice(0, -1), "0".repeat(64)], 1).stderr, /hash mismatch/);
  assert.match(cli(apply, 1, other).stderr, /Login changed/);
  assert.match(cli(undo, 1, other).stderr, /Login changed/);
  const empty = cli(renewed, 1, other);
  assert.match(empty.stderr, /"loginChanged":true/);
  assert.match(empty.stdout, /absent/);
  await writeFile(source, raw + "\n");
  await assert.rejects(runImport([...args, ...apply]), /mismatch/);
  await writeFile(source, raw);
  await db.query(
    "CREATE TRIGGER change_link BEFORE INSERT ON egghead_ContentResourceResource FOR EACH ROW SET NEW.position = 7",
  );
  assert.match(cli(apply, 1).stderr, /readback failed/);
  await db.query("DROP TRIGGER change_link");
  const [rollback] = await db.query<RowDataPacket[]>(
    "SELECT id FROM egghead_ContentResource WHERE type='videoResource' UNION ALL SELECT resourceId FROM egghead_ContentResourceResource",
  );
  assert.equal(rollback.length, 0);
  await db.query(
    "INSERT INTO egghead_ContentResource (id,type,createdById,fields) SELECT 'new-sibling',type,createdById,fields FROM egghead_ContentResource WHERE id='parent-0'",
  );
  assert.match(cli(apply, 1).stdout, /lesson_set_changed/);
  await db.query("DELETE FROM egghead_ContentResource WHERE id='new-sibling'");
  cli(undo);
  await db.query(
    "UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.isProContent',false) WHERE id='parent-3'",
  );
  const partial = cli(apply, 1);
  assert.match(partial.stdout, /access_mismatch/);
  assert.match(partial.stdout, /inserted/);
  await db.query(
    "UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.isProContent',true) WHERE id='parent-3'",
  );
  assert.match(cli(apply).stdout, /inserted/);
  assert.equal(cli(apply).stdout.match(/already_imported/g)?.length, 2);
  assert.deepEqual(await lessons(), beforeRows);
  await db.execute("UPDATE egghead_ContentResource SET deletedAt=NOW() WHERE id=?", [video]);
  assert.match(cli(apply, 1).stdout, /already_imported_changed/);
  await db.execute(
    "UPDATE egghead_ContentResource SET deletedAt=NULL,fields=JSON_SET(fields,'$.duration',0) WHERE id=?",
    [video],
  );
  assert.match(cli(apply, 1).stdout, /already_imported_changed/);
  assert.match(cli(undo, 1).stdout, /refused_changed/);
  await db.execute(
    "UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.duration',42) WHERE id=?",
    [video],
  );
  await db.execute("UPDATE egghead_ContentResourceResource SET position=7 WHERE resourceId=?", [
    video,
  ]);
  assert.match(cli(undo, 1).stdout, /refused_changed/);
  await db.execute("UPDATE egghead_ContentResourceResource SET position=0 WHERE resourceId=?", [
    video,
  ]);
  await db.execute(
    "INSERT INTO egghead_ContentResourceTag (contentResourceId,tagId) VALUES (?, 'fixture')",
    [video],
  );
  assert.match(cli(undo, 1).stdout, /refused_referenced/);
  await db.execute("DELETE FROM egghead_ContentResourceTag WHERE contentResourceId=?", [video]);
  await db.execute(
    "INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('pointer','post','fixture',JSON_OBJECT('videoResourceId',?))",
    [video],
  );
  assert.match(cli(undo, 1).stdout, /refused_referenced/);
  await db.query("DELETE FROM egghead_ContentResource WHERE id='pointer'");
  assert.match(cli(renewed, 1, other).stdout, /removed/);
  cli(apply);
  assert.equal(cli(undo).stdout.match(/removed/g)?.length, 2);
  assert.deepEqual(await lessons(), beforeRows);
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT id FROM egghead_ContentResource WHERE type='videoResource' UNION ALL SELECT resourceId FROM egghead_ContentResourceResource",
  );
  assert.equal(rows.length, 0);
});
