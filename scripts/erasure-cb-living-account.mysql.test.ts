// Somebody Rails had deleted before they came here goes by the scrambled address. They can
// have another, living account with us by now. What the living account said no to stays
// said. The real pass on MySQL and the site's own answer, with made-up people.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { closeEggheadDatabase } from "../apps/web/src/db/adapter";
import { maySendMarketing } from "../apps/web/src/marketing/opt-out";
import { schemaSql } from "./erasure-cb-reads";
import { inventory, queryRows } from "./erasure-cb-store";
import { sequence } from "./erasure-cb-sequence";
import { base, key } from "./fixtures/erasure-cb/cli-fixture";
import {
  MARKETING_KEY,
  inWorld,
  railsAccount,
  type Fixture,
  type World,
} from "./fixtures/erasure-cb/without-rails-world";

const SCRAMBLED = "user_101_0a1b2c3d@example.com";
const LIVING = "back@example.invalid";
/** The deleted account's contact and profile numbers. */
const CONTACT = "co_old";
const PROFILE = "profile-old";
type Entry = Parameters<World["optOuts"]>[0][number];

async function bothPeople(w: World, f: Fixture, entries: readonly Entry[]) {
  await w.person("old", SCRAMBLED, "101");
  await w.person("living", LIVING, "202");
  await w.listed(LIVING, "202");
  await w.db.query(
    "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyContactId', IF(id = 'old', 'co_old', 'co_new'))",
  );
  await w.optOuts(entries);
  const sql = await readFile(
    new URL("../apps/web/src/marketing/migrations/0002-marketing-delivery.sql", import.meta.url),
    "utf8",
  );
  const statements = sql
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  await sequence(statements, async (statement) => {
    await w.db.query(statement);
  });
  await writeFile(f.schemaPath, await schemaSql(w.db, await inventory(w.db)));
}

/** Whether the site would send the living person marketing mail. It gets every number that
 * anybody could give it, the deleted account's too. */
async function maySend(site: string) {
  const before = process.env;
  const url = new URL(base);
  url.hostname = "127.0.0.1";
  url.pathname = `/${site}`;
  process.env = {
    ...before,
    EGGHEAD_RUNTIME: "local",
    DATABASE_URL: url.toString(),
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    EGGHEAD_MARKETING_HMAC_KEY: MARKETING_KEY,
    EGGHEAD_MARKETING_OPT_OUT: "true",
    EGGHEAD_MARKETING_LIST_VERIFIED: "true",
  };
  try {
    return await maySendMarketing({
      userId: "living",
      email: LIVING,
      contactGuids: ["co_new", CONTACT],
      cioIds: [PROFILE],
    });
  } finally {
    await closeEggheadDatabase();
    process.env = before;
  }
}

/** Who is here, which refusals are left, what held, and what the site says to the living. */
async function afterwards(w: World, f: Fixture, entries: readonly Entry[], linked: boolean) {
  await bothPeople(w, f, entries);
  if (linked)
    await w.db.query(
      "UPDATE egghead_MarketingOptOut SET source = 'operator-link' WHERE eventKey = 'old-no'",
    );
  // The list isn't empty for the site, whatever the pass takes off it.
  await w.db.query(
    "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('nobody','nobody','user','nobody','test','2020-01-01')",
  );
  const requests = [await w.request(SCRAMBLED, { oldMember: true, provenBy: "deleted-in-rails" })];
  await w.given({ requests }, [[SCRAMBLED, railsAccount("101", { loginAtAddress: false })]]);
  await w.block(requests);
  // The site only opens a database with a local name. Views show it the same rows.
  const site = `${f.database}_test`;
  await w.db.query(`CREATE DATABASE ${site}`);
  try {
    await sequence(["User", "MarketingOptOut", "ErasureSuppression"], async (table) => {
      await w.db.query(
        `CREATE VIEW ${site}.egghead_${table} AS SELECT * FROM ${f.database}.egghead_${table}`,
      );
    });
    assert.equal(await maySend(site), false);
    const plan = await w.dry();
    const held = plan.targets.flatMap((target) => target.blockers);
    if (!held.length) assert.equal(await w.apply(), 0);
    const now = await maySend(site);
    const ids = async (sql: string) => (await queryRows(w.db, sql)).map((row) => row["id"]);
    const answer = {
      held,
      people: await ids("SELECT id FROM egghead_User ORDER BY id"),
      refusals: await ids(
        "SELECT id FROM egghead_MarketingOptOut WHERE kind <> 'key' AND id <> 'nobody' ORDER BY id",
      ),
      maySend: now,
    };
    // It was these refusals that said no: without them the site says yes.
    await w.db.query("DELETE FROM egghead_MarketingOptOut WHERE kind <> 'key' AND id <> 'nobody'");
    assert.equal(await maySend(site), true);
    return answer;
  } finally {
    await w.db.query(`DROP DATABASE ${site}`);
  }
}

/** The deleted account's own no, with its numbers. */
const own: readonly Entry[] = [
  ["a-user", "old-no", "user", "old"],
  ["a-contact", "old-no", "contact", CONTACT],
  ["a-profile", "old-no", "cio", PROFILE],
];
/** A later no that has the deleted account's numbers. */
const numbers: readonly Entry[] = [
  ["b-contact", "later-no", "contact", CONTACT],
  ["b-profile", "later-no", "cio", PROFILE],
];
/** The same no, by what is the living account's own. */
const byAddress: Entry = ["b-address", "later-no", "address", LIVING];
const byAccount: Entry = ["b-user", "later-no", "user", "living"];

const cases: readonly {
  readonly what: string;
  readonly entries: readonly Entry[];
  readonly linked?: boolean;
  readonly refusals: readonly string[];
}[] = [
  {
    what: "by address, with the deleted account's numbers in it",
    entries: [...own, ...numbers, byAddress],
    refusals: ["b-address"],
  },
  {
    what: "by address, in the deleted account's own no",
    entries: [...own, ["a-address", "old-no", "address", LIVING]],
    refusals: ["a-address"],
  },
  {
    what: "by account, and an operator linked the numbers to the deleted one",
    entries: [...own, ...numbers, byAccount],
    linked: true,
    refusals: ["b-user"],
  },
  { what: "by account alone", entries: [byAccount], refusals: ["b-user"] },
  {
    what: "by numbers that nothing ties to the deleted account",
    entries: numbers,
    refusals: ["b-contact", "b-profile"],
  },
];
for (const { what, entries, linked = false, refusals } of cases)
  void test(`the living account's no stays: ${what}`, () =>
    inWorld(async (w, f) => {
      assert.deepEqual(await afterwards(w, f, entries, linked), {
        held: [],
        people: ["living"],
        refusals,
        maySend: false,
      });
    }));

void test("the living account gave a no with the deleted one's numbers, and no operator said whose they are: it holds", () =>
  inWorld(async (w, f) => {
    const entries = [...own, ...numbers, byAccount];
    assert.deepEqual(await afterwards(w, f, entries, false), {
      held: ["MARKETING_PROFILE_OWNERSHIP_UNPROVEN"],
      people: ["living", "old"],
      refusals: ["a-contact", "a-profile", "a-user", "b-contact", "b-profile", "b-user"],
      maySend: false,
    });
  }));
