// The batched undo of an access import, on MySQL. It has a database of its own beside the
// one in ACCESS_DELTA_MYSQL_URL, because access-delta.test.ts rebuilds that one while this
// file runs. All people, teams and plans are made up.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import mysql from "mysql2/promise";
import { z } from "zod";

import { suppressionHmac } from "@egghead/core/erasure-suppression";
import type { AccessEntitlementRow } from "../apps/web/src/access/evaluate";
import { blockListKeyMark } from "../apps/web/src/access/blocked-people";
import { parseRailsAccessExport, type DeltaOp } from "../apps/web/src/access/rails-access-delta";
import {
  databaseUserSha256,
  hostSha256,
  newCursor,
  planSha256,
  serializePlan,
  type ApplyCursor,
} from "../apps/web/src/access/rails-access-delta-plan";
import {
  captureUndo,
  stampUndo,
  type UndoRow,
} from "../apps/web/src/access/rails-access-delta-rollback";
import {
  checkUndo,
  undoExitCode,
  undoImport,
  UndoRowChangedError,
  UndoStoppedError,
  type UndoCheck,
  type UndoOptions,
  type UndoResult,
  type UndoStep,
} from "../apps/web/src/access/rails-access-delta-undo";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { FIXTURE_DDL, FIXTURE_TABLES, ids, julyCourseBuilder } from "./access-delta.fixtures";
import { novemberExportText, NOW_ISO } from "./access-delta.fixtures";
import { describeError, isRetryable } from "./access-delta-errors";
import { saveImportCursor, undoFileOf, undoHasStarted } from "./access-delta-files";
import { defaultGateInputs } from "./access-delta-run";

const mysqlUrl = process.env["ACCESS_DELTA_MYSQL_URL"];
const KEY = "synthetic-access-fixture-key";
const NOW_MS = Date.parse(NOW_ISO);
const LATER = "2036-06-01 00:00:00.000";
const SOONER = "2036-01-01 00:00:00.000";
const PAST = "2026-01-01 00:00:00.000";

type Table = UndoRow["table"];
type Row = Record<string, unknown> & { readonly id: string };
type World = Readonly<Record<Table, readonly Row[]>>;
const TABLES = [
  "egghead_User",
  "egghead_Organization",
  "egghead_OrganizationMembership",
  "egghead_Entitlement",
] as const;

const person = (id: string, more: Record<string, unknown> = {}): Row => ({
  id,
  email: `${id}@example.test`,
  name: id,
  fields: { legacyRailsUserId: `9${id.replace(/\D/g, "")}` },
  ...more,
});
const team = (id: string): Row => ({ id, name: id, fields: {} });
const seat = (id: string, userId: string, organizationId: string, open = true): Row => ({
  id,
  userId,
  organizationId,
  invitedById: userId,
  role: "member",
  fields: { source: "rails_account_user", hasAccountMemberRole: open },
});
const grant = (id: string, more: Record<string, unknown> = {}): Row => ({
  id,
  entitlementType: "egghead_all_access_subscription",
  userId: null,
  organizationId: null,
  sourceType: "rails_gift",
  sourceId: id,
  metadata: {},
  expiresAt: null,
  deletedAt: null,
  ...more,
});

/** Small and repeatable: the same seed gives the same worlds. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 48_271) >>> 0) % 2_147_483_647;
    return state / 2_147_483_647;
  };
  return {
    chance: (share: number) => next() < share,
    pick: <T>(items: readonly [T, ...T[]]): T =>
      items[Math.floor(next() * items.length)] ?? items[0],
  };
}

const PEOPLE = ["p1", "p2", "p3", "p4", "p5"] as const;
const TEAMS = ["t1", "t2", "t3"] as const;

/** One made-up import: any row can move, open, close, end sooner or later, or be new. */
function randomImport(seed: number): { readonly was: World; readonly is: World } {
  const { chance, pick } = random(seed * 7919 + 1);
  const someSeat = (id: string) => seat(id, pick(PEOPLE), pick(TEAMS), chance(0.7));
  const someGrant = (id: string) =>
    grant(id, {
      userId: chance(0.6) ? pick(PEOPLE) : null,
      organizationId: chance(0.6) ? pick(TEAMS) : null,
      ...(chance(0.3)
        ? {
            entitlementType: "egghead_playlist_access",
            metadata: { sellableId: pick(["11", "12"]), sellableType: "Playlist" },
          }
        : {}),
      expiresAt: pick([null, LATER, SOONER, PAST]),
      deletedAt: chance(0.3) ? PAST : null,
    });
  const moved = (id: string, row: Row, fresh: (id: string) => Row) =>
    chance(0.6) ? fresh(id) : row;
  const seats = ["s1", "s2", "s3", "s4"].map(someSeat);
  const grants = ["g1", "g2", "g3", "g4", "g5"].map(someGrant);
  // Often the added grant takes over from one that was there.
  const old = grants[pick([0, 1, 2, 3, 4])];
  const takesOver = chance(0.6);
  const shared = {
    egghead_User: PEOPLE.map((id) => person(id)),
    egghead_Organization: TEAMS.map(team),
  };
  return {
    was: { ...shared, egghead_OrganizationMembership: seats, egghead_Entitlement: grants },
    is: {
      egghead_User: [...shared.egghead_User, person("p6")],
      egghead_Organization: [...shared.egghead_Organization, team("t4")],
      egghead_OrganizationMembership: [
        ...seats.map((row) => moved(row.id, row, someSeat)),
        someSeat("s5"),
        seat("s6", "p6", "t4"),
      ],
      egghead_Entitlement: [
        ...grants.map((row) => moved(row.id, row, someGrant)),
        takesOver ? { ...old, id: "g6", sourceId: "g6", deletedAt: null } : someGrant("g6"),
        grant("g7", { userId: "p6", organizationId: "t4" }),
      ],
    },
  };
}

const onlyPerson = (row: Row): World => ({
  egghead_User: [row],
  egghead_Organization: [],
  egghead_OrganizationMembership: [],
  egghead_Entitlement: [],
});

const savedBatches = async (file: string) =>
  z
    .object({
      progress: z.object({
        batches: z.array(z.object({ rows: z.number() })),
        left: z.number(),
      }),
    })
    .parse(JSON.parse(await readFile(file, "utf8"))).progress;

/** An image as a plan file holds it: times are text. */
const asText = (row: Record<string, unknown> | null) =>
  row === null
    ? null
    : Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          value instanceof Date ? value.toISOString().replace("T", " ").replace("Z", "") : value,
        ]),
      );

type Images = Record<string, Record<string, unknown>[]>;
/** MySQL moves a person's `updatedAt` on every write to them. */
const withoutClock = (tables: Images): Images => ({
  ...tables,
  egghead_User: (tables["egghead_User"] ?? []).map(({ updatedAt: _clock, ...row }) => row),
});

const revokeUnderOneKey = (membershipId: string): DeltaOp => ({
  kind: "membership_revoke",
  key: "5:membership_revoke:s1",
  membershipId,
});

const nothingLeft = { close: 0, give: 0, swap: 0, rest: 0, remove: 0 };

type Holds = ReadonlyMap<string, ReadonlySet<string>>;
/** What people had at first, still had at `then`, and don't have at last. */
const lost = (first: Holds, then: Holds, last: Holds) =>
  [...first].flatMap(([id, what]) =>
    [...what].flatMap((one) =>
      then.get(id)?.has(one) && !last.get(id)?.has(one) ? [`${id} is without ${one}`] : [],
    ),
  );
const withFields = (error: Error, fields: object) => Object.assign(error, fields);
const addedGrants = (tables: Images) =>
  tables["egghead_Entitlement"]?.filter((row) => /g[67]/.test(String(row["id"])));
const leftIn = (check: UndoCheck | null | undefined) =>
  check?.left.map(({ id, reason, gaveMore }) => `${id} ${reason}${gaveMore ? " gave more" : ""}`);
const keptIn = (check: UndoCheck | null | undefined) => check?.kept.map(({ id }) => id).toSorted();
const restoredIn = (rows: UndoCheck["blocked"]) =>
  rows.map(({ id, restored }) => `${id} ${restored}`);
const idsOf = (rows: readonly { readonly id: string }[] = []) => rows.map(({ id }) => id);
type Database = Parameters<typeof undoImport>[0];
type SomeOptions = Omit<UndoOptions, "ops"> & Partial<Pick<UndoOptions, "ops">>;
/** `ops` has to be given, and only a few tests are about it. */
const undo = {
  checkUndo: (db: Database, rows: readonly UndoRow[], options: SomeOptions) =>
    checkUndo(db, rows, { ops: [], ...options }),
  undoImport: (db: Database, rows: readonly UndoRow[], options: SomeOptions) =>
    undoImport(db, rows, { ops: [], ...options }),
};
const seatFields = z.object({
  hasAccountMemberRole: z.boolean(),
  memberRoleClearedBy: z.string().optional(),
});

void test("the exit code: refused, stopped, somebody has to look, or as before", () => {
  const clean: UndoCheck = {
    rows: 3,
    done: 3,
    open: { close: 0, give: 0, swap: 0, rest: 0, remove: 0 },
    left: [],
    kept: [],
    people: { all: 1, leftAlone: 0 },
    blockedPeople: ["p1"],
    blocked: [],
    blockedSeats: [],
    blockedStillIn: [],
    endedSince: [],
    stay: [{ table: "egghead_User", id: "made" }],
    refused: [],
    largestGroup: 1,
  };
  const row = { table: "egghead_Entitlement" as const, id: "g1" };
  const refused = { ...clean, refused: [{ ...row, reason: "group_too_large" as const }] };
  // Refused comes first: nothing was written, whatever else there is.
  for (const end of ["check", null, clean, refused] as const)
    assert.equal(undoExitCode(refused, end), 1);
  assert.equal(undoExitCode(clean, "check"), 0);
  assert.equal(undoExitCode({ ...clean, open: { ...clean.open, give: 2 } }, "check"), 0);
  assert.equal(undoExitCode(clean, null), 3);
  assert.equal(undoExitCode(clean, clean), 0);
  const looks: readonly Partial<UndoCheck>[] = [
    refused,
    { left: [{ ...row, reason: "changed", gaveMore: false, blocked: false }] },
    { kept: [{ ...row, blocked: false }] },
    { blockedSeats: [{ table: "egghead_OrganizationMembership", id: "s1" }] },
    { blockedStillIn: [row] },
    ...(["close", "give", "swap", "rest", "remove"] as const).map((step) => ({
      open: { ...clean.open, [step]: 1 },
    })),
    { blocked: [{ ...row, restored: "nothing" }] },
  ];
  for (const more of looks) assert.equal(undoExitCode(clean, { ...clean, ...more }), 2);
  // `less`: their old state is back, because it only takes what the import gave. So that is
  // as before, and nobody has to look.
  assert.equal(undoExitCode(clean, { ...clean, blocked: [{ ...row, restored: "less" }] }), 0);
});

void test("an import stops once its undo has started, whatever else is wrong with that file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "access-delta-files-"));
  try {
    const cursorPath = path.join(dir, "cursor.json");
    const cursor = newCursor(
      { exportSha256: "e", database: "d", planSha256: planSha256([]), ops: [] },
      NOW_ISO,
    );
    await saveImportCursor(cursorPath, cursor);
    assert.equal((await stat(cursorPath)).mode & 0o777, 0o600);
    await writeFile(undoFileOf(cursorPath), "{}");
    const next = { ...cursor, batches: 7 };
    await assert.rejects(saveImportCursor(cursorPath, next), /an undo of this import has started/);
    // The cursor is written first: the undo looks at it after writing its own file.
    assert.deepEqual(JSON.parse(await readFile(cursorPath, "utf8")), next);
    // "Can't look" isn't "no undo": here the folder is a file.
    await assert.rejects(undoHasStarted(path.join(cursorPath, "cursor.json")), /ENOTDIR/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test("an error is printed by its number, never with a statement, a row or a piece of a file", () => {
  const secret = "somebody@example.test";
  const failed = `Failed query: update t set email = ? params: ${secret}`;
  const cases: [unknown, string, boolean][] = [
    [
      new Error(failed, {
        cause: withFields(new Error("gone"), { code: "PROTOCOL_CONNECTION_LOST" }),
      }),
      "database error PROTOCOL_CONNECTION_LOST",
      true,
    ],
    [
      withFields(new Error(`Duplicate entry '${secret}'`), { code: "ER_DUP_ENTRY", errno: 1062 }),
      "database error ER_DUP_ENTRY 1062",
      false,
    ],
    [
      withFields(new Error("Lock wait"), { code: "ER_LOCK_WAIT_TIMEOUT", errno: 1205 }),
      "database error ER_LOCK_WAIT_TIMEOUT 1205",
      true,
    ],
    [
      withFields(new Error(`open '/${secret}'`), { code: "ENOENT", errno: -2, syscall: "open" }),
      "file or system error ENOENT (open)",
      false,
    ],
    [withFields(new Error("write"), { code: "EPIPE", syscall: "write" }), "EPIPE", true],
    // What the rollback of a transaction says once its connection is gone.
    [
      withFields(new Error("Can't add new command when connection is in closed state"), {
        fatal: true,
      }),
      "database error, the connection is gone",
      true,
    ],
    [
      withFields(new Error(`Access denied for '${secret}'`), {
        code: "ER_ACCESS_DENIED_ERROR",
        errno: 1045,
        fatal: true,
      }),
      "database error ER_ACCESS_DENIED_ERROR 1045",
      false,
    ],
    [new Error(failed), "an error without a number", false],
    [new Error(secret, { cause: new Error("why") }), "an error without a number", false],
    [new SyntaxError(`Unexpected token in "${secret}"`), "isn't in the right form", false],
    [
      withFields(new TypeError(`Unknown option '--aply=${secret}'`), {
        code: "ERR_PARSE_ARGS_UNKNOWN_OPTION",
      }),
      "an option it doesn't know",
      false,
    ],
    [secret, "an error without a number", false],
    [new Error("set TZ=UTC"), "set TZ=UTC", false],
  ];
  for (const [error, text, retry] of cases) {
    const said = describeError(error);
    assert.ok(said.includes(text), said);
    assert.ok(!said.includes(secret), said);
    assert.equal(isRetryable(error), retry, said);
  }
});

void describe(
  "undo an import in batches",
  { skip: mysqlUrl ? false : "set ACCESS_DELTA_MYSQL_URL" },
  () => {
    type Store = typeof import("../apps/web/src/access/rails-access-delta-store");
    type Evaluate = typeof import("../apps/web/src/access/evaluate");
    let store: Store;
    let evaluate: Evaluate;
    let run: typeof import("./access-delta-run");
    let db: ReturnType<typeof import("../apps/web/src/db/adapter").getEggheadDatabase>;
    let pool: mysql.Pool;
    let url = "";
    let database = "";
    const now = () => NOW_MS;

    before(async () => {
      const target = new URL(mysqlUrl ?? "");
      const given = target.pathname.slice(1);
      if (!given.endsWith("_test") || !["127.0.0.1", "localhost"].includes(target.hostname))
        throw new Error("the undo suite creates its own database: local MySQL only");
      database = given.replace(/_test$/, "_undo_test");
      const admin = await mysql.createConnection(target.toString());
      await admin.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
      await admin.end();
      target.pathname = `/${database}`;
      url = target.toString();
      process.env["DATABASE_URL"] = url;
      process.env["EGGHEAD_RUNTIME"] = "local";
      process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
      store = await import("../apps/web/src/access/rails-access-delta-store");
      evaluate = await import("../apps/web/src/access/evaluate");
      run = await import("./access-delta-run");
      const docker = await import("../apps/web/src/db/local-docker");
      docker.assertCommerceWritesAllowed(url);
      pool = docker.getEggheadMysqlPool();
      // access-delta.test.ts shortens the server's own limit for a moment.
      pool.on("connection", (connection) => {
        void connection.query("SET SESSION innodb_lock_wait_timeout = 50");
      });
      db = (await import("../apps/web/src/db/adapter")).getEggheadDatabase();
    });
    after(async () => {
      await pool?.end();
    });
    beforeEach(async () => {
      await Promise.all(
        FIXTURE_TABLES.map((table) => pool.query(`DROP TABLE IF EXISTS \`${table}\``)),
      );
      await Promise.all(FIXTURE_DDL.map((ddl) => pool.query(ddl)));
      // As on production: every write to a person moves this, a sign-in too.
      await pool.query(
        "ALTER TABLE egghead_User ADD COLUMN updatedAt timestamp(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)",
      );
    });

    async function query(statement: string, params: unknown[] = []) {
      const [rows] = await pool.query(statement, params);
      return z.array(z.record(z.string(), z.unknown())).catch([]).parse(rows);
    }

    /**
     * Make the tables hold exactly these rows. One after the other within a table: MySQL
     * is still clearing away the deleted ones, and inserts side by side can deadlock then.
     */
    async function write(world: World) {
      await Promise.all(
        TABLES.map(async (table) => {
          await query(`DELETE FROM ${table}`);
          await world[table].reduce(async (previous, row) => {
            await previous;
            const columns = Object.entries(row);
            await query(
              `INSERT INTO ${table} (${columns.map(([name]) => name).join(", ")}, createdAt) VALUES (${columns.map(() => "?").join(", ")}, '2025-01-01 00:00:00.000')`,
              columns.map(([, value]) =>
                value !== null && typeof value === "object" && !(value instanceof Date)
                  ? JSON.stringify(value)
                  : value,
              ),
            );
          }, Promise.resolve());
        }),
      );
      // Not the clock: a row that nobody touched must have the same image again.
      await Promise.all([
        query("UPDATE egghead_Entitlement SET updatedAt = '2025-01-01 00:00:00.000'"),
        query("UPDATE egghead_User SET updatedAt = '2025-01-01 00:00:00.000'"),
      ]);
    }

    async function images() {
      const entries = await Promise.all(
        TABLES.map(async (table) => [table, await query(`SELECT * FROM ${table} ORDER BY id`)]),
      );
      return z
        .record(z.string(), z.array(z.record(z.string(), z.unknown())))
        .parse(Object.fromEntries(entries));
    }

    /** An import that turned `was` into `is`, and the rows its cursor holds. */
    async function imported(was: World, is: World): Promise<UndoRow[]> {
      await write(was);
      const earlier = await images();
      const kept = new Map(
        TABLES.flatMap((table) =>
          (earlier[table] ?? []).map((row) => [`${table}:${String(row["id"])}`, row] as const),
        ),
      );
      await write(is);
      const rows = TABLES.flatMap((table) =>
        is[table].map(
          ({ id }): UndoRow => ({
            table,
            id,
            // As a plan file holds them.
            before: z
              .record(z.string(), z.unknown())
              .nullable()
              .parse(JSON.parse(JSON.stringify(asText(kept.get(`${table}:${id}`) ?? null)))),
          }),
        ),
      );
      return stampUndo(db, rows);
    }

    /** What each person can open at NOW, by the statement the site itself runs. */
    async function access() {
      const connection = await pool.getConnection();
      try {
        await connection.query("SET TIMESTAMP = ?", [NOW_MS / 1000]);
        const people = await query("SELECT id FROM egghead_User ORDER BY id");
        const found = new Map<string, ReadonlySet<string>>();
        await people.reduce(async (previous, { id }) => {
          await previous;
          const [rows] = await connection.execute<AccessEntitlementRow[]>(
            evaluate.ACCESS_ENTITLEMENT_ROWS_SQL,
            [String(id), String(id), String(id)],
          );
          found.set(
            String(id),
            new Set(rows.map((row) => `${row.entitlementType} ${row.sellableId ?? ""}`.trim())),
          );
        }, Promise.resolve());
        return found;
      } finally {
        await connection.query("SET TIMESTAMP = DEFAULT");
        connection.release();
      }
    }

    /** Wait until somebody waits for a lock in this database. */
    async function lockWait(left = 400): Promise<number> {
      const [wait] = await query(
        `SELECT thread.PROCESSLIST_ID AS id FROM performance_schema.data_lock_waits waits
         JOIN performance_schema.data_locks locks ON locks.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID
         JOIN performance_schema.threads thread ON thread.THREAD_ID = waits.REQUESTING_THREAD_ID
         WHERE locks.OBJECT_SCHEMA = ?`,
        [database],
      );
      if (wait !== undefined) return Number(wait["id"]);
      assert.ok(left > 0, "nobody waits for the lock");
      await sleep(25);
      return lockWait(left - 1);
    }

    /** As the grant writer does it: the end and `updatedAt`, nothing else. */
    const writerMoves = (id: string, expiresAt: string | null) =>
      query("UPDATE egghead_Entitlement SET expiresAt = ?, updatedAt = NOW(3) WHERE id = ?", [
        expiresAt,
        id,
      ]);

    /** One batch a run, each time as a new run that knows nothing of the last one. */
    async function stepByStep(
      rows: readonly UndoRow[],
      batchSize: number,
      each: (batch: number, start: UndoCheck) => Promise<void>,
      done = 0,
    ): Promise<UndoCheck> {
      assert.ok(done < 100, "it does not get anywhere");
      const result = await undo.undoImport(db, rows, {
        batchSize,
        maxBatches: 1,
        maxGroup: 100,
        now,
      });
      assert.deepEqual(result.start.refused, []);
      await each(done, result.start);
      return result.end ?? stepByStep(rows, batchSize, each, done + 1);
    }

    void test("nobody who has access before and after the import is without it at any stop", async () => {
      const steps = new Set<string>();
      let [largest, pairs, wrongOrder, stopsInSwaps] = [0, 0, 0, 0];
      const seeds = Array.from({ length: 60 }, (_, index) => index + 1);
      await seeds.reduce(async (previous, seed) => {
        await previous;
        const { was, is } = randomImport(seed);
        const rows = await imported(was, is);
        const atEnd = await access();
        // The same check on a wrong order, which has to fail for somebody.
        await query("DELETE FROM egghead_Entitlement WHERE id IN ('g6', 'g7')");
        const wrong = await access();
        await write(was);
        const atStart = await access();
        const target = await images();
        pairs += [...atStart].flatMap(([id, what]) =>
          [...what].filter((one) => atEnd.get(id)?.has(one)),
        ).length;
        wrongOrder += lost(atStart, atEnd, wrong).length;

        const asBefore = async (end: UndoCheck | null) => {
          assert.deepEqual(end?.open, nothingLeft, `seed ${seed}`);
          assert.deepEqual([end?.refused, end?.left, end?.kept], [[], [], []]);
          assert.deepEqual(end?.stay, [
            { table: "egghead_User", id: "p6" },
            { table: "egghead_Organization", id: "t4" },
          ]);
          // Access is what it was, and so is every row that was there.
          const holds = await access();
          for (const id of PEOPLE)
            assert.deepEqual(holds.get(id), atStart.get(id), `${seed} ${id}`);
          assert.deepEqual(holds.get("p6"), new Set());
          const left = await images();
          for (const table of TABLES)
            assert.deepEqual(
              left[table]?.filter((row) => target[table]?.some((old) => old["id"] === row["id"])),
              target[table],
              `seed ${seed} ${table}`,
            );
          assert.equal(left["egghead_Entitlement"]?.length, 5, "the added grants are gone");
          for (const added of is.egghead_OrganizationMembership.slice(4)) {
            const ended = left["egghead_OrganizationMembership"]?.find(
              (row) => row["id"] === added.id,
            );
            const { hasAccountMemberRole, memberRoleClearedBy } = seatFields.parse(
              ended?.["fields"],
            );
            assert.equal(hasAccountMemberRole, false, `seed ${seed}: ${added.id} is ended`);
            assert.equal(
              memberRoleClearedBy,
              seatFields.parse(added["fields"]).hasAccountMemberRole
                ? "rails_access_delta"
                : undefined,
            );
          }
        };

        await write(is);
        const restamped = await stampUndo(db, rows);
        const check = await undo.checkUndo(db, restamped, { maxGroup: 100, now });
        for (const [step, count] of Object.entries(check.open)) if (count > 0) steps.add(step);
        largest = Math.max(largest, check.largestGroup);
        let swapsBefore = Number.POSITIVE_INFINITY;
        const end = await stepByStep(restamped, (seed % 3) + 1, async (batch, { open }) => {
          if (open.swap > 0 && open.swap < swapsBefore && batch > 0 && swapsBefore < Infinity)
            stopsInSwaps++;
          swapsBefore = open.swap;
          assert.deepEqual(
            lost(atStart, atEnd, await access()),
            [],
            `seed ${seed}, after batch ${batch + 1}`,
          );
        });
        await asBefore(end);

        // And in one go, as a real run does it.
        await write(is);
        const inOne = await undo.undoImport(db, await stampUndo(db, rows), {
          batchSize: (seed % 3) + 1,
          maxGroup: 100,
          now,
          onProgress: async ({ batches }) => {
            assert.deepEqual(
              lost(atStart, atEnd, await access()),
              [],
              `seed ${seed}, in one go, after ${batches.length} batches`,
            );
          },
        });
        await asBefore(inOne.end);
      }, Promise.resolve());
      // The made-up imports reach every step, and rows that only work together.
      assert.deepEqual([...steps].toSorted(), ["give", "remove", "rest", "swap"]);
      assert.ok(largest > 1);
      assert.ok(pairs > 50, `${pairs} times somebody has something before and after`);
      assert.ok(wrongOrder > 0, "taking the added grants first is noticed");
      assert.ok(stopsInSwaps > 0, "it stopped between two batches of swaps");
    });

    void test("the same when the grant writer moves ends before and during the undo", async () => {
      const ends = [LATER, "2036-09-01 00:00:00.000", SOONER, PAST, null] as const;
      const seen = { left: 0, kept: 0, lookedAgain: 0, gaveMore: 0 };
      const seeds = Array.from({ length: 60 }, (_, index) => index + 101);
      await seeds.reduce(async (previous, seed) => {
        await previous;
        const { was, is } = randomImport(seed);
        const { pick, chance } = random(seed * 104_729 + 3);
        const rows = await imported(was, is);
        await write(was);
        const atStart = await access();
        const target = await images();
        await write(is);
        const restamped = await stampUndo(db, rows);
        const someGrant = () => pick(["g1", "g2", "g3", "g4", "g5", "g6", "g7"]);
        if (chance(0.7)) await writerMoves(someGrant(), pick(ends));
        // Whoever has it now and had it before keeps it, whatever moves.
        let held = await access();
        const at = pick([0, 1, 2, 3, 4]);
        const result = await undo.undoImport(db, restamped, {
          batchSize: (seed % 3) + 1,
          maxGroup: 100,
          now,
          onProgress: async ({ batches }) => {
            assert.deepEqual(
              lost(atStart, held, await access()),
              [],
              `seed ${seed}, after ${batches.length} batches`,
            );
            if (batches.length === at) await writerMoves(someGrant(), pick(ends));
            held = await access();
          },
        });
        const { end } = result;
        assert.ok(end !== null);
        assert.deepEqual(lost(atStart, held, await access()), [], `seed ${seed} at the end`);
        assert.deepEqual(end.open, nothingLeft, `seed ${seed}`);
        // Every other row is as before the import.
        const staysAsIs = new Set([...end.left, ...end.kept].map((row) => row.id));
        const left = await images();
        for (const table of TABLES)
          for (const old of target[table] ?? [])
            if (!staysAsIs.has(String(old["id"])))
              assert.deepEqual(
                left[table]?.find((row) => row["id"] === old["id"]),
                old,
                `seed ${seed} ${table}`,
              );
        for (const id of ["g6", "g7"])
          assert.equal(
            left["egghead_Entitlement"]?.some((row) => row["id"] === id),
            staysAsIs.has(id),
            `seed ${seed} ${id}`,
          );
        // An added seat is open exactly when the import opened it and it is on the list.
        for (const id of ["s5", "s6"]) {
          const opened = is.egghead_OrganizationMembership.find((row) => row.id === id);
          const last = left["egghead_OrganizationMembership"]?.find((row) => row["id"] === id);
          assert.equal(
            seatFields.parse(last?.["fields"]).hasAccountMemberRole,
            seatFields.parse(opened?.["fields"]).hasAccountMemberRole && staysAsIs.has(id),
            `seed ${seed} ${id}`,
          );
        }
        seen.left += end.left.length;
        seen.kept += end.kept.length;
        seen.gaveMore += end.left.filter((row) => row.gaveMore).length;
        // A row that moved in between is on the list only because it looked again.
        if (end.left.length > result.start.left.length) seen.lookedAgain++;
      }, Promise.resolve());
      assert.ok(
        seen.left > 20 && seen.kept > 0 && seen.gaveMore > 0 && seen.lookedAgain > 0,
        JSON.stringify(seen),
      );
    });

    void test("a renewal after the import stays, and holds nothing else back", async () => {
      const others = { egghead_Organization: [], egghead_OrganizationMembership: [] };
      const people = [person("p1"), person("p2")];
      // Later than the import's end, between the two ends, and exactly the old one.
      const ends = ["2036-07-01 00:00:00.000", "2036-03-01 00:00:00.000", SOONER, null];
      await ends.reduce(async (previous, renewed) => {
        await previous;
        const rows = await imported(
          {
            ...others,
            egghead_User: people,
            egghead_Entitlement: [
              grant("g1", { userId: "p1", expiresAt: SOONER }),
              grant("g2", { userId: "p2", expiresAt: SOONER }),
            ],
          },
          {
            ...others,
            egghead_User: people,
            egghead_Entitlement: [
              grant("g1", { userId: "p1", expiresAt: LATER }),
              grant("g2", { userId: "p2", expiresAt: LATER }),
              grant("g3", { userId: "p1" }),
            ],
          },
        );
        await writerMoves("g1", renewed);
        const what = `moved to ${String(renewed)}`;
        const { start, end } = await undo.undoImport(db, rows, { now });
        assert.deepEqual([leftIn(start), leftIn(end)], [["g1 changed"], ["g1 changed"]], what);
        assert.deepEqual([start.people, end?.kept], [{ all: 2, leftAlone: 1 }, []], what);
        const grants = await query("SELECT id, expiresAt FROM egghead_Entitlement ORDER BY id");
        assert.deepEqual(
          grants.map((row) => [row["id"], row["expiresAt"]]),
          [
            ["g1", renewed === null ? null : new Date(`${renewed}Z`)],
            ["g2", new Date(`${SOONER}Z`)],
          ],
          what,
        );
      }, Promise.resolve());
    });

    void test("a closed seat and a deleted grant give less too, before the undo and while it runs", async () => {
      const world = (seats: readonly Row[], grants: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1"), team("t2")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: grants,
      });
      const added = grant("added", { userId: "p1" });
      const teams = grant("teams", { organizationId: "t1" });
      // The first grant only fills the first batch, so the change comes after it.
      const first = (deletedAt: string | null) => grant("first", { userId: "p2", deletedAt });
      const own = (expiresAt: string | null) => grant("own", { userId: "p1", expiresAt });
      const cases: [string, World, World, () => Promise<unknown>, string][] = [
        [
          "their seat is closed",
          world([seat("s1", "p1", "t1")], [first(null), teams]),
          world([seat("s1", "p1", "t2")], [first(PAST), teams, added]),
          () =>
            query("UPDATE egghead_OrganizationMembership SET fields = ? WHERE id = 's1'", [
              JSON.stringify({ hasAccountMemberRole: false }),
            ]),
          "s1 changed gave more",
        ],
        [
          "their grant is deleted",
          world([], [first(null), own(SOONER)]),
          world([], [first(PAST), own(LATER), added]),
          () => query("UPDATE egghead_Entitlement SET deletedAt = NOW(3) WHERE id = 'own'"),
          "own changed gave more",
        ],
        [
          "their plan ends",
          world([], [first(null), own(LATER)]),
          world([], [first(PAST), own(null), added]),
          () => writerMoves("own", PAST),
          "own changed gave more",
        ],
      ];
      const all = cases.flatMap((one) => [true, false].map((atStart) => ({ one, atStart })));
      await all.reduce(async (previous, { one: [what, was, is, change, expected], atStart }) => {
        await previous;
        const rows = await imported(was, is);
        if (atStart) await change();
        const { start, end } = await undo.undoImport(db, rows, {
          batchSize: 1,
          now,
          onProgress: async ({ batches }) => {
            if (!atStart && batches.length === 1) await change();
          },
        });
        assert.deepEqual(leftIn(start), atStart ? [expected] : [], what);
        assert.deepEqual(
          [leftIn(end), keptIn(end), end?.open],
          [[expected], ["added"], nothingLeft],
          what,
        );
        assert.equal((await access()).get("p1")?.size, 1, what);
      }, Promise.resolve());
    });

    void test("a plan that is renewed while the undo runs frees what stayed because of it", async () => {
      const world = (own: string | null, longer: string, added: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [
          grant("own", { userId: "p1", expiresAt: own }),
          grant("longer", { userId: "p1", expiresAt: longer }),
          ...added,
        ],
      });
      const rows = await imported(
        world(LATER, SOONER, []),
        world(null, LATER, [grant("added", { userId: "p2" })]),
      );
      await writerMoves("own", PAST);
      const { start, progress, end } = await undo.undoImport(db, rows, {
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 1) await writerMoves("own", "2036-07-01 00:00:00.000");
        },
      });
      assert.deepEqual([leftIn(start), keptIn(start)], [["own changed gave more"], ["longer"]]);
      assert.deepEqual([leftIn(end), keptIn(end)], [["own changed"], []]);
      assert.deepEqual(
        progress.batches.map(({ step }) => step),
        ["remove", "rest"],
      );
      const [longer] = await query("SELECT expiresAt FROM egghead_Entitlement WHERE id = 'longer'");
      assert.deepEqual(longer?.["expiresAt"], new Date(`${SOONER}Z`));
    });

    void test("a renewed plan that ends while the undo runs: its row was left, and counts again", async () => {
      const world = (more: readonly Row[], expiresAt: string): World => ({
        egghead_User: [person("p1")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [grant("own", { userId: "p1", expiresAt }), ...more],
      });
      const rows = await imported(
        world([], SOONER),
        world([grant("added", { userId: "p1" })], LATER),
      );
      await writerMoves("own", null);
      const { start, end } = await undo.undoImport(db, rows, {
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 0) await writerMoves("own", PAST);
        },
      });
      assert.deepEqual([leftIn(start), start.kept], [["own changed"], []]);
      assert.deepEqual([leftIn(end), keptIn(end)], [["own changed gave more"], ["added"]]);
      assert.equal((await access()).get("p1")?.size, 1);
    });

    void test("a plan that was cancelled after the import: that person loses nothing else", async () => {
      const others = { egghead_Organization: [], egghead_OrganizationMembership: [] };
      const people = [person("p1"), person("p2")];
      const rows = await imported(
        {
          ...others,
          egghead_User: people,
          egghead_Entitlement: [
            grant("g1", { userId: "p1", expiresAt: LATER }),
            grant("g2", { userId: "p2", expiresAt: SOONER }),
            ...["p1", "p2"].flatMap((userId) => [
              grant(`longer-${userId}`, { userId, expiresAt: SOONER }),
              grant(`other-${userId}`, { userId, metadata: { restrictedToCountry: "IN" } }),
            ]),
          ],
        },
        {
          ...others,
          egghead_User: people,
          egghead_Entitlement: [
            grant("g1", { userId: "p1" }),
            grant("g2", { userId: "p2" }),
            grant("g3", { userId: "p1" }),
            grant("g4", { userId: "p2" }),
            ...["p1", "p2"].flatMap((userId) => [
              grant(`longer-${userId}`, { userId, expiresAt: LATER }),
              grant(`other-${userId}`, { userId }),
            ]),
          ],
        },
      );
      await writerMoves("g1", PAST);
      const { end } = await undo.undoImport(db, rows, { now });
      // Also what the import made longer or wider.
      assert.deepEqual(
        [leftIn(end), keptIn(end)],
        [["g1 changed gave more"], ["g3", "longer-p1", "other-p1"]],
      );
      assert.equal(end?.people.leftAlone, 1);
      const grants = await query(
        "SELECT id, expiresAt, metadata FROM egghead_Entitlement ORDER BY id",
      );
      assert.deepEqual(
        grants.map(({ id }) => id),
        ["g1", "g2", "g3", "longer-p1", "longer-p2", "other-p1", "other-p2"],
        "p2 is as before",
      );
      const ofBoth = ["p1", "p2"].map((userId) => [
        grants.find(({ id }) => id === `longer-${userId}`)?.["expiresAt"],
        /restrictedToCountry/.test(
          JSON.stringify(grants.find(({ id }) => id === `other-${userId}`)?.["metadata"]),
        ),
      ]);
      assert.deepEqual(ofBoth, [
        [new Date(`${LATER}Z`), false],
        [new Date(`${SOONER}Z`), true],
      ]);
      assert.deepEqual(
        [...(await access())].map(([, what]) => what.size),
        [1, 1],
      );
    });

    void test("a changed grant of a team reaches everybody with a seat in it", async () => {
      const shared = {
        egghead_User: ["p1", "p2", "p3", "p4"].map((id) => person(id)),
        egghead_Organization: [team("t1"), team("t2")],
        egghead_OrganizationMembership: [
          seat("s1", "p1", "t1"),
          seat("s2", "p2", "t1"),
          seat("s3", "p3", "t1"),
          seat("s4", "p4", "t2"),
        ],
      };
      const added = ["p1", "p2", "p3", "p4"].map((id) => grant(`new-${id}`, { userId: id }));
      const rows = await imported(
        {
          ...shared,
          egghead_Entitlement: [
            grant("own", { userId: "p1", expiresAt: LATER }),
            grant("t1s", { organizationId: "t1", expiresAt: LATER }),
            grant("t2s", { organizationId: "t2", expiresAt: LATER }),
          ],
        },
        {
          ...shared,
          egghead_Entitlement: [
            grant("own", { userId: "p1" }),
            grant("t1s", { organizationId: "t1" }),
            grant("t2s", { organizationId: "t2" }),
            ...added,
          ],
        },
      );
      const atStart = await access();
      await writerMoves("t1s", PAST);
      await writerMoves("own", SOONER);
      const held = await access();
      const { end } = await undo.undoImport(db, rows, {
        batchSize: 1,
        now,
        onProgress: async () => {
          assert.deepEqual(lost(atStart, held, await access()), []);
        },
      });
      assert.deepEqual(leftIn(end), ["own changed gave more", "t1s changed gave more"]);
      assert.deepEqual(keptIn(end), ["new-p1", "new-p2", "new-p3"]);
      assert.deepEqual(end?.people, { all: 4, leftAlone: 3 });
      const [t2s] = await query("SELECT expiresAt FROM egghead_Entitlement WHERE id = 't2s'");
      assert.deepEqual(t2s?.["expiresAt"], new Date(`${LATER}Z`), "p4 is as before");
    });

    void test("a grant that came back and was then ended: the last one isn't taken", async () => {
      const others = { egghead_Organization: [], egghead_OrganizationMembership: [] };
      const people = [person("p1")];
      const rows = await imported(
        {
          ...others,
          egghead_User: people,
          egghead_Entitlement: [grant("g1", { userId: "p1" })],
        },
        {
          ...others,
          egghead_User: people,
          egghead_Entitlement: [
            grant("g1", { userId: "p1", deletedAt: PAST }),
            grant("g2", { userId: "p1" }),
          ],
        },
      );
      const { start, progress, end } = await undo.undoImport(db, rows, {
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 1) await writerMoves("g1", PAST);
        },
      });
      assert.deepEqual(start.left, []);
      assert.deepEqual(
        progress.batches.map(({ step }) => step),
        ["give"],
      );
      assert.deepEqual([leftIn(end), keptIn(end)], [["g1 changed gave more"], ["g2"]]);
      assert.equal((await access()).get("p1")?.size, 1);
    });

    void test("it looks again five times in a row, and stops at the sixth", async () => {
      const { was, is } = randomImport(4);
      const rows = await imported(was, is);
      const importedRows = await images();
      let failures = 0;
      let calls = 0;
      /** Refuses the transactions with these numbers. */
      const failing = (numbers: readonly number[]) =>
        new Proxy(db, {
          get(target, property, receiver) {
            if (property !== "transaction" || !numbers.includes(++calls))
              return Reflect.get(target, property, receiver);
            return () => {
              failures++;
              return Promise.reject(new UndoRowChangedError("moved"));
            };
          },
        });
      await assert.rejects(
        undo.undoImport(failing([1, 2, 3, 4, 5, 6]), rows, { now }),
        UndoStoppedError,
      );
      assert.equal(failures, 6);
      assert.deepEqual(await images(), importedRows);
      // Five times, and with one batch in between more than that.
      await [
        [1, 2, 3, 4, 5],
        [1, 2, 3, 5, 6, 7, 8],
      ].reduce(async (previous, numbers) => {
        await previous;
        [failures, calls] = [0, 0];
        await write(is);
        const again = await stampUndo(db, rows);
        const { end } = await undo.undoImport(failing(numbers), again, {
          batchSize: 1,
          now,
          maxGroup: 100,
        });
        assert.equal(failures, numbers.length);
        assert.deepEqual([end?.open, end?.left], [nothingLeft, []]);
      }, Promise.resolve());
    });

    void test("without --batch-size no transaction has more than ten rows", async () => {
      const people = Array.from({ length: 25 }, (_, index) => person(`p${index + 1}`));
      const world = (deletedAt: string | null): World => ({
        egghead_User: people,
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: people.map(({ id }) => grant(`g${id}`, { userId: id, deletedAt })),
      });
      const { progress } = await undo.undoImport(db, await imported(world(null), world(PAST)), {
        now,
      });
      assert.deepEqual(
        progress.batches.map((batch) => batch.rows),
        [10, 10, 5],
      );
    });

    void test("a seat the import opened stays while its team has a live grant that isn't settled", async () => {
      const own = (expiresAt: string | null) =>
        query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId, metadata, expiresAt) VALUES ('own', 'egghead_all_access_subscription', 't1', 'by_hand', 'own', '{}', ?)",
          [expiresAt],
        );
      const open = seat("s1", "p1", "t1");
      const world = (seats: readonly Row[], grants: readonly Row[] = []): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1"), team("t2")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: grants,
      });
      const teams = (expiresAt: string) => grant("teams", { organizationId: "t1", expiresAt });
      const added = [world([]), world([open])] as const;
      const cases: [
        string,
        readonly [World, World],
        "start" | "later",
        () => Promise<unknown>,
        string[],
      ][] = [
        ["a live one", added, "start", () => own(null), ["s1 in_use"]],
        ["one that came during the undo", added, "later", () => own(LATER), ["s1 in_use"]],
        ["one that has ended", added, "start", () => own(PAST), []],
        [
          "a seat that was closed before",
          [world([seat("s1", "p1", "t1", false)]), world([open])],
          "start",
          () => own(null),
          ["s1 in_use"],
        ],
        [
          "a seat that was in another team before",
          [world([seat("s1", "p1", "t2")]), world([open])],
          "start",
          () => own(null),
          ["s1 in_use gave more"],
        ],
        [
          "the import's own grant, renewed since",
          [world([], [teams(SOONER)]), world([open], [teams(LATER)])],
          "start",
          () => writerMoves("teams", "2036-07-01 00:00:00.000"),
          ["teams changed", "s1 in_use"],
        ],
        [
          "the import's own grant, back already and then renewed",
          [world([], [teams(LATER)]), world([open], [teams(SOONER)])],
          "later",
          () => writerMoves("teams", "2036-07-01 00:00:00.000"),
          ["teams changed", "s1 in_use"],
        ],
      ];
      await cases.reduce(async (previous, [what, [was, is], when, change, expected]) => {
        await previous;
        const rows = await imported(was, is);
        if (when === "start") await change();
        // The last case changes the grant once it is back, the other one before it starts.
        const at = was.egghead_Entitlement.length;
        const { end } = await undo.undoImport(db, rows, {
          batchSize: 1,
          now,
          onProgress: async ({ batches }) => {
            if (when === "later" && batches.length === at) await change();
          },
        });
        assert.deepEqual(leftIn(end), expected, what);
        assert.deepEqual([end?.open, end?.kept], [nothingLeft, []], what);
        assert.equal((await access()).get("p1")?.size, expected.length > 0 ? 1 : 0, what);
      }, Promise.resolve());
    });

    void test("a grant that stays for somebody else keeps the added seats of its team", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
      };
      const s1 = seat("s1", "p1", "t1");
      const s2 = seat("s2", "p2", "t1");
      const own = (expiresAt: string | null) => grant("own", { userId: "p1", expiresAt });
      // p1's own plan ended meanwhile, so p1 keeps the team's grant. p2 came in through it.
      const rows = await imported(
        { ...shared, egghead_OrganizationMembership: [s1], egghead_Entitlement: [own(LATER)] },
        {
          ...shared,
          egghead_OrganizationMembership: [s1, s2],
          egghead_Entitlement: [own(null), grant("teams", { organizationId: "t1" })],
        },
      );
      await writerMoves("own", PAST);
      const { end } = await undo.undoImport(db, rows, { batchSize: 1, now });
      assert.deepEqual(
        [leftIn(end), keptIn(end), end?.open],
        [["own changed gave more", "s2 in_use"], ["teams"], nothingLeft],
      );
      assert.equal((await access()).get("p2")?.size, 1);

      // A grant that isn't given back to somebody blocked stays as it is, and is live.
      const theirs = (expiresAt: string) =>
        grant("theirs", { userId: "p1", organizationId: "t1", expiresAt });
      const blocked = await imported(
        {
          ...shared,
          egghead_OrganizationMembership: [s1],
          egghead_Entitlement: [theirs(LATER)],
        },
        {
          ...shared,
          egghead_OrganizationMembership: [s1, s2],
          egghead_Entitlement: [theirs(SOONER)],
        },
      );
      await blockAddress("p1@example.test");
      const second = await undo.undoImport(db, blocked, { batchSize: 1, now });
      assert.deepEqual(
        [leftIn(second.end), second.end?.blocked.map(({ id, restored }) => `${id} ${restored}`)],
        [["s2 in_use"], ["theirs nothing"]],
      );
    });

    void test("the seat of somebody blocked ends although their team is in use", async () => {
      const rows = await imported(
        {
          egghead_User: [person("p1"), person("p2")],
          egghead_Organization: [team("t1")],
          egghead_OrganizationMembership: [],
          egghead_Entitlement: [],
        },
        {
          egghead_User: [person("p1"), person("p2")],
          egghead_Organization: [team("t1")],
          egghead_OrganizationMembership: [seat("s1", "p1", "t1"), seat("s2", "p2", "t1")],
          egghead_Entitlement: [grant("teams", { organizationId: "t1" })],
        },
      );
      await writerMoves("teams", LATER);
      await blockAddress("p1@example.test");
      const { end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual([leftIn(end), end?.open], [["teams changed", "s2 in_use"], nothingLeft]);
      assert.deepEqual(
        [...(await access())].map(([, what]) => what.size),
        [0, 1],
      );
    });

    void test("last the grants go, and only then the seats the import opened", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
      };
      const rows = await imported(
        {
          ...shared,
          egghead_OrganizationMembership: [seat("s2", "p2", "t1", false)],
          egghead_Entitlement: [],
        },
        {
          ...shared,
          egghead_OrganizationMembership: [seat("s1", "p1", "t1"), seat("s2", "p2", "t1")],
          egghead_Entitlement: [grant("teams", { organizationId: "t1" })],
        },
      );
      const seen: unknown[] = [];
      const { progress, end } = await undo.undoImport(db, rows, {
        batchSize: 1,
        now,
        onProgress: async () => {
          const tables = await images();
          const seats = tables["egghead_OrganizationMembership"] ?? [];
          seen.push([
            tables["egghead_Entitlement"]?.length,
            seats.filter(({ fields }) => seatFields.parse(fields).hasAccountMemberRole).length,
          ]);
        },
      });
      assert.deepEqual(seen, [
        [1, 2],
        [0, 2],
        [0, 1],
        [0, 0],
      ]);
      assert.deepEqual(new Set(progress.batches.map(({ step }) => step)), new Set(["remove"]));
      assert.deepEqual([end?.open, end?.left], [nothingLeft, []]);
    });

    void test("an old end that has passed since the import is put back and listed", async () => {
      const world = (expiresAt: (id: string) => string | null): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: ["g1", "g2"].map((id) =>
          grant(id, { userId: `p${id.slice(1)}`, expiresAt: expiresAt(id) }),
        ),
      });
      const since = new Date(NOW_MS - 3_600_000).toISOString().replace("T", " ").replace("Z", "");
      const rows = await imported(
        world((id) => (id === "g1" ? since : PAST)),
        world(() => LATER),
      );
      const options = { now, importedAt: NOW_MS - 7_200_000 };
      const check = await undo.checkUndo(db, rows, options);
      const g1 = { table: "egghead_Entitlement", id: "g1" };
      assert.deepEqual(check.endedSince, [g1]);
      const { end } = await undo.undoImport(db, rows, options);
      assert.deepEqual([end?.endedSince, end?.left, end?.open], [[g1], [], nothingLeft]);
    });

    void test("a new grant goes only after the old one is back", async () => {
      const world = (grants: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: grants,
      });
      const fresh = grant("g2", { userId: "p1" });
      const cases: [string, Row, Row, string[]][] = [
        [
          "the import closed the old one",
          grant("g1", { userId: "p1" }),
          grant("g1", { userId: "p1", deletedAt: PAST }),
          ["give", "remove"],
        ],
        [
          "the import gave the old one to somebody else",
          grant("g1", { userId: "p1" }),
          grant("g1", { userId: "p2" }),
          ["swap", "remove"],
        ],
      ];
      await cases.reduce(async (previous, [what, old, changed, steps]) => {
        await previous;
        const rows = await imported(world([old]), world([changed, fresh]));
        const result = await undo.undoImport(db, rows, {
          batchSize: 1,
          now,
          onProgress: async () => {
            assert.equal((await access()).get("p1")?.size, 1, `${what}: p1 is covered`);
          },
        });
        assert.deepEqual(
          result.progress.batches.map(({ step }) => step),
          steps,
          what,
        );
        assert.deepEqual(result.end?.open, nothingLeft, what);
      }, Promise.resolve());
    });

    void test("grants that only a team seat connects change together, also when the seat comes back first", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2"), person("p3")],
        egghead_Organization: TEAMS.map(team),
      };
      // Before: p1 is covered by team t1. After: by a grant that was p2's.
      const was: World = {
        ...shared,
        egghead_OrganizationMembership: [seat("s1", "p1", "t1")],
        egghead_Entitlement: [grant("g1", { userId: "p2" }), grant("g2", { organizationId: "t1" })],
      };
      const seats: [string, Row][] = [
        ["the seat never moved", seat("s1", "p1", "t1")],
        ["the seat is closed in another team now", seat("s1", "p1", "t2", false)],
      ];
      await seats.reduce(async (previous, [what, seatNow]) => {
        await previous;
        const is: World = {
          ...shared,
          egghead_OrganizationMembership: [seatNow],
          egghead_Entitlement: [grant("g1", { userId: "p1" }), grant("g2", { userId: "p3" })],
        };
        const rows = await imported(was, is);
        const result = await undo.undoImport(db, rows, {
          batchSize: 1,
          now,
          onProgress: async () => {
            assert.equal((await access()).get("p1")?.size, 1, `${what}: p1 is covered`);
          },
        });
        assert.equal(result.start.largestGroup, 2, what);
        assert.deepEqual(result.end?.open, nothingLeft, what);
      }, Promise.resolve());
    });

    void test("rows that trade places for one person change in one transaction, whatever the batch size", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
      };
      const seats = { egghead_OrganizationMembership: [seat("s1", "p1", "t1")] };
      // p1 had g1 of their own; the import gave g1 to p2 and left p1 the team's g2.
      const was: World = {
        ...shared,
        ...seats,
        egghead_Entitlement: [grant("g1", { userId: "p1" }), grant("g2", { userId: "p2" })],
      };
      const is: World = {
        ...shared,
        ...seats,
        egghead_Entitlement: [grant("g1", { userId: "p2" }), grant("g2", { organizationId: "t1" })],
      };
      const rows = await imported(was, is);
      const check = await undo.checkUndo(db, rows, { batchSize: 1, now });
      assert.deepEqual([check.open.swap, check.largestGroup], [2, 2]);
      const tooLarge = await undo.undoImport(db, rows, { maxGroup: 1, now });
      assert.equal(tooLarge.end, null);
      assert.deepEqual(
        tooLarge.start.refused.map(({ id, reason }) => [id, reason]),
        [
          ["g1", "group_too_large"],
          ["g2", "group_too_large"],
        ],
      );
      const result = await undo.undoImport(db, rows, { batchSize: 1, now });
      assert.deepEqual(
        result.progress.batches.map(({ step, rows: count }) => [step, count]),
        [["swap", 2]],
      );
    });

    void test("which step a row goes in: what it gives, to whom, and until when", async () => {
      const mine = { userId: "p1" };
      const theirs = { userId: "p2" };
      const course = (sellableId: string) => ({ ...mine, metadata: { sellableId } });
      const grants: [string, Record<string, unknown>, Record<string, unknown>, UndoStep][] = [
        ["it was closed", { ...mine, deletedAt: PAST }, theirs, "rest"],
        ["it had ended", { ...mine, expiresAt: PAST }, theirs, "rest"],
        ["it is closed", mine, { ...theirs, deletedAt: PAST }, "give"],
        ["it has ended", mine, { ...theirs, expiresAt: PAST }, "give"],
        ["it ended later", mine, { ...mine, expiresAt: LATER }, "give"],
        ["it ended sooner", { ...mine, expiresAt: SOONER }, { ...mine, expiresAt: LATER }, "rest"],
        ["another person", mine, theirs, "swap"],
        ["another kind", mine, { ...mine, entitlementType: "egghead_playlist_access" }, "swap"],
        ["another course", course("11"), course("12"), "swap"],
        ["one country", mine, { ...mine, metadata: { restrictedToCountry: "IN" } }, "swap"],
        ["another note", mine, { ...mine, metadata: { note: "x" } }, "rest"],
      ];
      const seats: [string, Row, Row, UndoStep][] = [
        ["a seat that was closed", seat("r1", "p1", "t1", false), seat("r1", "p2", "t1"), "remove"],
        ["a seat that is closed", seat("r1", "p1", "t1"), seat("r1", "p2", "t1", false), "give"],
        ["somebody else's seat", seat("r1", "p1", "t1"), seat("r1", "p2", "t1"), "swap"],
      ];
      const world = (table: Table, row: Row): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [],
        [table]: [row],
      });
      const cases: [string, Table, Row, Row, UndoStep][] = [
        ...grants.map(([what, was, is, step]): [string, Table, Row, Row, UndoStep] => [
          what,
          "egghead_Entitlement",
          grant("r1", was),
          grant("r1", is),
          step,
        ]),
        ...seats.map(([what, was, is, step]): [string, Table, Row, Row, UndoStep] => [
          what,
          "egghead_OrganizationMembership",
          was,
          is,
          step,
        ]),
      ];
      await cases.reduce(async (previous, [what, table, was, is, step]) => {
        await previous;
        const rows = await imported(world(table, was), world(table, is));
        const { open } = await undo.checkUndo(db, rows, { now });
        assert.deepEqual(open, { ...nothingLeft, [step]: 1 }, what);
      }, Promise.resolve());
    });

    void test("groups share a batch only when they fit in it", async () => {
      const pairs = ["1", "2", "3"];
      const world = (moved: boolean): World => ({
        egghead_User: pairs.flatMap((pair) => [person(`p${pair}`), person(`p${pair}0`)]),
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: pairs.flatMap((pair) => [
          grant(`g${pair}`, { userId: moved ? `p${pair}0` : `p${pair}` }),
          grant(`g${pair}0`, { userId: moved ? `p${pair}` : `p${pair}0` }),
        ]),
      });
      const batches = async (batchSize: number) => {
        const rows = await imported(world(false), world(true));
        const { progress } = await undo.undoImport(db, rows, { batchSize, now });
        return progress.batches.map((batch) => batch.rows);
      };
      assert.deepEqual(await batches(3), [2, 2, 2]);
      assert.deepEqual(await batches(4), [4, 2]);
    });

    void test("a row somebody is changing right now is waited for, not overwritten", async () => {
      const world = (deletedAt: string | null): World => ({
        egghead_User: [person("p1")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [grant("g1", { userId: "p1", deletedAt })],
      });
      const rows = await imported(world(null), world(PAST));
      const holder = await pool.getConnection();
      try {
        await holder.beginTransaction();
        await holder.query("UPDATE egghead_Entitlement SET sourceId = 'x' WHERE id = 'g1'");
        const undoing = undo.undoImport(db, rows, { now });
        await lockWait();
        await holder.commit();
        const { end } = await undoing;
        assert.deepEqual(leftIn(end), ["g1 changed gave more"]);
      } finally {
        await holder.rollback();
        holder.release();
      }
      const [left] = await query("SELECT sourceId, deletedAt FROM egghead_Entitlement");
      assert.equal(left?.["sourceId"], "x", "their change stays");
      assert.notEqual(left?.["deletedAt"], null);
    });

    void test("a sign-in since the import is no change; anything else leaves the row alone", async () => {
      const VERIFIED = "2026-05-01 10:00:00.000";
      const SIGNED_IN = "2026-11-20 08:00:00.000";
      const verified = (at: string | null, more: Record<string, unknown> = {}) =>
        onlyPerson(person("p1", { emailVerified: at, ...more }));
      const cases: [string, string | null, string, boolean][] = [
        ["first sign-in", null, `emailVerified = '${SIGNED_IN}'`, true],
        ["later sign-in", VERIFIED, `emailVerified = '${SIGNED_IN}'`, true],
        ["cleared", VERIFIED, "emailVerified = NULL", false],
        ["earlier", VERIFIED, "emailVerified = '2026-04-01 08:00:00.000'", false],
        ["new name", null, "name = 'Somebody'", false],
        ["both", null, `name = 'Somebody', emailVerified = '${SIGNED_IN}'`, false],
      ];
      // An import that links them, and one that gives them a new address.
      const imports = [{ fields: { legacyRailsUserId: "555" } }, { email: "moved@example.test" }];
      const all = imports.flatMap((more) => cases.map((one) => ({ more, one })));
      await all.reduce(async (previous, { more, one: [label, from, change, ok] }) => {
        await previous;
        const isAddress = "email" in more;
        const what = `${label}, ${isAddress ? "address" : "link"}`;
        const rows = await imported(verified(from), verified(from, more));
        await query(`UPDATE egghead_User SET ${change} WHERE id = 'p1'`);
        const [changed] = await query("SELECT * FROM egghead_User");
        const { end } = await undo.undoImport(db, rows, { now });
        const [left] = await query("SELECT * FROM egghead_User");
        if (!ok) {
          assert.deepEqual(leftIn(end), ["p1 changed"], what);
          assert.deepEqual(left, changed, what);
          return;
        }
        assert.deepEqual([end?.open, end?.left], [nothingLeft, []], what);
        assert.equal(left?.["email"], "p1@example.test", what);
        assert.deepEqual(left?.["fields"], { legacyRailsUserId: "91" }, what);
        // They proved the new address, not the one that comes back.
        const date = isAddress ? from : SIGNED_IN;
        assert.deepEqual(
          left?.["emailVerified"],
          date === null ? null : new Date(`${date}Z`),
          what,
        );
        // Signing in once more changes nothing about being done.
        await query("UPDATE egghead_User SET emailVerified = '2026-11-21 08:00:00.000'");
        assert.equal((await undo.checkUndo(db, rows, { now })).done, 1, what);
      }, Promise.resolve());
    });

    void test("rows that changed stay as they are, each one named", async () => {
      const { was, is } = randomImport(3);
      const rows = await imported(was, is);
      await query("UPDATE egghead_Entitlement SET updatedAt = NOW(3) WHERE id IN ('g6', 'g7')");
      await query("DELETE FROM egghead_OrganizationMembership WHERE id = 's1'");
      const changed = await images();
      const { end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual(end?.left.map(({ id }) => id).toSorted(), [
        "g6",
        "g7",
        "s1",
        // Both came into a team where one of those grants is live.
        "s2",
        "s4",
        "s6",
      ]);
      assert.equal(end?.left.find(({ id }) => id === "s6")?.reason, "in_use", "the seat for g7");
      assert.deepEqual(end?.open, nothingLeft);
      const left = await images();
      assert.deepEqual(addedGrants(left), addedGrants(changed));
      assert.ok(!left["egghead_OrganizationMembership"]?.some((row) => row["id"] === "s1"));
    });

    void test("a row that changes while the undo runs: its batch writes nothing, and the rest goes on", async () => {
      const people = Array.from({ length: 6 }, (_, index) => person(`p${index + 1}`));
      const world = (deletedAt: string | null): World => ({
        egghead_User: people,
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: people.map(({ id }) => grant(`g${id}`, { userId: id, deletedAt })),
      });
      const rows = await imported(world(null), world(PAST));
      const open = async () =>
        (await query("SELECT id FROM egghead_Entitlement WHERE deletedAt IS NULL ORDER BY id")).map(
          ({ id }) => id,
        );
      const seen: unknown[][] = [];
      const { start, progress, end } = await undo.undoImport(db, rows, {
        batchSize: 2,
        now,
        onProgress: async ({ batches }) => {
          seen.push(await open());
          if (batches.length === 1)
            await query("UPDATE egghead_Entitlement SET sourceId = 'x' WHERE id = 'gp4'");
        },
      });
      assert.deepEqual(start.left, []);
      assert.deepEqual(seen, [
        [],
        ["gp1", "gp2"],
        ["gp1", "gp2", "gp3", "gp5"],
        ["gp1", "gp2", "gp3", "gp5", "gp6"],
      ]);
      assert.deepEqual([progress.written, progress.left], [5, 0]);
      assert.deepEqual([end?.open, leftIn(end)], [nothingLeft, ["gp4 changed gave more"]]);
    });

    void test("somebody on the block list gets nothing back, and loses what the import added", async () => {
      const [p1, p2] = [person("p1"), person("p2")];
      const base = { egghead_Organization: [team("t1")] };
      const was: World = {
        ...base,
        egghead_User: [p1, p2],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1")],
        egghead_Entitlement: [
          grant("closed1", { userId: "p1" }),
          grant("closed2", { userId: "p2" }),
          grant("longer1", { userId: "p1", expiresAt: SOONER }),
          grant("shorter1", { userId: "p1", expiresAt: LATER }),
          grant("teams", { organizationId: "t1" }),
        ],
      };
      const is: World = {
        ...base,
        egghead_User: [
          { ...p1, email: "moved1@example.test" },
          { ...p2, email: "moved2@example.test" },
        ],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1", false)],
        egghead_Entitlement: [
          grant("closed1", { userId: "p1", deletedAt: PAST }),
          grant("closed2", { userId: "p2", deletedAt: PAST }),
          grant("longer1", { userId: "p1", expiresAt: LATER }),
          grant("shorter1", { userId: "p1", expiresAt: SOONER }),
          grant("teams", { organizationId: "t1", deletedAt: PAST }),
          grant("added1", { userId: "p1" }),
        ],
      };
      const list = async (email: string, lift: string | null = null) =>
        query(
          "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt, railsReturnedAt, railsReturnedUserId) VALUES (?, 'fixture', ?, ?, ?)",
          [
            await suppressionHmac(email, KEY),
            ...(lift === null ? [null, null] : [PAST, PAST]),
            lift,
          ],
        );
      const expectBlocked = async (check: UndoCheck | null, less: boolean) => {
        assert.deepEqual(check?.blocked.map(({ id, restored }) => `${id} ${restored}`).toSorted(), [
          "closed1 nothing",
          ...(less ? ["longer1 less"] : []),
          "p1 nothing",
          "s1 nothing",
          "shorter1 nothing",
          "teams nothing",
        ]);
        const rows = await query(
          "SELECT id, deletedAt IS NULL AS open, expiresAt FROM egghead_Entitlement ORDER BY id",
        );
        assert.deepEqual(
          rows.map(({ id, open }) => `${String(id)} ${String(open)}`),
          ["closed1 0", "closed2 1", "longer1 1", "shorter1 1", "teams 0"],
          "added1 is gone, p2 has theirs back, and nobody else is in the team",
        );
        const ends = rows
          .filter(({ id }) => String(id).endsWith("er1"))
          .map((row) => row["expiresAt"]);
        assert.deepEqual(ends, [new Date(`${SOONER}Z`), new Date(`${SOONER}Z`)]);
        const [first, second] = await query("SELECT email FROM egghead_User ORDER BY id");
        assert.deepEqual(
          [first?.["email"], second?.["email"]],
          ["moved1@example.test", "p2@example.test"],
        );
        const [seatNow] = await query("SELECT fields FROM egghead_OrganizationMembership");
        assert.match(JSON.stringify(seatNow), /"hasAccountMemberRole":false/);
      };

      // Their former address counts too: it is what a restore would write.
      const rows = await imported(was, is);
      // Lifted for p2's Rails account, which opens nothing for p1.
      await list("p1@example.test", "92");
      // p2's address is lifted for exactly their Rails account.
      await list("p2@example.test", "92");
      const result = await undo.undoImport(db, rows, { now });
      await expectBlocked(result.start.blocked.length > 0 ? result.end : null, false);
      assert.deepEqual(result.end?.open, nothingLeft);
      assert.ok(
        result.progress.blocked.some((row) => row.id === "longer1" && row.restored === "less"),
      );

      // The same when only the address they have now is on it.
      await query("DELETE FROM egghead_ErasureSuppression");
      const moved = await imported(was, is);
      await list("moved1@example.test");
      const byNew = await undo.undoImport(db, moved, { now });
      assert.ok(byNew.start.blocked.length > 0);
      await expectBlocked(byNew.end, false);

      // The same when the address gets on the list after the start check.
      await query("DELETE FROM egghead_ErasureSuppression");
      const later = await imported(was, is);
      const raced = await undo.undoImport(db, later, {
        batchSize: 1,
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 0) await list("p1@example.test");
        },
      });
      assert.deepEqual(raced.start.blocked, []);
      await expectBlocked(
        raced.end === null ? null : { ...raced.end, blocked: raced.progress.blocked },
        true,
      );

      // Without the key nobody can be looked up.
      delete process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
      try {
        await assert.rejects(undo.checkUndo(db, later, { now }), /suppression key missing/);
      } finally {
        process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = KEY;
      }
    });

    const blockAddress = async (email: string, liftedFor: string | null = null) =>
      query(
        "INSERT INTO egghead_ErasureSuppression (hmac, source, liftedAt, railsReturnedAt, railsReturnedUserId) VALUES (?, 'fixture', ?, ?, ?)",
        [
          await suppressionHmac(email, KEY),
          ...(liftedFor === null ? [null, null] : [PAST, PAST]),
          liftedFor,
        ],
      );

    void test("the grant of a team comes back for the others, and the blocked seat is listed first", async () => {
      const world = (deletedAt: string | null): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1"), seat("s2", "p2", "t1")],
        egghead_Entitlement: [grant("g1", { organizationId: "t1", deletedAt })],
      });
      const seats = async () => (await access()).get("p2")?.size;
      await ["start", "later"].reduce(async (previous, when) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(world(null), world(PAST));
        if (when === "start") await blockAddress("p1@example.test");
        const { start, end } = await undo.undoImport(db, rows, {
          now,
          onProgress: async ({ batches }) => {
            if (when === "later" && batches.length === 0) await blockAddress("p1@example.test");
          },
        });
        const s1 = { table: "egghead_OrganizationMembership", id: "s1" };
        assert.deepEqual(start.blockedSeats, when === "start" ? [s1] : []);
        assert.deepEqual([end?.blockedSeats, end?.blocked], [[s1], []], when);
        assert.equal(await seats(), 1);
      }, Promise.resolve());

      // With both on the list there is nobody left to bring it back for.
      await query("DELETE FROM egghead_ErasureSuppression");
      const both = await imported(world(null), world(PAST));
      const { end } = await undo.undoImport(db, both, {
        now,
        onProgress: async ({ batches }) => {
          if (batches.length > 0) return;
          await blockAddress("p1@example.test");
          await blockAddress("p2@example.test");
        },
      });
      assert.deepEqual(
        [end?.blocked.map(({ id, restored }) => [id, restored]), end?.blockedSeats],
        [[["g1", "nothing"]], []],
      );
      assert.equal(await seats(), 0);
    });

    void test("a grant that moved to somebody blocked goes back to the one it was taken from", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
      };
      // Also when they come onto the list after the first look.
      await ["start", "later"].reduce(async (previous, when) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(
          { ...shared, egghead_Entitlement: [grant("g1", { userId: "p2" })] },
          {
            ...shared,
            egghead_Entitlement: [
              grant("g1", { userId: "p1" }),
              grant("g2", { userId: "p2" }),
              grant("g3", { userId: "p1" }),
            ],
          },
        );
        if (when === "start") await blockAddress("p1@example.test");
        const { end } = await undo.undoImport(db, rows, {
          batchSize: 1,
          now,
          onProgress: async ({ batches }) => {
            if (when === "later" && batches.length === 0) await blockAddress("p1@example.test");
            assert.equal((await access()).get("p2")?.size, 1);
          },
        });
        assert.deepEqual(
          [end?.blocked, end?.kept, end?.left, end?.open],
          [[], [], [], nothingLeft],
        );
        const grants = await query("SELECT id, userId FROM egghead_Entitlement ORDER BY id");
        assert.deepEqual(grants, [{ id: "g1", userId: "p2" }], when);
        assert.deepEqual((await access()).get("p1"), new Set(), "nothing is left for p1");
      }, Promise.resolve());
    });

    void test("somebody blocked with a changed row of their own: listed apart, and the rest is taken", async () => {
      const shared = {
        egghead_User: [person("p1")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
      };
      const rows = await imported(
        { ...shared, egghead_Entitlement: [grant("g1", { userId: "p1", expiresAt: LATER })] },
        {
          ...shared,
          egghead_Entitlement: [grant("g1", { userId: "p1" }), grant("g2", { userId: "p1" })],
        },
      );
      await writerMoves("g1", SOONER);
      await blockAddress("p1@example.test");
      const { end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual(end?.left, [
        {
          table: "egghead_Entitlement",
          id: "g1",
          reason: "changed",
          gaveMore: true,
          blocked: true,
        },
      ]);
      assert.deepEqual([end?.kept, end?.open], [[], nothingLeft]);
    });

    void test("what stays in the team of somebody blocked stays for a colleague, never for them", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1"), seat("s2", "p2", "t1")],
      };
      // A seat's grant names the person and the team, so it lets the whole team in.
      const theirs = { userId: "p1", organizationId: "t1" };
      const undone = async (changed: string) => {
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(
          {
            ...shared,
            egghead_Entitlement: [
              grant("own", { userId: changed, expiresAt: LATER }),
              grant("longer", { ...theirs, expiresAt: PAST }),
            ],
          },
          {
            ...shared,
            egghead_Entitlement: [
              grant("own", { userId: changed }),
              grant("longer", { ...theirs, expiresAt: LATER }),
              grant("of-p1", theirs),
              grant("of-team", { organizationId: "t1" }),
            ],
          },
        );
        await writerMoves("own", PAST);
        await blockAddress("p1@example.test");
        const { start, end } = await undo.undoImport(db, rows, { now });
        assert.deepEqual([leftIn(end), end?.open], [["own changed gave more"], nothingLeft]);
        return [
          end?.kept.map(({ id, blocked }) => [id, blocked]),
          (await access()).get("p2")?.size,
          // A row that stays isn't called put back as well.
          start.blocked.map(({ id, restored }) => [id, restored]),
          end?.blockedSeats.map(({ id }) => id),
        ];
      };
      // p2's plan ended meanwhile, and these three are all they have. They let p1 in too.
      assert.deepEqual(await undone("p2"), [
        [
          ["longer", true],
          ["of-p1", true],
          ["of-team", false],
        ],
        1,
        [],
        ["s1"],
      ]);
      // It was p1's own plan: p2 had nothing before the import either.
      assert.deepEqual(await undone("p1"), [[], 0, [["longer", "less"]], []]);
    });

    void test("a grant that isn't given back to somebody blocked: a colleague keeps what they got", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1"), seat("s2", "p2", "t1")],
      };
      // It names p1 and the team, so p2 got in through it too.
      const theirs = { userId: "p1", organizationId: "t1" };
      const rows = await imported(
        { ...shared, egghead_Entitlement: [grant("theirs", { ...theirs, expiresAt: LATER })] },
        {
          ...shared,
          egghead_Entitlement: [
            grant("theirs", { ...theirs, expiresAt: PAST }),
            grant("for-p1", { userId: "p1" }),
            grant("for-p2", { userId: "p2" }),
          ],
        },
      );
      await blockAddress("p1@example.test");
      const { start, end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual(
        start.blocked.map(({ id, restored }) => [id, restored]),
        [["theirs", "nothing"]],
      );
      assert.deepEqual([keptIn(end), leftIn(end), end?.open], [["for-p2"], [], nothingLeft]);
      const holds = await access();
      assert.deepEqual([holds.get("p1")?.size, holds.get("p2")?.size], [0, 1]);
    });

    void test("a colleague who had nothing before is no reason to leave somebody blocked what they got", async () => {
      const s1 = seat("s1", "p1", "t1");
      const world = (seats: readonly Row[], grants: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: grants,
      });
      const old = (deletedAt: string | null) => grant("old", { organizationId: "t1", deletedAt });
      // p2's seat wasn't there before the import, or it was closed.
      await [[s1], [s1, seat("s2", "p2", "t1", false)]].reduce(async (previous, seats) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(
          world(seats, [old(null)]),
          world(
            [s1, seat("s2", "p2", "t1")],
            [
              old(PAST),
              grant("added", { organizationId: "t1" }),
              grant("for-p2", { userId: "p2" }),
            ],
          ),
        );
        await blockAddress("p1@example.test");
        const { end } = await undo.undoImport(db, rows, { now });
        assert.deepEqual(
          [end?.blocked.map(({ id, restored }) => [id, restored]), end?.kept, end?.left],
          [[["old", "nothing"]], [], []],
        );
        assert.deepEqual([end?.open, end?.blockedSeats], [nothingLeft, []]);
        assert.deepEqual(
          [...(await access())].map(([, what]) => what.size),
          [0, 0],
        );
      }, Promise.resolve());
    });

    void test("a grant that stays: the seats of people on the block list in that team are listed", async () => {
      const world = (expiresAt: string | null, more: readonly Row[] = []): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1"), seat("s2", "p2", "t1")],
        egghead_Entitlement: [grant("g1", { organizationId: "t1", expiresAt }), ...more],
      });
      const seatsAfter = async (rows: readonly UndoRow[]) => {
        const { end } = await undo.undoImport(db, rows, { now });
        return [leftIn(end), end?.blocked.length, end?.blockedSeats.map(({ id }) => id).toSorted()];
      };
      // Renewed since the import.
      const renewed = await imported(world(SOONER), world(PAST));
      await writerMoves("g1", LATER);
      await blockAddress("p1@example.test");
      assert.deepEqual(await seatsAfter(renewed), [["g1 changed"], 0, ["s1"]]);

      // Everybody there is blocked, so it doesn't get its later end back. It runs all the same.
      await query("DELETE FROM egghead_ErasureSuppression");
      const shorter = await imported(world(LATER), world(SOONER));
      await blockAddress("p1@example.test");
      await blockAddress("p2@example.test");
      assert.deepEqual(await seatsAfter(shorter), [[], 1, ["s1", "s2"]]);

      // It ended since: nobody gets in through it.
      await query("DELETE FROM egghead_ErasureSuppression");
      const ended = await imported(world(SOONER), world(LATER));
      await writerMoves("g1", PAST);
      await blockAddress("p1@example.test");
      assert.deepEqual(await seatsAfter(ended), [["g1 changed gave more"], 0, []]);
    });

    void test("the seat of somebody blocked ends before the grant of their team is back", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
      };
      const theirs = (open: boolean) => [seat("s2", "p2", "t1"), seat("closed", "p1", "t1", open)];
      // What p2 has until the old grant is back: their own, or one that names p1 and the team.
      const cases = [{ userId: "p2" }, { userId: "p1", organizationId: "t1" }];
      await cases.reduce(async (previous, meanwhile) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(
          {
            ...shared,
            egghead_OrganizationMembership: theirs(false),
            egghead_Entitlement: [grant("old", { organizationId: "t1" })],
          },
          {
            ...shared,
            egghead_OrganizationMembership: [...theirs(true), seat("s1", "p1", "t1")],
            egghead_Entitlement: [
              grant("old", { organizationId: "t1", deletedAt: PAST }),
              grant("meanwhile", meanwhile),
            ],
          },
        );
        await blockAddress("p1@example.test");
        const { start, progress, end } = await undo.undoImport(db, rows, {
          batchSize: 1,
          now,
          onProgress: async () => {
            const holds = await access();
            assert.equal(holds.get("p2")?.size, 1);
            if (meanwhile.userId === "p2") assert.equal(holds.get("p1")?.size, 0);
          },
        });
        assert.deepEqual(start.open, { close: 2, give: 1, swap: 0, rest: 0, remove: 1 });
        assert.deepEqual(
          progress.batches.map(({ step }) => step),
          ["close", "close", "give", "remove"],
        );
        assert.deepEqual(
          [end?.open, end?.left, end?.kept, end?.blockedSeats],
          [nothingLeft, [], [], []],
        );
        assert.equal((await access()).get("p1")?.size, 0);
      }, Promise.resolve());
    });

    void test("a seat that isn't given back to somebody blocked holds nothing back for their team", async () => {
      const world = (isOpen: boolean, added: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1", isOpen), seat("s2", "p2", "t1")],
        egghead_Entitlement: [grant("teams", { organizationId: "t1" }), ...added],
      });
      const rows = await imported(world(true, []), world(false, [grant("new", { userId: "p2" })]));
      await blockAddress("p1@example.test");
      const { end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual([restoredIn(end?.blocked ?? []), end?.kept], [["s1 nothing"], []]);
      assert.deepEqual([end?.open, end?.blockedSeats], [nothingLeft, []]);
    });

    void test("somebody blocked by a Rails id that only one row of the import has", async () => {
      // Lifted for the id of their account, and not for this other one of theirs.
      const other = { railsUserId: "77" };
      const blockP1 = async () => {
        await query("DELETE FROM egghead_ErasureSuppression");
        await blockAddress("p1@example.test", "91");
      };
      const shared = { egghead_User: [person("p1")], egghead_Organization: [team("t1")] };
      const closed = (deletedAt: string | null) => grant("closed", { userId: "p1", deletedAt });
      const inUse = () =>
        query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId, metadata) VALUES ('support', 'egghead_all_access_subscription', 't1', 'gift', 'support', '{}')",
        );
      // The batch with the seat doesn't have the id. Without it the seat would be in use.
      const kept = await imported(
        {
          ...shared,
          egghead_OrganizationMembership: [],
          egghead_Entitlement: [
            grant("other", { userId: "p1", metadata: other, expiresAt: LATER }),
          ],
        },
        {
          ...shared,
          egghead_OrganizationMembership: [seat("s1", "p1", "t1")],
          egghead_Entitlement: [
            grant("other", { userId: "p1", metadata: other, expiresAt: SOONER }),
          ],
        },
      );
      await inUse();
      await blockP1();
      const first = await undo.undoImport(db, kept, { batchSize: 1, now });
      assert.deepEqual([leftIn(first.end), first.end?.open], [[], nothingLeft]);
      assert.deepEqual(
        first.end?.blocked.map(({ id, restored }) => [id, restored]),
        [["other", "nothing"]],
      );

      // The undo deletes the only row that has the id. The plan still has it, for every run.
      const gone = await imported(
        { ...shared, egghead_OrganizationMembership: [], egghead_Entitlement: [closed(null)] },
        {
          ...shared,
          egghead_OrganizationMembership: [],
          egghead_Entitlement: [closed(PAST), grant("added", { userId: "p1", metadata: other })],
        },
      );
      await blockP1();
      const ops: DeltaOp[] = [
        {
          kind: "entitlement_grant",
          key: "4:entitlement_grant:added",
          entitlement: {
            id: "added",
            entitlementType: "egghead_all_access_subscription",
            userId: "p1",
            organizationId: null,
            organizationMembershipId: null,
            sourceType: "rails_gift",
            sourceId: "added",
            metadata: other,
            expiresAt: null,
            createdAt: null,
          },
          reasons: [],
        },
      ];
      await [1, 2].reduce(async (previous, time) => {
        await previous;
        const { end } = await undo.undoImport(db, gone, { now, ops });
        assert.deepEqual(
          [end?.blocked.map(({ id, restored }) => [id, restored]), end?.open],
          [[["closed", "nothing"]], nothingLeft],
          `run ${time}`,
        );
        assert.equal((await access()).get("p1")?.size, 0, `run ${time}`);
      }, Promise.resolve());
    });

    void test("access that was back before somebody came onto the list is listed", async () => {
      const [p1, p2] = [person("p1"), person("p2")];
      const world = (deletedAt: string | null): World => ({
        egghead_User: [p1, p2],
        egghead_Organization: [team("t1"), team("t2")],
        egghead_OrganizationMembership: [
          seat("s1", "p1", "t1", deletedAt === null),
          seat("s2", "p1", "t2", deletedAt === null),
        ],
        egghead_Entitlement: [
          grant("g1", { userId: "p1", deletedAt }),
          grant("g2", { userId: "p2", deletedAt }),
          // Before the import it had ended already.
          grant("ended", { userId: "p1", expiresAt: deletedAt === null ? PAST : LATER }),
          grant("teams", { organizationId: "t2", deletedAt }),
        ],
      });
      const expectListed = ({ start, end }: UndoResult) => {
        assert.deepEqual([end?.blockedPeople, end?.blocked, end?.open], [["p1"], [], nothingLeft]);
        // The seat in t2 is already in the other list.
        assert.deepEqual(
          [idsOf(end?.blockedStillIn).toSorted(), idsOf(end?.blockedSeats)],
          [["g1", "s1"], ["s2"]],
        );
        assert.equal(end && undoExitCode(start, end), 2);
      };
      const rows = await imported(world(null), world(PAST));
      const first = await undo.undoImport(db, rows, { now });
      assert.deepEqual([first.end?.blockedPeople, first.end?.blockedStillIn], [[], []]);
      assert.equal(first.end && undoExitCode(first.start, first.end), 0);
      await blockAddress("p1@example.test");
      expectListed(await undo.undoImport(db, rows, { now }));

      // The same in one run, after its last batch: it looks once more at the end.
      await query("DELETE FROM egghead_ErasureSuppression");
      const again = await imported(world(null), world(PAST));
      const last = await undo.undoImport(db, again, {
        now,
        onProgress: async ({ left }) => {
          if (left === 0) await blockAddress("p1@example.test");
        },
      });
      assert.deepEqual(last.start.blockedPeople, []);
      expectListed(last);

      // Their old state is back, because it gives less. It runs all the same.
      await query("DELETE FROM egghead_ErasureSuppression");
      const until = (expiresAt: string): World => ({
        ...onlyPerson(p1),
        egghead_Entitlement: [grant("g1", { userId: "p1", expiresAt })],
      });
      const shorter = await imported(until(SOONER), until(LATER));
      await blockAddress("p1@example.test");
      const less = await undo.undoImport(db, shorter, { now });
      assert.deepEqual(restoredIn(less.start.blocked), ["g1 less"]);
      // Also in the first look, which says what will be so.
      for (const check of [less.start, less.end])
        assert.deepEqual([idsOf(check?.blockedStillIn), check?.blockedSeats], [["g1"], []]);
      assert.equal(less.end && undoExitCode(less.start, less.end), 2);
    });

    void test("somebody who comes onto the list during the undo, by an id only another row has", async () => {
      const other = (expiresAt: string) =>
        grant("other", { userId: "p1", metadata: { railsUserId: "77" }, expiresAt });
      const rows = await imported(
        {
          ...onlyPerson(person("p1")),
          egghead_Entitlement: [grant("closed", { userId: "p1" }), other(PAST)],
        },
        {
          ...onlyPerson(person("p1")),
          egghead_Entitlement: [grant("closed", { userId: "p1", deletedAt: PAST }), other(LATER)],
        },
      );
      const { start, progress, end } = await undo.undoImport(db, rows, {
        batchSize: 1,
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 0) await blockAddress("p1@example.test", "91");
        },
      });
      assert.deepEqual([start.blockedPeople, end?.blockedPeople], [[], ["p1"]]);
      assert.deepEqual(
        progress.batches.map(({ step }) => step),
        ["rest"],
      );
      assert.deepEqual(
        [restoredIn(end?.blocked ?? []), end?.blockedStillIn],
        [["closed nothing"], []],
      );
      assert.equal((await access()).get("p1")?.size, 0);
    });

    void test("somebody blocked by the address the import gave them, after a run put the old one back", async () => {
      const world = (email: string, seats: readonly Row[]): World => ({
        egghead_User: [person("p1", { email })],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: [],
      });
      const rows = await imported(
        world("p1@example.test", []),
        world("new1@example.test", [seat("s1", "p1", "t1")]),
      );
      await query(
        "INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId, metadata) VALUES ('support', 'egghead_all_access_subscription', 't1', 'gift', 'support', '{}')",
      );
      const ops: DeltaOp[] = [
        {
          kind: "user_email_update",
          key: "1:user_email_update:p1",
          userId: "p1",
          railsUserId: "91",
          email: "new1@example.test",
          previousEmail: "p1@example.test",
        },
      ];
      const first = await undo.undoImport(db, rows, { now, ops });
      assert.deepEqual(leftIn(first.end), ["s1 in_use"]);
      const [p1] = await query("SELECT email FROM egghead_User");
      assert.equal(p1?.["email"], "p1@example.test");
      await blockAddress("new1@example.test");
      const { end } = await undo.undoImport(db, rows, { now, ops });
      assert.deepEqual([end?.blockedPeople, end?.left, end?.open], [["p1"], [], nothingLeft]);
      assert.equal((await access()).get("p1")?.size, 0);
    });

    void test("somebody who comes off the list during the undo gets theirs back, and it says so", async () => {
      const world = (deletedAt: string | null): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [
          grant("g1", { userId: "p1", deletedAt }),
          grant("g2", { userId: "p2", deletedAt }),
        ],
      });
      const rows = await imported(world(null), world(PAST));
      await blockAddress("p1@example.test");
      const { start, progress, end } = await undo.undoImport(db, rows, {
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 1) await query("DELETE FROM egghead_ErasureSuppression");
        },
      });
      assert.deepEqual(restoredIn(start.blocked), ["g1 nothing"]);
      assert.deepEqual([progress.blocked, progress.written, end?.blocked], [[], 2, []]);
      assert.equal((await access()).get("p1")?.size, 1);
    });

    const liftBlocks = (railsUserId: string) =>
      query(
        "UPDATE egghead_ErasureSuppression SET liftedAt = ?, railsReturnedAt = ?, railsReturnedUserId = ?",
        [PAST, PAST, railsUserId],
      );

    void test("somebody lifted between a look and its batch keeps their seat in a team in use", async () => {
      const shared = {
        egghead_User: [person("p1")],
        egghead_Organization: [team("t1")],
      };
      const closed = seat("s1", "p1", "t1", false);
      const cases: [string, readonly Row[]][] = [
        ["the import added the seat", []],
        ["the import opened it again", [closed]],
      ];
      await cases.reduce(async (previous, [what, seats]) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(
          { ...shared, egghead_OrganizationMembership: seats, egghead_Entitlement: [] },
          {
            ...shared,
            egghead_OrganizationMembership: [seat("s1", "p1", "t1")],
            egghead_Entitlement: [],
          },
        );
        await query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId, metadata) VALUES ('support', 'egghead_all_access_subscription', 't1', 'gift', 'support', '{}')",
        );
        await blockAddress("p1@example.test");
        const { start, progress, end } = await undo.undoImport(db, rows, {
          now,
          // The first look is done, and no batch has been written.
          onProgress: async ({ batches }) => {
            if (batches.length === 0) await liftBlocks("91");
          },
        });
        assert.deepEqual([start.blockedPeople, start.open.close], [["p1"], 1], what);
        assert.deepEqual([progress.written, progress.blocked, leftIn(end)], [0, [], ["s1 in_use"]]);
        assert.equal((await access()).get("p1")?.size, 1, what);
      }, Promise.resolve());
    });

    void test("somebody lifted before their batch keeps what the import gave them for what they lost", async () => {
      const mine = grant("mine", { userId: "p1" });
      const cases: [string, readonly Row[], Row][] = [
        ["a grant of their own", [], grant("given", { userId: "p1" })],
        [
          "a grant of their team",
          [seat("s1", "p1", "t1")],
          grant("given", { organizationId: "t1" }),
        ],
      ];
      await cases.reduce(async (previous, [what, seats, given]) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const world = (grants: readonly Row[]): World => ({
          egghead_User: [person("p1")],
          egghead_Organization: [team("t1")],
          egghead_OrganizationMembership: seats,
          egghead_Entitlement: grants,
        });
        const rows = await imported(
          world([mine]),
          world([{ ...mine, metadata: { seen: true } }, given]),
        );
        // Somebody ends their old grant after the import, so the undo leaves it alone.
        await query("UPDATE egghead_Entitlement SET deletedAt = ? WHERE id = 'mine'", [PAST]);
        await blockAddress("p1@example.test");
        const { start, progress, end } = await undo.undoImport(db, rows, {
          now,
          onProgress: async ({ batches }) => {
            if (batches.length === 0) await liftBlocks("91");
          },
        });
        assert.deepEqual(
          [start.blockedPeople, start.open.remove, start.kept],
          [["p1"], 1, []],
          what,
        );
        assert.deepEqual(
          [progress.written, end?.blockedPeople, end?.open.remove],
          [0, [], 0],
          what,
        );
        assert.deepEqual(
          end?.kept.map(({ id }) => id),
          ["given"],
          what,
        );
        assert.equal((await access()).get("p1")?.size, 1, what);
      }, Promise.resolve());
    });

    void test("a lift counts for one of several in a batch, after an unrelated batch, and in a swap", async () => {
      const gift = (id: string, userId: string, more: Record<string, unknown> = {}) =>
        grant(id, { userId, ...more });
      const seen = { metadata: { seen: true } };
      interface LiftCase {
        readonly what: string;
        readonly was: readonly Row[];
        readonly is: readonly Row[];
        readonly blocked: readonly string[];
        readonly batchSize: number;
        /** p1 is lifted after this many batches. */
        readonly liftAfter: number;
        readonly written: number;
        readonly kept: string;
        /** Whether each one has access at the end. */
        readonly access: Readonly<Record<string, number>>;
      }
      const cases: readonly LiftCase[] = [
        {
          what: "somebody else in the batch is still blocked",
          was: [gift("mine1", "p1"), gift("mine2", "p2")],
          is: [
            gift("mine1", "p1", seen),
            gift("mine2", "p2", seen),
            gift("given1", "p1"),
            gift("given2", "p2"),
          ],
          blocked: ["p1", "p2"],
          batchSize: 10,
          liftAfter: 0,
          written: 1,
          kept: "given1",
          access: { p1: 1, p2: 0 },
        },
        {
          what: "a batch about somebody else came first",
          was: [gift("mine1", "p1"), gift("theirs", "p2")],
          is: [
            gift("mine1", "p1", seen),
            gift("theirs", "p2", { deletedAt: PAST }),
            gift("given1", "p1"),
          ],
          blocked: ["p1"],
          batchSize: 1,
          liftAfter: 1,
          written: 1,
          kept: "given1",
          access: { p1: 1, p2: 1 },
        },
        {
          what: "the import moved somebody else's grant to them",
          was: [gift("mine1", "p1"), gift("moved", "p2")],
          is: [gift("mine1", "p1", seen), gift("moved", "p1")],
          blocked: ["p1"],
          batchSize: 10,
          liftAfter: 0,
          written: 0,
          kept: "moved",
          access: { p1: 1, p2: 0 },
        },
      ];
      await mapInOrder(cases, async ({ what, ...one }) => {
        await query("DELETE FROM egghead_ErasureSuppression");
        const world = (grants: readonly Row[]): World => ({
          egghead_User: [person("p1"), person("p2")],
          egghead_Organization: [],
          egghead_OrganizationMembership: [],
          egghead_Entitlement: grants,
        });
        const rows = await imported(world(one.was), world(one.is));
        // Their old grants end after the import, so the undo leaves those alone.
        await query("UPDATE egghead_Entitlement SET deletedAt = ? WHERE id LIKE 'mine%'", [PAST]);
        await mapInOrder(one.blocked, (id) => blockAddress(`${id}@example.test`));
        const { start, progress, end } = await undo.undoImport(db, rows, {
          now,
          batchSize: one.batchSize,
          onProgress: async ({ batches }) => {
            // The lift is for p1's Rails account alone.
            if (batches.length === one.liftAfter) await liftBlocks("91");
          },
        });
        assert.deepEqual([start.blockedPeople.toSorted(), start.kept], [one.blocked, []], what);
        assert.equal(progress.written, one.written, what);
        assert.deepEqual(end?.open, nothingLeft, what);
        assert.deepEqual(
          end?.kept.map(({ id }) => id),
          [one.kept],
          what,
        );
        const has = await access();
        assert.deepEqual({ p1: has.get("p1")?.size, p2: has.get("p2")?.size }, one.access, what);
      });
    });

    void test("a seat of an account that is gone ends, also in a team in use", async () => {
      const world = (seats: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2"), person("p3")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: [],
      });
      const seats = [seat("s1", "p1", "t1"), seat("s2", "p2", "t1"), seat("s3", "p3", "t1")];
      // The batch asks about the account that is gone alone, and together with somebody listed.
      await [1, 10].reduce(async (previous, batchSize) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        // The import left p1 itself alone, so no row knows an address of theirs.
        const all = await imported(world([]), world(seats));
        const rows = all.filter(({ id }) => id !== "p1");
        await query(
          "INSERT INTO egghead_Entitlement (id, entitlementType, organizationId, sourceType, sourceId, metadata) VALUES ('support', 'egghead_all_access_subscription', 't1', 'gift', 'support', '{}')",
        );
        await query("DELETE FROM egghead_User WHERE id = 'p1'");
        await blockAddress("p2@example.test");
        const { start, progress, end } = await undo.undoImport(db, rows, { now, batchSize });
        assert.deepEqual([start.blockedPeople.toSorted(), start.open.close], [["p1", "p2"], 2]);
        assert.deepEqual([progress.written, leftIn(end)], [2, ["s3 in_use"]]);
        const open = await query(
          "SELECT id FROM egghead_OrganizationMembership WHERE JSON_EXTRACT(fields, '$.hasAccountMemberRole') = TRUE",
        );
        assert.deepEqual(open, [{ id: "s3" }], `batches of ${batchSize}`);
      }, Promise.resolve());
    });

    void test("a row of somebody blocked that stays after all is no longer called put back", async () => {
      const shared = {
        egghead_User: [person("p1")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
      };
      const rows = await imported(
        {
          ...shared,
          egghead_Entitlement: [
            grant("g1", { userId: "p1", expiresAt: SOONER }),
            grant("g2", { userId: "p1", expiresAt: SOONER }),
          ],
        },
        {
          ...shared,
          egghead_Entitlement: [
            grant("g1", { userId: "p1", expiresAt: LATER }),
            grant("g2", { userId: "p1", expiresAt: LATER }),
          ],
        },
      );
      await blockAddress("p1@example.test");
      const { start, progress, end } = await undo.undoImport(db, rows, {
        batchSize: 1,
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 1) await writerMoves("g2", null);
        },
      });
      assert.deepEqual(restoredIn(start.blocked), ["g1 less", "g2 less"]);
      assert.deepEqual([restoredIn(progress.blocked), leftIn(end)], [["g1 less"], ["g2 changed"]]);
    });

    void test("a moved grant goes back to somebody whose own plan ended meanwhile", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
      };
      const rows = await imported(
        {
          ...shared,
          egghead_Entitlement: [
            grant("moved", { userId: "p2" }),
            grant("own", { userId: "p2", expiresAt: LATER }),
          ],
        },
        {
          ...shared,
          egghead_Entitlement: [
            grant("moved", { userId: "p1" }),
            grant("own", { userId: "p2" }),
            grant("added", { userId: "p2" }),
          ],
        },
      );
      await writerMoves("own", PAST);
      const { end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual([leftIn(end), keptIn(end)], [["own changed gave more"], ["added"]]);
      assert.equal(end?.people.leftAlone, 1);
      const [moved] = await query("SELECT userId FROM egghead_Entitlement WHERE id = 'moved'");
      assert.equal(moved?.["userId"], "p2");
      assert.deepEqual(
        [...(await access())].map(([, what]) => what.size),
        [0, 1],
      );
    });

    void test("a moved grant that stays: the team that had it keeps what it got, except the blocked", async () => {
      const shared = {
        egghead_User: [person("p1"), person("p2"), person("p3")],
        egghead_Organization: [team("t1"), team("t2")],
        egghead_OrganizationMembership: [
          seat("s1", "p1", "t1"),
          seat("s2", "p2", "t1"),
          seat("s3", "p3", "t2"),
        ],
      };
      const rows = await imported(
        {
          ...shared,
          egghead_Entitlement: [
            grant("moved", { organizationId: "t1" }),
            grant("own", { userId: "p3", expiresAt: LATER }),
          ],
        },
        {
          ...shared,
          egghead_Entitlement: [
            grant("moved", { organizationId: "t2" }),
            grant("own", { userId: "p3" }),
            grant("added-p1", { userId: "p1" }),
            grant("added-p2", { userId: "p2" }),
          ],
        },
      );
      await writerMoves("own", PAST);
      await blockAddress("p1@example.test");
      const { end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual(
        [leftIn(end), keptIn(end), end?.open],
        [["own changed gave more"], ["added-p2", "moved"], nothingLeft],
      );
      assert.deepEqual(
        [...(await access())].map(([, what]) => what.size),
        [0, 1, 1],
      );
    });

    void test("only who has a seat after the undo is a reason to bring a team's grant back", async () => {
      const s1 = seat("s1", "p1", "t1");
      const theirs = (isOpen: boolean) => seat("s2", "p2", "t1", isOpen);
      const world = (deletedAt: string | null, seats: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: [grant("g1", { organizationId: "t1", deletedAt })],
      });
      const byHand = () =>
        query("UPDATE egghead_OrganizationMembership SET fields = ? WHERE id = 's2'", [
          JSON.stringify({ hasAccountMemberRole: false, note: "by hand" }),
        ]);
      const cases: [string, readonly Row[], readonly Row[], "start" | "later" | null, string[]][] =
        [
          ["added", [s1], [s1, theirs(true)], null, []],
          ["opened again", [s1, theirs(false)], [s1, theirs(true)], null, []],
          [
            "ended by hand since",
            [s1, theirs(true)],
            [s1, { ...theirs(true), role: "owner" }],
            "start",
            ["s2 changed gave more"],
          ],
          [
            "ended by hand during the undo",
            [s1, theirs(true)],
            [s1, { ...theirs(true), role: "owner" }],
            "later",
            ["s2 changed gave more"],
          ],
        ];
      await cases.reduce(async (previous, [what, was, is, when, expected]) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(world(null, was), world(PAST, is));
        await blockAddress("p1@example.test");
        if (when === "start") await byHand();
        const { end } = await undo.undoImport(db, rows, {
          now,
          onProgress: async ({ batches }) => {
            if (when === "later" && batches.length === 0) await byHand();
          },
        });
        assert.deepEqual(
          [end?.blocked.map(({ id, restored }) => [id, restored]), end?.blockedSeats, end?.open],
          [[["g1", "nothing"]], [], nothingLeft],
          what,
        );
        assert.deepEqual(leftIn(end), expected, what);
        assert.deepEqual(
          [...(await access())].map(([, holds]) => holds.size),
          [0, 0],
          what,
        );
      }, Promise.resolve());

      // A seat that opens again with this undo does count.
      await query("DELETE FROM egghead_ErasureSuppression");
      const rows = await imported(
        world(null, [s1, theirs(true)]),
        world(PAST, [s1, theirs(false)]),
      );
      await blockAddress("p1@example.test");
      const { end } = await undo.undoImport(db, rows, { batchSize: 1, now });
      assert.deepEqual([end?.blocked, end?.blockedSeats.map(({ id }) => id)], [[], ["s1"]]);
      assert.equal((await access()).get("p2")?.size, 1);
    });

    void test("in the list, whoever may be missing something comes first", async () => {
      const world = (expiresAt: string | null): World => ({
        egghead_User: ["p1", "p2", "p3"].map((id) => person(id)),
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: ["1", "2", "3"].map((n) =>
          grant(`g${n}`, { userId: `p${n}`, expiresAt }),
        ),
      });
      const rows = await imported(world(SOONER), world(LATER));
      await writerMoves("g1", null);
      await writerMoves("g2", PAST);
      await writerMoves("g3", null);
      const { end } = await undo.undoImport(db, rows, { now });
      assert.deepEqual(
        end?.left.map(({ id, gaveMore }) => [id, gaveMore]),
        [
          ["g2", true],
          ["g1", false],
          ["g3", false],
        ],
      );
    });

    void test("somebody on the list without a Rails account is blocked: a lift is for one account", async () => {
      await blockAddress("p1@example.test", "91");
      const blocked = (railsUserIds: readonly (string | null)[]) =>
        db.transaction((tx) =>
          store.peopleBlocked(tx, [{ emails: ["p1@example.test"], railsUserIds }], KEY),
        );
      assert.deepEqual(await blocked(["91"]), [false]);
      assert.deepEqual(await blocked([]), [true]);
      assert.deepEqual(await blocked([null]), [true]);
      assert.deepEqual(await blocked(["91", "77"]), [true]);
    });

    void test("a lift counts only when it is for every Rails account of theirs", async () => {
      const world = (railsUserId: string, deletedAt: string | null): World => ({
        egghead_User: [person("p1")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [grant("g1", { userId: "p1", deletedAt, metadata: { railsUserId } })],
      });
      const blocked = async (railsUserId: string) => {
        const rows = await imported(world(railsUserId, null), world("91", PAST));
        const { end } = await undo.undoImport(db, rows, { now });
        return end?.blocked.map(({ id }) => id);
      };
      await blockAddress("p1@example.test", "91");
      assert.deepEqual(await blocked("91"), []);
      assert.deepEqual(await blocked("77"), ["g1"]);

      // An import that never wrote to the account: only the account itself has the id.
      const without = (deletedAt: string | null): World => ({
        ...onlyPerson(person("p1")),
        egghead_Entitlement: [grant("g1", { userId: "p1", deletedAt })],
      });
      const rows = await imported(without(null), without(PAST));
      const { end } = await undo.undoImport(
        db,
        rows.filter(({ table }) => table === "egghead_Entitlement"),
        { now },
      );
      assert.deepEqual([end?.blockedPeople, end?.open], [[], nothingLeft]);
      assert.equal((await access()).get("p1")?.size, 1);
    });

    void test("no Rails id at all, or one that only a seat has: on the list all the same", async () => {
      const world = (who: Row, deletedAt: string | null, seats: readonly Row[]): World => ({
        egghead_User: [who],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: [grant("g1", { userId: "p1", deletedAt })],
      });
      // The seat is closed before and after, so it gives nothing and only has the id.
      const withId = (role: string) => ({
        ...seat("s1", "p1", "t1", false),
        role,
        fields: { hasAccountMemberRole: false, legacyRailsUserId: "77" },
      });
      const cases = [
        { who: person("p1", { fields: {} }), was: [], is: [], stay: ["g1"] },
        { who: person("p1"), was: [withId("member")], is: [withId("owner")], stay: ["g1", "s1"] },
      ];
      await cases.reduce(async (previous, { who, was, is, stay }) => {
        await previous;
        await query("DELETE FROM egghead_ErasureSuppression");
        const rows = await imported(world(who, null, was), world(who, PAST, is));
        await blockAddress("p1@example.test", "91");
        const { start, end } = await undo.undoImport(db, rows, { now });
        for (const check of [start, end])
          assert.deepEqual(
            [check?.blockedPeople, idsOf(check?.blocked).toSorted()],
            [["p1"], stay],
          );
        assert.deepEqual([end?.open, (await access()).get("p1")?.size], [nothingLeft, 0]);
      }, Promise.resolve());
    });

    void test("a team CourseBuilder took over is left alone, also when that happens in between", async () => {
      const adopt = () =>
        query(
          "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, fields) VALUES ('sub1', 't1', 'product', 'merchant1', ?)",
          [
            JSON.stringify({
              handover: { state: "adopted", sourceId: "9004", organizationId: "t1" },
            }),
          ],
        );
      await query(
        "INSERT INTO egghead_MerchantSubscription (id, identifier, merchantAccountId, merchantCustomerId, merchantProductId) VALUES ('merchant1', 'sub_made_up', 'a', 'c', 'p')",
      );
      await query(
        "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES ('sub_made_up', '9004')",
      );
      const plan = { sourceType: "rails_account_subscription", sourceId: "9004" };
      const shared = {
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
      };
      const world = (end: string, seats: readonly Row[], grants: readonly Row[]): World => ({
        ...shared,
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: [grant("g1", { userId: "p2", expiresAt: end }), ...grants],
      });
      const s1 = seat("s1", "p1", "t1");
      const both = (organizationId: string | null) => (expiresAt: string) => [
        grant("g2", { userId: "p1", organizationId, ...plan, expiresAt }),
      ];
      const cases: [string, World, World, string[]][] = [
        ["t1", null].map((id): [string, World, World, string[]] => [
          // The second grant names no team: only its Rails plan says whose it is.
          `a grant that was there, team ${String(id)}`,
          world(LATER, [s1], both(id)(LATER)),
          world(SOONER, [s1], both(id)(SOONER)),
          ["g2 team_handed_over gave more"],
        ]),
        [
          [
            "a grant the import added",
            world(LATER, [s1], []),
            world(SOONER, [s1], [grant("g2", { organizationId: "t1", ...plan })]),
            ["g2 team_handed_over"],
          ] satisfies [string, World, World, string[]],
          [
            "a seat the import added",
            world(LATER, [], []),
            world(SOONER, [s1], []),
            ["s1 team_handed_over"],
          ] satisfies [string, World, World, string[]],
        ],
      ].flat();
      const all = cases.flatMap((one) => [true, false].map((atStart) => ({ one, atStart })));
      await all.reduce(async (previous, { one: [what, was, is, expected], atStart }) => {
        await previous;
        await query("DELETE FROM egghead_Subscription");
        const rows = await imported(was, is);
        const theirs = async () => {
          const tables = await images();
          return [
            tables["egghead_OrganizationMembership"],
            tables["egghead_Entitlement"]?.filter((row) => row["id"] !== "g1"),
          ];
        };
        const asImported = await theirs();
        if (atStart) await adopt();
        const { start, end } = await undo.undoImport(db, rows, {
          batchSize: 1,
          now,
          onProgress: async ({ batches }) => {
            if (!atStart && batches.length === 1) await adopt();
          },
        });
        assert.deepEqual(leftIn(start), atStart ? expected : [], what);
        assert.deepEqual([leftIn(end), end?.open], [expected, nothingLeft], what);
        assert.deepEqual(await theirs(), asImported, what);
        const [g1] = await query("SELECT expiresAt FROM egghead_Entitlement WHERE id = 'g1'");
        assert.deepEqual(g1?.["expiresAt"], new Date(`${LATER}Z`), what);
      }, Promise.resolve());
    });

    void test("an address somebody else has by now is not taken from them", async () => {
      const rows = await imported(
        onlyPerson(
          person("p1", { email: "old@example.test", emailVerified: "2026-05-01 10:00:00.000" }),
        ),
        onlyPerson(
          person("p1", {
            email: "new@example.test",
            emailVerified: "2026-05-01 10:00:00.000",
            fields: { legacyRailsUserId: "91", note: "from the import" },
          }),
        ),
      );
      await query("UPDATE egghead_User SET emailVerified = '2026-11-20 08:00:00.000'");
      const [signedIn] = await query("SELECT * FROM egghead_User WHERE id = 'p1'");
      const takes = () =>
        query(
          "INSERT INTO egghead_User (id, email, fields) VALUES ('p9', 'OLD@example.test', '{}')",
        );
      const later = await undo.undoImport(db, rows, {
        now,
        onProgress: async ({ batches }) => {
          if (batches.length === 0) await takes();
        },
      });
      assert.deepEqual([leftIn(later.start), leftIn(later.end)], [[], ["p1 address_taken"]]);
      const atStart = await undo.undoImport(db, rows, { now });
      assert.deepEqual(leftIn(atStart.start), ["p1 address_taken"]);
      const [p1] = await query("SELECT * FROM egghead_User WHERE id = 'p1'");
      assert.deepEqual(p1, signedIn, "not one column of theirs moved");
    });

    void test("addresses that moved on from one to the next come back in the right order", async () => {
      const world = (emails: readonly string[]): World => ({
        egghead_User: emails.map((email, index) =>
          person(`p${index + 1}`, { email: `${email}@example.test` }),
        ),
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [],
      });
      // p3 went from x to y, p2 from y to z, p1 from z to w.
      const rows = await imported(world(["z", "y", "x"]), world(["w", "z", "y"]));
      const { start, end } = await undo.undoImport(db, rows, { batchSize: 1, now });
      assert.deepEqual([start.open.rest, start.left], [3, []], "the dry run says so too");
      assert.deepEqual([end?.open, end?.left], [nothingLeft, []]);
      const people = await query("SELECT email FROM egghead_User ORDER BY id");
      assert.deepEqual(
        people.map(({ email }) => email),
        ["z@example.test", "y@example.test", "x@example.test"],
      );
    });

    const railsExport = parseRailsAccessExport(novemberExportText());
    const SMALL = { pageSize: 50, chunkSize: 20, concurrency: 4, consistent: true };
    const cursorFor = (ops: readonly DeltaOp[]): ApplyCursor =>
      newCursor(
        { exportSha256: railsExport.sha256, database, planSha256: planSha256(ops), ops },
        NOW_ISO,
      );

    /** The July members of access-delta.test.ts, with the November export planned for them. */
    async function planJuly() {
      const july = julyCourseBuilder();
      await write({
        egghead_User: july.users.map((row) => ({ ...row })),
        egghead_Organization: july.organizations.map((row) => ({ ...row })),
        egghead_OrganizationMembership: july.memberships.map((row) => ({ ...row })),
        egghead_Entitlement: july.entitlements.map((row) =>
          grant(row.id, {
            ...row,
            expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt),
            deletedAt: row.deletedAt === null ? null : new Date(row.deletedAt),
          }),
        ),
      });
      return analyze();
    }
    async function analyze() {
      const { plan } = await run.analyzeDatabase(db, railsExport, NOW_MS, SMALL);
      return plan.ops;
    }
    async function apply(ops: readonly DeltaOp[], batchSize = 10) {
      const undoRows = await captureUndo(db, ops);
      return store.applyDeltaOps(db, ops, cursorFor(ops), {
        batchSize,
        undoRows,
        now: () => new Date(NOW_MS),
        saveCursor: async () => undefined,
      });
    }

    void test("a whole import comes undone, and the next one takes over the people, teams and seats that stayed", async () => {
      const ops = await planJuly();
      const earlierRows = await images();
      const { undoRows = [] } = await apply(ops);
      const importedRows = await images();
      const created = undoRows.filter((row) => row.before === null);
      const result = await undo.undoImport(db, undoRows, { batchSize: 3, now });
      assert.deepEqual(result.end?.open, nothingLeft);
      assert.deepEqual(result.end?.refused, []);

      const left = await images();
      for (const table of TABLES)
        assert.deepEqual(
          left[table]?.filter(
            (row) => !created.some((made) => made.table === table && made.id === row["id"]),
          ),
          earlierRows[table],
        );
      const stayed = created.filter((row) => row.table !== "egghead_Entitlement");
      assert.deepEqual(
        new Set(stayed.map((row) => row.table)),
        new Set(["egghead_User", "egghead_Organization", "egghead_OrganizationMembership"]),
      );
      assert.equal(
        result.end?.stay.length,
        stayed.filter((row) => !/Membership/.test(row.table)).length,
      );

      const next = await analyze();
      assert.deepEqual(
        next.filter((op) => /^(?:user|organization|membership)_create$/.test(op.kind)),
        [],
        "nobody and no team a second time",
      );
      await apply(next);
      assert.deepEqual(
        withoutClock(await images()),
        withoutClock(importedRows),
        "as after the first import",
      );
    });

    void test("a plan with two ops under one key is refused before anything is written", async () => {
      const ops = [revokeUnderOneKey("s1"), revokeUnderOneKey("s2")];
      await assert.rejects(
        store.applyDeltaOps(db, ops, cursorFor(ops), {
          batchSize: 1,
          now: () => new Date(NOW_MS),
          saveCursor: async () => assert.fail("nothing to save"),
        }),
        /same key/,
      );
    });

    void test("an apply whose commit landed before its cursor did goes on too", async () => {
      const ops = await planJuly();
      const undoRows = await captureUndo(db, ops);
      let cursor = cursorFor(ops);
      let saves = 0;
      const options = { batchSize: 20, undoRows, now: () => new Date(NOW_MS) };
      await assert.rejects(
        store.applyDeltaOps(db, ops, cursor, {
          ...options,
          saveCursor: async (next) => {
            // The fourth save comes right after the second batch's commit.
            if (++saves === 4) throw new Error("cut off");
            cursor = next;
          },
        }),
        /cut off/,
      );
      assert.equal(cursor.appliedOps, 20, "the cursor knows one batch");
      const journal = cursor.undoRows ?? [];
      const stamped = new Map(
        (await stampUndo(db, journal)).map((row) => [`${row.table}:${row.id}`, row.afterSha256]),
      );
      assert.ok(journal.length > 20);
      for (const row of journal)
        assert.equal(stamped.get(`${row.table}:${row.id}`), row.afterSha256, "both are written");
      const done = await store.applyDeltaOps(db, ops, cursor, {
        ...options,
        saveCursor: async () => undefined,
      });
      assert.ok(done.complete);
      assert.deepEqual(await analyze(), []);
    });

    void test("an apply that ended between its journal and its commit goes on, and can be undone", async () => {
      const ops = await planJuly();
      const earlierRows = await images();
      const undoRows = await captureUndo(db, ops);
      let cursor = cursorFor(ops);
      let saves = 0;
      const options = {
        batchSize: 20,
        undoRows,
        now: () => new Date(NOW_MS),
      };
      await assert.rejects(
        store.applyDeltaOps(db, ops, cursor, {
          ...options,
          saveCursor: async (next) => {
            cursor = next;
            // The third save is the second batch's journal, still inside its transaction.
            if (++saves === 3) throw new Error("cut off");
          },
        }),
        /cut off/,
      );
      assert.equal(cursor.appliedOps, 20);
      assert.ok((cursor.undoRows?.length ?? 0) > 20, "the journal is a batch ahead");
      const stopped = cursor;

      const check = await undo.checkUndo(db, stopped.undoRows ?? [], { now });
      assert.deepEqual(
        [check.refused, check.left],
        [[], []],
        "rows that were never written are as before",
      );
      const resume = () =>
        store.applyDeltaOps(db, ops, stopped, {
          ...options,
          saveCursor: async (next) => {
            cursor = next;
          },
        });
      // Neither state: somebody else's change still stops it.
      const second = ops.toSorted((a, b) => (a.key < b.key ? -1 : 1)).slice(20);
      const target = (stopped.undoRows ?? []).find((row) =>
        second.some((op) => row.before !== null && op.key.endsWith(`:${row.id}`)),
      );
      assert.ok(target?.table === "egghead_Entitlement");
      await query("UPDATE egghead_Entitlement SET sourceId = 'x' WHERE id = ?", [target.id]);
      await assert.rejects(resume(), /row changed since review/);
      await query("UPDATE egghead_Entitlement SET sourceId = ? WHERE id = ?", [
        target.before?.["sourceId"],
        target.id,
      ]);

      const done = await resume();
      assert.ok(done.complete);
      assert.deepEqual(await analyze(), []);
      const result = await undo.undoImport(db, done.undoRows ?? [], { now });
      assert.deepEqual(result.end?.open, nothingLeft);
      const left = await images();
      assert.deepEqual(
        left["egghead_Entitlement"],
        earlierRows["egghead_Entitlement"],
        "the grants are as before the import",
      );
    });

    interface CommandLine {
      readonly dir: string;
      readonly applied: string;
      readonly undoFile: string;
      readonly applyArgs: readonly string[];
      readonly cli: (
        args: readonly string[],
        env?: Readonly<Record<string, string>>,
      ) => Promise<{ code: number | null; out: string; err: string }>;
    }
    /** The files of an import that is through, and the real command on them. */
    async function commandLine(
      ops: readonly DeltaOp[],
      cursor: ApplyCursor,
      use: (command: CommandLine) => Promise<void>,
    ) {
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-undo-"));
      const { hostname, username } = new URL(url);
      const planFile = path.join(dir, "plan.json");
      const applied = path.join(dir, "cursor.json");
      const cli: CommandLine["cli"] = (args, env = {}) =>
        new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              "--import",
              "tsx",
              "scripts/access-delta-rollback.ts",
              "--plan",
              planFile,
              "--applied",
              applied,
              ...args,
            ],
            {
              env: {
                ...process.env,
                TZ: "UTC",
                TSX_TSCONFIG_PATH: "apps/web/tsconfig.json",
                ...env,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, out, err }));
        });
      try {
        await writeFile(
          planFile,
          serializePlan({
            exportSha256: railsExport.sha256,
            database,
            hostSha256: hostSha256(hostname),
            databaseUserSha256: databaseUserSha256(decodeURIComponent(username)),
            pass: "full",
            gateInputs: defaultGateInputs(),
            generatedAt: NOW_ISO,
            ops,
            undoRows: (cursor.undoRows ?? []).map(({ table, id, before: image }) => ({
              table,
              id,
              before: image,
            })),
            runtime: "local",
            blockListKeyMark: await blockListKeyMark(KEY),
            // Somebody was found with that key, so it was the right one.
            blockedRailsUserIds: ["90001"],
          }),
        );
        await writeFile(applied, JSON.stringify(cursor));
        await use({
          dir,
          applied,
          undoFile: undoFileOf(applied),
          applyArgs: ["--apply", "--expect-plan", planSha256(ops), "--confirm-database", database],
          cli,
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    /** The same for a made-up import of grants: the plan only has to name them. */
    const commandLineFor = (rows: UndoRow[], use: (command: CommandLine) => Promise<void>) => {
      const ops = rows
        .filter((row) => row.table === "egghead_Entitlement")
        .map(
          ({ id }, index): DeltaOp => ({
            kind: "entitlement_revoke",
            key: `6:entitlement_revoke:${String(index).padStart(3, "0")}`,
            entitlementId: id,
          }),
        );
      const undoRows = rows.filter((row) => row.table === "egghead_Entitlement");
      const done = { appliedOps: ops.length, complete: true };
      return commandLine(ops, { ...cursorFor(ops), ...done, undoRows }, use);
    };

    void test("the command without --batch-size: ten rows a transaction, and a killed one is counted", async () => {
      const people = Array.from({ length: 25 }, (_, index) => person(`p${index + 11}`));
      const world = (deletedAt: string | null): World => ({
        egghead_User: people,
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: people.map(({ id }) => grant(`g${id}`, { userId: id, deletedAt })),
      });
      const rows = await imported(world(null), world(PAST));
      await commandLineFor(rows, async ({ applyArgs, cli, undoFile }) => {
        const holder = await pool.getConnection();
        try {
          // The last row is in the third batch.
          await holder.beginTransaction();
          await holder.query("SELECT id FROM egghead_Entitlement WHERE id = 'gp35' FOR UPDATE");
          const running = cli(applyArgs);
          await query(`KILL CONNECTION ${await lockWait()}`);
          const cut = await running;
          assert.equal(cut.code, 75, cut.err);
          assert.match(cut.err, /At least 2 batches of this run are written/);
          assert.deepEqual(
            (await savedBatches(undoFile)).batches.map((batch) => batch.rows),
            [10, 10],
          );
        } finally {
          await holder.rollback();
          holder.release();
        }
        // What is left comes from the database: the file isn't needed.
        await rm(undoFile);
        const rest = await cli(applyArgs);
        assert.equal(rest.code, 0, rest.err);
        assert.deepEqual(
          (await savedBatches(undoFile)).batches.map((batch) => batch.rows),
          [5],
        );
      });
    });

    void test("a refused undo leaves the import free to go on, and says why in the other file", async () => {
      const ids41 = Array.from({ length: 41 }, (_, index) => `g${index + 11}`);
      const world = (userId: string): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: ids41.map((id) => grant(id, { userId })),
      });
      const rows = await imported(world("p1"), world("p2"));
      const importedRows = await images();
      await commandLineFor(rows, async ({ applied, applyArgs, cli }) => {
        const refused = await cli(applyArgs);
        assert.equal(refused.code, 1, refused.err);
        assert.match(refused.err, /refused, nothing written by this run: 41 rows/);
        assert.match(refused.err, /cursor\.json\.rollback-check\.json/);
        assert.match(await readFile(`${applied}.rollback-check.json`, "utf8"), /group_too_large/);
        assert.equal(await undoHasStarted(applied), false);
        assert.deepEqual(await images(), importedRows);
        const mistyped = await cli(["--aply=p1@example.test"]);
        assert.equal(mistyped.code, 1);
        assert.match(mistyped.err, /an option it doesn't know/);
        assert.doesNotMatch(mistyped.err, /example\.test/);
      });
    });

    void test("the command says which import it is, and which part of the target differs", async () => {
      const world = (deletedAt: string | null): World => ({
        ...onlyPerson(person("p1")),
        egghead_Entitlement: [grant("g1", { userId: "p1", deletedAt })],
      });
      const rows = await imported(world(null), world(PAST));
      await commandLineFor(rows, async ({ dir, applied, cli }) => {
        // An import that stopped halfway says so.
        const cursorText = await readFile(applied, "utf8");
        await writeFile(applied, cursorText.replace('"appliedOps":1', '"appliedOps":0'));
        const half = await cli([]);
        assert.equal(half.code, 0, half.err);
        assert.ok(
          half.out.startsWith(
            `Import planned ${NOW_ISO}, 0 of 1 changes written. Left alone: 0 of`,
          ),
          half.out,
        );
        const planFile = path.join(dir, "plan.json");
        const plan = z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(await readFile(planFile, "utf8")));
        const cases: [object, string][] = [
          [{ database: "secret_other" }, "database"],
          [{ runtime: "production" }, "runtime"],
          [{ hostSha256: "a".repeat(64) }, "host"],
          [{ databaseUserSha256: "a".repeat(64) }, "database user"],
          [{ runtime: "production", hostSha256: "a".repeat(64) }, "runtime, host"],
        ];
        await cases.reduce(async (previous, [other, part]) => {
          await previous;
          await writeFile(planFile, JSON.stringify({ ...plan, ...other }));
          const refused = await cli([]);
          assert.equal(refused.code, 1);
          assert.match(refused.err, new RegExp(`another target than this one: ${part}\\n`));
          assert.doesNotMatch(refused.err, /secret_other|aaaa/);
        }, Promise.resolve());

        // The changes have to be those of the import that saved the rows.
        const refusesPlan = async (other: object, why: RegExp) => {
          await writeFile(planFile, JSON.stringify({ ...plan, ...other }));
          const refused = await cli([]);
          assert.equal(refused.code, 1);
          assert.match(refused.err, why);
        };
        await refusesPlan({ ops: [] }, /ops do not match its planSha256/);
        await refusesPlan(
          { ops: [], planSha256: planSha256([]) },
          /applied cursor belongs to another plan/,
        );
      });
    });

    void test("the command refuses a key that nothing shows to be right, unless a person checked it", async () => {
      const world = (deletedAt: string | null): World => ({
        ...onlyPerson(person("p1")),
        egghead_Entitlement: [grant("g1", { userId: "p1", deletedAt })],
      });
      const rows = await imported(world(null), world(PAST));
      await commandLineFor(rows, async ({ dir, applyArgs, undoFile, cli }) => {
        const untouched = await images();
        const planFile = path.join(dir, "plan.json");
        const saved = await readFile(planFile, "utf8");
        const otherKey = "another-synthetic-key";
        const other = { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: otherKey };
        const [mine, others] = (
          await Promise.all([KEY, otherKey].map((key) => blockListKeyMark(key)))
        ).map((mark) => ["--block-list-key-checked", mark]);
        assert.ok(mine && others);
        const refusesWith = async (
          yes: readonly string[],
          env: Readonly<Record<string, string>>,
          why: RegExp,
        ) => {
          const runs = await Promise.all(
            [yes, [...yes, ...applyArgs]].map((args) => cli(args, env)),
          );
          const right = env === other ? others : mine;
          for (const refused of runs) {
            assert.equal(refused.code, 1);
            assert.match(refused.err, why);
            assert.match(refused.err, /First compare it with the live site's key .* Only if it is/);
            assert.ok(refused.err.includes(`pass ${right.join(" ")}`));
            assert.doesNotMatch(refused.err, /another-synthetic|fixture-key/);
          }
        };
        const refuses = async (env: Readonly<Record<string, string>>, why: RegExp) => {
          await refusesWith([], env, why);
          // Compared in one shell, and the command runs in another.
          const [right, wrong] = env === other ? [others, mine] : [mine, others];
          await refusesWith(wrong, env, /was given for another EGGHEAD_ERASURE_/);
          assert.equal((await cli(right, env)).code, 0);
        };
        // Also when the import found somebody, and no yes would be needed.
        await refusesWith(others, {}, /was given for another EGGHEAD_ERASURE_/);
        await refuses(other, /isn't the key the import looked up the block list with/);
        // From before the mark: nobody can tell, whichever key it is.
        await writeFile(planFile, saved.replace(/"blockListKeyMark":"[0-9a-f]{16}"/, '"older":0'));
        await refuses({}, /the plan doesn't say which key the import/);
        // The same key, and the import found nobody with it: both can have the wrong one.
        const foundNobody = saved.replace(
          '"blockedRailsUserIds":["90001"]',
          '"blockedRailsUserIds":[]',
        );
        assert.notEqual(foundNobody, saved);
        await writeFile(planFile, foundNobody);
        await refuses({}, /is the import's key, but the import left nobody alone/);
        assert.deepEqual(await images(), untouched);
        await assert.rejects(readFile(undoFile), /ENOENT/);
        // The switch says the key was compared. It doesn't replace one.
        const none = await cli(mine, { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "" });
        assert.equal(none.code, 1);
        assert.match(none.err, /key missing/);

        await writeFile(planFile, foundNobody);
        const done = await cli([...mine, ...applyArgs]);
        assert.equal(done.code, 0, done.err);
        assert.match(done.out, /"written":1/);
        assert.notDeepEqual(await images(), untouched);
        // Nothing to compare when the import found somebody with this very key.
        await writeFile(planFile, saved);
        assert.equal((await cli(applyArgs)).code, 0);
      });
    });

    void test("the command knows somebody on the block list by the plan's Rails ids, run after run", async () => {
      const shared = onlyPerson(person("p1"));
      const added = {
        id: "added",
        entitlementType: "egghead_all_access_subscription",
        userId: "p1",
        organizationId: null,
        organizationMembershipId: null,
        sourceType: "rails_gift",
        sourceId: "added",
        metadata: { railsUserId: "77" },
        expiresAt: null,
        createdAt: null,
      };
      const rows = await imported(
        { ...shared, egghead_Entitlement: [grant("closed", { userId: "p1" })] },
        {
          ...shared,
          egghead_Entitlement: [
            grant("closed", { userId: "p1", deletedAt: PAST }),
            grant("added", { userId: "p1", metadata: added.metadata }),
          ],
        },
      );
      // The id of their account is lifted, and the one on the grant the undo deletes isn't.
      await blockAddress("p1@example.test", "91");
      const ops: DeltaOp[] = [
        { kind: "entitlement_grant", key: "4:added", entitlement: added, reasons: [] },
        { kind: "entitlement_revoke", key: "6:closed", entitlementId: "closed" },
      ];
      const undoRows = rows.filter((row) => row.table === "egghead_Entitlement");
      await commandLine(
        ops,
        { ...cursorFor(ops), undoRows, appliedOps: ops.length, complete: true },
        async ({ applyArgs, cli }) => {
          const dry = await cli([]);
          assert.match(dry.out, /"blockedNotRestored":1/, dry.err);
          await [1, 2].reduce(async (previous, time) => {
            await previous;
            const real = await cli(applyArgs);
            assert.equal(real.code, 2, real.err);
            assert.equal((await access()).get("p1")?.size, 0, `run ${time}`);
          }, Promise.resolve());
          assert.match((await cli([])).out, /"blockedNotRestored":1/);
        },
      );
    });

    void test("the command says when to end what somebody blocked still has: only after the undo", async () => {
      const seats = [seat("s1", "p1", "t1"), seat("s2", "p2", "t1")];
      const world = (grants: readonly Row[]): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: seats,
        egghead_Entitlement: grants,
      });
      const teams = (deletedAt: string | null) => grant("g1", { organizationId: "t1", deletedAt });
      const own = (expiresAt: string) => grant("g2", { userId: "p1", expiresAt });
      const cases = [
        // A seat in a team whose grant comes back, and a grant that only got shorter.
        [2, 1, 1, [teams(null), own(SOONER)], [teams(PAST), own(LATER)]],
        [1, 0, 1, [own(SOONER)], [own(LATER)]],
      ] as const;
      await blockAddress("p1@example.test");
      await cases.reduce(async (previous, [all, inTeams, others, was, is]) => {
        await previous;
        const rows = await imported(world(was), world(is));
        await commandLineFor(rows, async ({ applied, applyArgs, cli }) => {
          const dry = await cli([]);
          const real = await cli(applyArgs);
          assert.deepEqual([dry.code, real.code], [0, 2], real.err);
          const what = `${all} seats and grants of people on the block list \\(blockedSeats ${inTeams}, blockedStillIn ${others}\\)`;
          for (const { out } of [dry, real]) {
            assert.match(
              out,
              /^Import planned [\dT:.-]+Z, (\d+) of \1 changes written\. Left alone: 0 of /,
            );
            assert.match(
              out,
              new RegExp(
                `\\. After the undo, the desk has to end ${what}\\. Don't do it yet\\.\\n`,
              ),
            );
          }
          assert.match(real.err, new RegExp(`To be ended now, by the desk: ${what}\\. `));
          assert.doesNotMatch(real.err, /yet/);
          // Whom it takes for blocked is for a person to check. The output only has the number.
          assert.match(dry.out, /"start":\{"blockedPeople":1,/);
          assert.match(
            await readFile(`${applied}.rollback-check.json`, "utf8"),
            /"blockedPeople": \[\s*"p1"\s*\]/,
          );
        });
      }, Promise.resolve());
    });

    void test("an import that writes after the last batch of the undo is noticed too", async () => {
      const world = (deletedAt: string | null): World => ({
        ...onlyPerson(person("p1")),
        egghead_Entitlement: [grant("g1", { userId: "p1", deletedAt })],
      });
      const rows = await imported(world(null), world(PAST));
      await commandLineFor(rows, async ({ applied, applyArgs, cli, undoFile }) => {
        const [holder, table] = await Promise.all([pool.getConnection(), pool.getConnection()]);
        try {
          await holder.beginTransaction();
          await holder.query("SELECT id FROM egghead_Entitlement FOR UPDATE");
          const running = cli(applyArgs);
          await lockWait();
          // This waits for the only batch to commit, and then holds up the last look.
          const locked = table.query("LOCK TABLES egghead_Entitlement WRITE");
          await sleep(200);
          await holder.rollback();
          await locked;
          const untilWritten = async (tries: number): Promise<void> => {
            if ((await savedBatches(undoFile)).batches.length === 1) return;
            assert.ok(tries > 0, "the batch was never saved");
            await sleep(25);
            await untilWritten(tries - 1);
          };
          await untilWritten(400);
          // It has compared the cursor for this batch by now.
          await sleep(500);
          await writeFile(applied, `${await readFile(applied, "utf8")}\n`);
          await table.query("UNLOCK TABLES");
          const { code, err } = await running;
          assert.equal(code, 3, err);
          assert.match(err, /failed after 1 batches of this run: the cursor changed/);
        } finally {
          await table.query("UNLOCK TABLES");
          holder.release();
          table.release();
        }
      });
    });

    void test("an import whose undo starts meanwhile stops, and its open batch isn't written", async () => {
      const ops = await planJuly();
      const undoRows = await captureUndo(db, ops);
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-stops-"));
      try {
        const cursorPath = path.join(dir, "cursor.json");
        let saves = 0;
        let afterOne: Images = {};
        await assert.rejects(
          store.applyDeltaOps(db, ops, cursorFor(ops), {
            batchSize: 2,
            undoRows,
            now: () => new Date(NOW_MS),
            // Each batch saves twice: before its commit and after it.
            saveCursor: async (cursor) => {
              saves++;
              if (saves === 3) {
                afterOne = await images();
                await writeFile(undoFileOf(cursorPath), "{}");
              }
              await saveImportCursor(cursorPath, cursor);
            },
          }),
          /an undo of this import has started/,
        );
        assert.equal(saves, 3);
        assert.deepEqual(await images(), afterOne);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    void test("the command line: its exit codes, a private file, and no names in what it prints", async () => {
      const ops = await planJuly();
      const cursor = await apply(ops);
      const undoRows = cursor.undoRows ?? [];
      const sha = planSha256(ops);
      const holder = await pool.getConnection();
      await commandLine(ops, cursor, async ({ applied, applyArgs, cli, undoFile }) => {
        const importedRows = await images();

        const said: string[] = [];
        const undoCli = async (args: readonly string[], file = "rollback") => {
          const result = await cli(args);
          said.push(result.out, result.err);
          const saved = `${applied}.${file}.json`;
          if (result.code !== 1) assert.equal((await stat(saved)).mode & 0o777, 0o600);
          return result;
        };

        const dry = await undoCli([], "rollback-check");
        assert.equal(dry.code, 0, dry.err);
        assert.match(
          dry.out,
          /^Import planned [\dT:.-]+Z, (\d+) of \1 changes written\. Left alone: 0 of \d+ rows \(0%\), 0 of \d+ people \(0%\)\.\n/,
        );
        assert.deepEqual(await images(), importedRows, "a dry run writes nothing");
        assert.match(
          await readFile(`${applied}.rollback-check.json`, "utf8"),
          new RegExp(ids.user("103")),
        );

        // 1: refused before anything is written.
        const refusals: [string[], RegExp][] = [
          [["--apply", "--expect-plan", sha, "--confirm-database", "other"], /matching the plan/],
          [["--apply", "--expect-plan", "0", "--confirm-database", database], /matching the plan/],
          [[...applyArgs, "--batch-size", "41"], /40 at most/],
        ];
        await refusals.reduce(async (previous, [args, why]) => {
          await previous;
          const refused = await undoCli(args);
          assert.equal(refused.code, 1);
          assert.match(refused.err, why);
        }, Promise.resolve());
        const spare = `${applied}.none`;
        const missing = await undoCli(["--applied", spare]);
        assert.equal(missing.code, 1);
        assert.match(missing.err, /file or system error ENOENT \(open\)/);
        assert.deepEqual(await images(), importedRows);

        // 3: stopped partway.
        const partly = await undoCli([...applyArgs, "--batch-size", "2", "--max-batches", "2"]);
        assert.equal(partly.code, 3, partly.err);
        const saved = z
          .object({ progress: z.object({ batches: z.array(z.unknown()), left: z.number() }) })
          .parse(JSON.parse(await readFile(`${applied}.rollback.json`, "utf8")));
        assert.equal(saved.progress.batches.length, 2);
        assert.ok(saved.progress.left > 0);
        await rm(undoFile);

        const whileItWaits = async (act: (waiting: number) => Promise<unknown>) => {
          await holder.beginTransaction();
          await holder.query("SELECT id FROM egghead_Entitlement FOR UPDATE");
          const running = undoCli([...applyArgs, "--batch-size", "2"]);
          try {
            await act(await lockWait());
          } finally {
            await holder.rollback();
          }
          return running;
        };
        // 75: the statement or the whole connection is gone. The same command goes on afterwards.
        const stopped = await whileItWaits((id) => query(`KILL QUERY ${id}`));
        assert.equal(stopped.code, 75, stopped.err);
        assert.match(stopped.err, /database error ER_QUERY_INTERRUPTED 1317; retryable/);
        const cut = await whileItWaits((id) => query(`KILL CONNECTION ${id}`));
        assert.equal(cut.code, 75, cut.err);
        assert.match(cut.err, /At least \d+ batches of this run are written/);
        // 3: the import goes on at the same time.
        const beside = await whileItWaits(() => writeFile(applied, `${JSON.stringify(cursor)}\n`));
        assert.equal(beside.code, 3, beside.err);
        assert.match(beside.err, /the import is still writing/);

        // 2: finished, but a renewal stays, and somebody on the block list has nothing back.
        const [seatUser] = await query("SELECT email FROM egghead_User WHERE id = ?", [
          ids.user("107"),
        ]);
        await blockAddress(String(seatUser?.["email"]));
        const kept = await undoCli(applyArgs);
        assert.equal(kept.code, 2, kept.err);
        assert.match(kept.err, /not everybody has their access of before the import/);
        await query("DELETE FROM egghead_ErasureSuppression");
        const some = undoRows.find(
          (row) => row.table === "egghead_Entitlement" && row.before?.["organizationId"] === null,
        );
        await query("UPDATE egghead_Entitlement SET updatedAt = NOW(3) WHERE id = ?", [some?.id]);
        const renewed = await undoCli(applyArgs);
        assert.equal(renewed.code, 2, renewed.err);
        assert.match(
          renewed.out,
          /^Import planned [\dT:.-]+Z, (\d+) of \1 changes written\. Left alone: 1 of \d+ rows \([\d.]+%\), 1 of .*: changed 1\.\n/,
        );
        await query("UPDATE egghead_Entitlement SET updatedAt = ? WHERE id = ?", [
          some?.before?.["updatedAt"],
          some?.id,
        ]);

        // 0: and once more, with nothing left to do.
        const finished = await undoCli(applyArgs);
        assert.equal(finished.code, 0, finished.err);
        assert.match(
          finished.out,
          /"end":\{.*"open":\{"close":0,"give":0,"swap":0,"rest":0,"remove":0\}/,
        );
        assert.match(finished.out, /"written":0/);
        assert.doesNotMatch(said.join(""), /eh_|@example/);
      }).finally(() => holder.release());
    });
  },
);
