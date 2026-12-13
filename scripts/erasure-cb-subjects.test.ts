import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseSubjects,
  selectSubjects,
  assertSubjectPin,
  readPinnedSubjects,
} from "./erasure-cb-subjects";
import { keyed, type Match } from "./erasure-cb-model";
import { temporalEvidence } from "./erasure-cb-evidence";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const a = "a".repeat(64),
  b = "b".repeat(64),
  c = "c".repeat(64);
void test("subject manifest deduplicates and sorts exact suppression HMACs", () => {
  assert.deepEqual([...parseSubjects(JSON.stringify({ version: 1, hmacs: [b, a, b] }))], [a, b]);
});
void test("subject manifest refuses empty, malformed, loose and non-HMAC inputs", () => {
  for (const value of [
    "",
    "not-json",
    "null",
    "[]",
    "{}",
    JSON.stringify({ version: 1, hmacs: [] }),
    JSON.stringify({ version: 2, hmacs: [a] }),
    JSON.stringify({ version: 1, hmacs: [a.toUpperCase()] }),
    JSON.stringify({ version: 1, hmacs: [a], email: "synthetic@example.invalid" }),
    JSON.stringify({ version: 1, hmacs: [42] }),
  ])
    assert.throws(() => parseSubjects(value), /SUBJECT_FILE_INVALID/);
});
void test("subject manifest refuses duplicate members including escaped key spellings", () => {
  for (const text of [
    `{"version":1,"version":1,"hmacs":["${a}"]}`,
    `{"version":1,"hmacs":["${a}"],"hmacs":["${b}"]}`,
    `{"version":1,"hmacs":["${a}"],"hmac\\u0073":["${b}"]}`,
  ])
    assert.throws(() => parseSubjects(text), /SUBJECT_FILE_INVALID/);
});
void test("subject raw-byte pins reject invalid UTF-8 and change with one byte", async () => {
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "subject-byte-pin-"));
  const file = path.join(dir, "manifest.json");
  const original = Buffer.from(JSON.stringify({ version: 1, hmacs: [a] }));
  const changed = Buffer.concat([original, Buffer.from("\n")]);
  assert.notEqual(hash(original), hash(changed));
  await writeFile(file, original);
  assert.equal((await readPinnedSubjects(file, hash(original))).sha256, hash(original));
  await writeFile(file, changed);
  await assert.rejects(readPinnedSubjects(file, hash(original)), /SUBJECT_FILE_PIN_REQUIRED/);
  assert.equal((await readPinnedSubjects(file, hash(changed))).sha256, hash(changed));
  const invalidA = Buffer.concat([original, Buffer.from([0x80])]);
  const invalidB = Buffer.concat([original, Buffer.from([0x81])]);
  assert.equal(invalidA.toString("utf8"), invalidB.toString("utf8"));
  assert.notEqual(hash(invalidA), hash(invalidB));
  await writeFile(file, invalidA);
  await assert.rejects(readPinnedSubjects(file, hash(invalidA)), /SUBJECT_FILE_INVALID/);
  await writeFile(file, invalidB);
  await assert.rejects(readPinnedSubjects(file, hash(invalidA)), /SUBJECT_FILE_PIN_REQUIRED/);
  await assert.rejects(readPinnedSubjects(file, hash(invalidB)), /SUBJECT_FILE_INVALID/);
});

void test("subject selection keeps all own-login identities and never mutates global discovery", () => {
  const matches = new Map<string, Match>([
    ["one", { hmac: a, rawEmails: [] }],
    ["two", { hmac: b, rawEmails: [] }],
    ["twin", { hmac: a, rawEmails: [] }],
  ]);
  assert.equal(
    selectSubjects(matches, null),
    matches,
    "no filter is the original census, byte-for-byte inputs unchanged",
  );
  const before = [...matches];
  assert.deepEqual([...selectSubjects(matches, new Set([a])).keys()], ["one", "twin"]);
  assert.deepEqual([...matches], before);
  assert.throws(() => selectSubjects(matches, new Set([a, c])), /SUBJECT_NOT_CANDIDATE/);
});
void test("subject temporal cluster count is global but review membership is selected", () => {
  const all = new Map<string, Match>(
    ["a", "b", "c", "outside"].map((id) => [id, { hmac: a, rawEmails: [] }]),
  );
  const rows = ["a", "b", "c"].map((id) => ({ id, createdAt: "2020-01-01T00:00:00.000Z" }));
  const data = {
    egghead_User: [...rows, { id: "outside", createdAt: "2020-01-02T00:00:00.000Z" }],
  };
  const key = "synthetic-cluster-key";
  const selected = selectSubjects(
    new Map([...all].map(([id, match]) => [id, { ...match, hmac: id === "a" ? a : b }])),
    new Set([a]),
  );
  const base = {
    data,
    matches: selected,
    rails: new Map(),
    key,
    creationCensus: { data, matches: all },
  };
  assert.ok(temporalEvidence(base).codes.includes("IMPORT_SHAPED_DATES_REQUIRE_REVIEW"));
  assert.deepEqual(
    temporalEvidence({ ...base, reviewedSubjects: new Set([keyed("a", key).slice(0, 16)]) }).codes,
    [],
  );
  assert.deepEqual(
    temporalEvidence({ ...base, matches: new Map([...all].filter(([id]) => id === "outside")) })
      .codes,
    [],
  );
  assert.equal(temporalEvidence(base).importClusters.users[0]?.count, 3);
});

void test("subject missing-date refusal remains global and also checks selected snapshots", () => {
  const matches = new Map<string, Match>([
    ["selected", { hmac: a, rawEmails: [] }],
    ["peer", { hmac: b, rawEmails: [] }],
  ]);
  const selected = new Map([...matches].filter(([id]) => id === "selected"));
  for (const createdAt of [null, "unparseable-date"]) {
    const data = {
      egghead_User: [
        { id: "selected", createdAt: "2020-01-01T00:00:00Z" },
        { id: "peer", createdAt },
      ],
    };
    const unfiltered = temporalEvidence({ data, matches, rails: new Map() });
    const filtered = temporalEvidence({
      data: { egghead_User: [data.egghead_User[0]].filter((row) => row !== undefined) },
      matches: selected,
      rails: new Map(),
      creationCensus: { data, matches },
    });
    assert.deepEqual(unfiltered.codes, ["SOURCE_DATE_MISSING"]);
    assert.deepEqual(filtered.codes, unfiltered.codes);
  }
  assert.ok(
    temporalEvidence({
      data: { egghead_User: [{ id: "selected", createdAt: null }] },
      matches: selected,
      rails: new Map(),
      creationCensus: {
        data: {
          egghead_User: [
            { id: "selected", createdAt: "2020-01-01T00:00:00Z" },
            { id: "peer", createdAt: "2020-01-02T00:00:00Z" },
          ],
        },
        matches,
      },
    }).codes.includes("SOURCE_DATE_MISSING"),
  );
});

void test("subject pin cannot be dropped, added or changed across args, receipt and sealed plan", () => {
  assert.doesNotThrow(() =>
    assertSubjectPin({ actual: undefined, receipt: undefined, sealed: undefined }),
  );
  assert.doesNotThrow(() => assertSubjectPin({ actual: a, receipt: a, sealed: a }));
  for (const input of [
    { actual: b, receipt: a, sealed: a },
    { actual: undefined, receipt: a, sealed: a },
    { actual: a, receipt: undefined, sealed: a },
    { actual: a, receipt: a, sealed: undefined },
    { actual: a, receipt: a, sealed: b },
    { actual: a, receipt: undefined, sealed: undefined },
  ])
    assert.throws(() => assertSubjectPin(input), /SUBJECT_SHA_MISMATCH/);
});
