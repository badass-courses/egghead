import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { after, before, test, type TestContext } from "node:test";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { fixture, fixtureUrl, prepare } from "./rails-lessons-fixture";
import { runImport } from "./rails-lessons-import";
import { sha256 } from "./rails-lessons-input";

const url = fixtureUrl();
process.env["DATABASE_URL"] = url;
process.env["EGGHEAD_RUNTIME"] = "local";
const db = await mysql.createConnection(url);
before(async () => {
  const [server] = await db.query<RowDataPacket[]>("SELECT VERSION() AS version");
  assert.match(String(server[0]?.["version"]), /^8\.0\.37/);
  await db.query(
    "INSERT INTO egghead_User (id,email) VALUES ('sample-creator','creator@example.invalid')",
  );
});
after(async () => db.end());

async function review(t: TestContext, rows: unknown[]) {
  const batch = await prepare(rows);
  t.after(async () => rm(batch.dir, { recursive: true }));
  return batch;
}

async function snapshot() {
  const [resources] = await db.query("SELECT * FROM egghead_ContentResource ORDER BY id");
  const [links] = await db.query(
    "SELECT * FROM egghead_ContentResourceResource ORDER BY resourceOfId, resourceId",
  );
  return { resources, links };
}

void test("repeatable private plan, missing video, wrong hash, database and changed source write nothing", async (t) => {
  const original = await snapshot();
  const { plan, args, source, run } = await review(t, [fixture(1), { ...fixture(2), video: null }]);
  assert.deepEqual(
    plan.actions.map((x) => x.action),
    ["insert", "missing_or_invalid_mux"],
  );
  const json = await readFile(`${source}.plan.json`, "utf8");
  assert.equal(sha256(json), plan.planSha256);
  assert.equal(json.includes(fixture(1).video.muxPlaybackId), false);
  assert.deepEqual(await runImport([...args, "--dry-run"]), plan);
  await assert.rejects(run("--apply", "a".repeat(64)), /mismatch/);
  await assert.rejects(run("--apply", plan.planSha256, "other"), /mismatch/);
  await writeFile(source, JSON.stringify(fixture(1, "free")));
  await assert.rejects(run("--apply"), /mismatch/);
  assert.deepEqual(await snapshot(), original);
});

void test("malformed or conflicting access anywhere in the file stops the whole apply", async (t) => {
  const original = await snapshot();
  const { source, run } = await review(t, [fixture(3)]);
  async function reject(change: Record<string, unknown>) {
    await writeFile(
      source,
      JSON.stringify(fixture(3)) + "\n" + JSON.stringify({ ...fixture(4), ...change }),
    );
    await assert.rejects(run("--apply"), /line 2/);
  }
  await reject({ access: undefined });
  await reject({ access: "free" });
  await reject({ freeForever: true });
  assert.deepEqual(await snapshot(), original);
});

void test("stamps all three rows, repeats without writes and reverses only the approved batch", async (t) => {
  const original = await snapshot();
  const { plan, run } = await review(t, [fixture(5), { ...fixture(6), video: {} }]);
  assert.deepEqual(
    (await run("--apply")).actions.map((x) => x.action),
    ["inserted", "missing_or_invalid_mux"],
  );
  const [stamps] = await db.query<
    Array<
      RowDataPacket & {
        stamp: { legacyRailsId: number; railsLessonImport: { planSha256: string } };
      }
    >
  >(`
    SELECT fields AS stamp FROM egghead_ContentResource
    UNION ALL SELECT metadata FROM egghead_ContentResourceResource`);
  assert.equal(stamps.length, 3);
  for (const row of stamps) {
    assert.deepEqual(row.stamp.legacyRailsId, 5);
    assert.equal(row.stamp.railsLessonImport.planSha256, plan.planSha256);
  }
  const imported = await snapshot();
  const collision = await review(t, [{ ...fixture(50, "free"), video: fixture(5).video }]);
  assert.equal(collision.plan.actions[0]?.action, "existing_playback");
  await collision.run("--apply");
  assert.equal((await run("--apply")).actions[0]?.action, "existing_id");
  await assert.rejects(run("--undo", "0".repeat(64)), /mismatch/);
  assert.deepEqual(await snapshot(), imported);
  assert.equal((await run("--undo")).actions[0]?.action, "removed");
  assert.deepEqual(await snapshot(), original);
  assert.equal((await run("--undo")).actions[0]?.action, "absent");
});

void test("existing post slug, reserved ids and legacy ids survive apply and undo unchanged", async (t) => {
  await db.query(`INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES
    ('other', 'post', 'sample-creator', '{"slug":"sample-lesson-7"}'),
    ('rails-lesson-8', 'post', 'sample-creator', '{}'),
    ('other-id', 'lesson', 'sample-creator', '{"legacyRailsId":"9"}'),
    ('rails-lesson-video-10', 'videoResource', 'sample-creator', '{}')`);
  const original = await snapshot();
  const { plan, run } = await review(
    t,
    [7, 8, 9, 10].map((id) => fixture(id)),
  );
  assert.deepEqual(
    plan.actions.map((x) => x.action),
    ["existing_slug", "existing_id", "existing_legacyRailsId", "existing_id"],
  );
  await run("--apply");
  await run("--undo");
  assert.deepEqual(await snapshot(), original);
});

void test("a post arriving after review blocks the insert and cannot be undone", async (t) => {
  const { run } = await review(t, [fixture(11)]);
  await db.query(
    "INSERT INTO egghead_ContentResource (id,type,createdById) VALUES ('rails-lesson-11','post','sample-creator')",
  );
  const original = await snapshot();
  assert.equal((await run("--apply")).actions[0]?.action, "existing_id");
  assert.equal((await run("--undo")).actions[0]?.action, "refused_changed");
  assert.deepEqual(await snapshot(), original);
});

void test("a failed link rolls back both resources but keeps the previous lesson", async (t) => {
  const { run } = await review(t, [fixture(12), fixture(13)]);
  await db.query(`CREATE TRIGGER fail_link BEFORE INSERT ON egghead_ContentResourceResource
    FOR EACH ROW BEGIN IF NEW.resourceOfId = 'rails-lesson-13' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture link failure'; END IF; END`);
  try {
    await assert.rejects(run("--apply"), /fixture link failure/);
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT id FROM egghead_ContentResource WHERE fields->>'$.legacyRailsId' IN ('12','13') ORDER BY id",
    );
    assert.deepEqual(
      rows.map((row) => row["id"]),
      ["rails-lesson-12", "rails-lesson-video-12"],
    );
  } finally {
    await db.query("DROP TRIGGER fail_link");
  }
  assert.deepEqual(
    (await run("--apply")).actions.map((x) => x.action),
    ["existing_id", "inserted"],
  );
  await run("--undo");
});

void test("undo refuses edited content, changed dates, missing stamps, edited links and new references", async (t) => {
  const { run } = await review(
    t,
    [14, 15, 16, 17, 18].map((id) => fixture(id)),
  );
  await run("--apply");
  await db.query(
    "UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.title','edited') WHERE id='rails-lesson-14'",
  );
  await db.query(
    "UPDATE egghead_ContentResource SET updatedAt=updatedAt + INTERVAL 1 MINUTE WHERE id='rails-lesson-video-15'",
  );
  await db.query(
    "UPDATE egghead_ContentResource SET fields=JSON_REMOVE(fields,'$.railsLessonImport') WHERE id='rails-lesson-16'",
  );
  await db.query(
    "UPDATE egghead_ContentResourceResource SET position=2 WHERE resourceOfId='rails-lesson-17'",
  );
  await db.query(
    "INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES ('other','rails-lesson-video-18')",
  );
  const original = await snapshot();
  const result = await run("--undo");
  assert.deepEqual(
    result.actions.map((x) => x.action),
    Array<string>(5).fill("refused_changed"),
  );
  assert.deepEqual(await snapshot(), original);
});
