import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  assert.match(String(server[0]?.["version"]), /^8\.(?:0\.37|4\.\d+)(?:$|-)/);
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

void test("a different login requires explicit undo approval and fails on an absent batch", async (t) => {
  const original = await snapshot();
  assert.deepEqual(original, { resources: [], links: [] });
  const batch = await review(t, [fixture(30)]);
  const { run } = batch;
  const alternate = new URL(url);
  alternate.username = "sample_undo";
  alternate.password = randomUUID();
  await db.query("CREATE USER 'sample_undo'@'%' IDENTIFIED BY ?", [alternate.password]);
  try {
    await db.query("GRANT SELECT, DELETE ON rails_lessons_test.* TO 'sample_undo'@'%'");
    process.env["DATABASE_URL"] = alternate.href;
    await assert.rejects(run("--apply"), /mismatch/);
    assert.deepEqual(await snapshot(), original);
    process.env["DATABASE_URL"] = url;
    assert.equal((await run("--apply")).actions[0]?.action, "inserted");
    process.env["DATABASE_URL"] = alternate.href;
    const refused = importCli(batch, "--undo");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Login changed.*--allow-different-login/);
    const removed = importCli(batch, "--undo", "--allow-different-login");
    assert.equal(removed.status, 0);
    assert.match(removed.stderr, /"loginChanged":true[\s\S]*"action":"removed"/);
    const absent = importCli(batch, "--undo", "--allow-different-login");
    assert.equal(absent.status, 1);
    assert.match(absent.stderr, /"loginChanged":true[\s\S]*"action":"absent"/);
    assert.deepEqual(await snapshot(), original);
  } finally {
    process.env["DATABASE_URL"] = url;
    await db.query("DROP USER 'sample_undo'@'%'");
  }
});

void test("repeatable private plan, missing video, wrong hash, database and changed source write nothing", async (t) => {
  const original = await snapshot();
  const { plan, args, source, run } = await review(t, [fixture(1), { ...fixture(2), video: null }]);
  assert.deepEqual(
    plan.actions.map((x) => x.action),
    ["insert", "missing_mux"],
  );
  const json = await readFile(`${source}.plan.json`, "utf8");
  assert.equal(sha256(json), plan.planSha256);
  assert.equal(json.includes(fixture(1).video.muxPlaybackId), false);
  assert.deepEqual(await runImport([...args, "--dry-run"]), plan);
  await assert.rejects(run("--apply", "a".repeat(64)), /mismatch/);
  await assert.rejects(run("--apply", plan.planSha256, "other"), /mismatch/);
  // Same count, same actions, same mapped rows, different input bytes.
  await writeFile(
    source,
    (await readFile(source, "utf8")).replace("Example lesson", "Example lesson "),
  );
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
  await reject({ video: { muxPlaybackId: "bad" } });
  await reject({ access: "free", isPro: false, body: fixture(3).video.muxPlaybackId });
  assert.deepEqual(await snapshot(), original);
});

void test("stamps all three rows, repeats without writes and reverses only the approved batch", async (t) => {
  const original = await snapshot();
  const { plan, run } = await review(t, [fixture(5), { ...fixture(6), video: {} }]);
  assert.deepEqual(
    (await run("--apply")).actions.map((x) => x.action),
    ["inserted", "missing_mux"],
  );
  const [stamps] = await db.query<
    Array<
      RowDataPacket & {
        kind: string;
        stamp: {
          legacyRailsId?: number;
          legacyRailsLessonId?: number;
          railsLessonImport: { planSha256: string };
        };
      }
    >
  >(`
    SELECT type AS kind, fields AS stamp FROM egghead_ContentResource
    UNION ALL SELECT 'link', metadata FROM egghead_ContentResourceResource`);
  assert.equal(stamps.length, 3);
  for (const row of stamps) {
    if (row.kind === "videoResource") {
      assert.equal(row.stamp.legacyRailsLessonId, 5);
      assert.equal(Object.hasOwn(row.stamp, "legacyRailsId"), false);
    } else assert.equal(row.stamp.legacyRailsId, 5);
    assert.equal(row.stamp.railsLessonImport.planSha256, plan.planSha256);
  }
  const imported = await snapshot();
  const collision = await review(t, [{ ...fixture(50, "free"), video: fixture(5).video }]);
  assert.equal(collision.plan.actions[0]?.action, "existing_playback");
  await collision.run("--apply");
  const replay = await run("--apply");
  assert.equal(replay.actions[0]?.action, "already_imported");
  assert.equal(replay.failed, false);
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
    ('rails-lesson-video-10', 'videoResource', 'sample-creator', '{}'),
    ('old-video','videoResource','sample-creator','{"legacyRailsLessonId":19}'),
    ('old-video-user','post','sample-creator','{"videoResourceId":"old-video"}'),
    ('old-post','post','sample-creator','{"eggheadLessonId":"20"}'),
    ('old-lesson','lesson','sample-creator','{"legacySourceId":21}')`);
  const original = await snapshot();
  const { plan, run } = await review(
    t,
    [7, 8, 9, 10, 19, 20, 21, 22].map((id) => fixture(id)),
  );
  assert.deepEqual(
    plan.actions.map((x) => x.action),
    [
      "existing_slug",
      "existing_id",
      "existing_legacyRailsId",
      "existing_id",
      "existing_legacyRailsId",
      "existing_legacyRailsId",
      "existing_legacyRailsId",
      "insert",
    ],
  );
  const applied = await run("--apply");
  assert.equal(applied.failed, false);
  assert.equal(applied.actions.at(-1)?.action, "inserted");
  assert.equal((await run("--undo")).actions.at(-1)?.action, "removed");
  assert.deepEqual(await snapshot(), original);
});

void test("the own number of a podcast or success story is no lesson's", async (t) => {
  await db.query(`INSERT INTO egghead_ContentResource (id, type, createdById, fields) VALUES
    ('podcast', 'post', 'sample-creator', '{"postType":"podcast","legacySourceId":41}'),
    ('story', 'post', 'sample-creator', '{"postType":"success-story","legacySourceId":"42"}'),
    ('talk', 'post', 'sample-creator', '{"postType":"talk","legacySourceId":43}'),
    ('untyped', 'post', 'sample-creator', '{"legacySourceId":44}'),
    ('unknown', 'post', 'sample-creator', '{"postType":"other","legacySourceId":45}'),
    ('numbered-podcast', 'post', 'sample-creator',
      '{"postType":"podcast","legacySourceId":47,"eggheadLessonId":46}'),
    ('own-type', 'lesson', 'sample-creator', '{"postType":"podcast","legacySourceId":48}')`);
  const original = await snapshot();
  const { plan, run } = await review(
    t,
    [41, 42, 43, 44, 45, 46, 48].map((id) => fixture(id)),
  );
  const refused = Array<string>(5).fill("existing_legacyRailsId");
  assert.deepEqual(
    plan.actions.map((x) => x.action),
    ["insert", "insert", ...refused],
  );
  const applied = await run("--apply");
  assert.equal(applied.failed, false);
  assert.deepEqual(
    applied.actions.map((x) => x.action),
    ["inserted", "inserted", ...refused],
  );
  assert.deepEqual(
    (await run("--apply")).actions.map((x) => x.action),
    ["already_imported", "already_imported", ...refused],
  );
  assert.deepEqual(
    (await run("--undo")).actions.slice(0, 2).map((x) => x.action),
    ["removed", "removed"],
  );
  assert.deepEqual(await snapshot(), original);
});

const videoOf = (railsId: number) => ({
  legacyRailsLessonId: railsId,
  muxPlaybackId: fixture(railsId).video.muxPlaybackId,
});
const outcomes = (free: string) => [
  [51, free],
  ...[52, 53, 54, 55, 56, 57, 58].map((id) => [id, "existing_legacyRailsId"]),
  [59, free],
  [60, "existing_playback"],
];
const seenFrom51 = (actions: ReadonlyArray<{ line: number; action: string }>) =>
  actions.map((entry) => [entry.line + 50, entry.action]);

void test("a video row that nothing uses takes neither the lesson's number nor its film", async (t) => {
  const row = async (id: string, type: string, fields: object) =>
    db.query(
      "INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES (?,?,'sample-creator',?)",
      [id, type, JSON.stringify(fields)],
    );
  const link = async (parent: string, child: string, deletedAt: string | null = null) =>
    db.query(
      "INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId,deletedAt) VALUES (?,?,?)",
      [parent, child, deletedAt],
    );
  await row("loose-51", "videoResource", videoOf(51));
  await row("linked-52", "videoResource", videoOf(52));
  await link("user", "linked-52");
  await row("unlinked-53", "videoResource", videoOf(53));
  await link("user", "unlinked-53", "2026-01-01 00:00:00");
  await row("parent-54", "videoResource", videoOf(54));
  await link("parent-54", "part");
  await row("named-55", "videoResource", videoOf(55));
  await row("names-55", "post", { videoResourceId: "Named-55" });
  await row("loose-lesson-56", "lesson", videoOf(56));
  await row("loose-post-57", "post", videoOf(57));
  await row("loose-58", "videoResource", videoOf(58));
  await row("used-58", "videoResource", videoOf(58));
  await link("user", "used-58");
  // Used or not, only the film is the same here.
  await row("loose-film-59", "videoResource", { muxPlaybackId: videoOf(59).muxPlaybackId });
  await row("used-film-60", "videoResource", { muxPlaybackId: videoOf(60).muxPlaybackId });
  await link("user", "used-film-60");
  const original = await snapshot();

  const { plan, run } = await review(
    t,
    [51, 52, 53, 54, 55, 56, 57, 58, 59, 60].map((id) => fixture(id)),
  );
  assert.deepEqual(seenFrom51(plan.actions), outcomes("insert"));
  const applied = await run("--apply");
  assert.equal(applied.failed, false);
  assert.deepEqual(seenFrom51(applied.actions), outcomes("inserted"));
  assert.deepEqual(seenFrom51((await run("--apply")).actions), outcomes("already_imported"));
  assert.deepEqual(seenFrom51((await run("--undo")).actions), outcomes("removed"));
  assert.deepEqual(await snapshot(), original);
});

void test("a video that gets a user after the review blocks the insert", async (t) => {
  await db.query(
    "INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('loose-61','videoResource','sample-creator','{\"legacyRailsLessonId\":61}')",
  );
  const batch = await review(t, [fixture(61)]);
  assert.equal(batch.plan.actions[0]?.action, "insert");
  await db.query(
    "INSERT INTO egghead_ContentResourceResource (resourceOfId,resourceId) VALUES ('user','loose-61')",
  );
  const original = await snapshot();
  const applied = await batch.run("--apply");
  assert.equal(applied.actions[0]?.action, "existing_legacyRailsId");
  assert.equal(applied.failed, true);
  assert.deepEqual(await snapshot(), original);
});

void test("a post arriving after review blocks the insert and cannot be undone", async (t) => {
  const batch = await review(t, [fixture(11)]);
  await db.query(
    "INSERT INTO egghead_ContentResource (id,type,createdById) VALUES ('rails-lesson-11','post','sample-creator')",
  );
  const original = await snapshot();
  const conflict = importCli(batch, "--apply");
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /"line":1,"action":"existing_id"/);
  assert.equal((await batch.run("--undo")).actions[0]?.action, "refused_changed");
  assert.deepEqual(await snapshot(), original);
});

function importCli(
  batch: Awaited<ReturnType<typeof prepare>>,
  mode: "--apply" | "--undo",
  ...flags: string[]
) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "scripts/rails-lessons-import.ts",
      ...batch.args,
      mode,
      ...flags,
      "--expect-plan",
      batch.plan.planSha256,
      "--confirm-database",
      "rails_lessons_test",
    ],
    { encoding: "utf8" },
  );
}

void test("a failed link rolls back both resources but keeps the previous lesson", async (t) => {
  const batch = await review(t, [fixture(12), fixture(13)]);
  const { run } = batch;
  await db.query(`CREATE TRIGGER fail_link BEFORE INSERT ON egghead_ContentResourceResource
    FOR EACH ROW BEGIN IF NEW.resourceOfId = 'rails-lesson-13' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'fixture link failure'; END IF; END`);
  try {
    const failure = importCli(batch, "--apply");
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /"line":1,"action":"inserted"[\s\S]*failed on line 2/);
    assert.equal(failure.stderr.includes(fixture(13).video.muxPlaybackId), false);
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT id FROM egghead_ContentResource WHERE fields->>'$.legacyRailsLessonId' IN ('12','13') ORDER BY id",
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
    ["already_imported", "inserted"],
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

void test("existing progress prevents insertion and later progress prevents undo", async (t) => {
  await db.query(
    "INSERT INTO egghead_ResourceProgress (userId,resourceId) VALUES ('sample-learner','rails-lesson-23')",
  );
  const batch = await review(t, [fixture(23), fixture(24)]);
  assert.equal(batch.plan.actions[0]?.action, "existing_reference");
  assert.equal((await batch.run("--apply")).actions[1]?.action, "inserted");
  await db.query(
    "INSERT INTO egghead_ResourceProgress (userId,resourceId) VALUES ('sample-learner','rails-lesson-24')",
  );
  const beforeUndo = await snapshot();
  const result = await batch.run("--undo");
  assert.equal(result.actions[1]?.action, "refused_referenced");
  assert.equal(result.failed, true);
  assert.deepEqual(await snapshot(), beforeUndo);
});

void test("free review lists only planned inserts and public text cannot name an existing video", async (t) => {
  await db.query(
    "INSERT INTO egghead_ResourceProgress (userId,resourceId) VALUES ('sample-learner','rails-lesson-31')",
  );
  const batch = await review(t, [
    fixture(25),
    fixture(26, "free"),
    fixture(31, "free"),
    { ...fixture(27, "free"), video: null },
  ]);
  assert.equal(batch.plan.mode, "dry-run");
  assert.deepEqual(batch.plan.summary, { free: 1, paid: 1, freeRailsIds: [26] });
  assert.equal(JSON.stringify(batch.plan).includes(fixture(25).video.muxPlaybackId), false);
  await db.query(
    "INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ('prior-video','videoResource','sample-creator',?)",
    [JSON.stringify(fixture(28).video)],
  );
  await writeFile(
    batch.source,
    JSON.stringify({ ...fixture(29, "free"), summary: fixture(28).video.muxPlaybackId }),
  );
  await assert.rejects(runImport(batch.args), /public text on line 1/);
});

void test("an edited title makes a stamped retry fail without overwriting the edit", async (t) => {
  const batch = await review(t, [fixture(32)]);
  await batch.run("--apply");
  await db.query(
    "UPDATE egghead_ContentResource SET fields=JSON_SET(fields,'$.title','edited'), updatedAt=updatedAt WHERE id='rails-lesson-32'",
  );
  const edited = await snapshot();
  const retry = importCli(batch, "--apply");
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /"line":1,"action":"already_imported_changed"/);
  assert.deepEqual(await snapshot(), edited);
});

void test("a soft-deleted lesson makes a stamped retry fail without restoring it", async (t) => {
  const batch = await review(t, [fixture(33)]);
  await batch.run("--apply");
  await db.query(
    "UPDATE egghead_ContentResource SET deletedAt=NOW(), updatedAt=updatedAt WHERE id='rails-lesson-33'",
  );
  const deleted = await snapshot();
  const retry = importCli(batch, "--apply");
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /"line":1,"action":"already_imported_changed"/);
  assert.deepEqual(await snapshot(), deleted);
});
