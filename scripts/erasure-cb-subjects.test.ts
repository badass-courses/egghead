import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSubjects, selectSubjects, assertSubjectPin } from "./erasure-cb-subjects";
import type { Match } from "./erasure-cb-model";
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
