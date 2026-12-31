// The legacy identity index erasure policy in the CB erasure pass (CB sign-up
// slice 1's index). Split from erasure-cb-cli.test.ts so it runs beside it.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { sealPlan, openPlan, type CliDependencies } from "./erasure-cb-pass";
import { sha } from "./erasure-cb-model";
import { inventory, queryRows } from "./erasure-cb-store";
import { schemaSql } from "./erasure-cb-reads";
import { sequence } from "./erasure-cb-sequence";
import { railsEvidenceSchema } from "./erasure-cb-evidence";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
  suppressionKeyFingerprint,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  EXPORT_CAPTURE_SKEW_MS,
  legacyIdentityIndexWriter,
  NO_BLOCKED_ROWS,
  legacyIdentityRunId,
} from "../apps/web/src/signup/legacy-identity-index";
import {
  applyLegacyIdentityLoad,
  parseLegacyIdentityExport,
  planLegacyIdentityLoad,
} from "../apps/web/src/signup/legacy-identity-load";
import { LEGACY_INDEX_ROTATION_PURGE_SQL } from "./erasure-cb-legacy-index";
import { emptyHttp, runCli, key, fixture, setup } from "./fixtures/erasure-cb/cli-fixture";
import { sealEvidence } from "./fixtures/erasure-cb/rails-evidence";

// --- The legacy identity index erasure policy (CB sign-up slice 1's index) ---
// Index keys are synthetic 32-byte hex; neither equals the suppression key.
const INDEX_KEY_A = "a1".repeat(32);
const INDEX_KEY_B = "b2".repeat(32);
const indexKey = (hex: string) => legacyIdentityKey({ EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: hex });
const indexHmac = async (email: string, hex: string) =>
  legacyIdentityHmac(email, await indexKey(hex));
const indexFingerprint = async (hex: string) => legacyIdentityKeyFingerprint(await indexKey(hex));
type IndexFixture = Awaited<ReturnType<typeof setup>>;
/** Applies the reviewed migration file and re-pins the fixture's schema file to it. */
async function addLegacyIndex(f: IndexFixture) {
  const statements = (
    await readFile(
      new URL("../apps/web/src/signup/migrations/0001-legacy-identity-index.sql", import.meta.url),
      "utf8",
    )
  )
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  await sequence(statements, async (statement) => {
    await f.db.query(statement);
  });
  await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
}
/** The same for a test that runs the real loader. It reads a column which the live block
 * list has and this fixture's doesn't. */
async function addLoaderTables(f: IndexFixture) {
  await f.db.query("ALTER TABLE egghead_ErasureSuppression ADD reErasedAt timestamp(3) NULL");
  await addLegacyIndex(f);
}
/** One loader run and its rows, written as the loader would leave them. */
async function loadIndexRun(
  f: IndexFixture,
  input: {
    runId: string;
    keyHex: string;
    completed: boolean;
    rows: readonly { emailHmac: string; railsUserId: string }[];
  },
) {
  await f.db.execute(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId,inputSha256,rowCount,startedAt,startedDbAt,completedAt,abandonedAt,keyFingerprint) VALUES (?,?,?,1,UTC_TIMESTAMP(3),?,NULL,?)",
    [
      input.runId,
      "c".repeat(64),
      input.rows.length,
      input.completed ? Date.now() : null,
      await indexFingerprint(input.keyHex),
    ],
  );
  const seq = z
    .union([z.number(), z.string()])
    .parse(
      (
        await queryRows(f.db, "SELECT seq FROM egghead_LegacyIdentityIndexRun WHERE runId=?", [
          input.runId,
        ])
      )[0]?.["seq"],
    );
  await sequence([...input.rows], async (row) => {
    await f.db.execute(
      "INSERT INTO egghead_LegacyIdentityIndex (emailHmac,railsUserId,hasLiveRailsSubscription,refreshedAt,sourceRunId,sourceRunSeq) VALUES (?,?,0,1,?,?)",
      [row.emailHmac, row.railsUserId, input.runId, seq],
    );
  });
}
const indexRows = async (f: IndexFixture) =>
  (
    await queryRows(
      f.db,
      "SELECT emailHmac, CAST(railsUserId AS CHAR) AS railsUserId FROM egghead_LegacyIdentityIndex ORDER BY railsUserId, emailHmac",
    )
  ).map((row) => {
    const { railsUserId, emailHmac } = z
      .object({ railsUserId: z.string(), emailHmac: z.string() })
      .parse(row);
    return `${railsUserId}:${emailHmac}`;
  });
const markerRows = async (f: IndexFixture) =>
  (
    await queryRows(
      f.db,
      "SELECT railsIdHmac, keyFingerprint FROM egghead_LegacyIdentityErasure ORDER BY railsIdHmac",
    )
  ).map((row) => {
    const { railsIdHmac, keyFingerprint } = z
      .object({ railsIdHmac: z.string(), keyFingerprint: z.string() })
      .parse(row);
    return `${railsIdHmac}:${keyFingerprint}`;
  });
/** The lock row's erasure stamp, and a capture time just past it plus the skew bound. */
const erasureStamp = async (f: IndexFixture) =>
  Number(
    z
      .union([z.string(), z.number()])
      .parse(
        (
          await queryRows(
            f.db,
            "SELECT CAST(lastErasureAppliedAt AS CHAR) AS at FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
          )
        )[0]?.["at"],
      ),
  );
const capturedAfterErasure = async (f: IndexFixture) =>
  (await erasureStamp(f)) + EXPORT_CAPTURE_SKEW_MS + 1;
const targetExists = async (f: IndexFixture) =>
  (await queryRows(f.db, "SELECT COUNT(*) AS n FROM egghead_User WHERE id='target'"))[0]?.["n"];
const indexEnv = (f: IndexFixture, hex = INDEX_KEY_A) => ({
  ...f.env,
  EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: hex,
});
const bindRailsId = (f: IndexFixture, railsUserId: string) =>
  f.db.execute("UPDATE egghead_User SET fields=? WHERE id='target'", [
    JSON.stringify({ legacyRailsUserId: railsUserId }),
  ]);
const dryWith = async (f: IndexFixture, env: NodeJS.ProcessEnv) =>
  runCli([...f.args, "--out", f.out], env, { http: f.http, emit: f.emit });
const indexReceipt = async (f: IndexFixture) =>
  z
    .object({
      legacyIdentityIndex: z.string(),
      tables: z.record(z.string(), z.object({ delete: z.number(), anonymize: z.number() })),
      targets: z.array(
        z.object({
          tables: z.record(z.string(), z.object({ delete: z.number(), anonymize: z.number() })),
        }),
      ),
    })
    .parse(JSON.parse(await readFile(f.out, "utf8")));

void test("legacy index absent: the pass runs unchanged before the DDL, with no index key", async () =>
  fixture(async (f) => {
    await f.dry();
    const receipt = await indexReceipt(f);
    assert.equal(receipt.legacyIdentityIndex, "absent");
    assert.equal(receipt.tables["egghead_LegacyIdentityIndex"], undefined);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http: f.http, emit: f.emit }), 0);
    assert.equal(await targetExists(f), 0);
  }));

/** Somebody deleted earlier: nobody has to be asked about a row they still have. */
const deletedBefore = async (f: IndexFixture, railsUserId: string) => {
  const marker = await legacyRailsIdMarker(railsUserId, await indexKey(INDEX_KEY_A));
  const fingerprint = await indexFingerprint(INDEX_KEY_A);
  await f.db.execute(
    "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
    [marker, fingerprint],
  );
  return `${marker}:${fingerprint}`;
};
const blockersOf = async (f: IndexFixture) =>
  z
    .object({ targets: z.array(z.object({ blockers: z.array(z.string()) })) })
    .parse(JSON.parse(await readFile(f.out, "utf8")))
    .targets.flatMap((target) => target.blockers);

void test("legacy index: deletes by Rails id, by index-key HMAC and both; sealed counts; zero-row readback; value-free", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const current = await indexHmac("erase@example.invalid", INDEX_KEY_A);
    const old = await indexHmac("old-address@example.invalid", INDEX_KEY_A);
    const bystander = await indexHmac("clean@example.invalid", INDEX_KEY_A);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: current, railsUserId: "777" }, // both
        { emailHmac: old, railsUserId: "777" }, // Rails id only: an old address
        { emailHmac: current, railsUserId: "888" }, // HMAC only: somebody deleted before
        { emailHmac: bystander, railsUserId: "999" }, // someone else: kept
      ],
    });
    const before = await deletedBefore(f, "888");
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const receipt = await indexReceipt(f);
    assert.equal(receipt.legacyIdentityIndex, "keyed");
    assert.deepEqual(receipt.tables["egghead_LegacyIdentityIndex"], { delete: 3, anonymize: 0 });
    assert.deepEqual(receipt.targets[0]?.tables["egghead_LegacyIdentityIndex"], {
      delete: 3,
      anonymize: 0,
    });
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: f.http, emit: f.emit }), 0);
    assert.deepEqual(await indexRows(f), [`999:${bystander}`]);
    const marker = await legacyRailsIdMarker("777", await indexKey(INDEX_KEY_A));
    assert.deepEqual(
      await markerRows(f),
      [`${marker}:${await indexFingerprint(INDEX_KEY_A)}`, before].toSorted(),
    );
    const journal = await readFile(path.join(f.dir, "apply.jsonl"), "utf8");
    assert.ok(journal.includes("clean_readback"));
    // Counts only: no digest, key or fingerprint in the receipt or the journal.
    const fingerprint = await indexFingerprint(INDEX_KEY_A);
    for (const text of [await readFile(f.out, "utf8"), journal])
      for (const secret of [current, old, bystander, marker, INDEX_KEY_A, fingerprint])
        assert.equal(text.includes(secret), false);
  }));

void test("legacy index: with no Rails id known, the HMAC alone still deletes the subject's rows", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    const current = await indexHmac("erase@example.invalid", INDEX_KEY_A);
    const other = await indexHmac("other@example.invalid", INDEX_KEY_A);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: current, railsUserId: "555" },
        { emailHmac: other, railsUserId: "555" },
      ],
    });
    // Unmarked, 555 could be anybody and would hold, as in B1 below.
    const before = await deletedBefore(f, "555");
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    assert.deepEqual((await indexReceipt(f)).tables["egghead_LegacyIdentityIndex"], {
      delete: 1,
      anonymize: 0,
    });
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: f.http, emit: f.emit }), 0);
    // Rails id 555 was never bound to this CB user, so its other address is not this subject's.
    assert.deepEqual(await indexRows(f), [`555:${other}`]);
    assert.deepEqual(await markerRows(f), [before]);
  }));

void test("legacy index custody: rows need the key, and the key must match every stored generation", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const current = await indexHmac("erase@example.invalid", INDEX_KEY_A);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [{ emailHmac: current, railsUserId: "777" }],
    });
    const before = await indexRows(f);
    const refused = async (env: NodeJS.ProcessEnv, code: RegExp) => {
      await assert.rejects(dryWith(f, env), code);
      await assert.rejects(readFile(f.out, "utf8"));
      assert.deepEqual(await indexRows(f), before);
      assert.equal(await targetExists(f), 1);
    };
    await refused(f.env, /^ErasureError: LEGACY_INDEX_KEY_MISSING$/);
    await refused(indexEnv(f, ""), /^ErasureError: LEGACY_INDEX_KEY_MISSING$/);
    await refused(indexEnv(f, "not-a-key"), /^ErasureError: LEGACY_INDEX_KEY_INVALID$/);
    await refused(indexEnv(f, INDEX_KEY_B), /^ErasureError: LEGACY_INDEX_KEY_MISMATCH$/);
    // A newest completed run under another key, even one that wrote no row.
    await loadIndexRun(f, { runId: "run-b-empty", keyHex: INDEX_KEY_B, completed: true, rows: [] });
    await refused(indexEnv(f), /^ErasureError: LEGACY_INDEX_KEY_MISMATCH$/);
    await f.db.execute("DELETE FROM egghead_LegacyIdentityIndexRun WHERE runId='run-b-empty'");
    // Mixed generations: one stale row from a rotated key hides from the HMAC delete.
    const rotated = await indexHmac("erase@example.invalid", INDEX_KEY_B);
    await loadIndexRun(f, {
      runId: "run-b",
      keyHex: INDEX_KEY_B,
      completed: false,
      rows: [{ emailHmac: rotated, railsUserId: "4242" }],
    });
    const mixed = await indexRows(f);
    await assert.rejects(dryWith(f, indexEnv(f)), /^ErasureError: LEGACY_INDEX_KEY_MISMATCH$/);
    // A row whose run is unknown cannot be attributed to any key.
    await f.db.execute("DELETE FROM egghead_LegacyIdentityIndexRun WHERE runId='run-b'");
    await assert.rejects(dryWith(f, indexEnv(f)), /^ErasureError: LEGACY_INDEX_ROW_RUN_UNKNOWN$/);
    assert.deepEqual(await indexRows(f), mixed);
    assert.equal(await targetExists(f), 1);
    // The rotation purge, under the loader lock, keeps only the newest completed key's rows.
    await loadIndexRun(f, {
      runId: "run-b-stale",
      keyHex: INDEX_KEY_B,
      completed: false,
      rows: [{ emailHmac: rotated, railsUserId: "4343" }],
    });
    await f.db.beginTransaction();
    await f.db.query("SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE");
    await f.db.query(LEGACY_INDEX_ROTATION_PURGE_SQL);
    await f.db.commit();
    assert.deepEqual(await indexRows(f), before);
    assert.equal(await dryWith(f, indexEnv(f)), 0);
    // A marker of another key generation would stop fencing: refuse until rotated.
    await f.db.execute(
      "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
      ["e".repeat(64), await indexFingerprint(INDEX_KEY_B)],
    );
    await assert.rejects(dryWith(f, indexEnv(f)), /^ErasureError: LEGACY_INDEX_KEY_MISMATCH$/);
    await f.db.query("DROP TABLE egghead_LegacyIdentityErasure");
    await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
    await assert.rejects(
      dryWith(f, indexEnv(f)),
      /^ErasureError: LEGACY_INDEX_MARKER_TABLE_MISSING$/,
    );
  }));

for (const [table, code] of [
  ["Index", "LEGACY_INDEX_TABLE_MISSING"],
  ["IndexRun", "LEGACY_INDEX_RUN_TABLE_MISSING"],
  ["IndexLock", "LEGACY_INDEX_LOCK_TABLE_MISSING"],
  ["Erasure", "LEGACY_INDEX_MARKER_TABLE_MISSING"],
] as const)
  void test(`a lost index table deletes nobody: only egghead_LegacyIdentity${table} is gone`, async () =>
    fixture(async (f) => {
      await addLegacyIndex(f);
      await bindRailsId(f, "777");
      await f.db.query(`DROP TABLE egghead_LegacyIdentity${table}`);
      await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
      await assert.rejects(dryWith(f, indexEnv(f)), { message: code });
      assert.equal(await targetExists(f), 1);
    }));

void test("a lost index table deletes nobody: any one table that is left says there was an index", async () => {
  const all = ["IndexRun", "IndexLock", "Erasure"];
  await sequence(all, async (left) =>
    fixture(async (f) => {
      await addLegacyIndex(f);
      const gone = ["Index", ...all.filter((table) => table !== left)];
      await f.db.query(
        `DROP TABLE ${gone.map((table) => `egghead_LegacyIdentity${table}`).join(", ")}`,
      );
      await writeFile(f.schemaPath, await schemaSql(f.db, await inventory(f.db)));
      await assert.rejects(dryWith(f, indexEnv(f)), { message: "LEGACY_INDEX_TABLE_MISSING" });
    }),
  );
});

void test("legacy index markers: an erasure before any load needs the key, records the Rails id, and a stale export is then withheld", async () =>
  fixture(async (f) => {
    await addLoaderTables(f);
    await bindRailsId(f, "777");
    // Tables present, no rows: still no key, no erasure (it must write a marker).
    await assert.rejects(dryWith(f, f.env), /^ErasureError: LEGACY_INDEX_KEY_MISSING$/);
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const receipt = z
      .object({
        legacyIndexMarkers: z.number(),
        targets: z.array(z.object({ legacyIndexMarkers: z.number() })),
      })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(receipt.legacyIndexMarkers, 1);
    assert.equal(receipt.targets[0]?.legacyIndexMarkers, 1);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: f.http, emit: f.emit }), 0);
    const indexKeyA = await indexKey(INDEX_KEY_A);
    const marker = await legacyRailsIdMarker("777", indexKeyA);
    assert.deepEqual(await markerRows(f), [`${marker}:${await indexFingerprint(INDEX_KEY_A)}`]);
    // Value-free: the marker digest is in no receipt or journal line.
    for (const text of [
      await readFile(f.out, "utf8"),
      await readFile(path.join(f.dir, "apply.jsonl"), "utf8"),
    ])
      assert.equal(text.includes(marker), false);
    // An export captured after the erasure still lists the erased Rails user, under
    // the address Rails scrambled: only the marker recognises it.
    const plan = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(
        [
          {
            railsUserId: 777,
            email: "scrambled-7f3a@deleted.invalid",
            hasLiveRailsSubscription: false,
          },
          { railsUserId: 999, email: "clean@example.invalid", hasLiveRailsSubscription: false },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      ),
      indexKeyA,
      key,
    );
    const result = await applyLegacyIdentityLoad(legacyIdentityIndexWriter(f.db), plan, {
      inputSha256: "d".repeat(64),
      startedAt: Date.now(),
      batchSize: 10,
      exportCapturedAt: await capturedAfterErasure(f),
    });
    assert.equal(result.erasedWithheld, 1);
    assert.deepEqual(
      (await indexRows(f)).map((row) => row.split(":")[0]),
      ["999"],
    );
  }));

for (const [whose, railsUserId, code] of [
  ["the person's own", "777", /^ErasureError: DELETE_SET_DRIFT$/],
  ["another account's", "4242", /^ErasureError: NOTHING_DELETABLE$/],
] as const)
  void test(`legacy index: ${whose} loader row landing after the dry run refuses apply, deleting nothing`, async () =>
    fixture(async (f) => {
      await addLegacyIndex(f);
      await bindRailsId(f, "777");
      const current = await indexHmac("erase@example.invalid", INDEX_KEY_A);
      await loadIndexRun(f, {
        runId: "run-a",
        keyHex: INDEX_KEY_A,
        completed: true,
        rows: [{ emailHmac: current, railsUserId: "777" }],
      });
      const env = indexEnv(f);
      assert.equal(await dryWith(f, env), 0);
      await loadIndexRun(f, {
        runId: "run-a2",
        keyHex: INDEX_KEY_A,
        completed: false,
        rows: [
          {
            emailHmac:
              railsUserId === "777"
                ? await indexHmac("old-address@example.invalid", INDEX_KEY_A)
                : current,
            railsUserId,
          },
        ],
      });
      const before = await indexRows(f);
      const apply = await f.applyArgs();
      await assert.rejects(runCli(apply.argv, env, { http: f.http, emit: f.emit }), code);
      assert.equal(await targetExists(f), 1);
      assert.deepEqual(await indexRows(f), before);
    }));

void test("legacy index: the apply transaction holds the loader's lock until commit", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: await indexHmac("erase@example.invalid", INDEX_KEY_A), railsUserId: "777" },
      ],
    });
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    let probed = false;
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, env, {
        http: f.http,
        emit: f.emit,
        beforeMutations: async () => {
          // A loader batch takes this row first; mid-apply it must not get it.
          await f.db.query("SET SESSION innodb_lock_wait_timeout = 1");
          await assert.rejects(
            f.db.query("SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE"),
            /Lock wait timeout/,
          );
          probed = true;
        },
      }),
      0,
    );
    assert.ok(probed);
    assert.deepEqual(await indexRows(f), []);
  }));

void test("legacy index: a row re-added after commit fails the zero-row readback", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const current = await indexHmac("erase@example.invalid", INDEX_KEY_A);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [{ emailHmac: current, railsUserId: "777" }],
    });
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, env, {
        http: f.http,
        emit: f.emit,
        beforeRead: async (phase) => {
          if (phase !== "deleted-readback") return;
          // A loader resurrection by Rails id alone, under a new address.
          await loadIndexRun(f, {
            runId: "run-late",
            keyHex: INDEX_KEY_A,
            completed: false,
            rows: [
              {
                emailHmac: await indexHmac("new-address@example.invalid", INDEX_KEY_A),
                railsUserId: "777",
              },
            ],
          });
        },
      }),
      /^ErasureError: LEGACY_INDEX_READBACK_FAILED$/,
    );
    assert.equal(await targetExists(f), 0);
  }));

void test("legacy index fence: a foreign-generation index row or marker landing after the custody check refuses inside the transaction", async () => {
  await sequence(["index-row", "marker"] as const, (scenario) =>
    fixture(async (f) => {
      await addLegacyIndex(f);
      await bindRailsId(f, "777");
      const current = await indexHmac("erase@example.invalid", INDEX_KEY_A);
      await loadIndexRun(f, {
        runId: "run-a",
        keyHex: INDEX_KEY_A,
        completed: true,
        rows: [{ emailHmac: current, railsUserId: "777" }],
      });
      const env = indexEnv(f);
      assert.equal(await dryWith(f, env), 0);
      const apply = await f.applyArgs();
      await assert.rejects(
        runCli(apply.argv, env, {
          http: f.http,
          emit: f.emit,
          // After the pass's custody check, before its transaction: a loader writes.
          beforeTransaction: async () => {
            if (scenario === "index-row")
              await loadIndexRun(f, {
                runId: "run-late",
                keyHex: INDEX_KEY_B,
                completed: false,
                rows: [{ emailHmac: current, railsUserId: "4242" }],
              });
            else
              await f.db.execute(
                "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
                ["e".repeat(64), await indexFingerprint(INDEX_KEY_B)],
              );
          },
        }),
        /^ErasureError: LEGACY_INDEX_KEY_MISMATCH$/,
      );
      assert.equal(await targetExists(f), 1);
      assert.equal((await indexRows(f)).length, scenario === "index-row" ? 2 : 1);
    }),
  );
});

void test("legacy index: readback-only continuation proves zero index rows and every marker from the sealed plan", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: await indexHmac("erase@example.invalid", INDEX_KEY_A), railsUserId: "777" },
      ],
    });
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const apply = await f.applyArgs();
    let injected = false;
    // A slow deleted-readback leaves the run pending, sealed for a later readback.
    assert.equal(
      await runCli(apply.argv, env, {
        http: f.http,
        emit: f.emit,
        readBudgetMs: 1000,
        beforeRead: async (stage, id, db) => {
          if (!injected && stage === "deleted-readback" && id === "target") {
            injected = true;
            await db.query("SELECT SLEEP(1.05)");
          }
        },
      }),
      2,
    );
    assert.ok(injected);
    assert.equal(await targetExists(f), 0);
    assert.deepEqual(await indexRows(f), []);
    const pending = path.join(f.dir, "apply.jsonl.readback-sealed");
    const bytes = await readFile(pending, "utf8");
    // The pending plan carries the subject's index selectors and key generation,
    // but only inside the AES-GCM seal: on disk it is iv, tag and ciphertext.
    assert.deepEqual(
      Object.keys(z.record(z.string(), z.string()).parse(JSON.parse(bytes))).toSorted(),
      ["ciphertext", "iv", "tag"],
    );
    const sealedMarker = await legacyRailsIdMarker("777", await indexKey(INDEX_KEY_A));
    for (const value of [
      await indexHmac("erase@example.invalid", INDEX_KEY_A),
      sealedMarker,
      await indexFingerprint(INDEX_KEY_A),
      INDEX_KEY_A,
      '"777"',
    ])
      assert.equal(bytes.includes(value), false);
    const proof = await readFile(f.sourcePath, "utf8");
    const resume = (out: string) =>
      runCli(
        [
          "--readback-only",
          pending,
          "--readback-sha",
          sha(bytes),
          "--source-proof",
          f.sourcePath,
          "--source-sha",
          sha(proof),
          "--out",
          path.join(f.dir, out),
        ],
        env,
        { http: f.http, emit: f.emit },
      );
    // A loader re-adds the subject by Rails id alone, under a new address.
    await loadIndexRun(f, {
      runId: "run-late",
      keyHex: INDEX_KEY_A,
      completed: false,
      rows: [
        {
          emailHmac: await indexHmac("new-address@example.invalid", INDEX_KEY_A),
          railsUserId: "777",
        },
      ],
    });
    await assert.rejects(resume("resumed-1.jsonl"), /^ErasureError: LEGACY_INDEX_READBACK_FAILED$/);
    await f.db.execute("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 777");
    // The marker is recomputed from the sealed subject: a lost marker fails too.
    const kept = await markerRows(f);
    assert.equal(kept.length, 1);
    await f.db.execute("DELETE FROM egghead_LegacyIdentityErasure");
    await assert.rejects(
      resume("resumed-2.jsonl"),
      /^ErasureError: LEGACY_INDEX_MARKER_READBACK_FAILED$/,
    );
    const [railsIdHmac = "", keyFingerprint = ""] = (kept[0] ?? "").split(":");
    await f.db.execute(
      "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac, keyFingerprint) VALUES (?, ?)",
      [railsIdHmac, keyFingerprint],
    );
    assert.equal(await resume("resumed-3.jsonl"), 0);
    assert.ok(
      (await readFile(path.join(f.dir, "resumed-3.jsonl"), "utf8")).includes("clean_readback"),
    );
    // A plan with sealed HMACs but no sealed key generation (an older format)
    // proves nothing about which key made them: refused, not read as zero.
    const unversioned = z.record(z.string(), z.unknown()).parse(openPlan(bytes, key));
    delete unversioned["legacyIndexFingerprint"];
    const unversionedBytes = sealPlan(unversioned, key);
    const unversionedPath = path.join(f.dir, "unversioned.readback-sealed");
    await writeFile(unversionedPath, unversionedBytes);
    await assert.rejects(
      runCli(
        [
          "--readback-only",
          unversionedPath,
          "--readback-sha",
          sha(unversionedBytes),
          "--source-proof",
          f.sourcePath,
          "--source-sha",
          sha(proof),
          "--out",
          path.join(f.dir, "resumed-unversioned.jsonl"),
        ],
        env,
        { http: f.http, emit: f.emit },
      ),
      /^ErasureError: LEGACY_INDEX_CONTINUATION_KEY_UNKNOWN$/,
    );
    // With the index keyed, a deleted subject sealed without its selectors
    // cannot prove zero rows: refused, never skipped.
    const unselected = z.record(z.string(), z.unknown()).parse(openPlan(bytes, key));
    unselected["deleted"] = z
      .array(z.record(z.string(), z.unknown()))
      .parse(unselected["deleted"])
      .map(({ legacyIndex: _dropped, ...candidate }) => candidate);
    const unselectedBytes = sealPlan(unselected, key);
    const unselectedPath = path.join(f.dir, "unselected.readback-sealed");
    await writeFile(unselectedPath, unselectedBytes);
    await assert.rejects(
      runCli(
        [
          "--readback-only",
          unselectedPath,
          "--readback-sha",
          sha(unselectedBytes),
          "--source-proof",
          f.sourcePath,
          "--source-sha",
          sha(proof),
          "--out",
          path.join(f.dir, "resumed-unselected.jsonl"),
        ],
        env,
        { http: f.http, emit: f.emit },
      ),
      /^ErasureError: LEGACY_INDEX_SUBJECT_MISSING$/,
    );
    // Key rotation after the apply: markers re-digested, a complete load under key B.
    // The sealed HMACs are key A's and would prove nothing: the continuation refuses.
    await f.db.execute(
      "UPDATE egghead_LegacyIdentityErasure SET railsIdHmac = ?, keyFingerprint = ? WHERE keyFingerprint = ?",
      [
        await legacyRailsIdMarker("777", await indexKey(INDEX_KEY_B)),
        await indexFingerprint(INDEX_KEY_B),
        await indexFingerprint(INDEX_KEY_A),
      ],
    );
    await loadIndexRun(f, { runId: "run-b", keyHex: INDEX_KEY_B, completed: true, rows: [] });
    await f.db.execute("DELETE FROM egghead_LegacyIdentityIndex");
    await assert.rejects(
      runCli(
        [
          "--readback-only",
          pending,
          "--readback-sha",
          sha(bytes),
          "--source-proof",
          f.sourcePath,
          "--source-sha",
          sha(proof),
          "--out",
          path.join(f.dir, "resumed-4.jsonl"),
        ],
        indexEnv(f, INDEX_KEY_B),
        { http: f.http, emit: f.emit },
      ),
      /^ErasureError: LEGACY_INDEX_CONTINUATION_KEY_ROTATED$/,
    );
  }));

void test("legacy index markers: a marker missing after commit fails the readback", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, env, {
        http: f.http,
        emit: f.emit,
        beforeRead: async (phase) => {
          if (phase === "deleted-readback")
            await f.db.execute("DELETE FROM egghead_LegacyIdentityErasure");
        },
      }),
      /^ErasureError: LEGACY_INDEX_MARKER_READBACK_FAILED$/,
    );
  }));

void test("legacy index B1: another old account at the address holds the person, and nothing is deleted", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const shared = await indexHmac("erase@example.invalid", INDEX_KEY_A);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: shared, railsUserId: "777" },
        { emailHmac: shared, railsUserId: "888" },
      ],
    });
    // This evidence doesn't say who has the address: erasure-cb-without-rails.mysql.test.ts.
    assert.equal(await dryWith(f, indexEnv(f)), 3);
    assert.deepEqual(await blockersOf(f), ["SHARED_ADDRESS_UNCLEAR"]);
    assert.deepEqual(await indexRows(f), [`777:${shared}`, `888:${shared}`]);
    assert.deepEqual(await markerRows(f), []);
  }));

void test("legacy index B3: an old address the erasure found only by Rails id never comes back from a stale export", async () =>
  fixture(async (f) => {
    await addLoaderTables(f);
    await bindRailsId(f, "777");
    // CB never knew this address: only the Rails id selects its row.
    const oldAddress = "old-address@example.invalid";
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [{ emailHmac: await indexHmac(oldAddress, INDEX_KEY_A), railsUserId: "777" }],
    });
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: f.http, emit: f.emit }), 0);
    assert.deepEqual(await indexRows(f), []);
    // No tombstone covers the old address: only the marker can fence it.
    assert.deepEqual(
      await queryRows(f.db, "SELECT hmac FROM egghead_ErasureSuppression WHERE hmac = ?", [
        await suppressionHmac(oldAddress, key),
      ]),
      [],
    );
    const plan = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(
        JSON.stringify({ railsUserId: 777, email: oldAddress, hasLiveRailsSubscription: false }) +
          "\n",
      ),
      await indexKey(INDEX_KEY_A),
      key,
    );
    const writer = legacyIdentityIndexWriter(f.db);
    // Captured before the erasure: refused outright, with or without a marker.
    await assert.rejects(
      applyLegacyIdentityLoad(writer, plan, {
        inputSha256: "e".repeat(64),
        startedAt: Date.now(),
        batchSize: 10,
        exportCapturedAt: (await erasureStamp(f)) - 1,
      }),
      /index_export_predates_erasure/,
    );
    // Captured after it but still listing the old address: the marker withholds it.
    const result = await applyLegacyIdentityLoad(writer, plan, {
      inputSha256: "e".repeat(64),
      startedAt: Date.now() + 1000,
      batchSize: 10,
      exportCapturedAt: await capturedAfterErasure(f),
    });
    assert.equal(result.erasedWithheld, 1);
    assert.deepEqual(await indexRows(f), []);
  }));

void test("legacy index B4: apply records the proven suppression key; a different recorded key refuses at custody and in the fence", async () => {
  await fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const lock = async () =>
      (
        await queryRows(
          f.db,
          "SELECT suppressionKeyFingerprint AS fp FROM egghead_LegacyIdentityIndexLock",
        )
      )[0]?.["fp"];
    // A dry run writes nothing.
    assert.equal(await lock(), null);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: f.http, emit: f.emit }), 0);
    const proven = await suppressionKeyFingerprint(key);
    assert.equal(await lock(), proven);
    // The apply stamped its erasure: by the database clock, with its receipt's SHA.
    const stamped = await erasureStamp(f);
    assert.ok(stamped > Date.now() - 600_000 && stamped <= Date.now() + 60_000);
    assert.deepEqual(
      await queryRows(
        f.db,
        "SELECT lastErasureRunSha256 AS run FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
      ),
      [{ run: sha(await readFile(f.out, "utf8")) }],
    );
    // Value-free: the fingerprint is in no receipt or journal line.
    for (const text of [
      await readFile(f.out, "utf8"),
      await readFile(path.join(f.dir, "apply.jsonl"), "utf8"),
    ])
      assert.equal(text.includes(proven), false);
  });
  await fixture(async (f) => {
    await addLegacyIndex(f);
    await f.db.execute(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
      ["e".repeat(64)],
    );
    await assert.rejects(
      dryWith(f, indexEnv(f)),
      /^ErasureError: LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH$/,
    );
  });
  await fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, env, {
        http: f.http,
        emit: f.emit,
        beforeTransaction: async () => {
          await f.db.execute(
            "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
            ["e".repeat(64)],
          );
        },
      }),
      /^ErasureError: LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH$/,
    );
    assert.equal(await targetExists(f), 1);
    assert.deepEqual(await markerRows(f), []);
  });
});

void test("legacy index B5/B3: decided absent, the DDL landing mid-pass refuses in the fence, and after commit at the readback; never clean", async () => {
  await fixture(async (f) => {
    await bindRailsId(f, "777");
    assert.equal(await dryWith(f, f.env), 0);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeTransaction: async () => {
          await addLegacyIndex(f);
        },
      }),
      /^ErasureError: LEGACY_INDEX_APPEARED$/,
    );
    assert.equal(await targetExists(f), 1);
  });
  await fixture(async (f) => {
    await bindRailsId(f, "777");
    assert.equal(await dryWith(f, f.env), 0);
    const apply = await f.applyArgs();
    let landed = false;
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeRead: async (phase) => {
          if (phase !== "deleted-readback" || landed) return;
          landed = true;
          // The DDL and a first load land after the subject's commit.
          await addLegacyIndex(f);
          await loadIndexRun(f, {
            runId: "run-late",
            keyHex: INDEX_KEY_A,
            completed: true,
            rows: [{ emailHmac: "f".repeat(64), railsUserId: "777" }],
          });
        },
      }),
      /^ErasureError: LEGACY_INDEX_APPEARED_DURING_APPLY$/,
    );
    assert.ok(landed);
    assert.equal(await targetExists(f), 0);
  });
  // A subject with no known Rails id: nothing could be queried without the key,
  // and an empty table proves nothing about its addresses. Still refused.
  await fixture(async (f) => {
    assert.equal(await dryWith(f, f.env), 0);
    const apply = await f.applyArgs();
    let landed = false;
    await assert.rejects(
      runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        beforeRead: async (phase) => {
          if (phase !== "deleted-readback" || landed) return;
          landed = true;
          await addLegacyIndex(f);
        },
      }),
      /^ErasureError: LEGACY_INDEX_APPEARED_DURING_APPLY$/,
    );
    assert.ok(landed);
    assert.equal(await targetExists(f), 0);
  });
  // Applied absent and left pending. Continued after the DDL, the schema pin
  // refuses; with the DDL landing during the continuation, its index readback does.
  await fixture(async (f) => {
    await bindRailsId(f, "777");
    assert.equal(await dryWith(f, f.env), 0);
    const apply = await f.applyArgs();
    let slowed = false;
    assert.equal(
      await runCli(apply.argv, f.env, {
        http: f.http,
        emit: f.emit,
        readBudgetMs: 1000,
        beforeRead: async (stage, id, db) => {
          if (!slowed && stage === "deleted-readback" && id === "target") {
            slowed = true;
            await db.query("SELECT SLEEP(1.05)");
          }
        },
      }),
      2,
    );
    assert.equal(await targetExists(f), 0);
    const pending = path.join(f.dir, "apply.jsonl.readback-sealed");
    const bytes = await readFile(pending, "utf8");
    const proof = await readFile(f.sourcePath, "utf8");
    const resume = (
      out: string,
      env: NodeJS.ProcessEnv,
      beforeRead?: CliDependencies["beforeRead"],
    ) =>
      runCli(
        [
          "--readback-only",
          pending,
          "--readback-sha",
          sha(bytes),
          "--source-proof",
          f.sourcePath,
          "--source-sha",
          sha(proof),
          "--out",
          path.join(f.dir, out),
        ],
        env,
        { http: f.http, emit: f.emit, ...(beforeRead ? { beforeRead } : {}) },
      );
    let landed = false;
    await assert.rejects(
      resume("resumed-during.jsonl", f.env, async (stage) => {
        if (stage !== "deleted-readback" || landed) return;
        landed = true;
        await addLegacyIndex(f);
      }),
      /^ErasureError: LEGACY_INDEX_APPEARED_DURING_APPLY$/,
    );
    assert.ok(landed);
    await assert.rejects(
      resume("resumed-after.jsonl", indexEnv(f)),
      /^ErasureError: READBACK_SOURCE_OR_SCHEMA_CHANGED$/,
    );
  });
});

void test("legacy index: a real loader batch waits on the apply's lock, then withholds the erased subject by tombstone and marker", async () =>
  fixture(async (f) => {
    await addLoaderTables(f);
    await bindRailsId(f, "777");
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: await indexHmac("erase@example.invalid", INDEX_KEY_A), railsUserId: "777" },
      ],
    });
    // As an earlier erasure pass left it: the loader's suppression key is proven.
    await f.db.execute(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
      [await suppressionKeyFingerprint(key)],
    );
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const plan = await planLegacyIdentityLoad(
      parseLegacyIdentityExport(
        [
          { railsUserId: 777, email: "erase@example.invalid", hasLiveRailsSubscription: false },
          {
            railsUserId: 777,
            email: "old-address@example.invalid",
            hasLiveRailsSubscription: false,
          },
          { railsUserId: 999, email: "clean@example.invalid", hasLiveRailsSubscription: false },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      ),
      await indexKey(INDEX_KEY_A),
      key,
    );
    const loader = await mysql.createConnection({ uri: f.raw, timezone: "Z" });
    try {
      let load: Promise<{ readonly erasedWithheld: number }> | undefined;
      let settledDuringApply = false;
      const apply = await f.applyArgs();
      assert.equal(
        await runCli(apply.argv, env, {
          http: f.http,
          emit: f.emit,
          beforeMutations: async () => {
            // Inside the apply transaction, after the fence: the loader starts now
            // on its own connection and must wait for this commit.
            let settled = false;
            load = applyLegacyIdentityLoad(legacyIdentityIndexWriter(loader), plan, {
              inputSha256: "9".repeat(64),
              startedAt: Date.now(),
              batchSize: 10,
              // Stated past this apply's stamp, so the stale-export rule passes and the
              // tombstone and marker rechecks after the commit are what this test sees.
              exportCapturedAt: Date.now() + EXPORT_CAPTURE_SKEW_MS + 60_000,
            }).finally(() => {
              settled = true;
            });
            await blockedOnLock(f, loader, () => settled);
            settledDuringApply = settled;
          },
        }),
        0,
      );
      assert.ok(load);
      assert.equal(settledDuringApply, false);
      const result = await load;
      // After the commit it saw the tombstone and the marker: both 777 rows withheld.
      assert.equal(result.erasedWithheld, 2);
      assert.deepEqual(
        (await indexRows(f)).map((row) => row.split(":")[0]),
        ["999"],
      );
    } finally {
      await loader.end();
    }
  }));

void test("legacy index: a same-count substitution after the dry run refuses as drift", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const planned = await indexHmac("erase@example.invalid", INDEX_KEY_A);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [{ emailHmac: planned, railsUserId: "777" }],
    });
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    // One planned row swapped for another selecting the same subject: same count.
    const substitute = await indexHmac("other-address@example.invalid", INDEX_KEY_A);
    await f.db.execute("UPDATE egghead_LegacyIdentityIndex SET emailHmac = ? WHERE emailHmac = ?", [
      substitute,
      planned,
    ]);
    const before = await indexRows(f);
    assert.equal(before.length, 1);
    const apply = await f.applyArgs();
    await assert.rejects(
      runCli(apply.argv, env, { http: f.http, emit: f.emit }),
      /^ErasureError: DELETE_SET_DRIFT$/,
    );
    assert.equal(await targetExists(f), 1);
    assert.deepEqual(await indexRows(f), before);
  }));

/**
 * Resolves once InnoDB reports `waiter` waiting on a row lock, or once its
 * work has settled (the caller's assertion then fails): an explicit signal that
 * a loader batch is blocked, instead of a fixed pause. Fails after 10 seconds.
 */
async function blockedOnLock(
  f: IndexFixture,
  waiter: mysql.Connection,
  settled: () => boolean,
  deadline = Date.now() + 10_000,
): Promise<void> {
  const [row] = await queryRows(
    f.db,
    // data_lock_waits, not INNODB_TRX: a primary-key lookup waits in the optimizer's
    // statistics stage, where INNODB_TRX still reports RUNNING.
    "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits AS w JOIN performance_schema.threads AS t ON t.THREAD_ID = w.REQUESTING_THREAD_ID WHERE t.PROCESSLIST_ID = ?",
    [waiter.threadId],
  );
  if (Number(row?.["n"] ?? 0) > 0 || settled()) return;
  if (Date.now() > deadline) assert.fail("the loader never blocked on the lock");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return blockedOnLock(f, waiter, settled, deadline);
}

/** The fixture's arguments with a read-write source proof, as apply uses. */
async function readWriteArgs(f: IndexFixture) {
  const writer = JSON.stringify({
    ...f.sourceProof,
    credentialId: "fixture-writer",
    role: "readwriter",
  });
  const writerPath = path.join(f.dir, "record-writer.json");
  await writeFile(writerPath, writer);
  const args = [...f.args];
  args[args.indexOf("--source-proof") + 1] = writerPath;
  args[args.indexOf("--source-sha") + 1] = sha(writer);
  return args;
}

void test("record-index-suppression-key: proves the key with fresh Rails evidence, records it and the first stamp once, deletes nothing", async () => {
  await fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const env = { ...indexEnv(f), EGGHEAD_ERASURE_OPERATOR: "Lockjaw" };
    const record = async (out: string, extra: readonly string[] = []) =>
      runCli(
        [
          ...(await readWriteArgs(f)),
          ...extra,
          "--record-index-suppression-key",
          "--out",
          path.join(f.dir, out),
        ],
        env,
        { http: f.http, emit: f.emit },
      );
    // Without pinned Rails evidence there is no proof of the key. The refusal
    // comes from the arguments, before the source proof or any database is read:
    // even a wrong source pin is never reached.
    const withoutEvidence = (await readWriteArgs(f)).filter(
      (_, index, all) =>
        !["--rails-evidence", "--rails-sha"].includes(all[index] ?? "") &&
        !["--rails-evidence", "--rails-sha"].includes(all[index - 1] ?? ""),
    );
    withoutEvidence[withoutEvidence.indexOf("--source-sha") + 1] = "0".repeat(64);
    await assert.rejects(
      runCli(
        [
          ...withoutEvidence,
          "--record-index-suppression-key",
          "--out",
          path.join(f.dir, "none.jsonl"),
        ],
        env,
        { http: f.http, emit: f.emit },
      ),
      /^ErasureError: RAILS_EVIDENCE_PIN_REQUIRED$/,
    );
    await assert.rejects(
      runCli(
        [
          ...(await readWriteArgs(f)),
          "--record-index-suppression-key",
          "--out",
          path.join(f.dir, "op.jsonl"),
        ],
        { ...indexEnv(f), EGGHEAD_ERASURE_OPERATOR: "someone-else" },
        { http: f.http, emit: f.emit },
      ),
      /^ErasureError: LOCKJAW_OPERATOR_REQUIRED$/,
    );
    // Evidence older than apply's 15 minutes is no proof of the key now.
    const evidence = railsEvidenceSchema.parse(
      openPlan(await readFile(f.railsPath, "utf8"), key, "rails-evidence"),
    );
    const staleBytes = sealEvidence(
      { ...evidence, capturedAt: new Date(Date.now() - 20 * 60000).toISOString() },
      key,
    );
    const stalePath = path.join(f.dir, "stale-rails.json");
    await writeFile(stalePath, staleBytes);
    const staleArgs = await readWriteArgs(f);
    staleArgs[staleArgs.indexOf("--rails-evidence") + 1] = stalePath;
    staleArgs[staleArgs.indexOf("--rails-sha") + 1] = sha(staleBytes);
    await assert.rejects(
      runCli(
        [...staleArgs, "--record-index-suppression-key", "--out", path.join(f.dir, "stale.jsonl")],
        env,
        { http: f.http, emit: f.emit },
      ),
      /^ErasureError: RAILS_EVIDENCE_EXPIRED$/,
    );
    assert.equal(await record("first.jsonl"), 0);
    const first = await readFile(path.join(f.dir, "first.jsonl"), "utf8");
    assert.deepEqual(JSON.parse(first), {
      event: "index_suppression_key_recorded",
      recorded: true,
    });
    const proven = await suppressionKeyFingerprint(key);
    const stamped = await erasureStamp(f);
    assert.deepEqual(
      await queryRows(
        f.db,
        "SELECT suppressionKeyFingerprint AS fp FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
      ),
      [{ fp: proven }],
    );
    assert.ok(stamped > 0);
    // Deleted nothing; wrote no marker; value-free output.
    assert.equal(await targetExists(f), 1);
    assert.deepEqual(await markerRows(f), []);
    assert.equal(first.includes(proven), false);
    // The same key again: nothing written, the first stamp kept.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await record("second.jsonl"), 0);
    assert.deepEqual(JSON.parse(await readFile(path.join(f.dir, "second.jsonl"), "utf8")), {
      event: "index_suppression_key_recorded",
      recorded: false,
    });
    assert.equal(await erasureStamp(f), stamped);
    // No other mode rides along.
    await assert.rejects(
      record("conflict.jsonl", ["--apply"]),
      /^ErasureError: RECORD_KEY_MODE_CONFLICT$/,
    );
  });
  await fixture(async (f) => {
    await addLegacyIndex(f);
    await f.db.execute(
      "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
      ["e".repeat(64)],
    );
    // A different key is recorded: changing it is a rotation, never a re-record.
    await assert.rejects(
      runCli(
        [
          ...(await readWriteArgs(f)),
          "--record-index-suppression-key",
          "--out",
          path.join(f.dir, "other.jsonl"),
        ],
        { ...indexEnv(f), EGGHEAD_ERASURE_OPERATOR: "Lockjaw" },
        { http: f.http, emit: f.emit },
      ),
      /^ErasureError: LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH$/,
    );
    assert.deepEqual(
      await queryRows(
        f.db,
        "SELECT suppressionKeyFingerprint AS fp, lastErasureAppliedAt AS at FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
      ),
      [{ fp: "e".repeat(64), at: null }],
    );
  });
});

void test("record-index-suppression-key: a different key recorded after custody refuses under the lock", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await assert.rejects(
      runCli(
        [
          ...(await readWriteArgs(f)),
          "--record-index-suppression-key",
          "--out",
          path.join(f.dir, "race.jsonl"),
        ],
        { ...indexEnv(f), EGGHEAD_ERASURE_OPERATOR: "Lockjaw" },
        {
          http: f.http,
          emit: f.emit,
          beforeRecordKey: async () => {
            await f.db.execute(
              "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ? WHERE id = 1",
              ["e".repeat(64)],
            );
          },
        },
      ),
      /^ErasureError: LEGACY_INDEX_SUPPRESSION_KEY_MISMATCH$/,
    );
    assert.deepEqual(
      await queryRows(
        f.db,
        "SELECT suppressionKeyFingerprint AS fp, lastErasureAppliedAt AS at FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
      ),
      [{ fp: "e".repeat(64), at: null }],
    );
  }));

void test("legacy index: the erasure stamp never moves backwards", async () =>
  fixture(async (f) => {
    await addLegacyIndex(f);
    await bindRailsId(f, "777");
    const env = indexEnv(f);
    assert.equal(await dryWith(f, env), 0);
    const ahead = Date.now() + 36_000_000;
    await f.db.execute(
      "UPDATE egghead_LegacyIdentityIndexLock SET lastErasureAppliedAt = ? WHERE id = 1",
      [ahead],
    );
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: f.http, emit: f.emit }), 0);
    assert.equal(await erasureStamp(f), ahead);
  }));

/** A keyed apply left pending by a slow readback, and a resume of its sealed plan. */
async function pendingKeyedApply(f: IndexFixture) {
  await addLegacyIndex(f);
  await bindRailsId(f, "777");
  await loadIndexRun(f, {
    runId: "run-a",
    keyHex: INDEX_KEY_A,
    completed: true,
    rows: [
      { emailHmac: await indexHmac("erase@example.invalid", INDEX_KEY_A), railsUserId: "777" },
    ],
  });
  const env = indexEnv(f);
  assert.equal(await dryWith(f, env), 0);
  const apply = await f.applyArgs();
  let slowed = false;
  assert.equal(
    await runCli(apply.argv, env, {
      http: f.http,
      emit: f.emit,
      readBudgetMs: 1000,
      beforeRead: async (stage, id, db) => {
        if (!slowed && stage === "deleted-readback" && id === "target") {
          slowed = true;
          await db.query("SELECT SLEEP(1.05)");
        }
      },
    }),
    2,
  );
  const pending = path.join(f.dir, "apply.jsonl.readback-sealed");
  const bytes = await readFile(pending, "utf8");
  const proof = await readFile(f.sourcePath, "utf8");
  return (out: string, beforeRead?: CliDependencies["beforeRead"]) =>
    runCli(
      [
        "--readback-only",
        pending,
        "--readback-sha",
        sha(bytes),
        "--source-proof",
        f.sourcePath,
        "--source-sha",
        sha(proof),
        "--out",
        path.join(f.dir, out),
      ],
      env,
      { http: f.http, emit: f.emit, ...(beforeRead ? { beforeRead } : {}) },
    );
}

void test("legacy index B4: a continuation holds the loader's lock row across its generation check and every index and marker query", async () =>
  fixture(async (f) => {
    const resume = await pendingKeyedApply(f);
    // While the continuation reads, no loader, reload or purge can take the lock.
    let blocked = false;
    assert.equal(
      await resume("resumed-held.jsonl", async (stage) => {
        if (stage !== "index-readback") return;
        await f.db.query("SET SESSION innodb_lock_wait_timeout = 1");
        try {
          await assert.rejects(
            f.db.query("SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE"),
            /Lock wait timeout exceeded/,
          );
          blocked = true;
        } finally {
          await f.db.query("SET SESSION innodb_lock_wait_timeout = DEFAULT");
        }
      }),
      0,
    );
    assert.ok(blocked);
    // Released at the end: a loader can take it again.
    await f.db.query("SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE");
  }));

void test("legacy index B4: a rotation completed after the continuation's custody refuses under the lock, never reads the old key's zero", async () =>
  fixture(async (f) => {
    const resume = await pendingKeyedApply(f);
    let rotated = false;
    await assert.rejects(
      resume("resumed-rotated.jsonl", async (stage) => {
        if (stage !== "deleted-readback" || rotated) return;
        rotated = true;
        // Custody has passed; a reload under key B completes before the lock is taken.
        await loadIndexRun(f, {
          runId: "run-b",
          keyHex: INDEX_KEY_B,
          completed: true,
          rows: [],
        });
      }),
      /^ErasureError: LEGACY_INDEX_KEY_MISMATCH$/,
    );
    assert.ok(rotated);
  }));

void test("legacy index: an already-open loader run's next batch waits on the apply, then rechecks tombstones, markers and the capture floor", async () => {
  await sequence(["withheld", "stale"] as const, (variant) =>
    fixture(async (f) => {
      await addLoaderTables(f);
      await bindRailsId(f, "777");
      // As an earlier key record left it: key proven, a stamp in the distant past.
      await f.db.execute(
        "UPDATE egghead_LegacyIdentityIndexLock SET suppressionKeyFingerprint = ?, lastErasureAppliedAt = 1, lastErasureRunSha256 = ? WHERE id = 1",
        [await suppressionKeyFingerprint(key), "0".repeat(64)],
      );
      const env = indexEnv(f);
      assert.equal(await dryWith(f, env), 0);
      const plan = await planLegacyIdentityLoad(
        parseLegacyIdentityExport(
          [
            { railsUserId: 999, email: "clean@example.invalid", hasLiveRailsSubscription: false },
            // Withheld only by the address tombstone: another Rails id, never marked.
            { railsUserId: 888, email: "erase@example.invalid", hasLiveRailsSubscription: false },
            // Withheld only by the marker: the erased Rails id, an address never tombstoned.
            {
              railsUserId: 777,
              email: "fresh-address@example.invalid",
              hasLiveRailsSubscription: false,
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n"),
        ),
        await indexKey(INDEX_KEY_A),
        key,
      );
      const rowsOf = (id: string) => plan.rows.filter((row) => String(row.railsUserId) === id);
      const first = rowsOf("999");
      const byTombstone = rowsOf("888");
      const byMarker = rowsOf("777");
      assert.deepEqual([first.length, byTombstone.length, byMarker.length], [1, 1, 1]);
      const loader = await mysql.createConnection({ uri: f.raw, timezone: "Z" });
      try {
        const writer = legacyIdentityIndexWriter(loader);
        const startedAt = Date.now();
        // The run opens and writes its first batch before the erasure. Its export
        // was captured after the old stamp: far later, or only just after it.
        const started = await writer.startRun({
          runId: legacyIdentityRunId("9".repeat(64), startedAt),
          inputSha256: "9".repeat(64),
          rowCount: plan.rows.length,
          startedAt,
          keyFingerprint: plan.keyFingerprint,
          suppressionKeyFingerprint: plan.suppressionKeyFingerprint,
          exportCapturedAt:
            variant === "withheld"
              ? Date.now() + EXPORT_CAPTURE_SKEW_MS + 60_000
              : 1 + EXPORT_CAPTURE_SKEW_MS + 1,
        });
        assert.equal((await writer.upsert(first, started)).written, 1);
        type Counts = { readonly erased: number; readonly written: number };
        let batch: Promise<readonly [Counts, Counts]> | undefined;
        let settledDuringApply = false;
        const apply = await f.applyArgs();
        assert.equal(
          await runCli(apply.argv, env, {
            http: f.http,
            emit: f.emit,
            beforeMutations: async () => {
              // The open run's next batch, on its own connection, must wait for this commit.
              let settled = false;
              // Two batches, one per reason; the first waits on the lock, the second follows it.
              batch = (async () => {
                const tombstoned = await writer.upsert(byTombstone, started);
                return [tombstoned, await writer.upsert(byMarker, started)] as const;
              })();
              batch
                .finally(() => {
                  settled = true;
                })
                .catch(() => undefined);
              await blockedOnLock(f, loader, () => settled);
              settledDuringApply = settled;
            },
          }),
          0,
        );
        assert.ok(batch);
        assert.equal(settledDuringApply, false);
        if (variant === "withheld") {
          // After the commit, each batch rechecked its own reason: the address
          // tombstone withholds 888's row, the marker withholds 777's.
          assert.deepEqual(await batch, [
            { erased: 1, written: 0, blocked: { ...NO_BLOCKED_ROWS, otherBlock: 1 } },
            { erased: 1, written: 0, blocked: { ...NO_BLOCKED_ROWS, deletionMark: 1 } },
          ]);
          assert.deepEqual(
            (await indexRows(f)).map((row) => row.split(":")[0]),
            ["999"],
          );
        } else {
          // After the commit the stamp moved past its export: the batch refuses.
          await assert.rejects(batch, { code: "index_export_predates_erasure" });
          assert.deepEqual(
            (await indexRows(f)).map((row) => row.split(":")[0]),
            ["999"],
          );
        }
      } finally {
        await loader.end();
      }
    }),
  );
});

/**
 * Rails 777 was deleted in 2023 and is the new-site account. Rails 888 opened an
 * account in 2024 with the address 777 used to have.
 */
async function withNewerRailsAccount(f: IndexFixture, createdAt = "2024-01-01T00:00:00.000Z") {
  await f.db.execute("DELETE FROM egghead_Purchase WHERE id='money'");
  await bindRailsId(f, "777");
  await addLegacyIndex(f);
  const [fact] = f.evidence.facts;
  assert.ok(fact);
  const bytes = sealEvidence(
    {
      ...f.evidence,
      facts: [
        {
          hmac: fact.hmac,
          evidence: {
            ...fact.evidence,
            authoritySource: "axiom-completed-deletion-start",
            firstDeletionStartedAt: fact.evidence.erasureAt,
            lastDeletionCompletedAt: fact.evidence.erasureAt,
            preAxiomReadComplete: true,
            preAxiomUnresolvedBindings: 0,
            preAxiomLiveSubscriptions: 0,
            resolvedRailsUserId: null,
            railsUserCount: 2,
            ownRailsUserId: "777",
            newerRailsAccounts: [{ railsUserId: "888", createdAt }],
            preAxiomBindings: [
              {
                railsUserId: "777",
                optOutSource: "login",
                scrambled: true,
                namesClear: true,
                canContact: false,
                otherLiveUsers: 1,
              },
            ],
          },
        },
      ],
    },
    key,
  );
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
}
const dryNewer = (f: IndexFixture, env: NodeJS.ProcessEnv) =>
  runCli([...f.args, "--out", f.out], env, { http: emptyHttp, emit: f.emit });
const newerReceipt = async (f: IndexFixture) =>
  z
    .object({
      expectedDeleteCount: z.number(),
      newerRailsAccounts: z.number(),
      holdReasons: z.record(z.string(), z.number()),
    })
    .parse(JSON.parse(await readFile(f.out, "utf8")));

void test("a newer Rails account has the address: the old account goes by its own Rails id, and only that id is marked erased", async () =>
  fixture(async (f) => {
    await withNewerRailsAccount(f);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: await indexHmac("erase@example.invalid", INDEX_KEY_A), railsUserId: "777" },
        { emailHmac: await indexHmac("clean@example.invalid", INDEX_KEY_A), railsUserId: "888" },
      ],
    });
    const env = indexEnv(f);
    assert.equal(await dryNewer(f, env), 0);
    const receipt = await newerReceipt(f);
    assert.equal(receipt.expectedDeleteCount, 1);
    assert.equal(receipt.newerRailsAccounts, 1);
    assert.equal((await readFile(f.out, "utf8")).includes('"888"'), false);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal(await targetExists(f), 0);
    // The newer account's own index row, at another address of theirs, is still there.
    assert.deepEqual(await indexRows(f), [
      `888:${await indexHmac("clean@example.invalid", INDEX_KEY_A)}`,
    ]);
    const marker = await legacyRailsIdMarker("777", await indexKey(INDEX_KEY_A));
    assert.deepEqual(await markerRows(f), [`${marker}:${await indexFingerprint(INDEX_KEY_A)}`]);
  }));

void test("a newer Rails account's index row at the shared address stays when the old account goes", async () =>
  fixture(async (f) => {
    await withNewerRailsAccount(f);
    await loadIndexRun(f, {
      runId: "run-a",
      keyHex: INDEX_KEY_A,
      completed: true,
      rows: [
        { emailHmac: await indexHmac("erase@example.invalid", INDEX_KEY_A), railsUserId: "888" },
      ],
    });
    const env = indexEnv(f);
    assert.equal(await dryNewer(f, env), 0);
    assert.equal((await newerReceipt(f)).expectedDeleteCount, 1);
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, env, { http: emptyHttp, emit: f.emit }), 0);
    assert.equal(await targetExists(f), 0);
    assert.deepEqual(await indexRows(f), [
      `888:${await indexHmac("erase@example.invalid", INDEX_KEY_A)}`,
    ]);
    const marker = await legacyRailsIdMarker("777", await indexKey(INDEX_KEY_A));
    assert.deepEqual(await markerRows(f), [`${marker}:${await indexFingerprint(INDEX_KEY_A)}`]);
  }));

void test("a Rails account from before the deletion holds the old account", async () =>
  fixture(async (f) => {
    await withNewerRailsAccount(f, "2022-12-31T00:00:00.000Z");
    assert.equal(await dryNewer(f, indexEnv(f)), 3);
    const receipt = await newerReceipt(f);
    assert.equal(receipt.expectedDeleteCount, 0);
    assert.deepEqual(receipt.holdReasons, { newer_account_unclear: 1 });
  }));

// An import between the plan and the run could make the address mean the newer person.
for (const moment of ["before the run", "after its last check of everyone"] as const)
  void test(`the new-site account becomes the newer Rails account's ${moment}: nothing is deleted`, async () =>
    fixture(async (f) => {
      await withNewerRailsAccount(f);
      const env = indexEnv(f);
      assert.equal(await dryNewer(f, env), 0);
      const apply = await f.applyArgs();
      const deps: CliDependencies = { http: emptyHttp, emit: f.emit };
      if (moment === "before the run") {
        await bindRailsId(f, "888");
        await assert.rejects(runCli(apply.argv, env, deps), { code: "NOTHING_DELETABLE" });
      } else {
        deps.beforeTransaction = async () => {
          await bindRailsId(f, "888");
        };
        assert.equal(await runCli(apply.argv, env, deps), 2);
      }
      assert.equal(await targetExists(f), 1);
      assert.deepEqual(await markerRows(f), []);
    }));
