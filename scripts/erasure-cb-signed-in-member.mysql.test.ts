// An old member who has signed in here and whom Rails still has goes by a direct request.
// Rails deletes them afterwards. The real pass, block writer and index load on MySQL,
// with made-up people.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  suppressionKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  EXPORT_CAPTURE_SKEW_MS,
  NO_BLOCKED_ROWS,
  legacyIdentityIndexReader,
  legacyIdentityIndexWriter,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  applyLegacyIdentityLoad,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import { schemaSql } from "./erasure-cb-reads";
import { inventory, queryRows } from "./erasure-cb-store";
import { sequence } from "./erasure-cb-sequence";
import { appendSuppressionHashes } from "./erasure-suppression-load";
import { key } from "./fixtures/erasure-cb/cli-fixture";
import {
  BYSTANDER,
  HERE,
  INDEX_KEY,
  deletedInRails,
  hash,
  inWorld,
  nobody,
  railsAccount,
  type Facts,
  type Fixture,
  type World,
} from "./fixtures/erasure-cb/without-rails-world";

const WAITING = "waiting@example.invalid";
const OTHER = "other@example.invalid";

/** The member, signed in shortly before they asked. Another member. And somebody else
 * who is blocked, and whose deletion nobody has settled. */
async function people(w: World, f: Fixture) {
  await w.db.query("ALTER TABLE egghead_ErasureSuppression ADD reErasedAt timestamp(3) NULL");
  await writeFile(f.schemaPath, await schemaSql(w.db, await inventory(w.db)));
  await member(w);
  await w.person("other", OTHER, "102");
  await w.person("waiting", WAITING, "103");
  await w.blockedByRails(WAITING);
  await w.listed(HERE, "101");
  await w.listed(OTHER, "102");
  await w.db.query(
    "INSERT INTO egghead_Session (sessionToken,userId,expires) VALUES ('s-other','other','2030-01-01')",
  );
  // What the daily check of the index compares with afterwards.
  assert.deepEqual(await w.seal(), []);
}
async function member(w: World) {
  await w.person("old", HERE, "101");
  await w.db.query("UPDATE egghead_User SET emailVerified = '2026-06-01 09:14:00' WHERE id='old'");
  await w.db.query(
    "INSERT INTO egghead_Session (sessionToken,userId,expires) VALUES ('s-old','old','2030-01-01')",
  );
}
/** A sign-in link that somebody asked for at this time. */
const link = (at: string) =>
  `INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES ('${HERE}','link','2026-06-09','${at}')`;
/** The evidence covers everybody the pass finds. */
const evidence = (facts = railsAccount("101")) =>
  [
    [HERE, facts],
    [WAITING, nobody],
  ] as const;

/** One whole load of the sign-up index, from an export taken after everything so far. */
async function load(w: World, address: string, digest: string) {
  const lines = [
    { railsUserId: 101, email: address },
    { railsUserId: 102, email: OTHER },
    { railsUserId: Number(BYSTANDER[0]), email: BYSTANDER[1] },
  ].map(({ railsUserId, email }) =>
    JSON.stringify({ railsUserId, email, hasLiveRailsSubscription: false }),
  );
  const plan = await planLegacyIdentityLoad(
    parseLegacyIdentityExport(lines.join("\n")),
    await legacyIdentityKey(INDEX_KEY),
    key,
  );
  return applyLegacyIdentityLoad(legacyIdentityIndexWriter(w.db), plan, {
    inputSha256: digest.repeat(64),
    startedAt: Date.now(),
    batchSize: 10,
    exportCapturedAt: Date.now() + EXPORT_CAPTURE_SKEW_MS + 60_000,
  });
}
/** Whom sign-in finds on the old site's last list. */
async function listedAt(w: World, email: string) {
  const reader = legacyIdentityIndexReader(w.db);
  const newest = await reader.newestCompletedRun();
  assert.ok(newest);
  const hmac = await legacyIdentityHmac(email, await legacyIdentityKey(INDEX_KEY));
  return (await reader.lookup(hmac, newest.seq)).map((hit) => hit.railsUserId);
}
const ids = async (w: World, table: "User" | "Session", column: "id" | "sessionToken") =>
  (await queryRows(w.db, `SELECT ${column} AS v FROM egghead_${table} ORDER BY v`)).map(
    (row) => row["v"],
  );

void test("signed in here and alive in Rails: they go, nobody else does, and Rails can delete them afterwards", () =>
  inWorld(async (w, f) => {
    await people(w, f);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, evidence());
    assert.equal((await w.dry({}, ["--native-preflight"])).expectedDeleteCount, 1);
    await w.block(requests);
    await w.given({ requests }, evidence());
    const plan = await w.dry();
    assert.deepEqual(plan.targets.map(({ group }) => group).toSorted(), [
      "delete",
      "erasure-time-unknown",
    ]);
    assert.equal(await w.apply(), 0);
    await w.left({ people: ["other", "waiting"], rows: [["102", OTHER]], marks: ["101"] });
    assert.deepEqual(await ids(w, "Session", "sessionToken"), ["s-other"]);

    // Rails deletes them, and its next list has the address as well.
    await appendSuppressionHashes(w.db, [await hash(HERE)]);
    assert.deepEqual(
      await queryRows(
        w.db,
        `SELECT source, liftedAt FROM egghead_ErasureSuppression WHERE hmac = '${await hash(HERE)}'`,
      ),
      [{ source: "cb_native_request", liftedAt: null }],
    );
    // The next load leaves them out, with the address Rails left or, before that, their own.
    const loads: [string, string][] = [
      ["user_101_0a1b2c3d@example.com", "d"],
      [HERE, "e"],
    ];
    await sequence(loads, async ([address, digest]) => {
      const { blocked } = await load(w, address, digest);
      assert.deepEqual(blocked, { ...NO_BLOCKED_ROWS, deletionMark: 1 });
      assert.deepEqual(await listedAt(w, address), []);
    });
    assert.deepEqual(await listedAt(w, OTHER), ["102"]);
    // A later run doesn't find them any more.
    await w.given({ requests: [] }, []);
    assert.deepEqual(await w.handoff([]), [await hash(WAITING)]);
  }));

void test("the index is loaded between the block and the delete: sign-in doesn't find them there any more, and they still go", () =>
  inWorld(async (w, f) => {
    await people(w, f);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.db.execute(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ?, lastErasureAppliedAt = 1 WHERE id = 1",
      [await suppressionKeyFingerprint(key)],
    );
    assert.deepEqual(await listedAt(w, HERE), ["101"]);
    // A link lifts a member's block only if the last list still has them (old-account.ts).
    const { blocked } = await load(w, HERE, "f");
    assert.deepEqual(blocked, { ...NO_BLOCKED_ROWS, otherBlock: 1 });
    assert.deepEqual(await listedAt(w, HERE), []);
    await w.given({ requests }, evidence());
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    assert.deepEqual(await ids(w, "User", "id"), ["other", "waiting"]);
    assert.deepEqual(
      await queryRows(
        w.db,
        "SELECT CAST(railsUserId AS CHAR) AS id FROM egghead_LegacyIdentityIndex ORDER BY railsUserId",
      ),
      [{ id: "102" }, { id: BYSTANDER[0] }],
    );
  }));

void test("they come back after the block: a later request of theirs takes its place, without a new block", () =>
  inWorld(async (w, f) => {
    await people(w, f);
    const back = evidence(railsAccount("101", { lastSignInAt: "2026-06-01T10:00:00.000Z" }));
    const first = [await w.request(HERE, { oldMember: true })];
    await w.block(first);
    await w.given({ requests: first }, back);
    assert.equal((await w.dry()).expectedDeleteCount, 0);
    const again = [
      await w.request(HERE, { oldMember: true, requestedAt: "2026-06-02T08:00:00.000Z" }),
    ];
    await w.given({ requests: again }, back);
    await assert.rejects(w.dry({}, ["--native-preflight"]), {
      code: "NATIVE_REQUEST_ALREADY_SUPPRESSED",
    });
    await assert.rejects(w.block(again), { code: "NATIVE_REQUEST_ALREADY_SUPPRESSED" });
    await w.given({ requests: again }, back);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: ["other", "waiting"], rows: [["102", OTHER]], marks: ["101"] });
  }));

void test("what they do between their request and the block, and what Rails has to say about them", () =>
  inWorld(async (w, f) => {
    await people(w, f);
    const requests = [await w.request(HERE, { oldMember: true })];
    /** What the preflight makes of them, after this statement and with these facts. */
    const answer = async (statement: string | null, facts?: Facts) => {
      await sequence(["Session", "VerificationToken", "ResourceProgress"], async (table) => {
        await w.db.query(`DELETE FROM egghead_${table}`);
      });
      await w.db.query("DELETE FROM egghead_User WHERE id = 'old'");
      await member(w);
      if (statement) await w.db.query(statement);
      await w.given({ requests }, evidence(facts));
      const { targets } = await w.dry({}, ["--native-preflight"]);
      const prefix = (await hash(HERE)).slice(0, 16);
      const mine = targets.find((target) => target.prefix === prefix);
      assert.ok(mine);
      return [mine.group, ...mine.blockers];
    };
    // An open session says nothing about when it was used, nor does an older link.
    assert.deepEqual(await answer(null), ["delete"]);
    assert.deepEqual(await answer(link("2026-06-01 09:13:00")), ["delete"]);
    // A link that somebody asked for since, opened or not, a sign-in, and a lesson.
    await sequence(
      [
        link("2026-06-01 10:00:00"),
        "UPDATE egghead_User SET emailVerified = '2026-06-01 10:00:00' WHERE id = 'old'",
        "INSERT INTO egghead_ResourceProgress (userId,resourceId,completedAt,createdAt,updatedAt,fields) VALUES ('old','lesson','2026-06-01 10:00:00','2026-06-01 10:00:00','2026-06-01 10:00:00','{}')",
      ],
      async (statement) => {
        assert.deepEqual(await answer(statement), ["returned"], statement);
      },
    );
    assert.deepEqual(
      await answer(null, railsAccount("101", { lastSignInAt: "2026-06-01T10:00:00.000Z" })),
      ["returned"],
    );
    // Rails deleted them first, has nobody there, or somebody else.
    await sequence(
      [railsAccount("101", deletedInRails), nobody, railsAccount("999")],
      async (facts) => {
        const mine = await answer(null, facts);
        assert.ok(mine.includes("NATIVE_REQUEST_INELIGIBLE"), JSON.stringify(mine));
      },
    );
  }));
