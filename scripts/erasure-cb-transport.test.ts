import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile, mkdtemp, mkdir, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { homedir } from "node:os";
import { gunzipSync } from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  sealTaskInput,
  decryptTransport,
  recipientFingerprint,
  suppressionKey,
  transportLineFromCapture,
  transportSha,
  candidateHandoffSchema,
} from "./erasure-cb-transport";
import { makeTaskOverrides, buildTaskBundle } from "./erasure-cb-prepare-rails-task";
import { openPlan } from "./erasure-cb-pass";
import { railsEvidenceSchema } from "./erasure-cb-evidence";
import { decryptRailsFile } from "./erasure-cb-decrypt-rails";
import {
  AUTHORITY_ROW_LIMIT,
  authorityQueries,
  axiomAuthoritySchema,
  parseCompletedAuthority,
  canonicalAuthorityBytes,
  parseAuthorityReceipt,
} from "./erasure-cb-authority-contract";
import { fixtureAuthority } from "./fixtures/erasure-cb/completed-authority";
import { sequence } from "./erasure-cb-sequence";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import {
  fixtureCustodyRecord,
  fixtureCustodyBytes,
  fixtureRehashedCustodyRecord,
  FIXTURE_VALIDATION_NOW,
} from "./fixtures/erasure-cb/custody-authority";

const run = promisify(execFile);
const pair = generateKeyPairSync("rsa", {
  modulusLength: 3072,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const helper = fileURLToPath(new URL("rails-erasure-cb-support.rb", import.meta.url));
const key = "synthetic-transport-key";
const failureExceptionSchema = z.enum([
  "StandardError",
  "RuntimeError",
  "ArgumentError",
  "TypeError",
  "KeyError",
  "NoMethodError",
  "NameError",
  "RangeError",
  "IOError",
  "EOFError",
  "SystemExit",
  "Timeout::Error",
  "JSON::ParserError",
  "JSON::GeneratorError",
  "Encoding::CompatibilityError",
  "Encoding::InvalidByteSequenceError",
  "Encoding::UndefinedConversionError",
  "ActiveRecord::StatementInvalid",
  "ActiveRecord::RecordNotFound",
  "ActiveRecord::QueryCanceled",
  "ActiveRecord::ConnectionTimeoutError",
  "ActiveRecord::ConnectionNotEstablished",
  "PG::Error",
  "PG::QueryCanceled",
  "PG::ConnectionBad",
  "PG::InvalidTextRepresentation",
  "PG::CharacterNotInRepertoire",
  "Errno::EPIPE",
  "other",
]);
const readFamilySchema = z.enum([
  "setup",
  "authority",
  "transaction",
  "users",
  "optouts",
  "contacts",
  "bound_users",
  "subscriptions",
  "accounts",
  "account_subscriptions",
  "purchases",
  "gifts",
  "bindings",
  "activity",
  "facts",
  "other",
]);
const failureFields = {
  event: z.literal("rails_task_failed"),
  code: z.literal("RAILS_TASK_BOOTSTRAP_INVALID"),
  elapsed_ms: z.number().int().nonnegative(),
  exception_class: failureExceptionSchema,
};
const taskFailureSchema = z.discriminatedUnion("stage", [
  z.object({ ...failureFields, stage: z.literal("read"), fact_family: readFamilySchema }).strict(),
  z
    .object({
      ...failureFields,
      stage: z.enum(["input", "boot", "encode", "transport"]),
      fact_family: z.literal("none"),
    })
    .strict(),
]);
function captureFrames(frames: readonly unknown[]) {
  return frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
}
function chunkLog(line: string, size = 149_000) {
  const count = Math.ceil(line.length / size);
  return (
    [
      JSON.stringify({
        event: "rails_evidence_transport",
        version: 1,
        count,
        bytes: Buffer.byteLength(line),
        sha256: transportSha(line),
      }),
      ...Array.from({ length: count }, (_, index) =>
        JSON.stringify({
          event: "rails_evidence_chunk",
          version: 1,
          index,
          count,
          data: line.slice(index * size, (index + 1) * size),
        }),
      ),
    ].join("\n") + "\n"
  );
}
function golden(file: string) {
  return readFile(new URL("fixtures/erasure-cb/authority-golden/" + file, import.meta.url), "utf8");
}
function bundleUrl() {
  const date = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `https://fixture.s3.us-east-1.amazonaws.com/bundle.gz?X-Amz-Date=${date}&X-Amz-Expires=900&X-Amz-Signature=${"a".repeat(64)}`;
}
function handoff(count = 3) {
  const hmacs = Array.from({ length: count }, (_, i) =>
    transportSha(`synthetic-subject-${i}`),
  ).toSorted((a, b) => a.localeCompare(b));
  const candidateBytes = JSON.stringify({ version: 2, hmacs }) + "\n";
  const authorityBytes = fixtureAuthority({
    candidateBytes,
    candidateCount: hmacs.length,
    records: hmacs.map((hmac, i) => ({
      hmac,
      erasedAt: new Date(Date.UTC(2026, 1, 6) + i * 100003003).toISOString(),
    })),
  });
  return { candidateBytes, authorityBytes, publicPem: pair.publicKey, key };
}
void test("a real legacy v1 start-only authority file cannot be sealed", async () => {
  const legacy = await readFile(
    new URL("fixtures/erasure-cb/authority-v1.json", import.meta.url),
    "utf8",
  );
  assert.equal(JSON.parse(legacy).version, 1);
  assert.throws(
    () => sealTaskInput({ ...handoff(), authorityBytes: legacy }),
    /AUTHORITY_V1_START_ONLY_REFUSED/,
  );
});
void test("v2 authority requires completed provenance, exact query descriptor and candidate binding", () => {
  const input = handoff();
  const authority = parseCompletedAuthority(input.authorityBytes);
  for (const invalid of [
    { ...authority, receipt: undefined },
    { ...authority, receipt: { ...authority.receipt, policy: "start-only" } },
    {
      ...authority,
      receipt: {
        ...authority.receipt,
        apl: authority.receipt.apl.replace("user.deletion_completed", "user.deleted"),
      },
    },
    { ...authority, receipt: { ...authority.receipt, countApl: "different query" } },
    { ...authority, receipt: { ...authority.receipt, candidateSha256: "0".repeat(64) } },
    {
      ...authority,
      records: authority.records.map((record) =>
        Object.assign({}, record, { completedAt: record.erasedAt }),
      ),
    },
  ])
    assert.throws(() => sealTaskInput({ ...input, authorityBytes: JSON.stringify(invalid) }));
});
const later = (time: string, ms: number) => new Date(Date.parse(time) + ms).toISOString();
void test("Node and the real Ruby exporter reject the same malformed authority files without output", async (t) => {
  const input = handoff();
  const authority = parseCompletedAuthority(input.authorityBytes);
  assert.ok(authority.version === 2);
  const record = authority.records[0];
  assert.ok(record);
  const rest = authority.records.slice(1);
  const account = {
    account: "a".repeat(64),
    firstStartedAt: record.erasedAt,
    firstCompletedAt: later(record.erasedAt, 2000),
    lastCompletedAt: later(record.erasedAt, 5000),
  };
  const withAccounts = (accounts: object[], counted = accounts.length) => ({
    ...authority,
    receipt: { ...authority.receipt, withoutAddress: counted },
    withoutAddress: accounts,
  });
  const endTime = "2026-11-02T18:00:00.000Z";
  const queries = authorityQueries(endTime);
  const otherWindowReceipt = {
    ...authority.receipt,
    ...queries,
    endTime,
    querySha256: transportSha(
      JSON.stringify({
        dataset: authority.receipt.dataset,
        apiHost: authority.receipt.apiHost,
        ...queries,
        startTime: authority.receipt.startTime,
        endTime,
      }),
    ),
  };
  const malformedValues = [
    { name: "unknown authority root key", value: { ...authority, unexpected: true } },
    {
      name: "unknown receipt key",
      value: { ...authority, receipt: { ...authority.receipt, unexpected: true } },
    },
    {
      name: "unknown record key",
      value: {
        ...authority,
        records: [{ ...record, unexpected: true }, ...authority.records.slice(1)],
      },
    },
    ...[undefined, null, "42", "A".repeat(64)].map((value) => ({
      name: `an address whose account is ${JSON.stringify(value)}`,
      value: { ...authority, records: [{ ...record, account: value }, ...rest] },
    })),
    {
      name: "unknown held counter key",
      value: {
        ...authority,
        receipt: { ...authority.receipt, held: { ...authority.receipt.held, unexpected: 0 } },
      },
    },
    { name: "missing authority version", value: { ...authority, version: undefined } },
    { name: "string authority version", value: { ...authority, version: "2" } },
    {
      name: "missing receipt version",
      value: { ...authority, receipt: { ...authority.receipt, version: undefined } },
    },
    {
      name: "string receipt version",
      value: { ...authority, receipt: { ...authority.receipt, version: "2" } },
    },
    {
      name: "first start after the date",
      value: {
        ...authority,
        records: [{ ...record, firstStartedAt: later(record.erasedAt, 1) }, ...rest],
      },
    },
    {
      name: "last completion before the date's own",
      value: {
        ...authority,
        records: [{ ...record, lastCompletedAt: later(record.completedAt, -1) }, ...rest],
      },
    },
    {
      name: "a dated address that is also held",
      value: { ...authority, heldByAddress: [record.hmac] },
    },
    {
      name: "held addresses out of order",
      value: { ...authority, heldByAddress: ["b".repeat(64), "a".repeat(64)] },
    },
    { name: "an account listed twice", value: withAccounts([account, account]) },
    { name: "an account the receipt doesn't count", value: withAccounts([account], 0) },
    {
      name: "an account whose deletion ended before it began",
      value: withAccounts([{ ...account, firstCompletedAt: account.firstStartedAt }]),
    },
    {
      name: "an account whose last deletion ended before its first",
      value: withAccounts([{ ...account, lastCompletedAt: later(account.firstCompletedAt, -1) }]),
    },
    {
      name: "an account that doesn't say when its first deletion ended",
      value: withAccounts([{ ...account, firstCompletedAt: undefined }]),
    },
    {
      name: "as many rows as the limit",
      value: { ...authority, receipt: { ...authority.receipt, rowCount: AUTHORITY_ROW_LIMIT } },
    },
    {
      name: "the address Axiom is closing",
      value: { ...authority, receipt: { ...authority.receipt, apiHost: "api.axiom.co" } },
    },
    {
      name: "receipt from a different window",
      value: { ...authority, receipt: otherWindowReceipt },
    },
  ];
  const cases = [
    ...malformedValues.map(({ name, value }) => ({ name, bytes: canonicalAuthorityBytes(value) })),
    {
      name: "raw duplicated erasedAt",
      bytes: input.authorityBytes.replace(
        '"erasedAt":',
        '"erasedAt": "2020-01-01T00:00:00.000Z", "erasedAt":',
      ),
    },
    {
      name: "raw duplicated receipt version",
      bytes: input.authorityBytes.replace('"version": 2', '"version": 1, "version": 2'),
    },
    {
      name: "raw duplicated authority version",
      bytes: input.authorityBytes.replace('\n  "version": 2', '\n  "version": 1, "version": 2'),
    },
    {
      name: "raw reordered keys",
      bytes:
        JSON.stringify(
          {
            version: authority.version,
            approval: authority.approval,
            receipt: authority.receipt,
            records: authority.records,
            withoutAddress: authority.withoutAddress,
            heldByAddress: authority.heldByAddress,
          },
          null,
          2,
        ) + "\n",
    },
    { name: "raw extra whitespace", bytes: input.authorityBytes + "\n" },
  ];
  const dir = await mkdtemp(
    path.join(process.env["TMPDIR"] ?? homedir(), "erasure-authority-parity-"),
  );
  const candidate = path.join(dir, "candidates.json");
  await writeFile(candidate, input.candidateBytes);
  await sequence([...cases.entries()], async ([index, item]) => {
    await t.test(item.name, async () => {
      const bytes = item.bytes;
      assert.throws(() => sealTaskInput({ ...input, authorityBytes: bytes }));
      const authorityPath = path.join(dir, `authority-${index}.json`);
      const output = path.join(dir, `output-${index}.sealed`);
      const queryMarker = path.join(dir, `query-${index}.attempted`);
      await writeFile(authorityPath, bytes);
      await assert.rejects(
        run(
          "ruby",
          [fileURLToPath(new URL("fixtures/erasure-cb/rails-runner.rb", import.meta.url))],
          {
            env: {
              ...process.env,
              ERASURE_SUPPRESSION_HMAC_KEY: key,
              EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
              ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: pair.publicKey,
              ERASURE_CANDIDATE_FILE: candidate,
              ERASURE_DATE_AUTHORITY_FILE: authorityPath,
              ERASURE_DATE_AUTHORITY_SHA256: transportSha(bytes),
              ERASURE_RAILS_EVIDENCE_OUT: output,
              ERASURE_FIXTURE_RAISE: "0",
              ERASURE_FIXTURE_QUERY_MARKER: queryMarker,
            },
          },
        ),
        (error: unknown) => {
          const failure = z.object({ stdout: z.string(), stderr: z.string() }).parse(error);
          assert.equal(failure.stdout, "");
          assert.match(failure.stderr, /RAILS_READ_OR_AUTHORITY_INVALID/);
          return true;
        },
      );
      await assert.rejects(stat(output), { code: "ENOENT" });
      await assert.rejects(stat(queryMarker), { code: "ENOENT" });
    });
  });
});
void test("mixed authority seals through the same transport and Node/Ruby reject altered custody provenance before reads", async (t) => {
  const input = handoff(1);
  const hmac = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes)).hmacs[0];
  assert.ok(hmac);
  const axiom = axiomAuthoritySchema.parse(
    JSON.parse(
      fixtureAuthority({ candidateBytes: input.candidateBytes, candidateCount: 1, records: [] }),
    ),
  );
  const record = fixtureCustodyRecord(hmac);
  const custody = fixtureCustodyBytes([record]);
  const merged = mergeCustodyAuthority({
    axiom,
    candidateBytes: input.candidateBytes,
    custodyBytes: custody,
    custodySha256: transportSha(custody),
  });
  const authority = parseCompletedAuthority(merged.authorityBytes);
  assert.ok(authority.version === 3);
  assert.ok(sealTaskInput({ ...input, authorityBytes: merged.authorityBytes }));
  const dir = await mkdtemp(
    path.join(process.env["TMPDIR"] ?? homedir(), "erasure-custody-parity-"),
  );
  const candidatesPath = path.join(dir, "candidates.json");
  await writeFile(candidatesPath, input.candidateBytes);
  const good = path.join(dir, "good.json");
  await writeFile(good, merged.authorityBytes);
  const accepted = await run("ruby", [
    "-r",
    helper,
    "-e",
    "STDOUT.write(ErasureCbSupport.canonical_authority_bytes(ErasureCbSupport.completed_authority(File.binread(ARGV[0]), File.binread(ARGV[1]))))",
    good,
    candidatesPath,
  ]);
  assert.equal(accepted.stdout, canonicalAuthorityBytes(authority.records));
  const sources = authority.sources;
  const lower = fixtureCustodyRecord(hmac, {
    completionBasis: "run-start-lower-bound",
    erasedAt: "2026-02-05T23:59:00.000Z",
    timeEvidence: [
      {
        source: "cloudtrail-execute-command",
        recordedAt: "2026-02-06T00:00:00.000Z",
        receiptSha256: "1".repeat(64),
      },
      {
        source: "issued-command",
        recordedAt: "2026-02-06T00:00:01.000Z",
        receiptSha256: "2".repeat(64),
      },
    ],
  });
  function commitRecord(row: Record<string, unknown>) {
    const committedCustody = { version: 1, records: [row] };
    return {
      ...authority,
      records: [row],
      sources: { ...sources, custody: committedCustody },
      receipt: {
        ...authority.receipt,
        custodySha256: transportSha(canonicalAuthorityBytes(committedCustody)),
        custodyTimeBases: {
          emittedCompletion: row["completionBasis"] === "emitted-completion" ? 1 : 0,
          runStartLowerBound: row["completionBasis"] === "run-start-lower-bound" ? 1 : 0,
        },
      },
    };
  }
  // Prove the rebuilding helper itself is accepted, before testing malformed fields.
  const lowerBytes = canonicalAuthorityBytes(commitRecord(lower));
  sealTaskInput({ ...input, authorityBytes: lowerBytes });
  await writeFile(good, lowerBytes);
  await run("ruby", [
    "-r",
    helper,
    "-e",
    "ErasureCbSupport.completed_authority(File.binread(ARGV[0]), File.binread(ARGV[1]))",
    good,
    candidatesPath,
  ]);
  const invalidRecords = [
    ...Object.keys(record.postErase).map((name) => ({
      row: Object.assign({}, record, { postErase: { ...record.postErase, [name]: false } }),
      reason: /custody_not_clean/,
    })),
    { row: { ...record, phaseBClean: false }, reason: /custody_not_clean/ },
    { row: { ...record, customerIoClean: false }, reason: /custody_not_clean/ },
    { row: { ...record, rawUserId: "forbidden" }, reason: /custody_record_keys/ },
    { row: { ...record, email: "forbidden" }, reason: /custody_record_keys/ },
    {
      row: {
        ...record,
        postErase: Object.fromEntries(
          Object.entries(record.postErase).filter(([name]) => name !== "name_clear"),
        ),
      },
      reason: /custody_post_flags/,
    },
    {
      row: { ...record, postErase: { ...record.postErase, unexpected: true } },
      reason: /custody_post_flags/,
    },
    { row: { ...lower, erasedAt: "2026-02-06T00:00:00.000Z" }, reason: /custody_lower_bound/ },
    {
      row: {
        ...lower,
        completedAt: null,
        timeEvidence: lower.timeEvidence.map((item) =>
          item.source === "issued-command"
            ? Object.assign({}, item, { recordedAt: "2026-02-06T04:00:00.000Z" })
            : item,
        ),
      },
      reason: /custody_time_evidence_after_completion/,
    },
    ...[
      { time: "2026-02-06T02:00:00.000Z", reason: /custody_time_evidence_after_completion/ },
      {
        time: new Date(Date.parse(axiom.receipt.endTime) + 1).toISOString(),
        reason: /custody_time_evidence_after_query_end/,
      },
      {
        time: new Date(Date.now() + 86_400_000).toISOString(),
        reason: /custody_time_evidence_future/,
      },
    ].map(({ time, reason }) => ({
      row: Object.assign({}, lower, {
        timeEvidence: lower.timeEvidence.map((item) =>
          item.source === "issued-command" ? Object.assign({}, item, { recordedAt: time }) : item,
        ),
      }),
      reason,
    })),
  ];
  const cases = [
    ...invalidRecords.map(({ row, reason }) => ({
      invalid: commitRecord(fixtureRehashedCustodyRecord(row)),
      reason,
    })),
    {
      invalid: commitRecord({ ...record, receiptSha256: "0".repeat(64) }),
      reason: /custody_receipt_sha/,
    },
    { invalid: { ...authority, records: [] }, reason: /custody_resolution/ },
    {
      invalid: { ...authority, records: [...authority.records, ...authority.records] },
      reason: /custody_resolution/,
    },
    {
      invalid: {
        ...authority,
        receipt: {
          ...authority.receipt,
          authoritySources: { axiomCompletedDeletionStart: 1, custodyEraseReceipt: 0 },
        },
      },
      reason: /custody_resolution/,
    },
  ];
  await sequence([...cases.entries()], async ([index, { invalid, reason }]) => {
    await t.test(`${index}: ${reason.source}`, async () => {
      const bytes = canonicalAuthorityBytes(invalid);
      const nodeReasons: Record<string, RegExp> = {
        custody_not_clean: /expected true/,
        custody_record_keys: /Unrecognized key/,
        custody_post_flags: /expected true|Unrecognized key/,
        custody_time_evidence_after_completion: /CUSTODY_EVIDENCE_AFTER_COMPLETION/,
        custody_time_evidence_after_query_end: /CUSTODY_EVIDENCE_AFTER_QUERY_END/,
        custody_time_evidence_future: /CUSTODY_EVIDENCE_FUTURE/,
        custody_receipt_sha: /CUSTODY_ERASE_RECEIPT_INVALID/,
        custody_lower_bound: /CUSTODY_ERASE_RECEIPT_INVALID/,
        custody_resolution: /CUSTODY_AUTHORITY_RESOLUTION_INVALID/,
      };
      const nodeReason = nodeReasons[reason.source];
      assert.ok(nodeReason, "each negative must name its Node validation reason");
      assert.throws(() => sealTaskInput({ ...input, authorityBytes: bytes }), {
        message: nodeReason,
      });
      const file = path.join(dir, `bad-${index}.json`);
      await writeFile(file, bytes);
      await assert.rejects(
        run("ruby", [
          "-r",
          helper,
          "-e",
          "ErasureCbSupport.completed_authority(File.binread(ARGV[0]), File.binread(ARGV[1]))",
          file,
          candidatesPath,
        ]),
        reason,
      );
    });
  });
});

void test("Ruby clock boundary matches Node at the shared fixed instant and refuses skew plus one millisecond", async () => {
  const now = Date.parse(FIXTURE_VALIDATION_NOW);
  await Promise.all(
    [60_000, 60_001].map(async (delta) => {
      const value = new Date(now + delta).toISOString();
      const action = run("ruby", [
        "-r",
        helper,
        "-e",
        "STDOUT.write(ErasureCbSupport.custody_evidence_time(ARGV[0], validation_now: Time.iso8601(ARGV[1])).utc.iso8601(3))",
        value,
        FIXTURE_VALIDATION_NOW,
      ]);
      if (delta === 60_000) assert.equal((await action).stdout, value);
      else await assert.rejects(action, /custody_time_evidence_future/);
    }),
  );
});
void test("Node sealing and both Ruby authority passes use one injected validation instant", async (t) => {
  const input = handoff(1);
  const now = Date.parse(FIXTURE_VALIDATION_NOW);
  const hmac = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes)).hmacs[0];
  assert.ok(hmac);
  const axiom = axiomAuthoritySchema.parse(JSON.parse(input.authorityBytes));
  const custody = fixtureCustodyBytes([fixtureCustodyRecord(hmac)]);
  const merged = mergeCustodyAuthority({
    axiom,
    candidateBytes: input.candidateBytes,
    custodyBytes: custody,
    custodySha256: transportSha(custody),
    validationNowMs: now,
  });
  const dir = await mkdtemp(
    path.join(process.env["TMPDIR"] ?? homedir(), "erasure-fixed-instant-"),
  );
  const pub = path.join(dir, "recipient.pem");
  const task = path.join(dir, "task.txt");
  await writeFile(pub, pair.publicKey);
  t.mock.method(Date, "now", () => {
    throw new Error("unexpected wall clock read");
  });
  const encoded = sealTaskInput({
    ...input,
    authorityBytes: merged.authorityBytes,
    validationNowMs: now,
  });
  buildTaskBundle({
    ...input,
    authorityBytes: merged.authorityBytes,
    validationNowMs: now,
    revision: "a".repeat(40),
    sources: ["task", "support", "evidence"],
  });
  await writeFile(task, encoded);
  const ruby = await run("ruby", [
    "-r",
    helper,
    "-e",
    "now = Time.iso8601(ARGV[2]); Time.define_singleton_method(:now) { raise 'unexpected_wall_clock_read' }; recipient = ErasureCbSupport.recipient_key(File.binread(ARGV[1])); input = ErasureCbSupport.task_input(File.binread(ARGV[0]), 'synthetic-transport-key', recipient, validation_now: now); records = ErasureCbSupport.completed_authority(input.fetch(:authority), input.fetch(:candidate), validation_now: now); STDOUT.write(ErasureCbSupport.canonical_authority_bytes(records))",
    task,
    pub,
    FIXTURE_VALIDATION_NOW,
  ]);
  assert.equal(
    ruby.stdout,
    canonicalAuthorityBytes(parseCompletedAuthority(merged.authorityBytes, now).records),
  );
});
void test("Node and Ruby bytes match the committed collector, empty and populated golden files", async () => {
  const provenance = z
    .object({ files: z.record(z.string(), z.string()) })
    .parse(JSON.parse(await golden("provenance.json")));
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? homedir(), "erasure-golden-"));
  await sequence(["collector", "empty", "populated"], async (prefix) => {
    const candidates = await golden(prefix + ".candidates.golden");
    const bytes = await golden(prefix + ".authority.golden");
    const receipt = await golden(prefix + ".receipt.golden");
    for (const [kind, value] of [
      ["candidates", candidates],
      ["authority", bytes],
      ["receipt", receipt],
    ]) {
      assert.ok(kind && value);
      assert.equal(transportSha(value), provenance.files[prefix + "." + kind + ".golden"]);
    }
    assert.equal(canonicalAuthorityBytes(parseCompletedAuthority(bytes)), bytes);
    assert.equal(canonicalAuthorityBytes(parseAuthorityReceipt(receipt)), receipt);
    sealTaskInput({
      candidateBytes: candidates,
      authorityBytes: bytes,
      publicPem: pair.publicKey,
      key,
    });
    const file = path.join(dir, prefix + ".json");
    const candidateFile = path.join(dir, prefix + ".candidates.json");
    const receiptFile = path.join(dir, prefix + ".receipt.json");
    await writeFile(file, bytes);
    await writeFile(candidateFile, candidates);
    await writeFile(receiptFile, receipt);
    const ruby = await run("ruby", [
      "-r",
      helper,
      "-e",
      "ErasureCbSupport.completed_authority(File.binread(ARGV[0]), File.binread(ARGV[1])); STDOUT.write(ErasureCbSupport.canonical_authority_bytes(JSON.parse(File.binread(ARGV[0])))); STDOUT.write(ErasureCbSupport.canonical_authority_bytes(JSON.parse(File.binread(ARGV[2]))))",
      file,
      candidateFile,
      receiptFile,
    ]);
    assert.equal(ruby.stdout, bytes + receipt);
  });
});
void test("Node and Ruby canonical bytes agree for populated and empty authority; receipt bytes are also canonical", async () => {
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? homedir(), "erasure-canonical-"));
  await sequence([0, 3], async (count) => {
    const input = handoff(count);
    const authority = parseCompletedAuthority(input.authorityBytes);
    assert.equal(canonicalAuthorityBytes(authority), input.authorityBytes);
    const file = path.join(dir, `authority-${count}.json`);
    await writeFile(file, input.authorityBytes);
    const result = await run("ruby", [
      "-r",
      helper,
      "-e",
      "STDOUT.write(ErasureCbSupport.canonical_authority_bytes(JSON.parse(File.binread(ARGV[0]))))",
      file,
    ]);
    assert.equal(result.stdout, input.authorityBytes);
    sealTaskInput(input);
    const receiptBytes = canonicalAuthorityBytes({
      ...authority.receipt,
      authoritySha256: transportSha(input.authorityBytes),
    });
    parseAuthorityReceipt(receiptBytes);
    assert.throws(
      () =>
        parseAuthorityReceipt(receiptBytes.replace('"version": 2', '"version": 1, "version": 2')),
      /AUTHORITY_RECEIPT_NONCANONICAL/,
    );
    assert.throws(
      () => parseAuthorityReceipt(receiptBytes + "\n"),
      /AUTHORITY_RECEIPT_NONCANONICAL/,
    );
  });
});
void test("Node and Ruby refuse a date file from before the deletion log rules changed", async () => {
  const before = fileURLToPath(new URL("fixtures/erasure-cb/authority-v2.json", import.meta.url));
  const candidates = fileURLToPath(new URL("fixtures/erasure-cb/candidates.json", import.meta.url));
  const bytes = await readFile(before, "utf8");
  assert.throws(() => parseCompletedAuthority(bytes), z.ZodError);
  await assert.rejects(
    run("ruby", [
      "-r",
      helper,
      "-e",
      "ErasureCbSupport.completed_authority(File.binread(ARGV[0]), File.binread(ARGV[1]))",
      before,
      candidates,
    ]),
    /date_authority_keys/,
  );
});
void test("Ruby also rejects legacy authority before model reads", async () => {
  const legacy = fileURLToPath(new URL("fixtures/erasure-cb/authority-v1.json", import.meta.url));
  const candidate = fileURLToPath(new URL("fixtures/erasure-cb/candidates.json", import.meta.url));
  await assert.rejects(
    run("ruby", [
      "-r",
      helper,
      "-e",
      "ErasureCbSupport.completed_authority(File.binread(ARGV[0]), File.binread(ARGV[1]))",
      legacy,
      candidate,
    ]),
    /AUTHORITY_V1_START_ONLY_REFUSED/,
  );
});
void test("Ruby and Node authenticate recipient-only OAEP/GCM transport; tampering and wrong recipients refuse", async () => {
  const result = await run(
    "ruby",
    [
      "-r",
      helper,
      "-e",
      "puts ErasureCbSupport.transport(ErasureCbSupport.seal({ synthetic: true }, ErasureCbSupport.suppression_key), ErasureCbSupport.recipient_key(ENV.fetch('ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM')))",
    ],
    {
      env: {
        ...process.env,
        ERASURE_SUPPRESSION_HMAC_KEY: key,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
        ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: pair.publicKey,
      },
    },
  );
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^[A-Za-z0-9+/]+=*\n$/);
  const plaintext = decryptTransport(result.stdout, pair.privateKey);
  assert.deepEqual(openPlan(plaintext.toString(), key, "rails-evidence"), { synthetic: true });
  const envelope = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(Buffer.from(result.stdout, "base64").toString()));
  const ciphertext = z.string().parse(envelope["ciphertext"]);
  const tampered = Buffer.from(
    JSON.stringify({
      ...envelope,
      ciphertext: (ciphertext.startsWith("A") ? "B" : "A") + ciphertext.slice(1),
    }),
  ).toString("base64");
  assert.throws(() => decryptTransport(tampered, pair.privateKey));
  const wrong = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  assert.throws(
    () => decryptTransport(result.stdout, wrong.privateKey),
    /TRANSPORT_RECIPIENT_MISMATCH/,
  );
  const small = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  assert.throws(() => recipientFingerprint(small.publicKey), /RECIPIENT_RSA_3072_REQUIRED/);
  assert.throws(() => recipientFingerprint(pair.privateKey), /RECIPIENT_PUBLIC_KEY_FORMAT_INVALID/);
  assert.throws(() => recipientFingerprint(""), /RECIPIENT_PUBLIC_KEY_FORMAT_INVALID/);
  const encoded = result.stdout.trim();
  assert.throws(
    () =>
      transportLineFromCapture(
        JSON.stringify({
          events: [{ message: encoded.slice(0, 100) }, { message: encoded.slice(100) }],
        }),
      ),
    /TRANSPORT_HEADER_MISSING/,
  );
});
void test("task input preserves exact candidate and authority bytes and binds the recipient", async () => {
  const input = handoff();
  const encoded = sealTaskInput(input);
  assert.equal(encoded.includes(key), false);
  const result = await run(
    "ruby",
    [
      "-r",
      helper,
      "-e",
      "r=ErasureCbSupport.task_input(ENV.fetch('ERASURE_TASK_INPUT_B64'),ErasureCbSupport.suppression_key,ErasureCbSupport.recipient_key(ENV.fetch('ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM')));raise 'candidate' unless Digest::SHA256.hexdigest(r.fetch(:candidate))==ENV.fetch('EXPECTED_CANDIDATE_SHA');raise 'authority' unless Digest::SHA256.hexdigest(r.fetch(:authority))==ENV.fetch('EXPECTED_AUTHORITY_SHA');puts 'verified'",
    ],
    {
      env: {
        ...process.env,
        ERASURE_SUPPRESSION_HMAC_KEY: key,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
        ERASURE_TASK_INPUT_B64: encoded,
        ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: pair.publicKey,
        EXPECTED_CANDIDATE_SHA: transportSha(input.candidateBytes),
        EXPECTED_AUTHORITY_SHA: transportSha(input.authorityBytes),
      },
    },
  );
  assert.equal(result.stdout, "verified\n");
  assert.equal(result.stderr, "");
  const candidates = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes));
  assert.throws(
    () =>
      sealTaskInput({
        ...input,
        candidateBytes: JSON.stringify({
          version: 2,
          hmacs: [...candidates.hmacs, ...candidates.hmacs],
        }),
      }),
    /CANDIDATE_HANDOFF_DUPLICATE/,
  );
});
void test("113-subject S3 bundle keeps input encrypted and the whole override bounded", async () => {
  const sourceNames = [
    "rails-erasure-cb-task.rb",
    "rails-erasure-cb-support.rb",
    "rails-erasure-cb-evidence.rb",
  ] as const;
  const [bootstrap, support, evidence] = await Promise.all(
    sourceNames.map((name) => readFile(new URL(name, import.meta.url), "utf8")),
  );
  assert.ok(bootstrap && support && evidence);
  const input = handoff(113);
  const bundle = buildTaskBundle({
    ...input,
    revision: "a".repeat(40),
    sources: [bootstrap, support, evidence],
  });
  const readable = gunzipSync(bundle).toString();
  assert.equal(readable.includes(key), false);
  const first = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes)).hmacs[0];
  assert.ok(first);
  assert.equal(readable.includes(first), false);
  const url = bundleUrl();
  const result = makeTaskOverrides({
    bundleSha: transportSha(bundle),
    bundleUrl: url,
    publicPem: pair.publicKey,
    container: "rails-app",
  });
  assert.ok(result.length <= 8192);
  assert.equal(result.overrides.containerOverrides[0]?.command.length, 1);
  assert.equal(result.overrides.containerOverrides[0]?.command[0]?.includes(url), false);
  assert.equal(result.bytes.includes(input.candidateBytes), false);
  assert.equal(result.bytes.includes(input.authorityBytes), false);
  console.log(
    JSON.stringify({
      event: "synthetic_113_transport_budget",
      bundleBytes: bundle.length,
      overrideBytes: result.length,
      limit: 8192,
    }),
  );
  assert.throws(
    () =>
      makeTaskOverrides({
        bundleSha: transportSha(bundle),
        bundleUrl: url + "&X-Amz-Security-Token=" + randomBytes(5000).toString("hex"),
        publicPem: pair.publicKey,
        container: "rails-app",
      }),
    /ECS_OVERRIDE_BUDGET_EXCEEDED/,
  );
  assert.throws(
    () =>
      makeTaskOverrides({
        bundleSha: transportSha(bundle),
        bundleUrl: url.replace("Expires=900", "Expires=901"),
        publicPem: pair.publicKey,
        container: "rails-app",
      }),
    /BUNDLE_URL_EXPIRY_INVALID/,
  );
  assert.throws(
    () =>
      makeTaskOverrides({
        bundleSha: transportSha(bundle),
        bundleUrl: url.replace("https:", "http:"),
        publicPem: pair.publicKey,
        container: "rails-app",
      }),
    /BUNDLE_HTTPS_S3_URL_REQUIRED/,
  );
});
void test("ECS bootstrap runs the exact reviewed command, suppresses boot noise, and local decrypt writes only sealed bytes", async (t) => {
  const dir = await mkdtemp(
    path.join(process.env["TMPDIR"] ?? path.join(homedir(), ".cache"), "erasure-bootstrap-"),
  );
  await mkdir(path.join(dir, "config"), { mode: 0o700 });
  const fixture = new URL("fixtures/erasure-cb/", import.meta.url);
  const vectors = z
    .object({ key: z.string() })
    .parse(JSON.parse(await readFile(new URL("normalization-vectors.json", fixture), "utf8")));
  const candidates = candidateHandoffSchema.parse(
    JSON.parse(await readFile(new URL("candidates.json", fixture), "utf8")),
  );
  const candidateBytes = JSON.stringify({ version: 2, hmacs: candidates.hmacs.toSorted() }) + "\n";
  const authorityBytes = fixtureAuthority({
    candidateBytes,
    candidateCount: candidates.hmacs.length,
    records: parseCompletedAuthority(await readFile(new URL("authority.json", fixture), "utf8"))
      .records,
  });
  const [bootstrap, support, evidence] = await Promise.all(
    ["rails-erasure-cb-task.rb", "rails-erasure-cb-support.rb", "rails-erasure-cb-evidence.rb"].map(
      (name) => readFile(new URL(name, import.meta.url), "utf8"),
    ),
  );
  assert.ok(bootstrap && support && evidence);
  const bundle = buildTaskBundle({
    candidateBytes,
    authorityBytes,
    key: vectors.key,
    publicPem: pair.publicKey,
    revision: "a".repeat(40),
    sources: [bootstrap, support, evidence],
  });
  const bundleFile = path.join(dir, "task.bundle.gz");
  await writeFile(bundleFile, bundle, { mode: 0o600 });
  const result = makeTaskOverrides({
    bundleSha: transportSha(bundle),
    bundleUrl: bundleUrl(),
    publicPem: pair.publicKey,
    container: "rails-app",
  });
  const container = result.overrides.containerOverrides[0];
  assert.ok(container);
  const command = container.command[0];
  assert.ok(command);
  assert.equal(container.command.length, 1);
  const bin = path.join(dir, "bin");
  await mkdir(bin, { mode: 0o700 });
  await writeFile(
    path.join(bin, "bundle"),
    '#!/bin/sh\n[ "$1" = exec ] || exit 2\nshift\nexec "$@"\n',
    { mode: 0o700 },
  );
  const bashEnv = path.join(dir, "bash-env");
  const quotedPath = "'" + (bin + ":" + (process.env["PATH"] ?? "")).replaceAll("'", "'\\''") + "'";
  await writeFile(bashEnv, `export PATH=${quotedPath}\n`, { mode: 0o600 });
  await writeFile(path.join(dir, ".bash_profile"), "", { mode: 0o600 });
  const bootSource =
    "puts 'fixture_private_boot';STDOUT.puts 'fixture_private_direct';STDERR.puts 'fixture_private_stderr';raise 'read_only_boot' unless ENV.fetch('PGOPTIONS').end_with?('default_transaction_read_only=on');require " +
    JSON.stringify(fileURLToPath(new URL("rails-runner.rb", fixture)));
  await writeFile(path.join(dir, "config/environment.rb"), bootSource, { mode: 0o600 });
  const env = {
    ...process.env,
    ...Object.fromEntries(container.environment.map((entry) => [entry.name, entry.value])),
    ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
    ERASURE_FIXTURE_BUNDLE_FILE: bundleFile,
    ERASURE_FIXTURE_MODELS_ONLY: "1",
    HOME: dir,
    BASH_ENV: bashEnv,
    RUBYOPT: "-r" + fileURLToPath(new URL("bootstrap-http.rb", fixture)),
  };
  const produced = await run("/bin/bash", ["-l", "-c", command], { cwd: dir, env });
  assert.ok(produced.stdout.includes('"rails_evidence_transport"'));
  assert.equal(produced.stderr, "");
  const sealed = decryptTransport(transportLineFromCapture(produced.stdout), pair.privateKey);
  const facts = railsEvidenceSchema.parse(
    openPlan(sealed.toString(), vectors.key, "rails-evidence"),
  );
  assert.equal(facts.candidateSha256, transportSha(candidateBytes));
  assert.equal(facts.erasureAuthoritySha256, transportSha(authorityBytes));
  assert.equal(facts.facts.length, 3);
  const privateMessage =
    "sensitive.fixture@example.invalid subject=9876543210912345 " + "f".repeat(64);
  const quoted = JSON.stringify(privateMessage);
  const failures = [
    {
      name: "input",
      stage: "input",
      family: "none",
      exception: "RuntimeError",
      patch: "",
      input: privateMessage,
    },
    {
      name: "boot",
      stage: "boot",
      family: "none",
      exception: "KeyError",
      patch: "raise KeyError, " + quoted,
    },
    {
      name: "users",
      stage: "read",
      family: "users",
      exception: "KeyError",
      patch: "User.define_singleton_method(:select) { |*args| raise KeyError, " + quoted + " }",
    },
    {
      name: "contacts",
      stage: "read",
      family: "contacts",
      exception: "TypeError",
      patch: "Contact.define_singleton_method(:select) { |*args| raise TypeError, " + quoted + " }",
    },
    {
      name: "subscriptions",
      stage: "read",
      family: "subscriptions",
      exception: "RuntimeError",
      patch:
        "Subscription.define_singleton_method(:where) { |*args| raise RuntimeError, " +
        quoted +
        " }",
    },
    {
      name: "accounts_timeout",
      stage: "read",
      family: "accounts",
      exception: "Timeout::Error",
      patch:
        "require 'timeout'; Account.define_singleton_method(:with_role) { |*args| raise Timeout::Error, " +
        quoted +
        " }",
    },
    {
      name: "bindings",
      stage: "read",
      family: "bindings",
      exception: "ArgumentError",
      patch:
        "FixtureRow.prepend(Module.new { define_method(:has_attribute?) { |name| raise ArgumentError, " +
        quoted +
        " if name.to_s == 'first_name'; super(name) } })",
    },
    {
      name: "unknown",
      stage: "read",
      family: "other",
      exception: "other",
      patch:
        "StageSensitive987654321 = Class.new(StandardError); User.define_singleton_method(:select) { |*args| ERASURE_CB_TASK_PROGRESS.family = " +
        quoted +
        "; raise StageSensitive987654321, " +
        quoted +
        " }",
    },
    {
      name: "encode",
      stage: "encode",
      family: "none",
      exception: "KeyError",
      patch:
        "ErasureCbSupport.define_singleton_method(:seal) { |*args| raise KeyError, " +
        quoted +
        " }",
    },
    {
      name: "encode_unknown",
      stage: "encode",
      family: "none",
      exception: "other",
      patch:
        "StageSensitive987654321 = Class.new(StandardError); ErasureCbSupport.define_singleton_method(:seal) { |*args| raise StageSensitive987654321, " +
        quoted +
        " }",
    },
    {
      name: "transport",
      stage: "transport",
      family: "none",
      exception: "IOError",
      patch:
        "ErasureCbSupport.define_singleton_method(:transport) { |*args| raise IOError, " +
        quoted +
        " }",
    },
    {
      name: "write",
      stage: "transport",
      family: "none",
      exception: "IOError",
      patch:
        "ERASURE_CB_TRANSPORT_OUTPUT.define_singleton_method(:write) { |*args| raise IOError, " +
        quoted +
        " }",
    },
    {
      name: "short_write",
      stage: "transport",
      family: "none",
      exception: "IOError",
      patch: "ERASURE_CB_TRANSPORT_OUTPUT.define_singleton_method(:write) { |*args| 0 }",
    },
  ];
  await sequence(failures, async (item) => {
    await t.test("sanitized task failure: " + item.name, async () => {
      const source = item.name === "boot" ? item.patch : bootSource + "\n" + item.patch;
      await writeFile(path.join(dir, "config/environment.rb"), source, { mode: 0o600 });
      await assert.rejects(
        run("/bin/bash", ["-l", "-c", command], {
          cwd: dir,
          env: {
            ...env,
            ...(item.input ? { ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: item.input } : {}),
          },
        }),
        (error: unknown) => {
          const failed = z
            .object({ code: z.literal(1), stdout: z.string(), stderr: z.string() })
            .parse(error);
          assert.equal(failed.stdout, "");
          assert.equal(failed.stderr.trim().split("\n").length, 1);
          const event = taskFailureSchema.parse(JSON.parse(failed.stderr));
          assert.equal(event.stage, item.stage);
          assert.equal(event.fact_family, item.family);
          assert.equal(event.exception_class, item.exception);
          for (const secret of [
            privateMessage,
            "sensitive.fixture@example.invalid",
            "9876543210912345",
            "f".repeat(64),
            "fixture_private",
            "StageSensitive",
          ])
            assert.equal(failed.stderr.includes(secret), false);
          console.log(
            JSON.stringify({
              ...event,
              proof_event: "rails_stage_failure_proof",
              proof_case: item.name,
            }),
          );
          return true;
        },
      );
    });
  });
  await writeFile(path.join(dir, "config/environment.rb"), bootSource, { mode: 0o600 });
  await sequence([1, 115, 500], async (count) => {
    await t.test("real Ruby sealed chunk round trip: " + count + " subjects", async () => {
      const firstHmac = candidates.hmacs[0];
      assert.ok(firstHmac);
      const hmacs =
        count === 1
          ? [firstHmac]
          : [
              ...candidates.hmacs,
              ...Array.from({ length: count - candidates.hmacs.length }, (_, i) =>
                transportSha("synthetic-chunk-subject-" + i),
              ),
            ].toSorted((a, b) => a.localeCompare(b));
      const roundCandidateBytes = JSON.stringify({ version: 2, hmacs }) + "\n";
      const roundAuthorityBytes = fixtureAuthority({
        candidateBytes: roundCandidateBytes,
        candidateCount: count,
        records: parseCompletedAuthority(
          await readFile(new URL("authority.json", fixture), "utf8"),
        ).records.filter((row) => hmacs.includes(row.hmac)),
      });
      const nextBundle = buildTaskBundle({
        candidateBytes: roundCandidateBytes,
        authorityBytes: roundAuthorityBytes,
        key: vectors.key,
        publicPem: pair.publicKey,
        revision: "a".repeat(40),
        sources: [bootstrap, support, evidence],
      });
      await writeFile(bundleFile, nextBundle, { mode: 0o600 });
      const nextContainer = makeTaskOverrides({
        bundleSha: transportSha(nextBundle),
        bundleUrl: bundleUrl(),
        publicPem: pair.publicKey,
        container: "rails-app",
      }).overrides.containerOverrides[0];
      assert.ok(nextContainer?.command[0]);
      const reference = path.join(dir, "sealed-reference-" + count);
      // Capture the actual seal() return before framing, not a reconstructed payload.
      await writeFile(
        path.join(dir, "config/environment.rb"),
        bootSource +
          "\n" +
          "module ErasureCbSupport; class << self; alias_method :original_seal_for_fixture, :seal; def seal(payload, key); bytes=original_seal_for_fixture(payload,key); File.binwrite(" +
          JSON.stringify(reference) +
          ",bytes); bytes; end; alias_method :original_write_transport_for_fixture, :write_transport; def write_transport(output, transported); File.binwrite(" +
          JSON.stringify(reference + ".on-disk") +
          ",File.binread(ENV.fetch('ERASURE_RAILS_EVIDENCE_OUT'))); original_write_transport_for_fixture(output, transported); end; end; end",
        { mode: 0o600 },
      );
      const roundTrip = await run("/bin/bash", ["-l", "-c", nextContainer.command[0]], {
        cwd: dir,
        env,
        maxBuffer: 8 * 1024 * 1024,
      });
      assert.equal(roundTrip.stderr, "");
      const restored = decryptTransport(
        transportLineFromCapture(roundTrip.stdout),
        pair.privateKey,
      );
      assert.equal(restored.toString(), await readFile(reference, "utf8"));
      assert.equal(restored.toString(), await readFile(reference + ".on-disk", "utf8"));
      const roundFacts = railsEvidenceSchema.parse(
        openPlan(restored.toString(), vectors.key, "rails-evidence"),
      );
      assert.equal(roundFacts.facts.length, count);
      assert.equal(roundFacts.candidateSha256, transportSha(roundCandidateBytes));
      const lines = roundTrip.stdout.trimEnd().split("\n");
      assert.ok(lines.every((line) => Buffer.byteLength(line) + 1 <= 150_000));
      if (count === 1) assert.equal(lines.length, 2);
      if (count >= 115) assert.ok(lines.length >= 3);
      console.log(
        JSON.stringify({
          event: "rails_chunk_roundtrip_proof",
          subjects: count,
          chunks: lines.length - 1,
          maxLineBytes: Math.max(...lines.map((line) => Buffer.byteLength(line) + 1)),
          sealedBytes: restored.length,
          identicalToOriginalSeal: true,
          identicalToOutputFile: true,
        }),
      );
      const shuffleKey = path.join(dir, "shuffle-key-" + count);
      await writeFile(shuffleKey, pair.privateKey, { mode: 0o600 });
      await sequence(["raw", "cloudwatch"], async (inputFormat) => {
        const shuffled = lines.toReversed();
        const shuffledSource = path.join(dir, "shuffle-capture-" + count + "-" + inputFormat);
        const shuffledOut = path.join(dir, "shuffle-sealed-" + count + "-" + inputFormat);
        await writeFile(
          shuffledSource,
          inputFormat === "raw"
            ? shuffled.join("\n") + "\n"
            : JSON.stringify({ events: shuffled.map((message) => ({ message })) }),
          { mode: 0o600 },
        );
        const missingKeyResult = await decryptRailsFile({
          capture: shuffledSource,
          privateKey: shuffleKey + ".missing",
          out: shuffledOut,
        }).then(
          () => "unexpected_success",
          (error: unknown) => z.object({ code: z.literal("ENOENT") }).parse(error).code,
        );
        assert.equal(missingKeyResult, "ENOENT");
        const restoredSha = await decryptRailsFile({
          capture: shuffledSource,
          privateKey: shuffleKey,
          out: shuffledOut,
        });
        assert.equal(restoredSha, transportSha(restored));
        assert.equal(await readFile(shuffledOut, "utf8"), restored.toString());
        console.log(
          JSON.stringify({
            event: "rails_shuffled_decrypt_proof",
            subjects: count,
            chunks: lines.length - 1,
            inputFormat,
            missingKeyResult,
            restoredSha,
            identicalBytes: true,
          }),
        );
      });
    });
  });
  // Restore the original bundle and boot file for the pre-existing refusal checks.
  await writeFile(bundleFile, bundle, { mode: 0o600 });
  await writeFile(path.join(dir, "config/environment.rb"), bootSource, { mode: 0o600 });
  const capture = path.join(dir, "cloudwatch.json"),
    privateKey = path.join(dir, "recipient.private.pem"),
    out = path.join(dir, "rails.sealed");
  await writeFile(
    capture,
    JSON.stringify({
      events: [
        { message: "profile startup noise" },
        { message: produced.stdout },
        { message: "bundler warning" },
      ],
    }),
    {
      mode: 0o600,
    },
  );
  await writeFile(privateKey, pair.privateKey, { mode: 0o600 });
  assert.equal(await decryptRailsFile({ capture, privateKey, out }), transportSha(sealed));
  assert.equal(await readFile(out, "utf8"), sealed.toString());
  await assert.rejects(decryptRailsFile({ capture, privateKey, out }), /EEXIST/);
  await assert.rejects(
    run("/bin/bash", ["-l", "-c", command], {
      cwd: dir,
      env: { ...env, ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: undefined },
    }),
    (error: unknown) => {
      const failed = z.object({ stdout: z.string(), stderr: z.string() }).parse(error);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /RAILS_TASK_BOOTSTRAP_INVALID/);
      const event = taskFailureSchema.parse(JSON.parse(failed.stderr));
      assert.equal(event.stage, "input");
      assert.equal(failed.stderr.includes("fixture_private"), false);
      return true;
    },
  );
  await assert.rejects(
    run("/bin/bash", ["-l", "-c", command], {
      cwd: dir,
      env: { ...env, ERASURE_FIXTURE_CORRUPT_BUNDLE: "1" },
    }),
    (error: unknown) => {
      const failed = z.object({ stdout: z.string(), stderr: z.string() }).parse(error);
      assert.equal(failed.stdout, "");
      const event = z
        .object({
          event: z.literal("rails_bundle_failed"),
          code: z.literal("RAILS_BUNDLE_FETCH_OR_SHA_INVALID"),
        })
        .strict()
        .parse(JSON.parse(failed.stderr));
      assert.equal(failed.stderr.includes("fixture_private"), false);
      console.log(
        JSON.stringify({
          proof_event: "rails_pre_task_bundle_failure_proof",
          failure: "bundle_verification",
          ...event,
        }),
      );
      return true;
    },
  );
  await assert.rejects(
    run("/bin/bash", ["-l", "-c", command], {
      cwd: dir,
      env: { ...env, ERASURE_FIXTURE_HTTP_STATUS: "503" },
    }),
    (error: unknown) => {
      const failed = z.object({ stdout: z.string(), stderr: z.string() }).parse(error);
      assert.equal(failed.stdout, "");
      const event = z
        .object({
          event: z.literal("rails_bundle_failed"),
          code: z.literal("RAILS_BUNDLE_FETCH_OR_SHA_INVALID"),
        })
        .strict()
        .parse(JSON.parse(failed.stderr));
      console.log(
        JSON.stringify({
          proof_event: "rails_pre_task_bundle_failure_proof",
          failure: "fetch",
          ...event,
        }),
      );
      return true;
    },
  );
  await t.test("verified task load failure is not mislabeled as a bundle failure", async () => {
    const marker = path.join(dir, "task-startup-entered");
    await assert.rejects(stat(marker), /ENOENT/);
    const startupBundle = buildTaskBundle({
      candidateBytes,
      authorityBytes,
      key: vectors.key,
      publicPem: pair.publicKey,
      revision: "a".repeat(40),
      sources: [
        "File.binwrite(" +
          JSON.stringify(marker) +
          ", 'entered'); raise 'fixture_task_startup_failure'",
        support,
        evidence,
      ],
    });
    await writeFile(bundleFile, startupBundle, { mode: 0o600 });
    const startupContainer = makeTaskOverrides({
      bundleSha: transportSha(startupBundle),
      bundleUrl: bundleUrl(),
      publicPem: pair.publicKey,
      container: "rails-app",
    }).overrides.containerOverrides[0];
    assert.ok(startupContainer?.command[0]);
    await assert.rejects(
      run("/bin/bash", ["-l", "-c", startupContainer.command[0]], { cwd: dir, env }),
      (error: unknown) => {
        const failed = z
          .object({ code: z.literal(1), stdout: z.string(), stderr: z.string() })
          .parse(error);
        assert.equal(failed.stdout, "");
        assert.match(failed.stderr, /fixture_task_startup_failure/);
        const bundleEventPresent =
          failed.stderr.includes("rails_bundle_failed") ||
          failed.stderr.includes("RAILS_BUNDLE_FETCH_OR_SHA_INVALID");
        assert.equal(bundleEventPresent, false);
        console.log(
          JSON.stringify({
            event: "rails_task_load_failure_proof",
            observedExitCode: failed.code,
            bundleEventPresent,
            plainStartupFailureSeen: failed.stderr.includes("fixture_task_startup_failure"),
          }),
        );
        return true;
      },
    );
    const entered = await readFile(marker, "utf8");
    assert.equal(entered, "entered");
    console.log(JSON.stringify({ event: "rails_verified_task_entry_proof", marker: entered }));
  });
});
void test("task overrides disable Honeybadger report data and Scout monitoring", () => {
  const result = makeTaskOverrides({
    bundleSha: transportSha("synthetic-bundle"),
    bundleUrl: bundleUrl(),
    publicPem: pair.publicKey,
    container: "rails-app",
  });
  const env = new Map(
    result.overrides.containerOverrides[0]?.environment.map((entry) => [entry.name, entry.value]),
  );
  assert.equal(env.get("HONEYBADGER_REPORT_DATA"), "false");
  assert.equal(env.get("SCOUT_MONITOR"), "false");
});
void test("chunk capture refuses every incomplete or conflicting frame before decryption", async () => {
  const line = Buffer.from(
    JSON.stringify({
      version: 1,
      algorithm: "RSA-3072-OAEP-SHA256+AES-256-GCM",
      recipientSha256: "0".repeat(64),
      plaintextSha256: "1".repeat(64),
      wrappedKey: Buffer.alloc(384).toString("base64"),
      iv: "0".repeat(24),
      tag: "0".repeat(32),
      ciphertext: Buffer.from("synthetic-ciphertext").toString("base64"),
    }),
  ).toString("base64");
  const records = chunkLog(line, 60)
    .trim()
    .split("\n")
    .map((part) => z.record(z.string(), z.unknown()).parse(JSON.parse(part)));
  const [header, first, ...rest] = records;
  assert.ok(header && first);
  const count = records.length - 1;
  assert.equal(transportLineFromCapture(captureFrames(records)), line);
  assert.equal(
    transportLineFromCapture(
      JSON.stringify({
        events: [
          { message: '{"profile":"noise"}' },
          ...records.toReversed().map((frame) => ({ message: JSON.stringify(frame) })),
          { message: "bundler warning" },
        ],
      }),
    ),
    line,
  );
  const invalid = [
    { code: "TRANSPORT_HEADER_MISSING", text: line + "\n" },
    { code: "TRANSPORT_MIXED_CAPTURE", text: line + "\n" + captureFrames(records) },
    { code: "TRANSPORT_MIXED_CAPTURE", text: captureFrames(records) + line + "\n" },
    {
      code: "TRANSPORT_MIXED_CAPTURE",
      text: JSON.stringify({
        events: [line, ...captureFrames(records).trim().split("\n")].map((message) => ({
          message,
        })),
      }),
    },
    {
      code: "TRANSPORT_MIXED_CAPTURE",
      text: JSON.stringify({
        events: [...captureFrames(records).trim().split("\n"), line].map((message) => ({
          message,
        })),
      }),
    },
    { code: "TRANSPORT_HEADER_DUPLICATE", text: captureFrames([header, ...records]) },
    {
      code: "TRANSPORT_HEADER_INVALID",
      text: captureFrames([{ ...header, version: 2 }, first, ...rest]),
    },
    { code: "TRANSPORT_CHUNK_MISSING", text: captureFrames([header, ...rest]) },
    { code: "TRANSPORT_CHUNK_DUPLICATE", text: captureFrames([...records, first]) },
    {
      code: "TRANSPORT_CHUNK_INDEX_INVALID",
      text: captureFrames([header, { ...first, index: count }, ...rest]),
    },
    {
      code: "TRANSPORT_CHUNK_INDEX_INVALID",
      text: captureFrames([header, { ...first, index: -1 }, ...rest]),
    },
    {
      code: "TRANSPORT_CHUNK_EXTRA",
      text: captureFrames([...records, { ...first, index: count }]),
    },
    {
      code: "TRANSPORT_CHUNK_COUNT_MISMATCH",
      text: captureFrames([header, { ...first, count: count + 1 }, ...rest]),
    },
    {
      code: "TRANSPORT_BYTE_COUNT_MISMATCH",
      text: captureFrames([{ ...header, bytes: line.length + 1 }, first, ...rest]),
    },
    {
      code: "TRANSPORT_SHA_MISMATCH",
      text: captureFrames([{ ...header, sha256: "f".repeat(64) }, first, ...rest]),
    },
    {
      code: "TRANSPORT_CHUNK_INVALID",
      text: captureFrames([header, { ...first, data: "not a chunk @" }, ...rest]),
    },
    {
      code: "TRANSPORT_CHUNK_INVALID",
      text: captureFrames(records) + '{"event":"rails_evidence_chunk",\n',
    },
    {
      code: "TRANSPORT_LINE_TOO_LARGE",
      text: captureFrames([header, { ...first, data: "A".repeat(150_000) }, ...rest]),
    },
  ];
  const dir = await mkdtemp(
    path.join(process.env["TMPDIR"] ?? path.join(homedir(), ".cache"), "chunk-refusals-"),
  );
  const privateKey = path.join(dir, "missing-private-key"),
    source = path.join(dir, "capture"),
    out = path.join(dir, "must-not-exist");
  const missingKeyStatError = await stat(privateKey).then(
    () => "unexpected_existing_key",
    (error: unknown) => z.object({ code: z.literal("ENOENT") }).parse(error).code,
  );
  assert.equal(missingKeyStatError, "ENOENT");
  const foreignEnvelope = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(Buffer.from(line, "base64").toString("utf8")));
  const foreignLine = Buffer.from(
    JSON.stringify({ ...foreignEnvelope, plaintextSha256: "2".repeat(64) }),
  ).toString("base64");
  const foreignRecords = chunkLog(foreignLine, 60)
    .trim()
    .split("\n")
    .map((part) => z.record(z.string(), z.unknown()).parse(JSON.parse(part)));
  const foreignChunk = foreignRecords.find(
    (frame) =>
      frame["event"] === "rails_evidence_chunk" &&
      frame["data"] !== records.find((original) => original["index"] === frame["index"])?.["data"],
  );
  assert.ok(foreignChunk);
  const matrixCases = [
    { caseId: "base64_invalid", code: "TRANSPORT_BASE64_INVALID", text: chunkLog("AAAAA", 60) },
    {
      caseId: "wrapped_key_invalid",
      code: "TRANSPORT_WRAPPED_KEY_INVALID",
      text: chunkLog(
        Buffer.from(
          JSON.stringify({ ...foreignEnvelope, wrappedKey: Buffer.alloc(383).toString("base64") }),
        ).toString("base64"),
        60,
      ),
    },
    {
      caseId: "ciphertext_empty",
      code: "TRANSPORT_CIPHERTEXT_EMPTY",
      text: chunkLog(
        Buffer.from(JSON.stringify({ ...foreignEnvelope, ciphertext: "" })).toString("base64"),
        60,
      ),
    },
    ...invalid.map((item, index) => ({
      code: item.code,
      text: item.text,
      caseId: "case-" + index,
    })),
    {
      caseId: "foreign_session",
      code: "TRANSPORT_SHA_MISMATCH",
      text: captureFrames(
        records.map((frame) =>
          frame["event"] === "rails_evidence_chunk" && frame["index"] === foreignChunk["index"]
            ? foreignChunk
            : frame,
        ),
      ),
    },
  ];
  await sequence(matrixCases, async ({ caseId, code, text }) => {
    let raw = text;
    try {
      const wrapped = z
        .object({ events: z.array(z.object({ message: z.string() })) })
        .safeParse(JSON.parse(text));
      if (wrapped.success) raw = wrapped.data.events.map((event) => event.message).join("\n");
    } catch {
      /* Already raw, including deliberately malformed frame JSON. */
    }
    await sequence(["raw", "cloudwatch"], async (inputFormat) => {
      const captureBytes =
        inputFormat === "raw"
          ? raw
          : JSON.stringify({
              events: raw
                .trimEnd()
                .split("\n")
                .map((message) => ({ message })),
            });
      await writeFile(source, captureBytes, { mode: 0o600 });
      const observedRefusal = await decryptRailsFile({ capture: source, privateKey, out }).then(
        () => "unexpected_success",
        (error: unknown) => (error instanceof Error ? error.message : "non_error"),
      );
      assert.equal(observedRefusal, code);
      await assert.rejects(stat(out), /ENOENT/);
      if (code === "TRANSPORT_MIXED_CAPTURE") {
        await assert.rejects(
          run(process.execPath, [
            "--import",
            "tsx",
            fileURLToPath(new URL("erasure-cb-decrypt-rails.ts", import.meta.url)),
            "--capture",
            source,
            "--private-key",
            privateKey,
            "--out",
            out,
          ]),
          (error: unknown) => {
            const failed = z.object({ code: z.literal(1), stderr: z.string() }).parse(error);
            const event = z
              .object({
                event: z.literal("rails_evidence_decrypt_failed"),
                code: z.literal("TRANSPORT_MIXED_CAPTURE"),
              })
              .strict()
              .parse(JSON.parse(failed.stderr));
            console.log(
              JSON.stringify({
                event: "rails_missing_key_cli_proof",
                observedRefusal: event.code,
                missingKeyStatError,
                caseId,
                inputFormat,
              }),
            );
            return true;
          },
        );
      }
      console.log(
        JSON.stringify({
          event: "rails_chunk_refusal_proof",
          caseId,
          inputFormat,
          code,
          observedRefusal,
          missingKeyStatError,
          outputAbsent: true,
        }),
      );
    });
  });
  await writeFile(source, captureFrames(records), { mode: 0o600 });
  const validCaptureError = await decryptRailsFile({ capture: source, privateKey, out }).then(
    () => "unexpected_success",
    (error: unknown) => z.object({ code: z.literal("ENOENT") }).parse(error).code,
  );
  assert.equal(validCaptureError, "ENOENT");
  await assert.rejects(stat(out), /ENOENT/);
  console.log(
    JSON.stringify({ event: "rails_key_order_control", validCaptureError, missingKeyStatError }),
  );
});
void test("chunk capture rejects a missing declared chunk before any decryption", () => {
  const capture =
    JSON.stringify({
      event: "rails_evidence_transport",
      version: 1,
      count: 1,
      bytes: 4,
      sha256: transportSha("abcd"),
    }) + "\n";
  assert.throws(() => transportLineFromCapture(capture), /TRANSPORT_CHUNK_MISSING/);
});
void test("key resolution uses production name first, supports fallback, and rejects conflicts and missing bytes", () => {
  assert.equal(suppressionKey({ ERASURE_SUPPRESSION_HMAC_KEY: key }), key);
  assert.equal(suppressionKey({ EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key }), key);
  assert.equal(
    suppressionKey({
      ERASURE_SUPPRESSION_HMAC_KEY: key,
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    }),
    key,
  );
  assert.throws(
    () =>
      suppressionKey({
        ERASURE_SUPPRESSION_HMAC_KEY: key,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "other",
      }),
    /SUPPRESSION_KEY_ENV_CONFLICT/,
  );
  assert.throws(() => suppressionKey({}), /SUPPRESSION_KEY_REQUIRED/);
});

void test("strict failure schema enforces Ruby class and stage-specific family allowlists", async () => {
  const result = await run("ruby", [
    "-r",
    helper,
    "-e",
    "puts JSON.generate({ exceptions: ErasureCbSupport::TaskProgress::EXCEPTIONS, families: ErasureCbSupport::TaskProgress::FAMILIES })",
  ]);
  const allowed = z
    .object({ exceptions: z.array(z.string()), families: z.array(z.string()) })
    .strict()
    .parse(JSON.parse(result.stdout));
  assert.deepEqual(
    failureExceptionSchema.options.filter((name) => name !== "other"),
    allowed.exceptions,
  );
  assert.deepEqual(
    readFamilySchema.options.filter((name) => name !== "other"),
    allowed.families,
  );
  const valid = {
    event: "rails_task_failed",
    code: "RAILS_TASK_BOOTSTRAP_INVALID",
    stage: "read",
    elapsed_ms: 0,
    fact_family: "users",
    exception_class: "other",
  };
  assert.equal(taskFailureSchema.safeParse(valid).success, true);
  for (const value of [
    { ...valid, exception_class: "not_allowlisted" },
    { ...valid, fact_family: "not_allowlisted" },
    { ...valid, fact_family: "none" },
    { ...valid, exception_class: undefined },
    { ...valid, fact_family: undefined },
    { ...valid, stage: "not_allowlisted" },
    { ...valid, extra: true },
  ])
    assert.equal(taskFailureSchema.safeParse(value).success, false);
  for (const stage of ["input", "boot", "encode", "transport"]) {
    assert.equal(
      taskFailureSchema.safeParse({ ...valid, stage, fact_family: "none" }).success,
      true,
    );
    assert.equal(taskFailureSchema.safeParse({ ...valid, stage }).success, false);
    assert.equal(
      taskFailureSchema.safeParse({
        ...valid,
        stage,
        fact_family: "none",
        exception_class: "not_allowlisted",
      }).success,
      false,
    );
  }
  console.log(
    JSON.stringify({
      event: "rails_failure_schema_allowlist_proof",
      exceptionValues: allowed.exceptions.length + 1,
      readFamilyValues: allowed.families.length + 1,
      invalidValuesRejected: true,
      matchesRubyAllowlists: true,
    }),
  );
});
void test("current Rails evidence reproduces committed golden payload and sealed bytes with fixed clock and nonce", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const fixture = fileURLToPath(new URL("fixtures/erasure-cb/", import.meta.url));
  const sha = z.string().regex(/^[a-f0-9]{64}$/);
  // These commitments came from the reviewed parent/head differential. History
  // belongs in review evidence, never in this shallow-checkout-compatible test.
  const byteGolden = z
    .object({
      version: z.literal(1),
      provenance: z
        .object({
          revision: z.string().regex(/^[a-f0-9]{40}$/),
          kind: z.literal("review-evidence-parent-differential"),
        })
        .strict(),
      clock: z.string().datetime(),
      nonceByteHex: z.string().regex(/^[a-f0-9]{2}$/),
      inputs: z
        .object({ normalizationVectorsSha256: sha, candidatesSha256: sha, authoritySha256: sha })
        .strict(),
      expected: z
        .object({ payloadSha256: sha, sealedSha256: sha, sealedBytes: z.number().int().positive() })
        .strict(),
    })
    .strict()
    .parse(JSON.parse(await readFile(path.join(fixture, "rails-evidence-golden.json"), "utf8")));
  await sequence(
    [
      ["normalization-vectors.json", byteGolden.inputs.normalizationVectorsSha256],
      ["candidates.json", byteGolden.inputs.candidatesSha256],
      ["authority.json", byteGolden.inputs.authoritySha256],
    ],
    async ([name, expected]) => {
      assert.ok(name && expected);
      assert.equal(transportSha(await readFile(path.join(fixture, name))), expected);
    },
  );
  const vectors = z
    .object({ key: z.string() })
    .parse(JSON.parse(await readFile(path.join(fixture, "normalization-vectors.json"), "utf8")));
  const dir = await mkdtemp(
    path.join(process.env["TMPDIR"] ?? path.join(homedir(), ".cache"), "rails-golden-"),
  );
  const out = path.join(dir, "sealed"),
    payload = path.join(dir, "payload"),
    originalSeal = path.join(dir, "original-seal");
  const script = [
    "require 'time'; require " +
      JSON.stringify(path.join(root, "scripts/rails-erasure-cb-support.rb")),
    "golden_clock = Time.iso8601(ENV.fetch('GOLDEN_CLOCK')); Time.define_singleton_method(:now) { golden_clock }",
    "OpenSSL::Random.define_singleton_method(:random_bytes) { |size| [ENV.fetch('GOLDEN_NONCE_HEX')].pack('H*') * size }",
    "module ErasureCbSupport; class << self; alias_method :golden_original_seal, :seal; def seal(payload, key); bytes = golden_original_seal(payload, key); File.binwrite(ENV.fetch('GOLDEN_PAYLOAD'), JSON.generate(payload)); File.binwrite(ENV.fetch('GOLDEN_SEAL'), bytes); bytes; end; end; end",
    "require " + JSON.stringify(path.join(fixture, "rails-runner.rb")),
    "load " + JSON.stringify(path.join(root, "scripts/rails-erasure-cb-evidence.rb")),
  ].join("\n");
  const result = await run("ruby", ["-e", script], {
    cwd: root,
    env: {
      ...process.env,
      ERASURE_FIXTURE_MODELS_ONLY: "1",
      ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
      ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: pair.publicKey,
      ERASURE_CANDIDATE_FILE: path.join(fixture, "candidates.json"),
      ERASURE_DATE_AUTHORITY_FILE: path.join(fixture, "authority.json"),
      ERASURE_DATE_AUTHORITY_SHA256: byteGolden.inputs.authoritySha256,
      ERASURE_RAILS_EVIDENCE_OUT: out,
      GOLDEN_CLOCK: byteGolden.clock,
      GOLDEN_NONCE_HEX: byteGolden.nonceByteHex,
      GOLDEN_PAYLOAD: payload,
      GOLDEN_SEAL: originalSeal,
    },
  });
  assert.equal(result.stderr, "");
  const sealedBytes = await readFile(out, "utf8");
  const payloadSha256 = transportSha(await readFile(payload));
  const sealedSha256 = transportSha(sealedBytes);
  assert.equal(payloadSha256, byteGolden.expected.payloadSha256);
  assert.equal(sealedSha256, byteGolden.expected.sealedSha256);
  assert.equal(Buffer.byteLength(sealedBytes), byteGolden.expected.sealedBytes);
  assert.equal(sealedBytes, await readFile(originalSeal, "utf8"));
  assert.equal(
    decryptTransport(transportLineFromCapture(result.stdout), pair.privateKey).toString(),
    sealedBytes,
  );
  console.log(
    JSON.stringify({
      event: "rails_golden_byte_proof",
      provenance: byteGolden.provenance,
      clock: byteGolden.clock,
      nonceInjection: "test process only; fixture byte repeated N times",
      payloadSha256,
      sealedSha256,
      sealedBytes: Buffer.byteLength(sealedBytes),
      payloadMatchesGolden: true,
      sealedMatchesGolden: true,
      originalSealIdentical: true,
      evidenceFileIdentical: true,
    }),
  );
});
