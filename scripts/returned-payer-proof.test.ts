import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { parseReturnedProof } from "../apps/web/src/access/returned-payer-lift";
import { classifyReturnedSubject } from "../apps/web/src/access/returned-payer-proof";
const exec = promisify(execFile);
const runner = fileURLToPath(
  new URL("./fixtures/erasure-cb/returned-proof-runner.rb", import.meta.url),
);
const script = fileURLToPath(new URL("./rails-returned-payer-proof.rb", import.meta.url));
const key = "synthetic-returned-proof-key";
export async function fixture(
  input: {
    ownerId?: number;
    returnedId?: number;
    contactId?: number;
    accountId?: number;
    email?: string;
  } = {},
) {
  const {
    ownerId = 10,
    returnedId = 20,
    contactId = 99,
    accountId = 100,
    email = "payer@example.invalid",
  } = input;
  const hash = await suppressionHmac(email, key);
  return {
    hash,
    rows: {
      users: [
        {
          id: ownerId,
          email: `user_${ownerId}_aabb0011@example.com`,
          created_at: "2025-01-01 00:00:00",
          updated_at: "2026-11-01 00:00:00",
          is_banned: false,
          provider: null,
        },
        {
          id: returnedId,
          email,
          created_at: "2026-12-01 00:00:00",
          updated_at: "2026-12-01 00:00:00",
          is_banned: false,
          provider: null,
        },
      ],
      contacts: [{ id: contactId, user_id: ownerId }],
      optouts: [
        {
          id: accountId,
          user_id: ownerId,
          user_type: "User",
          email_hmac: hash,
          email,
        },
      ],
      paid: [{ user_id: returnedId }],
    },
  };
}
export async function capture(rows: unknown, hash: string) {
  const dir = await mkdtemp(join(tmpdir(), "returned-proof-"));
  const candidates = join(dir, "candidates.json");
  const data = join(dir, "source.json");
  const trace = join(dir, "trace.json");
  await writeFile(
    candidates,
    `${canonicalBridge({ format: "egghead-returned-payer-candidates/v1", hmacs: [hash] })}\n`,
    { mode: 0o600 },
  );
  await writeFile(data, JSON.stringify(rows), { mode: 0o600 });
  const result = await exec(process.env["RUBY_BIN"] ?? "ruby", [runner, script], {
    encoding: "utf8",
    env: {
      ...process.env,
      RETURNED_LIFT_CANDIDATES_FILE: candidates,
      RETURNED_PROOF_FIXTURE: data,
      RETURNED_PROOF_TRACE: trace,
      RETURNED_LIFT_PROOF_CHALLENGE: "fresh-fixture-challenge",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
      ERASURE_SUPPRESSION_HMAC_KEY: key,
    },
  });
  return {
    ...result,
    fixturePaths: { data, candidates, trace },
    trace: JSON.parse(await readFile(trace, "utf8")) as unknown,
  };
}
void test("real Ruby collector exports canonical source-bound proof using only repeatable SELECT reads", async () => {
  const f = await fixture();
  const result = await capture(f.rows, f.hash);
  assert.equal(result.stderr, "");
  const proof = parseReturnedProof(result.stdout);
  assert.equal(proof.challenge, "fresh-fixture-challenge");
  const subject = proof.subjects[0];
  assert.ok(subject);
  assert.equal(subject.paid, true);
  assert.equal(classifyReturnedSubject(subject).kind, "proven_return");
  assert.equal(result.stdout.includes("payer@example.invalid"), false);
  assert.equal(result.stdout.includes("user_10"), false);
  assert.deepEqual(result.trace, [
    "repeatable_read",
    "SET TRANSACTION READ ONLY",
    "SET LOCAL TIME ZONE 'UTC'",
    "users",
    "contacts",
    "optouts",
    "paid",
  ]);
});
void test("real Ruby contact ownership and OAuth observations do not confer return permission", async () => {
  const f = await fixture();
  const binding = f.rows.optouts[0];
  assert.ok(binding);
  binding.user_type = "Contact";
  binding.user_id = 99;
  const contact = f.rows.contacts[0];
  assert.ok(contact);
  contact.user_id = 20;
  const subject = parseReturnedProof((await capture(f.rows, f.hash)).stdout).subjects[0];
  assert.ok(subject);
  assert.equal(classifyReturnedSubject(subject).kind, "contact_collision");
  const user = f.rows.users[1];
  assert.ok(user);
  Object.assign(user, { provider: "github" });
  f.rows.optouts = [];
  const oauth = parseReturnedProof((await capture(f.rows, f.hash)).stdout).subjects[0];
  assert.ok(oauth);
  assert.equal(classifyReturnedSubject(oauth).kind, "oauth_only");
});
void test("Ruby source failure and conflicting hash evidence emit no partial proof or private diagnostics", async () => {
  const f = await fixture();
  await Promise.all(
    [
      { ...f.rows, fail: true },
      { ...f.rows, optouts: [{ ...f.rows.optouts[0], email_hmac: "f".repeat(64) }] },
    ].map((rows) =>
      assert.rejects(capture(rows, f.hash), (error: unknown) => {
        assert.ok(error instanceof Error);
        const stdout: unknown = Reflect.get(error, "stdout");
        const stderr: unknown = Reflect.get(error, "stderr");
        assert.equal(stdout, "");
        assert.equal(stderr, "RETURNED_PAYER_PROOF_REFUSED: no private diagnostics emitted\n");
        return true;
      }),
    ),
  );
});
