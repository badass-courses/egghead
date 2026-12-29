import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { parallelInTransaction } from "./transaction-order-fence";

const root = new URL("../", import.meta.url);
const sources = ["apps/web/src", "apps/builder-egghead/src", "packages"].flatMap((folder) =>
  readdirSync(new URL(folder, root), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/(^|\/)(node_modules|dist|\.next)\//.test(file))
    .map((file) => `${folder}/${file}`),
);

void test("statements in one transaction run in order", () => {
  const read = sources.map((file) => ({
    file,
    code: readFileSync(new URL(file, root), "utf8"),
  }));
  // Proof that this looks at the code it is about.
  assert.ok(read.filter(({ code }) => code.includes(".transaction(")).length > 20);
  assert.ok(sources.includes("apps/web/src/server/login-only-token.ts"));
  assert.deepEqual(
    read.flatMap(({ file, code }) =>
      parallelInTransaction(file, code).map(({ line }) => `${file}:${line}`),
    ),
    [],
    "use mapInOrder from apps/web/src/subscriptions/grants/in-order.ts, or await one statement after another",
  );
});

const lines = (code: string) => parallelInTransaction("a.ts", code).map(({ line }) => line);

void test("what counts as statements sent together", () => {
  const together = [
    "db.transaction(async (tx) => { await Promise.all(rows.map((row) => tx.insert(t).values(row))); });",
    "db.transaction(async (tx) => { await Promise.allSettled([save(tx, 1), save(tx, 2)]); });",
    "authTransaction(async (connection) => { await Promise.all([connection.execute(a), connection.execute(b)]); }, pool);",
    "async function save(tx: Transaction) { await Promise.all([tx.insert(a), tx.insert(b)]); }",
    "const save = async (db: Pick<Transaction, 'insert'>) => Promise.all([db.insert(a), db.insert(b)]);",
    "async function burn(client: AuthSqlConnection) { await Promise.all(rows.map(async (row) => client.execute(row))); }",
  ];
  for (const code of together) assert.deepEqual(lines(code), [1], code);
  const fine = [
    "db.transaction(async (tx) => { await mapInOrder(rows, (row) => tx.insert(t).values(row)); });",
    "db.transaction(async (tx) => { const hashes = await Promise.all(rows.map(hash)); await tx.insert(t).values(hashes); });",
    "db.transaction(async (tx) => { await Promise.all(rows.map(({ tx: id }) => load(other.tx, { tx: id.x }))); });",
    "async function read(db: Database) { return Promise.all([db.select(), db.select()]); }",
    // Its `write` sends one at a time, and none after a failure.
    "progressTransaction(async ({ write }) => { await Promise.all(ids.map((id) => write('completeIfNew', [id]))); });",
  ];
  for (const code of fine) assert.deepEqual(lines(code), [], code);
});

void test("mapInOrder: one at a time, results in order, none after a failure", async () => {
  const seen: string[] = [];
  const results = await mapInOrder([3, 1, 2], async (n) => {
    seen.push(`start ${n}`);
    await new Promise((resolve) => setTimeout(resolve, n));
    seen.push(`end ${n}`);
    return n * 10;
  });
  assert.deepEqual(results, [30, 10, 20]);
  assert.deepEqual(seen, ["start 3", "end 3", "start 1", "end 1", "start 2", "end 2"]);
  const started: number[] = [];
  await assert.rejects(
    mapInOrder([1, 2, 3, 4], async (n) => {
      started.push(n);
      if (n === 2) throw new Error("second");
    }),
    /second/,
  );
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(await mapInOrder([], async () => 1), []);
});
