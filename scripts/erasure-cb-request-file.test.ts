// The file of reviewed direct requests, and the rule for other old accounts at an
// address. No database. The pass itself: erasure-cb-without-rails.mysql.test.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonicalNativeRequests,
  nativeRequestSha,
  parseNativeRequests,
  type NativeRequestFile,
} from "./erasure-cb-native-request";
import { judgeNeighbour } from "./erasure-cb-shared-address";

const request = {
  hmac: "a".repeat(64),
  requestedAt: "2026-06-01T09:30:00.000Z",
  reviewer: "desk",
  supportReference: "case-1",
  provenBy: "answered-mail" as const,
};
const answer = {
  hmac: "b".repeat(64),
  railsUserId: "202",
  is: "same-person" as const,
  reviewer: "desk",
  supportReference: "case-2",
};
const file = (more: Partial<NativeRequestFile>): NativeRequestFile => ({
  version: 2,
  approval: "desk-review-fixture",
  requests: [request],
  ...more,
});
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

void test("every request says how the account was proven, and a file from before that is named", () => {
  const { provenBy: _dropped, ...unproven } = request;
  assert.throws(() => parseNativeRequests(line({ ...file({}), requests: [unproven] })), {
    code: "NATIVE_REQUEST_FILE_INVALID",
  });
  assert.throws(
    () => parseNativeRequests(line({ ...file({}), requests: [{ ...request, provenBy: "phone" }] })),
    { code: "NATIVE_REQUEST_FILE_INVALID" },
  );
  assert.throws(
    () => parseNativeRequests(line({ ...file({}), version: 1, requests: [unproven] })),
    { code: "NATIVE_REQUEST_FILE_OLD_VERSION" },
  );
  // Nobody is an old member by saying that they aren't.
  assert.throws(
    () => parseNativeRequests(line({ ...file({}), requests: [{ ...request, oldMember: false }] })),
    { code: "NATIVE_REQUEST_FILE_INVALID" },
  );
});

void test("the one accepted form: what the runbook shows, with old members and answers in it", () => {
  const second = { ...answer, railsUserId: "101", is: "somebody-else" as const };
  const bytes = canonicalNativeRequests(
    file({
      requests: [{ ...request, oldMember: true }],
      sharedAddresses: [answer, second],
    }),
  );
  assert.equal(
    bytes,
    `{"version":2,"approval":"desk-review-fixture","requests":[{"hmac":"${request.hmac}","requestedAt":"${request.requestedAt}","reviewer":"desk","supportReference":"case-1","provenBy":"answered-mail","oldMember":true}],"sharedAddresses":[{"hmac":"${answer.hmac}","railsUserId":"101","is":"somebody-else","reviewer":"desk","supportReference":"case-2"},{"hmac":"${answer.hmac}","railsUserId":"202","is":"same-person","reviewer":"desk","supportReference":"case-2"}]}\n`,
  );
  assert.equal(canonicalNativeRequests(parseNativeRequests(bytes)), bytes);
  assert.throws(() => parseNativeRequests(line(file({ sharedAddresses: [answer, second] }))), {
    code: "NATIVE_REQUEST_FILE_NONCANONICAL",
  });
});

void test("answers can stand alone, never twice about one account, and a file says something", () => {
  const alone = canonicalNativeRequests(file({ requests: [], sharedAddresses: [answer] }));
  assert.equal(parseNativeRequests(alone).sharedAddresses?.length, 1);
  const refused = [
    file({ requests: [] }),
    file({ sharedAddresses: [] }),
    file({ sharedAddresses: [answer, { ...answer, is: "somebody-else" }] }),
    file({ sharedAddresses: [{ ...answer, railsUserId: "0202" }] }),
  ];
  for (const wrong of refused)
    assert.throws(() => parseNativeRequests(line(wrong)), { code: "NATIVE_REQUEST_FILE_INVALID" });
});

void test("the writer has nothing to write for answers alone, and says so before it asks for a preflight", async () => {
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "erasure-request-file-"));
  const at = path.join(dir, "requests.json");
  const bytes = canonicalNativeRequests(file({ requests: [], sharedAddresses: [answer] }));
  await writeFile(at, bytes);
  const { EGGHEAD_DB_READ_ONLY: _mode, ...env } = process.env;
  const stderr = await new Promise<string>((resolve) => {
    execFile(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("erasure-cb-native-request.ts", import.meta.url)),
        "--requests",
        at,
        "--requests-sha",
        nativeRequestSha(bytes),
        "--apply",
      ],
      { env },
      (error, _stdout, text) => {
        assert.equal(error?.code, 1);
        resolve(text);
      },
    );
  });
  assert.match(stderr, /NATIVE_REQUEST_NOTHING_TO_WRITE/);
});

const judge = (more: Partial<Parameters<typeof judgeNeighbour>[0]>) =>
  judgeNeighbour({
    deleted: false,
    released: false,
    paysOnOldSite: false,
    accountsHere: [],
    answer: undefined,
    ...more,
  });

void test("another old account at the address: what becomes of its rows, and who holds", () => {
  const asked = { requested: true };
  const unasked = { requested: false };
  assert.deepEqual(judge({}), { goes: "nothing", hold: "SHARED_ADDRESS_UNANSWERED" });
  // Nobody has to ask about these two, and no answer changes them.
  for (const answered of [undefined, "same-person", "somebody-else"] as const) {
    assert.deepEqual(judge({ deleted: true, answer: answered }), { goes: "address" });
    assert.deepEqual(judge({ released: true, answer: answered }), { goes: "nothing" });
  }
  // Whatever somebody else has or pays is no reason to hold this person.
  assert.deepEqual(
    judge({ answer: "somebody-else", paysOnOldSite: true, accountsHere: [unasked] }),
    { goes: "nothing" },
  );
  const same = "same-person" as const;
  assert.deepEqual(judge({ answer: same }), { goes: "account" });
  assert.deepEqual(judge({ answer: same, paysOnOldSite: true }), {
    goes: "account",
    hold: "SHARED_ADDRESS_STILL_PAYS",
  });
  // An account here has its own checks, its plan too.
  assert.deepEqual(judge({ answer: same, paysOnOldSite: true, accountsHere: [asked] }), {
    goes: "nothing",
  });
  assert.deepEqual(judge({ answer: same, accountsHere: [unasked] }), {
    goes: "nothing",
    hold: "SHARED_ADDRESS_NEEDS_OWN_REQUEST",
  });
});
