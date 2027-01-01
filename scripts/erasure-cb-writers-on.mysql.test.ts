// The erasure pass with every writer on. The rule under test: a person whose
// rows change while the pass works on them is held, whole, and the pass carries
// on with the next one. Real MySQL 8, real locks, real writer code. Native
// fixture only; never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { z } from "zod";
import { createMysqlSelfServiceStore } from "../apps/web/src/db/erasure-self-service";
import * as schema from "../apps/web/src/db/schema";
import { PROGRESS_WRITES } from "../apps/web/src/progress/progress-writer";
import { ownSignIn } from "../apps/web/test/auth/email-link-click";
import { heldChanges } from "./erasure-cb-held";
import { ErasureError } from "./erasure-cb-evidence";
import { keyed, sha, type Change, type Column, type Row } from "./erasure-cb-model";
import { openPlan, sealPlan, type CliDependencies } from "./erasure-cb-pass";
import { discover } from "./erasure-cb-reads";
import { sequence } from "./erasure-cb-sequence";
import { inventory, queryRows, type connect, type Db } from "./erasure-cb-store";
import { emit, fixture, http, key, runCli, WITNESS_EVENT } from "./fixtures/erasure-cb/cli-fixture";
import { fixtureConnect } from "./fixtures/erasure-cb/connection";
import {
  RENEWED,
  count,
  grantWriter,
  localStatus,
  pausing,
  seedEndedPlan,
  seedRailsGrant,
  seedSubscription,
  untilLockWait,
  usersNamed,
  withSubscriptionWriter,
  type Fixture,
} from "./fixtures/erasure-cb/writers";
import { sealEvidence } from "./fixtures/erasure-cb/rails-evidence";

const subject = (id: string) => keyed(id, key).slice(0, 16);
const entry = z.looseObject({
  event: z.string(),
  subject: z.string().optional(),
  code: z.string().optional(),
  tables: z.array(z.string()).optional(),
});
const journal = async (f: Fixture) =>
  z.array(entry).parse(
    (await readFile(path.join(f.dir, "apply.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  );
type Journal = Awaited<ReturnType<typeof journal>>;
/** What the last scan found about people the run had erased. */
const leftOver = (rows: Journal) => rows.find((row) => row.event === "rediscovery")?.["remaining"];
/** Who a later scan says is done, and why the others aren't. */
const peopleDone = (rows: Journal) => {
  const event = z
    .object({
      done: z.array(z.object({ prefix: z.string(), subject: z.string() })),
      notDone: z.array(z.object({ subject: z.string(), why: z.array(z.string()) })),
    })
    .parse(rows.find((row) => row.event === "people_done"));
  return {
    done: event.done.map((person) => person.subject).toSorted(),
    notDone: Object.fromEntries(event.notDone.map((person) => [person.subject, person.why])),
  };
};
/** How many people aren't done, per reason. */
const reasonCounts = (rows: Journal) =>
  rows.find((row) => row.event === "people_done")?.["notDoneWhy"];
/** The held people it noticed a change on, so it did compare them. */
const compared = (rows: Journal) =>
  rows.filter((row) => row.event === "held_data_changed").map((row) => row.subject);
const holdOf = async (f: Fixture, id: string) =>
  (await journal(f)).find((row) => row.event === "user_held" && row.subject === subject(id))?.code;

/** Block another account, as the block list writer does. */
async function block(f: Fixture, email: string) {
  await f.db.execute(
    "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'fixture','2023-01-01 00:00:00')",
    [await suppressionHmac(email, key)],
  );
}
/** A second person to delete. The pass goes by address hash, so after `target`. */
async function addSecond(f: Fixture) {
  await f.db.execute(
    "INSERT INTO egghead_User (id,email,createdAt) VALUES ('second','second@example.invalid','2020-01-03 00:00:00')",
  );
  await block(f, "second@example.invalid");
}
/** Rails evidence for everyone now blocked. */
async function refreshEvidence(f: Fixture) {
  const found = await discover(f.db, await inventory(f.db), key);
  const hmacs = [...new Set([...found.matches.values()].map((match) => match.hmac))].toSorted();
  const template = f.evidence.facts[0];
  assert.ok(template);
  const bytes = sealEvidence(
    {
      ...f.evidence,
      capturedAt: new Date().toISOString(),
      candidateSha256: sha(JSON.stringify({ version: 2, hmacs }) + "\n"),
      facts: hmacs.map((hmac) => ({ hmac, evidence: template.evidence })),
    },
    key,
  );
  await writeFile(f.railsPath, bytes);
  f.args[f.args.indexOf("--rails-sha") + 1] = sha(bytes);
}
/** The person's own organization, with their one membership in it. */
async function personalOrganization(f: Fixture) {
  await f.db.query(
    "INSERT INTO egghead_Organization (id,name,personalOrganizationUserId,createdAt) VALUES ('personal','Synthetic','target','2020-01-02 00:00:00')",
  );
  await f.db.query(
    "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,role,createdAt) VALUES ('seat','personal','target','target','owner','2020-01-02 00:00:00')",
  );
}
async function twoPeople(f: Fixture) {
  await addSecond(f);
  await refreshEvidence(f);
  await f.dry();
  return f.applyArgs();
}
const apply = (f: Fixture, argv: string[], deps: CliDependencies = {}) =>
  runCli(argv, f.env, { http, emit, ...deps });

/** The read-only look that can follow any apply, from the plan the apply saved.
 * Fifteen minutes are over, unless a test says otherwise. */
async function readbackLater(f: Fixture, deps: CliDependencies = {}) {
  const sealed = path.join(f.dir, "apply.jsonl.readback-sealed");
  const out = path.join(f.dir, `resume-${randomUUID()}.jsonl`);
  const argv = [
    ...f.args.slice(0, 6),
    "--readback-only",
    sealed,
    "--readback-sha",
    sha(await readFile(sealed, "utf8")),
    "--out",
    out,
  ];
  const outcome = await runCli(argv, f.env, { http, emit, laterScanMs: 0, ...deps }).catch(
    (error: unknown) => (error instanceof ErasureError ? error.code : Promise.reject(error)),
  );
  const rows = z.array(entry).parse(
    (await readFile(out, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  );
  return { outcome, rows };
}

/** The production progress statement, on a connection of its own. */
async function saveProgress(f: Fixture, userId: string, lesson: string) {
  const db = await mysql.createConnection(f.raw);
  try {
    await db.execute(PROGRESS_WRITES.complete, [userId, lesson, "{}"]);
  } finally {
    await db.end();
  }
}
/** Everything the held person had, plus what the writer added, and nobody else held. */
async function assertOnlyTargetHeld(f: Fixture) {
  assert.equal(await usersNamed(f, "target"), 1);
  assert.equal(
    await count(f, "SELECT COUNT(*) AS n FROM egghead_User WHERE email='erase@example.invalid'"),
    1,
  );
  assert.equal(
    await count(f, "SELECT COUNT(*) AS n FROM egghead_Purchase WHERE userId='target'"),
    1,
  );
  assert.equal(await usersNamed(f, "second"), 0, "the next person was still erased");
}

// The gap this change closes: MySQL lets a row in while the pass holds the
// person's other rows, and the pass's own reads can't see it.
void test("a progress row saved after the pass read the person holds them, and the next person is erased", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id === "target") await saveProgress(f, "target", "late");
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.equal(
      await count(f, "SELECT COUNT(*) AS n FROM egghead_ResourceProgress WHERE userId='target'"),
      1,
    );
    assert.equal(await holdOf(f, "target"), "ROWS_CHANGED_BEFORE_COMMIT");
    assert.deepEqual(
      (await journal(f)).find((row) => row.event === "rows_changed_before_commit")?.tables,
      ["egghead_ResourceProgress"],
    );
  }));

void test("a progress row saved just before COMMIT is caught too", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        beforeRead: async (phase, id) => {
          if (phase === "commit-check" && id === "target") await saveProgress(f, "target", "late");
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.equal(await holdOf(f, "target"), "ROWS_CHANGED_BEFORE_COMMIT");
  }));

void test("a table the pass learns about later is compared without anyone listing it here", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id === "target")
            await f.db.query(
              "INSERT INTO egghead_CommunicationPreference (id,userId,channelId,preferenceTypeId) VALUES ('late','target','c','t')",
            );
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.deepEqual(
      (await journal(f)).find((row) => row.event === "rows_changed_before_commit")?.tables,
      ["egghead_CommunicationPreference"],
    );
  }));

void test("the second connection waits on none of the pass's locks and adds none", async () =>
  fixture(async (f) => {
    await f.dry();
    const { argv } = await f.applyArgs();
    const sessions: Db[] = [];
    let statements: string[] = [];
    let looked = false;
    const watched: typeof connect = async (raw, mode) => {
      const db = await fixtureConnect(raw, mode);
      if (mode !== "read-only") return db;
      sessions.push(db);
      return new Proxy(db, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const parsed = z.object({ sql: z.string() }).safeParse(args[0]);
            if (property === "query" && parsed.success) statements.push(parsed.data.sql);
            assert.notEqual(property, "execute", "it never writes");
            assert.notEqual(property, "beginTransaction", "it holds no transaction");
            return Reflect.apply(value, target, args);
          };
        },
      });
    };
    assert.equal(
      await apply(f, argv, {
        connect: watched,
        beforeRead: async (phase) => {
          if (phase !== "commit-check") return;
          looked = true;
          statements = [];
          // The pass holds the person's rows right now; a locking read would wait.
          assert.ok(
            await count(
              f,
              "SELECT COUNT(*) AS n FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = ? AND LOCK_TYPE = 'RECORD'",
              [f.database],
            ),
          );
        },
      }),
      0,
    );
    assert.ok(looked);
    assert.equal(sessions.length, 1, "one connection for the whole run");
    assert.ok(statements.length > 10);
    for (const sql of statements) {
      assert.match(sql, /^\s*SELECT/);
      assert.doesNotMatch(sql, /FOR UPDATE|FOR SHARE|LOCK IN SHARE MODE/);
    }
  }));

void test("one second connection serves two people, and nothing the first left open hides a new row", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    let opened = 0;
    assert.equal(
      await apply(f, argv, {
        connect: (raw, mode) => {
          if (mode === "read-only") opened++;
          return fixtureConnect(raw, mode);
        },
        beforeRead: async (phase, id, db) => {
          if (phase !== "commit-check") return;
          if (id === "target") {
            // What a session left in a transaction would do: keep showing now.
            await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
          } else await saveProgress(f, id, "late");
        },
      }),
      2,
    );
    assert.equal(opened, 1);
    assert.equal(await usersNamed(f, "target"), 0);
    assert.equal(await usersNamed(f, "second"), 1);
    assert.equal(await holdOf(f, "second"), "ROWS_CHANGED_BEFORE_COMMIT");
  }));

void test("the second connection running out of time holds that person; the next gets a new one", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    let opened = 0;
    assert.equal(
      await apply(f, argv, {
        connect: (raw, mode) => {
          if (mode === "read-only") opened++;
          return fixtureConnect(raw, mode);
        },
        beforeRead: async (phase, id, db) => {
          if (phase === "commit-check" && id === "target")
            await queryRows(db, "SELECT SLEEP(1)", [], 10);
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.equal(await holdOf(f, "target"), "COMMIT_CHECK_TIMEOUT");
    assert.equal(opened, 2);
    // The pass's own connection was fine, so it rolled back in the ordinary way.
    assert.ok(!(await journal(f)).some((row) => row.event === "closed_connection_rolled_back"));
  }));

void test("without a second connection nobody is erased", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        connect: (raw, mode) =>
          mode === "read-only"
            ? Promise.reject(new Error("synthetic refusal"))
            : fixtureConnect(raw, mode),
      }),
      2,
    );
    assert.equal(await usersNamed(f, "target"), 1);
    assert.equal(await usersNamed(f, "second"), 1);
    assert.equal(await holdOf(f, "target"), "COMMIT_CHECK_UNAVAILABLE");
  }));

for (const setting of [
  "SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED",
  // One long transaction would keep showing the rows as they were when it began.
  "SET SESSION autocommit = 0",
])
  void test(`a second connection that can't be trusted stops the run first: ${setting}`, async () =>
    fixture(async (f) => {
      const { argv } = await twoPeople(f);
      await assert.rejects(
        apply(f, argv, {
          connect: async (raw, mode) => {
            const db = await fixtureConnect(raw, mode);
            if (mode === "read-only") await db.query(setting);
            return db;
          },
        }),
        { code: "COMMIT_CHECK_SESSION_UNSAFE" },
      );
      assert.equal(await usersNamed(f, "target"), 1);
      assert.equal(await usersNamed(f, "second"), 1);
    }));

void test("a grant event that lands before the pass locks the person holds them", async () =>
  fixture(async (f) => {
    await seedRailsGrant(f);
    const { argv } = await twoPeople(f);
    const { deliver } = grantWriter(f);
    assert.equal(
      await apply(f, argv, {
        beforeTransaction: async (candidate) => {
          if (candidate.id === "target") assert.equal((await deliver()).status, 200);
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.equal(await holdOf(f, "target"), "PER_USER_DELETE_DRIFT");
    assert.equal(
      await count(
        f,
        `SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId <> '${WITNESS_EVENT}'`,
      ),
      1,
    );
  }));

void test("a grant event for someone already erased changes nothing and is acknowledged", async () =>
  fixture(async (f) => {
    await seedRailsGrant(f);
    const { argv } = await twoPeople(f);
    const { deliver } = grantWriter(f);
    assert.equal(
      await apply(f, argv, {
        beforeTransaction: async (candidate) => {
          if (candidate.id === "second") assert.equal((await deliver()).status, 200);
        },
      }),
      0,
    );
    assert.equal(await usersNamed(f, "target"), 0);
    assert.equal(await usersNamed(f, "second"), 0);
    assert.equal(
      await count(f, "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE userId='target'"),
      0,
    );
  }));

void test("a subscription event that lands before the pass locks the person holds them", async () =>
  fixture(async (f) => {
    await seedEndedPlan(f);
    const { argv } = await twoPeople(f);
    await withSubscriptionWriter(f, {}, async (writer) => {
      assert.equal(
        await apply(f, argv, {
          beforeTransaction: async (candidate) => {
            if (candidate.id === "target")
              await writer.deliver("canceled", "sub_saved", "cus_saved");
          },
        }),
        2,
      );
    });
    await assertOnlyTargetHeld(f);
    assert.equal(await localStatus(f, "saved"), "canceled", "the writer's change is kept");
    assert.notEqual(await holdOf(f, "target"), undefined);
  }));

void test("a subscription event after the person is erased brings nothing back", async () =>
  fixture(async (f) => {
    await seedEndedPlan(f);
    const { argv } = await twoPeople(f);
    await withSubscriptionWriter(f, {}, async (writer) => {
      let late: unknown;
      assert.equal(
        await apply(f, argv, {
          beforeTransaction: async (candidate) => {
            if (candidate.id === "second")
              late = await writer.deliver("canceled", "sub_saved", "cus_saved");
          },
        }),
        0,
      );
      // The anonymised plan row keeps its old status. The writer skips it and
      // raises its own alert; the runbook says so.
      assert.deepEqual(late, {
        status: "skipped",
        reason: "incomplete-subscription-row",
      });
    });
    assert.equal(await usersNamed(f, "target"), 0);
  }));

/** Someone else's transaction, holding the person's own row. */
async function holdUserRow(f: Fixture, id: string) {
  const db = await mysql.createConnection(f.raw);
  await db.beginTransaction();
  await db.execute("SELECT id FROM egghead_User WHERE id = ? FOR UPDATE", [id]);
  return async () => {
    await db.rollback();
    await db.end();
  };
}

void test("a writer that keeps a lock past the pass's 5 second limit holds one person", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    let freed: Promise<void> | undefined;
    assert.equal(
      await apply(f, argv, {
        beforeTransaction: async (candidate) => {
          if (candidate.id !== "target") return;
          const free = await holdUserRow(f, "target");
          freed = new Promise<void>((resolve) => setTimeout(resolve, 7000)).then(free);
        },
      }),
      2,
    );
    await freed;
    await assertOnlyTargetHeld(f);
    assert.match((await holdOf(f, "target")) ?? "", /^DB_READ_TIMEOUT:/);
    assert.ok(
      (await journal(f)).some(
        (row) => row.event === "closed_connection_rolled_back" && row.subject === subject("target"),
      ),
      "the pass showed its closed connection had let go before moving on",
    );
  }));

void test("a write that times out leaves the connection busy, so it is closed and proved rolled back", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate, db) => {
          if (candidate.id !== "target") return;
          await db.execute("UPDATE egghead_User SET name='must not stay' WHERE id='target'");
          await db.execute({ sql: "SELECT SLEEP(2)", timeout: 10 });
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.equal(
      await count(f, "SELECT COUNT(*) AS n FROM egghead_User WHERE name='must not stay'"),
      0,
    );
    assert.ok((await journal(f)).some((row) => row.event === "closed_connection_rolled_back"));
  }));

void test("a closed connection that can't be shown to have rolled back stops the run", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    let free: (() => Promise<void>) | undefined;
    const events: unknown[] = [];
    await assert.rejects(
      apply(f, argv, {
        emit: (event) => events.push(event),
        closedRollbackWaitMs: 600,
        beforeTransaction: async (candidate) => {
          assert.equal(candidate.id, "target", "nobody after them is touched");
          free = await holdUserRow(f, "target");
        },
      }),
      /DB_READ_TIMEOUT/,
    );
    await free?.();
    assert.ok(JSON.stringify(events).includes("rollback_unproven"));
    assert.equal(await usersNamed(f, "target"), 1);
    assert.equal(await usersNamed(f, "second"), 1);
  }));

void test("a COMMIT that gets no answer stops the run, even though the pass closed the connection", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    await assert.rejects(
      apply(f, argv, {
        beforeTransaction: async (candidate) => {
          assert.equal(candidate.id, "target", "nobody after them is touched");
        },
        // COMMIT reaches the server; only the answer is lost to our own timer.
        commit: async (db) => {
          await db.query("COMMIT");
          await db.query({ sql: "SELECT SLEEP(1)", timeout: 10 });
        },
      }),
    );
    const rows = await journal(f);
    assert.ok(rows.some((row) => row["transactionState"] === "commit-requested"));
    assert.ok(!rows.some((row) => row.event === "user_held"));
    assert.ok(!rows.some((row) => row.event === "closed_connection_rolled_back"));
    assert.equal(await usersNamed(f, "second"), 1);
  }));

void test("a failed rollback on a live connection still stops the run", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    await assert.rejects(
      apply(f, argv, {
        beforeTransaction: async (candidate) => {
          assert.equal(candidate.id, "target", "nobody after them is touched");
        },
        beforeMutations: () => saveProgress(f, "target", "late"),
        rollback: () => Promise.reject(new ErasureError("ROLLBACK_TRANSPORT_FAILED")),
      }),
      { code: "ROWS_CHANGED_BEFORE_COMMIT" },
    );
    assert.equal(await usersNamed(f, "second"), 1);
  }));

void test("a rollback that didn't undo the pass's own deletes is caught by the last readback", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    await assert.rejects(
      apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id === "target") await saveProgress(f, "target", "late");
        },
        // The server says yes to the rollback, but the deletes are there.
        rollback: async (db) => {
          await db.query("COMMIT");
        },
      }),
      { code: "HELD_DATA_READBACK_DRIFT" },
    );
  }));

void test("a broken connection isn't read as the database refusing a statement", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    await assert.rejects(
      apply(f, argv, {
        beforeMutations: (candidate) => {
          assert.equal(candidate.id, "target", "nobody after them is touched");
          // As Node reports it: a number, but no SQL state.
          throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104 });
        },
      }),
    );
    assert.equal(await usersNamed(f, "target"), 1);
    assert.equal(await usersNamed(f, "second"), 1);
    assert.equal(await holdOf(f, "target"), undefined);
  }));

void test("a statement the database refuses holds one person", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate, db) => {
          if (candidate.id === "target") await db.query("SELECT missing FROM egghead_User");
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.equal(await holdOf(f, "target"), "SQL_ERROR_HELD");
  }));

void test("a person who ran out of time after a write is still compared in full", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    // One table's change outlives a rollback that said yes. Their user row is fine.
    await assert.rejects(
      apply(f, argv, {
        beforeRead: async (phase, id) => {
          if (phase === "commit-check" && id === "target")
            throw new ErasureError("TRANSACTION_READBACK_BUDGET_EXCEEDED");
        },
        rollback: async (db) => {
          await db.rollback();
          await db.query("DELETE FROM egghead_Purchase WHERE userId='target'");
        },
      }),
      { code: "HELD_DATA_READBACK_DRIFT" },
    );
    assert.equal(await usersNamed(f, "target"), 1);
  }));

void test("a held person a writer changes again later in the run is recorded, not a fault", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id === "target") await saveProgress(f, "target", "late");
        },
        beforeTransaction: async (candidate) => {
          // The pass had sent, then rolled back, a change to this same row.
          if (candidate.id === "second")
            await f.db.execute("UPDATE egghead_User SET name='Changed' WHERE id='target'");
        },
      }),
      2,
    );
    await assertOnlyTargetHeld(f);
    assert.deepEqual(
      (await journal(f)).find((row) => row.event === "held_data_changed"),
      {
        event: "held_data_changed",
        subject: subject("target"),
        tables: ["egghead_ResourceProgress", "egghead_User"],
      },
    );
    // The saved readback plan carries the same record, so a resume agrees.
    const later = await readbackLater(f);
    assert.equal(later.outcome, 2);
    assert.ok(later.rows.some((row) => row.event === "held_data_changed"));
    assert.deepEqual(later.rows.at(-1)?.["writers"], { state: "running" });
  }));

/** The production store that lifts a block when its owner signs in again. */
async function signInLift(f: Fixture) {
  const pool = mysql.createPool({ uri: f.raw, timezone: "Z", connectionLimit: 1 });
  try {
    const store = createMysqlSelfServiceStore(drizzle(pool, { mode: "planetscale", schema }));
    return await store.lift({ hmac: f.hmac, at: new Date() });
  } finally {
    await pool.end();
  }
}
const LIFTS: Record<string, (f: Fixture) => Promise<unknown>> = {
  "by hand": (f) =>
    f.db.execute("UPDATE egghead_ErasureSuppression SET liftedAt = NOW() WHERE hmac = ?", [f.hmac]),
  "by the person signing in": signInLift,
};
for (const [how, lift] of Object.entries(LIFTS))
  void test(`a block lifted ${how} mid-run holds that person`, async () =>
    fixture(async (f) => {
      const { argv } = await twoPeople(f);
      assert.equal(
        await apply(f, argv, {
          beforeTransaction: async (candidate) => {
            if (candidate.id === "target") await lift(f);
          },
        }),
        2,
      );
      await assertOnlyTargetHeld(f);
      assert.equal(await holdOf(f, "target"), "PER_USER_DELETE_DRIFT");
    }));

void test("a sign-in that would lift the block waits for the pass, and finds the account gone", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    let lifting: Promise<boolean> | undefined;
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id !== "target") return;
          lifting = signInLift(f);
          await untilLockWait(f);
        },
      }),
      0,
    );
    assert.equal(await lifting, true);
    assert.equal(await usersNamed(f, "target"), 0);
  }));

void test("a row about an erased person that lands after the pass's last look at its table is found later", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    // A request that was already under way with the old id. The run is over.
    assert.equal(await apply(f, argv), 0);
    const clean = (await journal(f)).at(-1);
    assert.equal(clean?.event, "clean_readback");
    assert.equal(clean?.["readbackPlan"], "apply.jsonl.readback-sealed");
    await saveProgress(f, "target", "late");
    const later = await readbackLater(f);
    assert.equal(later.outcome, "FINAL_SUPPRESSION_REDISCOVERY_FAILED");
    const [left, ...more] = z
      .array(z.looseObject({ table: z.string() }))
      .parse(leftOver(later.rows));
    assert.deepEqual(more, []);
    assert.equal(left?.table, "egghead_ResourceProgress");
    assert.equal(left?.["ofErasedAccount"], 1);
    // New or not, it names the deleted account.
    assert.deepEqual(peopleDone(later.rows), {
      done: [subject("second")],
      notDone: { [subject("target")]: ["rows_left"] },
    });
  }));

void test("a row added to a table between the second read and COMMIT is caught by the final scan", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    await assert.rejects(
      apply(f, argv, {
        commit: async (db) => {
          // Every table has had its second read by now.
          if (!(await count(f, "SELECT COUNT(*) AS n FROM egghead_ResourceProgress")))
            await saveProgress(f, "target", "late");
          await db.query("COMMIT");
        },
      }),
      { code: "FINAL_SUPPRESSION_REDISCOVERY_FAILED" },
    );
    assert.deepEqual(leftOver(await journal(f)), [
      {
        prefix: f.hmac.slice(0, 16),
        table: "egghead_ResourceProgress",
        rows: 1,
        ofErasedAccount: 1,
        notAfterDelete: 1,
      },
    ]);
  }));

const LINK_DATES = {
  "dated by the database": "CURRENT_TIMESTAMP(3)",
  "dated by a server whose clock is ahead": "DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL 5 SECOND)",
};
for (const [how, createdAt] of Object.entries(LINK_DATES))
  void test(`a sign-in link asked for just before COMMIT is not taken for a new sign-in, ${how}`, async () =>
    fixture(async (f) => {
      const { argv } = await twoPeople(f);
      let asked = false;
      await assert.rejects(
        apply(f, argv, {
          commit: async (db) => {
            // The second connection has read this table by now. The row has only the address.
            if (!asked)
              await f.db.execute(
                `INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES ('erase@example.invalid','synthetic',DATE_ADD(NOW(),INTERVAL 1 DAY),${createdAt})`,
              );
            asked = true;
            await db.query("COMMIT");
          },
        }),
        { code: "FINAL_SUPPRESSION_REDISCOVERY_FAILED" },
      );
      const left = [
        {
          prefix: f.hmac.slice(0, 16),
          table: "egghead_VerificationToken",
          rows: 1,
          ofErasedAccount: 0,
          notAfterDelete: 1,
        },
      ];
      assert.deepEqual(leftOver(await journal(f)), left);
      const look = async () => {
        const later = await readbackLater(f);
        return { left: leftOver(later.rows), people: peopleDone(later.rows) };
      };
      const notDone = {
        done: [subject("second")],
        notDone: { [subject("target")]: ["rows_left"] },
      };
      assert.deepEqual(await look(), { left, people: notDone });
      // One without a date says nothing either way.
      await f.db.execute("UPDATE egghead_VerificationToken SET createdAt = NULL");
      assert.deepEqual(await look(), { left, people: notDone });
    }));

void test("nobody is done while requests from before the delete can still be under way", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(await apply(f, argv), 0);
    const early = await readbackLater(f, { laterScanMs: 60000 });
    assert.equal(early.outcome, 0);
    assert.deepEqual(peopleDone(early.rows), {
      done: [],
      notDone: { [subject("target")]: ["too_soon"], [subject("second")]: ["too_soon"] },
    });
    assert.deepEqual(reasonCounts(early.rows), { too_soon: 2 });
    assert.deepEqual(reasonCounts((await readbackLater(f)).rows), {});
    assert.deepEqual(peopleDone((await readbackLater(f)).rows), {
      done: [subject("target"), subject("second")].toSorted(),
      notDone: {},
    });
  }));

void test("a buyer whose purchase named their membership is done, and the purchase stays", async () =>
  fixture(async (f) => {
    await personalOrganization(f);
    await f.db.query(
      "UPDATE egghead_Purchase SET organizationId = 'personal', organizationMembershipId = 'seat' WHERE id = 'money'",
    );
    const { argv } = await twoPeople(f);
    assert.equal(await apply(f, argv), 0);
    assert.equal(
      await count(
        f,
        "SELECT COUNT(*) AS n FROM egghead_Purchase WHERE id = 'money' AND userId IS NULL AND organizationId IS NULL AND organizationMembershipId IS NULL",
      ),
      1,
    );
    const later = await readbackLater(f);
    assert.equal(later.outcome, 0);
    assert.deepEqual(peopleDone(later.rows), {
      done: [subject("target"), subject("second")].toSorted(),
      notDone: {},
    });
  }));

void test("a held person's rows changing the way the pass would have doesn't keep the answer about the others", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id === "target") await saveProgress(f, "target", "late");
        },
      }),
      2,
    );
    await f.db.query("UPDATE egghead_Purchase SET userId = NULL WHERE id = 'money'");
    const later = await readbackLater(f);
    assert.equal(later.outcome, "HELD_DATA_READBACK_DRIFT");
    assert.deepEqual(peopleDone(later.rows), {
      done: [subject("second")],
      notDone: { [subject("target")]: ["not_deleted"] },
    });
  }));

void test("a late row that names only a deleted membership is found", async () =>
  fixture(async (f) => {
    await personalOrganization(f);
    const { argv } = await twoPeople(f);
    let added = false;
    await assert.rejects(
      apply(f, argv, {
        commit: async (db) => {
          if (!added)
            await f.db.query(
              "INSERT INTO egghead_OrganizationMembershipRole (organizationMembershipId,roleId,organizationId,active) VALUES ('seat','owner','personal',1)",
            );
          added = true;
          await db.query("COMMIT");
        },
      }),
      { code: "FINAL_SUPPRESSION_REDISCOVERY_FAILED" },
    );
    const left = [
      {
        prefix: f.hmac.slice(0, 16),
        table: "egghead_OrganizationMembershipRole",
        rows: 1,
        ofErasedAccount: 1,
        notAfterDelete: 1,
      },
    ];
    assert.deepEqual(leftOver(await journal(f)), left);
    assert.deepEqual(leftOver((await readbackLater(f)).rows), left);
  }));

void test("a COMMIT the database answers with an error stops the run too", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    await assert.rejects(
      apply(f, argv, {
        beforeTransaction: async (candidate) => {
          assert.equal(candidate.id, "target", "nobody after them is touched");
        },
        commit: () =>
          Promise.reject(
            Object.assign(new Error("synthetic"), {
              code: "ER_LOCK_DEADLOCK",
              errno: 1213,
              sqlState: "40001",
            }),
          ),
      }),
    );
    assert.equal(await holdOf(f, "target"), undefined, "never held as if it were rolled back");
    assert.deepEqual(peopleDone((await readbackLater(f, { laterScanMs: 600000 })).rows).notDone, {
      [subject("target")]: ["too_soon", "not_deleted"],
      [subject("second")]: ["not_deleted"],
    });
    const later = await readbackLater(f);
    assert.equal(later.outcome, 2);
    assert.equal(later.rows.find((row) => row.event === "unanswered_commit")?.["deleted"], false);
    assert.deepEqual(peopleDone(later.rows), {
      done: [],
      notDone: { [subject("target")]: ["not_deleted"], [subject("second")]: ["not_deleted"] },
    });
  }));

void test("a COMMIT without an answer doesn't keep the others from being shown done", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    let commits = 0;
    await assert.rejects(
      apply(f, argv, {
        commit: async (db) => {
          await db.query("COMMIT");
          // The second person's landed as well, but the answer is lost.
          if (++commits === 2) throw new ErasureError("COMMIT_TRANSPORT_TIMEOUT");
        },
      }),
      { code: "COMMIT_TRANSPORT_TIMEOUT" },
    );
    const later = await readbackLater(f);
    assert.equal(later.outcome, 0);
    const both = [subject("target"), subject("second")].toSorted();
    assert.deepEqual(peopleDone(later.rows), { done: both, notDone: {} });
    // When theirs landed isn't known, so nothing found later can be called new.
    await f.db.execute(
      "INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES ('second@example.invalid','synthetic',DATE_ADD(NOW(),INTERVAL 1 DAY),DATE_ADD(NOW(),INTERVAL 1 HOUR))",
    );
    assert.deepEqual(peopleDone((await readbackLater(f)).rows), {
      done: [subject("target")],
      notDone: { [subject("second")]: ["rows_left"] },
    });
  }));

void test("a plan that was saved is still named when the journal fails after it", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    const file = path.join(f.dir, "apply.jsonl");
    const events: unknown[] = [];
    await assert.rejects(
      apply(f, argv, {
        emit: (event) => events.push(event),
        beforeMutations: async (candidate) => {
          if (candidate.id === "target") await saveProgress(f, "target", "late");
        },
        // The last reads before the plan is saved are the held person's billing.
        http: async (...request) => {
          const written = await readFile(file, "utf8").catch(() => "");
          if (written.includes('"rediscovery"')) await chmod(file, 0o400);
          return http(...request);
        },
      }),
    );
    assert.ok(events.some((event) => JSON.stringify(event).includes("journal_failed")));
    assert.ok(!events.some((event) => JSON.stringify(event).includes("readback_plan_failed")));
    await chmod(file, 0o600);
    assert.equal((await readbackLater(f)).outcome, 2);
  }));

void test("a held person's rows moving under the last reads leaves no transaction open", async () =>
  fixture(async (f) => {
    await personalOrganization(f);
    const { argv } = await twoPeople(f);
    let reading: Db | undefined,
      moved = false,
      open: number | undefined;
    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id === "target") await saveProgress(f, "target", "late");
        },
        beforeRead: async (phase, _id, db) => {
          if (phase === "held-readback") reading = db;
        },
        // Their membership is read by its member first, then by who invited them.
        connect: pausing(async (sql) => {
          if (!reading || moved || !/egghead_OrganizationMembership`.*`invitedById` IN/s.test(sql))
            return;
          moved = true;
          await f.db.query(
            "UPDATE egghead_OrganizationMembership SET role = 'member' WHERE id = 'seat'",
          );
        }),
        http: async (...request) => {
          if (moved)
            open = await count(
              f,
              "SELECT COUNT(*) AS n FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = ?",
              [String(reading?.threadId)],
            );
          return http(...request);
        },
      }),
      2,
    );
    assert.ok(
      (await journal(f)).some(
        (row) => row.event === "readback_pending" && row.code === "TARGET_CLOSURE_DRIFT",
      ),
    );
    assert.equal(open, 0);
  }));

void test("a person who asks for a link while the pass deletes them gets a new, empty account", async () =>
  fixture(async (f) => {
    // Someone held in the same run: they have to be compared all the same.
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('third','c@example.invalid','2020-01-04 00:00:00')",
    );
    await block(f, "c@example.invalid");
    const { argv } = await twoPeople(f);
    const email = "erase@example.invalid";
    const pool = mysql.createPool({ uri: f.raw, timezone: "Z", connectionLimit: 1 });
    try {
      const signIn = ownSignIn({ pool, email, key });
      let asking: Promise<boolean> | undefined;
      // The form waits for the pass. The link's row then holds the address
      // again, so the last scan stops the run, after everyone was done.
      await assert.rejects(
        apply(f, argv, {
          beforeMutations: async (candidate) => {
            if (candidate.id === "third") await saveProgress(f, "third", "late");
            if (candidate.id !== "target") return;
            asking = signIn.askForLink();
            await untilLockWait(f);
          },
        }),
        /FINAL_SUPPRESSION_REDISCOVERY_FAILED/,
      );
      assert.equal(await asking, true);
      assert.equal(await usersNamed(f, "target"), 0);
      assert.equal(await usersNamed(f, "second"), 0);
      assert.equal(await usersNamed(f, "third"), 1);
      const signedIn = (table: string) => ({
        prefix: f.hmac.slice(0, 16),
        table,
        rows: 1,
        ofErasedAccount: 0,
        notAfterDelete: 0,
      });
      const stopped = await journal(f);
      // The link is less than a minute newer than the delete, so it can't be called new.
      assert.deepEqual(
        z
          .array(
            z.object({
              table: z.string(),
              ofErasedAccount: z.number(),
              notAfterDelete: z.number(),
            }),
          )
          .parse(leftOver(stopped)),
        [{ table: "egghead_VerificationToken", ofErasedAccount: 0, notAfterDelete: 1 }],
      );
      assert.deepEqual(compared(stopped), [subject("third")]);

      const clicked = await signIn.clickLink();
      assert.equal(clicked.status, 302);
      assert.equal(clicked.headers.get("location"), "https://sign-in.example.test/profile");
      assert.ok(clicked.headers.getSetCookie().some((value) => value.includes("session-token=")));
      const theirs = (sql: string) => count(f, sql, [email]);
      assert.equal(await theirs("SELECT COUNT(*) AS n FROM egghead_User WHERE email = ?"), 1);
      const joined = (table: string) =>
        theirs(
          `SELECT COUNT(*) AS n FROM ${table} t JOIN egghead_User u ON u.id = t.userId WHERE u.email = ?`,
        );
      assert.equal(await joined("egghead_Session"), 1);
      assert.equal(await joined("egghead_Purchase"), 0);
      // As if they had asked a few minutes after the delete.
      await f.db.execute(
        "UPDATE egghead_VerificationToken SET createdAt = DATE_ADD(createdAt, INTERVAL 5 MINUTE) WHERE identifier = ?",
        [email],
      );
      await f.db.execute(
        "UPDATE egghead_User SET createdAt = DATE_ADD(createdAt, INTERVAL 5 MINUTE) WHERE email = ?",
        [email],
      );
      // The later scan names every row the sign-in made, and nothing else.
      const later = await readbackLater(f);
      assert.equal(later.outcome, "FINAL_SUPPRESSION_REDISCOVERY_FAILED");
      assert.deepEqual(leftOver(later.rows), [
        signedIn("egghead_Session"),
        signedIn("egghead_User"),
        // The clicked link's row stays until it expires.
        signedIn("egghead_VerificationToken"),
      ]);
      assert.deepEqual(compared(later.rows), [subject("third")]);
      const done = [subject("target"), subject("second")].toSorted();
      assert.deepEqual(peopleDone(later.rows), {
        done,
        notDone: { [subject("third")]: ["not_deleted"] },
      });
      // An account from before the delete isn't new, and then neither is its session.
      await f.db.execute(
        "UPDATE egghead_User SET createdAt = '2022-01-01 00:00:00' WHERE email = ?",
        [email],
      );
      const older = await readbackLater(f);
      assert.deepEqual(leftOver(older.rows), [
        { ...signedIn("egghead_Session"), notAfterDelete: 1 },
        { ...signedIn("egghead_User"), notAfterDelete: 1 },
        signedIn("egghead_VerificationToken"),
      ]);
      assert.deepEqual(peopleDone(older.rows).notDone[subject("target")], ["rows_left"]);
    } finally {
      await pool.end();
    }
  }));

void test("blocks added while the pass runs are left for the next run", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('later','later@example.invalid','2020-01-04 00:00:00')",
    );
    const { argv } = await twoPeople(f);
    assert.equal(
      await apply(f, argv, {
        // One for someone with an account here, one for nobody we know.
        beforeMutations: async (candidate) => {
          if (candidate.id !== "target") return;
          await block(f, "later@example.invalid");
          await block(f, "stranger@example.invalid");
        },
      }),
      0,
    );
    assert.equal(await usersNamed(f, "target"), 0);
    assert.equal(await usersNamed(f, "second"), 0);
    assert.equal(await usersNamed(f, "later"), 1, "never part of the reviewed list");
    assert.ok((await journal(f)).some((row) => row.event === "clean_readback"));
  }));

void test("blocks added between the review and the run refuse it before anything is deleted", async () =>
  fixture(async (f) => {
    await f.db.execute(
      "INSERT INTO egghead_User (id,email,createdAt) VALUES ('later','later@example.invalid','2020-01-04 00:00:00')",
    );
    const { argv } = await twoPeople(f);
    await block(f, "later@example.invalid");
    await assert.rejects(apply(f, argv), { code: "RAILS_CANDIDATE_SET_MISMATCH" });
    assert.equal(await usersNamed(f, "target"), 1);
  }));

/** Stripe for a run with one paying person in it. */
const payingHttp: typeof fetch = async (request) => {
  const url = new URL(request instanceof Request ? request.url : request);
  const plan = { id: "sub_payer", customer: "cus_payer", created: 100, status: "active" };
  if (url.pathname === "/v1/subscriptions/sub_payer") return Response.json(plan);
  if (url.pathname === "/v1/subscriptions" && url.searchParams.get("customer") === "cus_payer")
    return Response.json({ data: [plan], has_more: false });
  return Response.json({ data: [], has_more: false });
};
for (const listed of [false, true])
  void test(`a blocked person who still pays renews during the run and doesn't stop it (${listed ? "with" : "without"} a subject list)`, async () =>
    fixture(async (f) => {
      await f.db.execute(
        "INSERT INTO egghead_User (id,email,createdAt) VALUES ('payer','payer@example.invalid','2020-01-04 00:00:00')",
      );
      await block(f, "payer@example.invalid");
      await seedSubscription(f, {
        name: "payer",
        owner: "payer",
        kind: "individual",
        seats: [{ membership: "payer-seat", user: "payer", invitedBy: "payer" }],
      });
      await addSecond(f);
      await refreshEvidence(f);
      if (listed) {
        const file = path.join(f.dir, "subjects.json");
        const bytes = JSON.stringify({
          version: 1,
          hmacs: [f.hmac, await suppressionHmac("second@example.invalid", key)],
        });
        await writeFile(file, bytes);
        f.args.push("--subject-file", file, "--subject-sha", sha(bytes));
      }
      assert.ok(
        [0, 4].includes(
          await runCli([...f.args, "--out", f.out], f.env, { http: payingHttp, emit }),
        ),
      );
      const { argv } = await f.applyArgs();
      await withSubscriptionWriter(f, {}, async (writer) => {
        const code = await apply(f, argv, {
          http: payingHttp,
          beforeMutations: async (candidate) => {
            if (candidate.id !== "target") return;
            const renewed = await writer.deliver("renewed", "sub_payer", "cus_payer");
            assert.equal(z.object({ status: z.string() }).parse(renewed).status, "applied");
          },
        });
        // 4 is the pass's exit for a support note, here the paying customer.
        assert.ok(code === 0 || code === 4, `exit ${code}`);
      });
      assert.equal(await usersNamed(f, "target"), 0);
      assert.equal(await usersNamed(f, "second"), 0);
      assert.equal(await usersNamed(f, "payer"), 1);
      assert.equal(
        await count(
          f,
          "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE userId='payer' AND deletedAt IS NULL AND UNIX_TIMESTAMP(expiresAt) = ?",
          [String(RENEWED)],
        ),
        1,
        "the renewal is kept",
      );
      const rows = await journal(f);
      assert.equal(rows.at(-1)?.event, "clean_readback");
      assert.equal(rows.at(-1)?.["heldDataChanged"], listed ? 0 : 1);
      assert.equal(
        rows.some((row) => row.event === "held_data_changed"),
        !listed,
        "a listed run never reads the payer at all",
      );
    }));

void test("the receipt and the journal say what the writers were doing", async () =>
  fixture(async (f) => {
    await f.dry();
    const receipt = z
      .looseObject({ version: z.number(), writers: z.unknown() })
      .parse(JSON.parse(await readFile(f.out, "utf8")));
    assert.equal(receipt.version, 10);
    assert.deepEqual(receipt.writers, { state: "running" });
    assert.ok(!("grantWriterPauseReference" in receipt));
    const { argv } = await f.applyArgs();
    await assert.rejects(apply(f, [...argv, "--grant-writer-paused", "no"]), {
      code: "GRANT_WRITER_PAUSE_REFERENCE_INVALID",
    });
    // Approved for a run with the writers on.
    await assert.rejects(apply(f, [...argv, "--grant-writer-paused", "lockjaw-env-readback:off"]), {
      code: "WRITERS_STATE_CHANGED",
    });
    assert.equal(await usersNamed(f, "target"), 1);
    assert.equal(await apply(f, argv), 0);
    const rows = await journal(f);
    for (const event of ["apply_started", "clean_readback"])
      assert.deepEqual(rows.find((row) => row.event === event)?.["writers"], { state: "running" });
  }));

void test("a receipt approved for a paused grant writer is refused when it is on, or paused for another reason", async () =>
  fixture(async (f) => {
    f.args.push("--grant-writer-paused", "lockjaw-env-readback:off");
    await f.dry();
    const { argv } = await f.applyArgs();
    const flag = argv.indexOf("--grant-writer-paused");
    await sequence(
      [argv.toSpliced(flag, 2), argv.with(flag + 1, "lockjaw-env-readback:new")],
      (other) => assert.rejects(apply(f, other), { code: "WRITERS_STATE_CHANGED" }),
    );
    assert.equal(await apply(f, argv), 0);
    assert.deepEqual((await journal(f)).at(-1)?.["writers"], {
      state: "grant-writer-paused",
      reference: "lockjaw-env-readback:off",
    });
  }));

void test("what the pass sent reads the same after it is sealed and opened again", async () =>
  fixture(async (f) => {
    // A date, a number past what JavaScript holds exactly, JSON and a null: a value
    // that came back as another type would hide the pass's own change.
    await f.db.query(
      "CREATE TABLE sealed_values (id BIGINT UNSIGNED PRIMARY KEY, at DATETIME(3), day DATE, n INT, price DECIMAL(20,4), fields JSON, note TEXT)",
    );
    await f.db.query(
      "INSERT INTO sealed_values VALUES (18446744073709551615,'2023-01-02 03:04:05.678','2023-01-02',7,12.3400,'{\"a\":1}',NULL)",
    );
    const rows = await queryRows(f.db, "SELECT * FROM sealed_values");
    assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows);
    assert.deepEqual(openPlan(sealPlan({ rows }, key), key), { rows });
    for (const value of Object.values(rows[0] ?? {}))
      assert.ok(value === null || ["string", "number"].includes(typeof value), typeof value);
  }));

void test("a receipt or readback plan from before this change is refused", async () =>
  fixture(async (f) => {
    const { argv } = await twoPeople(f);
    const receipt = z.looseObject({}).parse(JSON.parse(await readFile(f.out, "utf8")));
    const { writers: _writers, ...rest } = receipt;
    const file = path.join(f.dir, "old.json");
    await sequence(
      [
        { ...rest, version: 9, grantWriterPauseReference: null },
        { ...rest, version: 10 },
      ],
      async (old) => {
        const bytes = JSON.stringify(old);
        await writeFile(file, bytes);
        const next = argv
          .with(argv.indexOf("--receipt") + 1, file)
          .with(argv.indexOf("--receipt-sha") + 1, sha(bytes));
        await assert.rejects(apply(f, next), z.ZodError);
      },
    );
    assert.equal(await usersNamed(f, "target"), 1);

    assert.equal(
      await apply(f, argv, {
        beforeMutations: async (candidate) => {
          if (candidate.id === "target") await saveProgress(f, "target", "late");
        },
      }),
      2,
    );
    const saved = z
      .looseObject({ kind: z.literal("readback-v3") })
      .parse(
        openPlan(await readFile(path.join(f.dir, "apply.jsonl.readback-sealed"), "utf8"), key),
      );
    const bytes = sealPlan({ ...saved, kind: "readback-v2" }, key);
    const plan = path.join(f.dir, "old.readback");
    await writeFile(plan, bytes);
    await assert.rejects(
      runCli(
        [
          ...f.args.slice(0, 6),
          "--readback-only",
          plan,
          "--readback-sha",
          sha(bytes),
          "--out",
          path.join(f.dir, "old-resume.jsonl"),
        ],
        f.env,
        { http, emit },
      ),
      z.ZodError,
    );
  }));

// The rule itself, on plain rows: who changed a held person's data?
void test("a held person's changed rows are judged by the statements the pass sent", () => {
  const columns: Column[] = [
    { table: "t", column: "id", dataType: "varchar", primary: true },
    { table: "t", column: "email", dataType: "varchar", primary: false },
    { table: "t", column: "name", dataType: "varchar", primary: false },
  ];
  const row: Row = { id: "a", email: "a@example.invalid", name: "A" };
  const change = (set: Row | null): Change => ({ table: "t", key: { id: "a" }, before: row, set });
  const judge = (now: Row[], input: { committed?: Change[]; undone?: Change[] } = {}) =>
    heldChanges({
      columns,
      expected: { t: [row] },
      now: { t: now },
      committed: input.committed ?? [],
      undone: input.undone ?? [],
    });
  const same = { pass: [], others: [] };
  const ours = { pass: ["t"], others: [] };
  const theirs = { pass: [], others: ["t"] };
  const renamed = { ...row, name: "B" };
  assert.deepEqual(judge([row]), same);
  // The pass sent nothing for the row, whatever happened to it.
  assert.deepEqual(judge([]), theirs);
  assert.deepEqual(judge([renamed]), theirs);
  assert.deepEqual(judge([row, { ...row, id: "b" }]), theirs);
  // It sent a delete and rolled back.
  assert.deepEqual(judge([row], { undone: [change(null)] }), same);
  assert.deepEqual(judge([], { undone: [change(null)] }), ours);
  assert.deepEqual(judge([renamed], { undone: [change(null)] }), theirs);
  // It would have moved the row to someone else. The person no longer has it.
  assert.deepEqual(judge([], { undone: [change({ name: null })] }), ours);
  // It sent an update and rolled back. One of its values there is enough to stop.
  const update = change({ email: "erased", name: "A" });
  assert.deepEqual(judge([{ ...row, email: "erased" }], { undone: [update] }), ours);
  assert.deepEqual(judge([{ ...renamed, email: "erased" }], { undone: [update] }), ours);
  assert.deepEqual(judge([renamed], { undone: [update] }), theirs);
  // It committed a change to the row, so any other content is unexplained.
  assert.deepEqual(judge([renamed], { committed: [change({ name: "A" })] }), ours);
});
