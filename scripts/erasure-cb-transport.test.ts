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
function golden(file: string) {
  return readFile(new URL("fixtures/erasure-cb/v2-golden/" + file, import.meta.url), "utf8");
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
      records: authority.records.map(({ hmac, erasedAt, source }) => ({
        hmac,
        erasedAt,
        source,
        completedAt: erasedAt,
      })),
    },
  ])
    assert.throws(() => sealTaskInput({ ...input, authorityBytes: JSON.stringify(invalid) }));
});
void test("Node and the real Ruby exporter reject the same malformed authority files without output", async (t) => {
  const input = handoff();
  const authority = parseCompletedAuthority(input.authorityBytes);
  const record = authority.records[0];
  assert.ok(record);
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
      bytes: input.authorityBytes.replace('  "version": 2\n}', '  "version": 1, "version": 2\n}'),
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
void test("Node and Ruby v2 bytes match immutable collector, empty and populated goldens from 31a25a9", async () => {
  const provenance = z
    .object({
      baseRevision: z.literal("31a25a94018f87231121a1b02ebd674fe9ef7e73"),
      files: z.record(z.string(), z.string()),
    })
    .parse(JSON.parse(await golden("provenance.json")));
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? homedir(), "erasure-v2-golden-"));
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
    /TRANSPORT_ENVELOPE_LINE_COUNT_INVALID/,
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
void test("ECS bootstrap runs the exact reviewed command, suppresses boot noise, and local decrypt writes only sealed bytes", async () => {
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
  await writeFile(
    path.join(dir, "config/environment.rb"),
    "puts 'fixture_private_boot';STDOUT.puts 'fixture_private_direct';STDERR.puts 'fixture_private_stderr';raise 'read_only_boot' unless ENV.fetch('PGOPTIONS').end_with?('default_transaction_read_only=on');require " +
      JSON.stringify(fileURLToPath(new URL("rails-runner.rb", fixture))),
    { mode: 0o600 },
  );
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
  assert.match(produced.stdout, /^[A-Za-z0-9+/]+=*\n$/);
  assert.equal(produced.stderr, "");
  const sealed = decryptTransport(produced.stdout, pair.privateKey);
  const facts = railsEvidenceSchema.parse(
    openPlan(sealed.toString(), vectors.key, "rails-evidence"),
  );
  assert.equal(facts.candidateSha256, transportSha(candidateBytes));
  assert.equal(facts.erasureAuthoritySha256, transportSha(authorityBytes));
  assert.equal(facts.facts.length, 3);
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
      assert.match(failed.stderr, /RAILS_BUNDLE_FETCH_OR_SHA_INVALID/);
      assert.equal(failed.stderr.includes("fixture_private"), false);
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
      assert.match(failed.stderr, /RAILS_BUNDLE_FETCH_OR_SHA_INVALID/);
      return true;
    },
  );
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
void test("capture selects exactly one structural envelope line and never joins profile noise or fragments", () => {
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
  assert.equal(
    transportLineFromCapture('{"profile":"noise"}\nBundler warning\n' + line + "\nmore noise\n"),
    line,
  );
  assert.equal(
    transportLineFromCapture(
      JSON.stringify({
        events: [
          { message: "profile noise" },
          { message: line + "\n" },
          { message: "bundler warning" },
        ],
      }),
    ),
    line,
  );
  assert.throws(
    () => transportLineFromCapture("noise only"),
    /TRANSPORT_ENVELOPE_LINE_COUNT_INVALID/,
  );
  assert.throws(
    () => transportLineFromCapture(line + "\n" + line),
    /TRANSPORT_ENVELOPE_LINE_COUNT_INVALID/,
  );
  assert.throws(
    () =>
      transportLineFromCapture(
        JSON.stringify({
          events: [
            { message: line.slice(0, line.length / 2) },
            { message: line.slice(line.length / 2) },
          ],
        }),
      ),
    /TRANSPORT_ENVELOPE_LINE_COUNT_INVALID/,
  );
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
