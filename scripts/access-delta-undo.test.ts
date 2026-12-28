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
import type { UndoCheck, UndoStep } from "../apps/web/src/access/rails-access-delta-undo";
import { FIXTURE_DDL, FIXTURE_TABLES, ids, julyCourseBuilder } from "./access-delta.fixtures";
import { novemberExportText, NOW_ISO } from "./access-delta.fixtures";
import { defaultGateInputs } from "./access-delta-run";

const mysqlUrl = process.env["ACCESS_DELTA_MYSQL_URL"];
const KEY = "synthetic-access-fixture-key";
const NOW_MS = Date.parse(NOW_ISO);
const LATER = "2027-06-01 00:00:00.000";
const SOONER = "2027-01-01 00:00:00.000";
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
        someGrant("g6"),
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

const nothingLeft = { give: 0, swap: 0, rest: 0, remove: 0 };

void describe(
  "undo an import in batches",
  { skip: mysqlUrl ? false : "set ACCESS_DELTA_MYSQL_URL" },
  () => {
    type Undo = typeof import("../apps/web/src/access/rails-access-delta-undo");
    type Store = typeof import("../apps/web/src/access/rails-access-delta-store");
    type Evaluate = typeof import("../apps/web/src/access/evaluate");
    let undo: Undo;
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
      undo = await import("../apps/web/src/access/rails-access-delta-undo");
      store = await import("../apps/web/src/access/rails-access-delta-store");
      evaluate = await import("../apps/web/src/access/evaluate");
      run = await import("./access-delta-run");
      const docker = await import("../apps/web/src/db/local-docker");
      docker.assertCommerceWritesAllowed(url);
      pool = docker.getEggheadMysqlPool();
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

    /** Make the tables hold exactly these rows. */
    async function write(world: World) {
      await Promise.all(
        TABLES.map(async (table) => {
          await query(`DELETE FROM ${table}`);
          await Promise.all(
            world[table].map((row) => {
              const columns = Object.entries(row);
              return query(
                `INSERT INTO ${table} (${columns.map(([name]) => name).join(", ")}, createdAt) VALUES (${columns.map(() => "?").join(", ")}, '2025-01-01 00:00:00.000')`,
                columns.map(([, value]) =>
                  value !== null && typeof value === "object" && !(value instanceof Date)
                    ? JSON.stringify(value)
                    : value,
                ),
              );
            }),
          );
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

    /** One batch a run, each time as a new run that knows nothing of the last one. */
    async function stepByStep(
      rows: readonly UndoRow[],
      batchSize: number,
      each: (batch: number) => Promise<void>,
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
      await each(done);
      return result.end ?? stepByStep(rows, batchSize, each, done + 1);
    }

    void test("nobody who has access before and after the import is without it at any stop", async () => {
      const steps = new Set<string>();
      let largest = 0;
      const seeds = Array.from({ length: 60 }, (_, index) => index + 1);
      await seeds.reduce(async (previous, seed) => {
        await previous;
        const { was, is } = randomImport(seed);
        const rows = await imported(was, is);
        const atEnd = await access();
        await write(was);
        const atStart = await access();
        const target = await images();
        await write(is);
        const restamped = await stampUndo(db, rows);
        const check = await undo.checkUndo(db, restamped, { maxGroup: 100, now });
        for (const [step, count] of Object.entries(check.open)) if (count > 0) steps.add(step);
        largest = Math.max(largest, check.largestGroup);
        const end = await stepByStep(restamped, (seed % 3) + 1, async (batch) => {
          const holds = await access();
          for (const [id, earlierRows] of atStart)
            for (const what of earlierRows)
              if (atEnd.get(id)?.has(what))
                assert.ok(
                  holds.get(id)?.has(what),
                  `seed ${seed}, after batch ${batch + 1}: ${id} is without ${what}`,
                );
        });
        assert.deepEqual(end.open, nothingLeft, `seed ${seed}`);
        assert.deepEqual(end.refused, []);
        assert.deepEqual(end.stay, [
          { table: "egghead_User", id: "p6" },
          { table: "egghead_Organization", id: "t4" },
        ]);
        // Access is what it was, and so is every row that was there.
        const holds = await access();
        for (const id of PEOPLE) assert.deepEqual(holds.get(id), atStart.get(id), `${seed} ${id}`);
        assert.deepEqual(holds.get("p6"), new Set());
        const left = await images();
        for (const table of TABLES)
          assert.deepEqual(
            left[table]?.filter((row) => target[table]?.some((old) => old["id"] === row["id"])),
            target[table],
            `seed ${seed} ${table}`,
          );
        assert.equal(left["egghead_Entitlement"]?.length, 5, "the added grants are gone");
      }, Promise.resolve());
      // The made-up imports reach every step, and rows that only work together.
      assert.deepEqual([...steps].toSorted(), ["give", "remove", "rest", "swap"]);
      assert.ok(largest > 1);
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
        ["a seat that was closed", seat("r1", "p1", "t1", false), seat("r1", "p2", "t1"), "rest"],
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
        const undoing = undo.undoImport(db, rows, { now }).then(
          () => null,
          (error: unknown) => error,
        );
        const waits = async (left: number): Promise<void> => {
          const found = await query("SELECT 1 FROM performance_schema.data_lock_waits");
          if (found.length > 0) return;
          assert.ok(left > 0, "the undo waits for the row");
          await sleep(50);
          await waits(left - 1);
        };
        await waits(200);
        await holder.commit();
        assert.ok((await undoing) instanceof undo.UndoRowChangedError);
      } finally {
        await holder.rollback();
        holder.release();
      }
      const [left] = await query("SELECT sourceId, deletedAt FROM egghead_Entitlement");
      assert.equal(left?.["sourceId"], "x", "their change stays");
      assert.notEqual(left?.["deletedAt"], null);
    });

    void test("a sign-in since the import is no change, and its date stays; anything else refuses", async () => {
      const VERIFIED = "2026-05-01 10:00:00.000";
      const verified = (at: string | null, email = "p1@example.test") =>
        person("p1", { emailVerified: at, email });
      const cases: [string, string | null, string, boolean][] = [
        ["first sign-in", null, "emailVerified = '2026-11-20 08:00:00.000'", true],
        ["later sign-in", VERIFIED, "emailVerified = '2026-11-20 08:00:00.000'", true],
        ["cleared", VERIFIED, "emailVerified = NULL", false],
        ["earlier", VERIFIED, "emailVerified = '2026-04-01 08:00:00.000'", false],
        ["new name", null, "name = 'Somebody'", false],
        ["both", null, "name = 'Somebody', emailVerified = '2026-11-20 08:00:00.000'", false],
      ];
      await cases.reduce(async (previous, [what, from, change, ok]) => {
        await previous;
        const rows = await imported(
          onlyPerson(verified(from)),
          onlyPerson(verified(from, "moved@example.test")),
        );
        await query(`UPDATE egghead_User SET ${change} WHERE id = 'p1'`);
        const [changed] = await query("SELECT * FROM egghead_User");
        const result = await undo.undoImport(db, rows, { now });
        const [left] = await query("SELECT * FROM egghead_User");
        if (!ok) {
          assert.deepEqual(
            result.start.refused.map(({ reason }) => reason),
            ["changed"],
            what,
          );
          assert.deepEqual(left, changed, what);
          return;
        }
        assert.deepEqual(result.end?.open, nothingLeft, what);
        assert.equal(left?.["email"], "p1@example.test", what);
        assert.deepEqual(left?.["emailVerified"], changed?.["emailVerified"], what);
        // Signing in once more changes nothing about being done.
        await query("UPDATE egghead_User SET emailVerified = '2026-11-21 08:00:00.000'");
        assert.equal((await undo.checkUndo(db, rows, { now })).done, 1, what);
      }, Promise.resolve());
    });

    void test("a row that changed stops the start check, with every such row named and nothing written", async () => {
      const { was, is } = randomImport(3);
      const rows = await imported(was, is);
      await query("UPDATE egghead_Entitlement SET updatedAt = NOW(3) WHERE id IN ('g6', 'g7')");
      await query("DELETE FROM egghead_OrganizationMembership WHERE id = 's1'");
      const changed = await images();
      const result = await undo.undoImport(db, rows, { now });
      assert.deepEqual(result.start.refused, [
        { table: "egghead_OrganizationMembership", id: "s1", reason: "changed" },
        { table: "egghead_Entitlement", id: "g6", reason: "changed" },
        { table: "egghead_Entitlement", id: "g7", reason: "changed" },
      ]);
      assert.equal(result.end, null);
      assert.deepEqual(await images(), changed);
    });

    void test("a row that changes while the undo runs stops it; its batch writes nothing", async () => {
      const people = Array.from({ length: 6 }, (_, index) => person(`p${index + 1}`));
      const shared = {
        egghead_User: people,
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
      };
      const world = (deletedAt: string | null): World => ({
        ...shared,
        egghead_Entitlement: people.map(({ id }) => grant(`g${id}`, { userId: id, deletedAt })),
      });
      const rows = await imported(world(null), world(PAST));
      let saved = 0;
      await assert.rejects(
        undo.undoImport(db, rows, {
          batchSize: 2,
          now,
          onProgress: async ({ batches }) => {
            saved = batches.length;
            if (saved === 1)
              await query("UPDATE egghead_Entitlement SET sourceId = 'x' WHERE id = 'gp4'");
          },
        }),
        undo.UndoRowChangedError,
      );
      assert.equal(saved, 1);
      const open = async () =>
        (await query("SELECT id FROM egghead_Entitlement WHERE deletedAt IS NULL ORDER BY id")).map(
          ({ id }) => id,
        );
      assert.deepEqual(await open(), ["gp1", "gp2"], "gp3 was in the batch that stopped");
      const again = await undo.undoImport(db, rows, { now });
      assert.deepEqual(again.start.refused, [
        { table: "egghead_Entitlement", id: "gp4", reason: "changed" },
      ]);
      await query("UPDATE egghead_Entitlement SET sourceId = 'gp4' WHERE id = 'gp4'");
      const finished = await undo.undoImport(db, rows, { now });
      assert.deepEqual([finished.start.done, finished.progress.written], [8, 4]);
      assert.deepEqual(finished.end?.open, nothingLeft);
      assert.equal((await open()).length, 6);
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
        ]);
        const rows = await query(
          "SELECT id, deletedAt IS NULL AS open, expiresAt FROM egghead_Entitlement ORDER BY id",
        );
        assert.deepEqual(
          rows.map(({ id, open }) => `${String(id)} ${String(open)}`),
          ["closed1 0", "closed2 1", "longer1 1", "shorter1 1", "teams 1"],
          "added1 is gone, p2 and the team have theirs back",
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

    void test("a team CourseBuilder took over is left alone: refused at the start, stopped in between", async () => {
      const world = (end: string, organizationId: string | null): World => ({
        egghead_User: [person("p1"), person("p2")],
        egghead_Organization: [team("t1")],
        egghead_OrganizationMembership: [seat("s1", "p1", "t1")],
        egghead_Entitlement: [
          grant("g1", { userId: "p2", expiresAt: end }),
          grant("g2", {
            userId: "p1",
            organizationId,
            sourceType: "rails_account_subscription",
            sourceId: "9004",
            expiresAt: end,
          }),
        ],
      });
      const adopt = async () => {
        await query(
          "INSERT INTO egghead_Subscription (id, organizationId, productId, merchantSubscriptionId, fields) VALUES ('sub1', 't1', 'product', 'merchant1', ?)",
          [
            JSON.stringify({
              handover: { state: "adopted", sourceId: "9004", organizationId: "t1" },
            }),
          ],
        );
      };
      await query(
        "INSERT INTO egghead_MerchantSubscription (id, identifier, merchantAccountId, merchantCustomerId, merchantProductId) VALUES ('merchant1', 'sub_made_up', 'a', 'c', 'p')",
      );
      await query(
        "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES ('sub_made_up', '9004')",
      );
      // The second grant names no team: only its Rails plan says whose it is.
      await ["t1", null].reduce(async (previous, organizationId) => {
        await previous;
        await query("DELETE FROM egghead_Subscription");
        const rows = await imported(world(LATER, organizationId), world(SOONER, organizationId));
        await assert.rejects(
          undo.undoImport(db, rows, {
            batchSize: 1,
            now,
            onProgress: async ({ batches }) => {
              if (batches.length === 1) await adopt();
            },
          }),
          store.HandedOverConflictError,
        );
        const ends = await query("SELECT expiresAt FROM egghead_Entitlement ORDER BY id");
        assert.deepEqual(
          ends.map((row) => row["expiresAt"]),
          [new Date(`${LATER}Z`), new Date(`${SOONER}Z`)],
        );
        const result = await undo.undoImport(db, rows, { now });
        assert.deepEqual(result.start.refused, [
          { table: "egghead_Entitlement", id: "g2", reason: "team_handed_over" },
        ]);
      }, Promise.resolve());
    });

    void test("an address somebody else has by now is not taken from them", async () => {
      const world = (email: string): World => ({
        egghead_User: [person("p1", { email })],
        egghead_Organization: [],
        egghead_OrganizationMembership: [],
        egghead_Entitlement: [],
      });
      const rows = await imported(world("old@example.test"), world("new@example.test"));
      await query(
        "INSERT INTO egghead_User (id, email, fields) VALUES ('p9', 'OLD@example.test', '{}')",
      );
      const result = await undo.undoImport(db, rows, { now });
      assert.deepEqual(result.start.refused, [
        { table: "egghead_User", id: "p1", reason: "address_taken" },
      ]);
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
      assert.deepEqual(check.refused, [], "rows that were never written are as before");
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

    void test("the command line: its exit codes, a private file, and no names in what it prints", async () => {
      const ops = await planJuly();
      const cursor = await apply(ops);
      const dir = await mkdtemp(path.join(tmpdir(), "access-delta-undo-"));
      const { hostname, username } = new URL(url);
      const sha = planSha256(ops);
      const planFile = path.join(dir, "plan.json");
      const applied = path.join(dir, "cursor.json");
      const cli = (args: readonly string[]) =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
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
              env: { ...process.env, TZ: "UTC", TSX_TSCONFIG_PATH: "apps/web/tsconfig.json" },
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
      const applyArgs = ["--apply", "--expect-plan", sha, "--confirm-database", database];
      const holder = await pool.getConnection();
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
          }),
        );
        await writeFile(applied, JSON.stringify(cursor));
        const importedRows = await images();

        const dry = await cli([]);
        assert.equal(dry.code, 0, dry.err);
        assert.deepEqual(await images(), importedRows, "a dry run writes nothing");
        const checkFile = `${applied}.rollback-check.json`;
        assert.equal((await stat(checkFile)).mode & 0o777, 0o600);
        assert.match(await readFile(checkFile, "utf8"), new RegExp(ids.user("103")));
        assert.doesNotMatch(dry.out + dry.err, /eh_|@example/);

        // 1: refused, and every row that stands in the way is in the file.
        await query("UPDATE egghead_Entitlement SET sourceId = 'x' WHERE id = ?", [
          ids.seatEntitlement("9001", "8001"),
        ]);
        const refused = await cli(applyArgs);
        assert.equal(refused.code, 1, refused.err);
        assert.match(refused.err, /refused, nothing written: 1 problems/);
        assert.match(refused.out, /"refused":\{"changed":1\}/);
        await query("UPDATE egghead_Entitlement SET sourceId = '9001' WHERE id = ?", [
          ids.seatEntitlement("9001", "8001"),
        ]);
        assert.deepEqual(await images(), importedRows);
        const unnamed = await cli(["--apply", "--expect-plan", sha, "--confirm-database", "other"]);
        assert.equal(unnamed.code, 1);

        // 3: stopped partway.
        const partly = await cli([...applyArgs, "--batch-size", "2", "--max-batches", "2"]);
        assert.equal(partly.code, 3, partly.err);
        const saved = z
          .object({ progress: z.object({ batches: z.array(z.unknown()), left: z.number() }) })
          .parse(JSON.parse(await readFile(`${applied}.rollback.json`, "utf8")));
        assert.equal(saved.progress.batches.length, 2);
        assert.ok(saved.progress.left > 0);

        // 75: somebody else holds a row. The same command goes on afterwards.
        const [timeout] = await query("SELECT @@GLOBAL.innodb_lock_wait_timeout AS seconds");
        await holder.beginTransaction();
        await holder.query("SELECT id FROM egghead_Entitlement FOR UPDATE");
        await query("SET GLOBAL innodb_lock_wait_timeout = 1");
        const locked = await cli(applyArgs).finally(async () => {
          await query(`SET GLOBAL innodb_lock_wait_timeout = ${Number(timeout?.["seconds"])}`);
          await holder.rollback();
        });
        assert.equal(locked.code, 75, locked.err);
        assert.match(locked.err, /database error 1205; retryable/);
        assert.doesNotMatch(locked.err, /eh_|@example/);

        // 2: finished, but somebody on the block list did not get theirs back.
        const [seatUser] = await query("SELECT email FROM egghead_User WHERE id = ?", [
          ids.user("107"),
        ]);
        await query("INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES (?, 'fixture')", [
          await suppressionHmac(String(seatUser?.["email"]), KEY),
        ]);
        const kept = await cli(applyArgs);
        assert.equal(kept.code, 2, kept.err);
        assert.match(kept.err, /not every row is as before the import/);

        // 0: and once more, with nothing left to do.
        await query("DELETE FROM egghead_ErasureSuppression");
        const finished = await cli(applyArgs);
        assert.equal(finished.code, 0, finished.err);
        assert.match(finished.out, /"end":\{.*"open":\{"give":0,"swap":0,"rest":0,"remove":0\}/);
        const again = await cli(applyArgs);
        assert.equal(again.code, 0, again.err);
        assert.match(again.out, /"written":0/);
      } finally {
        holder.release();
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
