import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { canonicalBridge, sequenceBridge } from "../apps/web/src/access/access-bridge-model";
import { parseReturnedProof } from "../apps/web/src/access/returned-payer-lift";
import { classifyReturnedSubject } from "../apps/web/src/access/returned-payer-proof";
import { custodyReader } from "./returned-payer-lift";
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
          current_sign_in_at: "2026-10-31 00:00:00",
          is_banned: false,
          provider: null,
        },
        {
          id: returnedId,
          email,
          created_at: "2026-12-01 00:00:00",
          updated_at: "2026-12-01 00:00:00",
          current_sign_in_at: "2026-12-05 00:00:00",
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
          created_at: "2026-10-31 23:59:59",
          // As DeleteUserService leaves it: the hash of the old address, beside the
          // address that replaced it.
          email_hmac: hash,
          email: `user_${ownerId}_aabb0011@example.com`,
        },
      ],
      requests: new Array<{ user_id: number; email: string; created_at: string }>(),
      paid: [{ user_id: returnedId }],
    },
  };
}
export async function capture(
  rows: unknown,
  hash: string,
  extra: Record<string, string> = {},
  output?: string,
) {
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
  const ruby = process.env["RUBY_BIN"] ?? "ruby";
  const [command, args] = output
    ? ["sh", ["-c", 'exec "$0" "$1" "$2" > "$3"', ruby, runner, script, output]]
    : [ruby, [runner, script]];
  const result = await exec(command, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      RETURNED_LIFT_CANDIDATES_FILE: candidates,
      RETURNED_PROOF_FIXTURE: data,
      RETURNED_PROOF_TRACE: trace,
      RETURNED_LIFT_PROOF_CHALLENGE: "fresh-fixture-challenge",
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
      ERASURE_SUPPRESSION_HMAC_KEY: key,
      ...extra,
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
  assert.equal(subject.liveUsers[0]?.lastActiveAt, "2026-12-05T00:00:00.000Z");
  assert.equal(result.stdout.includes("payer@example.invalid"), false);
  assert.equal(result.stdout.includes("user_10"), false);
  assert.deepEqual(result.trace, [
    "repeatable_read",
    "SET TRANSACTION READ ONLY",
    "SET LOCAL TIME ZONE 'UTC'",
    "paid",
    "contacts",
    "requests",
    "users",
    "optouts",
  ]);
});
void test("real Ruby collector shows when an address moved to an older account", async () => {
  const f = await fixture();
  const live = f.rows.users[1];
  assert.ok(live);
  live.created_at = "2024-01-01 00:00:00";
  const read = async () => {
    const result = await capture(f.rows, f.hash);
    const subject = parseReturnedProof(result.stdout).subjects[0];
    assert.ok(subject);
    return { stdout: result.stdout, subject, result: classifyReturnedSubject(subject) };
  };
  const byOptOut = (await read()).result;
  assert.ok(byOptOut.kind === "kept_account");
  assert.equal(byOptOut.moveProof, "deletion_opt_out");
  assert.equal(byOptOut.movedAfter, "2026-10-31T23:59:59.000Z");
  // Another account's request, and one for another address, date nothing here.
  f.rows.requests.push(
    { user_id: 10, email: "payer@example.invalid", created_at: "2026-11-03 00:00:00" },
    { user_id: 20, email: "other@example.invalid", created_at: "2026-11-04 00:00:00" },
    { user_id: 20, email: " Payer@Example.invalid", created_at: "2026-11-05 00:00:00" },
  );
  const byRequest = await read();
  assert.deepEqual(byRequest.subject.liveUsers[0]?.addressRequestedAt, [
    "2026-11-05T00:00:00.000Z",
  ]);
  assert.ok(byRequest.result.kind === "kept_account");
  assert.equal(byRequest.result.moveProof, "leftover_change_request");
  assert.equal(/example\.invalid/i.test(byRequest.stdout), false);
  live.email = "Payer@example.invalid";
  assert.equal((await read()).result.reason, "kept_address_spelling");
  live.email = "payer@example.invalid";
  Object.assign(live, { current_sign_in_at: null });
  assert.equal((await read()).result.reason, "kept_not_active_since");
});
void test("a proof file from before account activity was read is refused", async () => {
  const f = await fixture();
  const proof = parseReturnedProof((await capture(f.rows, f.hash)).stdout);
  const without = proof.subjects.map((subject) =>
    Object.assign({}, subject, {
      liveUsers: subject.liveUsers.map(({ lastActiveAt: _gone, ...live }) => live),
    }),
  );
  for (const old of [
    { ...proof, subjects: without },
    { ...proof, format: "egghead-returned-payer-proof/v1" },
    { ...proof, format: "egghead-returned-payer-proof/v1", subjects: without },
  ])
    assert.throws(() => parseReturnedProof(`${canonicalBridge(old)}\n`));
  parseReturnedProof(`${canonicalBridge(proof)}\n`);
});
void test("real Ruby contact ownership and OAuth observations do not confer return permission", async () => {
  const f = await fixture();
  const binding = f.rows.optouts[0];
  assert.ok(binding);
  Object.assign(binding, { user_type: "Contact", user_id: 99, email: "payer@example.invalid" });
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
void test("the collector reads opt-outs from before and after Rails replaced their address", async () => {
  const f = await fixture();
  const [binding] = f.rows.optouts;
  const [deleted] = f.rows.users;
  assert.ok(binding && deleted);
  const kind = async () => {
    const { stdout } = await capture(f.rows, f.hash);
    const subject = parseReturnedProof(stdout).subjects[0];
    assert.ok(subject);
    return classifyReturnedSubject(subject).kind;
  };
  const replacement = async () =>
    parseReturnedProof((await capture(f.rows, f.hash)).stdout).subjects[0]?.bindings[0]
      ?.replacement;
  // A contact beyond the first gets its own address on the same reserved domain.
  Object.assign(binding, {
    user_type: "Contact",
    user_id: 99,
    email: "user_10_aabb0011_contact_99@example.com",
  });
  assert.equal(await kind(), "proven_return");
  assert.equal(await replacement(), "own");
  // Its first contact shares the account's.
  Object.assign(binding, { email: "user_10_aabb0011@example.com" });
  assert.equal(await kind(), "proven_return");
  assert.equal(await replacement(), "own");
  Object.assign(binding, { user_type: "User", user_id: 10, email: "payer@example.invalid" });
  assert.equal(await kind(), "proven_return");
  assert.equal(await replacement(), "none");
  Object.assign(binding, { email_hmac: null });
  assert.equal(await kind(), "proven_return");
});
void test("a replacement address that isn't this owner's holds this person, and nobody else", async () => {
  const f = await fixture();
  const [binding] = f.rows.optouts;
  assert.ok(binding);
  const rows: [row: Record<string, unknown>, reason: string][] = [
    [{ email: "user_77_aabb0011@example.com" }, "replaced_address_not_owners"],
    // A contact's address on the account's own row.
    [{ email: "user_10_aabb0011_contact_99@example.com" }, "replaced_address_not_owners"],
    [
      { user_type: "Contact", user_id: 99, email: "user_10_aabb0011_contact_98@example.com" },
      "replaced_address_not_owners",
    ],
    [
      { user_type: "Contact", user_id: 99, email: "user_99_aabb0011_contact_99@example.com" },
      "replaced_address_not_owners",
    ],
    // Rails also replaces an opt-out that only ever had an address, and leaves it without an owner.
    [{ user_type: null, user_id: null }, "missing_owner_link"],
    // The contact is gone.
    [{ user_type: "Contact", user_id: 98 }, "unresolved_owner"],
  ];
  await sequenceBridge(rows, async ([row, reason]) => {
    const optouts = [{ ...binding, ...row }];
    const { stdout } = await capture({ ...f.rows, optouts }, f.hash);
    const subject = parseReturnedProof(stdout).subjects[0];
    assert.ok(subject);
    assert.equal(classifyReturnedSubject(subject).reason, reason);
  });
});
void test("a replaced opt-out with no hash is counted, because nobody can say whose it was", async () => {
  const f = await fixture();
  const [binding] = f.rows.optouts;
  assert.ok(binding);
  assert.equal(parseReturnedProof((await capture(f.rows, f.hash)).stdout).optOutsWithoutHash, 0);
  const lost = { ...binding, id: 101, email_hmac: null };
  const { stdout } = await capture({ ...f.rows, optouts: [binding, lost] }, f.hash);
  const proof = parseReturnedProof(stdout);
  assert.equal(proof.optOutsWithoutHash, 1);
  assert.equal(proof.subjects[0]?.bindings.length, 1);
});
void test("a reader that runs too long is named, and only the proof reader speaks for the proof script", async () => {
  const dir = await mkdtemp(join(tmpdir(), "returned-reader-"));
  const reader = async (name: string, body: string) => {
    const path = join(dir, name);
    await writeFile(path, `#!/usr/bin/env node\n${body}\n`, { mode: 0o700 });
    return path;
  };
  const slow = await reader("slow.cjs", "setTimeout(() => {}, 60_000);");
  await assert.rejects(
    custodyReader("pending", slow, {}, 1000),
    /^LiftInputError: The pending reader ran for 1 seconds and was stopped\.$/,
  );
  const refusing = await reader(
    "refusing.cjs",
    "console.error('RETURNED_PAYER_PROOF_REFUSED step=load_users rows=0 code=unexpected');process.exit(1);",
  );
  await assert.rejects(custodyReader("proof", refusing), /proof script stopped at step=load_users/);
  await assert.rejects(
    custodyReader("pending", refusing),
    /^Error: Returned pending reader unavail/,
  );
});

type Rows = Awaited<ReturnType<typeof fixture>>["rows"];
const failures: {
  step: string;
  rows: number;
  code: string;
  data?(rows: Rows): Record<string, unknown>;
  env?: Record<string, string>;
}[] = [
  {
    step: "read_candidates",
    rows: 0,
    code: "file_missing",
    env: { RETURNED_LIFT_CANDIDATES_FILE: "/nonexistent/candidates.json" },
  },
  {
    step: "read_candidates",
    rows: 0,
    code: "suppression_key_conflict",
    env: { ERASURE_SUPPRESSION_HMAC_KEY: "another-key" },
  },
  {
    step: "open_transaction",
    rows: 0,
    code: "nested_transaction_refused",
    data: () => ({ openTransactions: 1 }),
  },
  {
    step: "load_payers",
    rows: 1,
    code: "source_id_invalid",
    data: (rows) => ({ paid: [...rows.paid, { user_id: "payer@example.invalid" }] }),
  },
  {
    step: "load_contacts",
    rows: 1,
    code: "field_missing",
    data: (rows) => ({ contacts: [...rows.contacts, { user_id: 7 }] }),
  },
  {
    step: "load_change_requests",
    rows: 0,
    code: "source_time_missing",
    data: () => ({ requests: [{ user_id: 20, email: "payer@example.invalid", created_at: null }] }),
  },
  { step: "load_users", rows: 0, code: "statement_timeout", data: () => ({ timeout: "users" }) },
  {
    step: "load_users",
    rows: 1,
    code: "source_ban_unknown",
    data: (rows) => ({
      users: rows.users.map((user) => Object.assign({}, user, { is_banned: "payer" })),
    }),
  },
  { step: "load_opt_outs", rows: 0, code: "unexpected", data: () => ({ fail: "optouts" }) },
  {
    step: "load_opt_outs",
    rows: 1,
    code: "source_hash_conflict",
    data: (rows) => ({
      optouts: [
        ...rows.optouts,
        { ...rows.optouts[0], id: 101, email: "payer@example.invalid", email_hmac: "f".repeat(64) },
      ],
    }),
  },
  ...["user_10_aabb001@example.com", "user_10_aabb0011@example.org", "user_10_aabb0011"].map(
    (email) => ({
      step: "load_opt_outs",
      rows: 0,
      code: "source_hash_conflict",
      data: (rows: Rows) => ({
        optouts: rows.optouts.map((row) => Object.assign({}, row, { email })),
      }),
    }),
  ),
  { step: "commit_read", rows: 0, code: "connection_lost", data: () => ({ fail: "commit" }) },
];
for (const failure of failures)
  void test(`the collector names its step and stops: ${failure.step}, ${failure.code}, row ${failure.rows}`, async () => {
    const f = await fixture();
    const rows = { ...f.rows, ...failure.data?.(f.rows) };
    await assert.rejects(capture(rows, f.hash, failure.env), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(Reflect.get(error, "stdout"), "");
      assert.equal(
        Reflect.get(error, "stderr"),
        `RETURNED_PAYER_PROOF_REFUSED step=${failure.step} rows=${failure.rows} code=${failure.code}\n`,
      );
      return true;
    });
  });
void test(
  "the collector names its step and stops: write",
  { skip: !existsSync("/dev/full") },
  async () => {
    const f = await fixture();
    await assert.rejects(capture(f.rows, f.hash, {}, "/dev/full"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        Reflect.get(error, "stderr"),
        "RETURNED_PAYER_PROOF_REFUSED step=write rows=0 code=output_full\n",
      );
      return true;
    });
  },
);
void test("the collector says so when its support file isn't beside it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "returned-alone-"));
  const alone = join(dir, "collector.rb");
  await writeFile(alone, await readFile(script, "utf8"));
  await assert.rejects(exec(process.env["RUBY_BIN"] ?? "ruby", [alone]), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(
      Reflect.get(error, "stderr"),
      "RETURNED_PAYER_PROOF_REFUSED step=load_support rows=0 code=support_file_missing\n",
    );
    return true;
  });
});
