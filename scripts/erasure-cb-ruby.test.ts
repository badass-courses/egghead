import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { decryptTransport, transportLineFromCapture } from "./erasure-cb-transport";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { openPlan } from "./erasure-cb-pass";
import { railsEvidenceSchema } from "./erasure-cb-evidence";
import { sha } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";

const run = promisify(execFile);
const PAID_UNTIL = "2023-05-07T06:30:00Z";
const recipient = generateKeyPairSync("rsa", {
  modulusLength: 3072,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const root = new URL("./fixtures/erasure-cb/", import.meta.url);
const file = (name: string) => fileURLToPath(new URL(name, root));
void test("Ruby production key, legacy fallback, equality and conflict refusal", async () => {
  const synthetic = "synthetic-env-resolution-key";
  await sequence(
    [
      { ERASURE_SUPPRESSION_HMAC_KEY: synthetic, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: undefined },
      { ERASURE_SUPPRESSION_HMAC_KEY: undefined, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: synthetic },
      { ERASURE_SUPPRESSION_HMAC_KEY: synthetic, EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: synthetic },
    ],
    async (names) => {
      const result = await run(
        "ruby",
        [
          "-r",
          fileURLToPath(new URL("rails-erasure-cb-support.rb", import.meta.url)),
          "-e",
          "puts Digest::SHA256.hexdigest(ErasureCbSupport.suppression_key)",
        ],
        { env: { ...process.env, ...names } },
      );
      assert.equal(result.stdout.trim(), sha(synthetic));
      assert.equal(result.stderr, "");
    },
  );
});
const vectorsSchema = z.object({
  key: z.string(),
  cases: z.array(z.object({ input: z.string(), normalized: z.string(), hmac: z.string() })),
});
void test("shared Ruby/Node normalization vectors preserve plus tags, Unicode and Ruby strip semantics", async () => {
  const vectors = vectorsSchema.parse(
    JSON.parse(await readFile(file("normalization-vectors.json"), "utf8")),
  );
  await sequence(vectors.cases, async (row) => {
    assert.equal(normalizeSuppressionEmail(row.input), row.normalized);
    assert.equal(await suppressionHmac(row.input, vectors.key), row.hmac);
  });
});
void test("actual Ruby exporter runs read-only model fixture and Node opens its live and committed sealed bytes", async () => {
  await sequence(
    [
      "rails-erasure-cb-evidence.rb",
      "rails-erasure-cb-support.rb",
      "fixtures/erasure-cb/rails-runner.rb",
    ],
    async (name) => {
      const syntax = await run("ruby", ["-c", fileURLToPath(new URL(name, import.meta.url))]);
      assert.match(syntax.stdout, /Syntax OK/);
    },
  );
  const vectors = vectorsSchema.parse(
    JSON.parse(await readFile(file("normalization-vectors.json"), "utf8")),
  );
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "cb-erasure-ruby-"));
  const env = {
    ...process.env,
    ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
    ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
    ERASURE_CANDIDATE_FILE: file("candidates.json"),
    ERASURE_DATE_AUTHORITY_FILE: file("authority.json"),
    ERASURE_DATE_AUTHORITY_SHA256: sha(await readFile(file("authority.json"), "utf8")),
    ERASURE_RAILS_EVIDENCE_OUT: path.join(dir, "rails.sealed"),
    ERASURE_FIXTURE_RAISE: "0",
  };
  const result = await run("ruby", [file("rails-runner.rb")], { env });
  assert.equal(result.stderr, "");
  assert.ok(result.stdout.includes('"rails_evidence_transport"'));
  assert.equal(result.stdout.includes("example.invalid"), false);
  assert.equal(
    decryptTransport(transportLineFromCapture(result.stdout), recipient.privateKey).toString(),
    await readFile(env.ERASURE_RAILS_EVIDENCE_OUT, "utf8"),
  );
  await sequence(
    [
      { ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: undefined },
      { ERASURE_SUPPRESSION_HMAC_KEY: "different-synthetic-key" },
    ],
    async (invalid) => {
      await assert.rejects(
        run("ruby", [file("rails-runner.rb")], {
          env: { ...env, ...invalid, ERASURE_RAILS_EVIDENCE_OUT: path.join(dir, "invalid.sealed") },
        }),
        (error: unknown) => {
          const failure = z.object({ stdout: z.string(), stderr: z.string() }).parse(error);
          assert.equal(failure.stdout, "");
          assert.match(failure.stderr, /RAILS_READ_OR_AUTHORITY_INVALID/);
          assert.equal(failure.stderr.includes("different-synthetic-key"), false);
          return true;
        },
      );
    },
  );
  const fresh = railsEvidenceSchema.parse(
    openPlan(await readFile(env.ERASURE_RAILS_EVIDENCE_OUT, "utf8"), vectors.key, "rails-evidence"),
  );
  const committed = railsEvidenceSchema.parse(
    openPlan(await readFile(file("ruby-sealed.json"), "utf8"), vectors.key, "rails-evidence"),
  );
  // Old sealed v2 evidence remains readable; new capture adds authenticated,
  // address-free binding facts without changing the existing financial facts.
  assert.deepEqual(
    fresh.facts.map((fact) => ({
      ...fact,
      evidence: Object.fromEntries(
        Object.entries({
          ...fact.evidence,
          purchases: fact.evidence.purchases.map(({ chargeId: _new, ...purchase }) => purchase),
          subscriptions: fact.evidence.subscriptions.map(({ createdAt, live }) => ({
            createdAt,
            live,
          })),
        }).filter(
          ([name]) =>
            ![
              "preAxiomBindings",
              "preAxiomReadComplete",
              "preAxiomUnresolvedBindings",
              "preAxiomLiveSubscriptions",
              "resolvedRailsUserId",
              "railsUserCount",
              "authoritySource",
              "firstDeletionStartedAt",
              "lastDeletionCompletedAt",
              "loginAtAddress",
              "onlyOwnScrambledAddress",
              "previousSignInAt",
              "sameSignInIp",
              "activityAfterDeletion",
              "authorityConflict",
              "custodyUnresolvedUpperBound",
            ].includes(name),
        ),
      ),
    })),
    committed.facts,
  );
  assert.equal(committed.candidateSha256, fresh.candidateSha256);
  // The committed bytes were sealed with the date file of their own time.
  assert.equal(
    committed.erasureAuthoritySha256,
    sha(await readFile(file("authority-v2.json"), "utf8")),
  );
  assert.equal(fresh.candidateSha256, sha(await readFile(file("candidates.json"), "utf8")));
  assert.equal(fresh.facts.length, 3);
  assert.equal(fresh.facts.filter((fact) => fact.evidence.coverage === "complete").length, 2);
  const direct = fresh.facts.find((fact) => fact.evidence.customerIds.includes("cus_direct"));
  assert.ok(direct);
  assert.deepEqual(direct.evidence.subscriptionIds, ["sub_legacy"]);
  assert.equal(direct.evidence.purchases[0]?.selfInitiated, true);
  assert.equal(direct.evidence.purchases[0]?.unrefunded, false);
  assert.equal(direct.evidence.purchases[0]?.chargeId, "ch_course");
  const contact = fresh.facts.find((fact) => fact.evidence.customerIds.includes("cus_account"));
  assert.ok(contact);
  assert.equal(contact.evidence.coverage, "complete");
  assert.deepEqual(contact.evidence.subscriptionIds, ["sub_account"]);
  assert.equal(contact.evidence.purchases[0]?.selfInitiated, false);
  assert.equal(
    contact.evidence.purchases[0]?.chargeId,
    undefined,
    "a gift is somebody else's charge",
  );
  assert.equal(fresh.facts.filter((fact) => fact.evidence.erasureAt === null).length, 1);
  await assert.rejects(
    run("ruby", [file("rails-runner.rb")], {
      env: {
        ...env,
        ERASURE_FIXTURE_RAISE: "1",
        ERASURE_RAILS_EVIDENCE_OUT: path.join(dir, "failure.sealed"),
      },
    }),
    (error: unknown) => {
      const parsed = z.object({ stderr: z.string() }).parse(error);
      assert.match(parsed.stderr, /RAILS_READ_OR_AUTHORITY_INVALID/);
      assert.equal(parsed.stderr.includes("fixture_private_association_error"), false);
      assert.equal(parsed.stderr.includes("logger_not_restored"), false);
      return true;
    },
  );
});

void test("every plan says whether Stripe has it, and until when it was paid", async () => {
  const vectors = vectorsSchema.parse(
    JSON.parse(await readFile(file("normalization-vectors.json"), "utf8")),
  );
  const models = z
    .record(z.string(), z.array(z.record(z.string(), z.unknown())))
    .parse(JSON.parse(await readFile(file("rails-models.json"), "utf8")));
  const createdAt = "2021-06-01T00:00:00Z";
  models["AccountSubscription"]?.push(
    ...["sub_gift_not_in_stripe_0a1b", "sub_not_in_stripe", "cus_not_in_stripe_0a1b"].map((id) => ({
      account_id: 8,
      stripe_subscription_id: id,
      created_at: createdAt,
      status: "active",
      current_period_end: id === "sub_not_in_stripe" ? null : Date.parse(PAID_UNTIL) / 1000,
    })),
  );
  // The later of the two, and the day itself still counts.
  const until = [
    { currentPeriodEnd: "2023-05-06", expires_on: "2023-05-06T08:00:00Z" },
    { currentPeriodEnd: "2023-05-05", expires_on: PAID_UNTIL },
    { currentPeriodEnd: null, expires_on: PAID_UNTIL },
    {},
  ];
  models["Subscription"]?.push(
    ...until.map((dates) =>
      Object.assign(dates, {
        user_id: 1,
        stripe_id: null,
        stripe_subscription_id: null,
        created_at: createdAt,
        cancelled_on: null,
        state: "active",
      }),
    ),
  );
  const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? tmpdir(), "cb-erasure-gift-"));
  const modelPath = path.join(dir, "models.json");
  const output = path.join(dir, "rails.sealed");
  await writeFile(modelPath, JSON.stringify(models), { mode: 0o600, flag: "wx" });
  await run("ruby", [file("rails-runner.rb")], {
    env: {
      ...process.env,
      ERASURE_FIXTURE_MODELS: modelPath,
      ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
      ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
      ERASURE_CANDIDATE_FILE: file("candidates.json"),
      ERASURE_DATE_AUTHORITY_FILE: file("authority.json"),
      ERASURE_DATE_AUTHORITY_SHA256: sha(await readFile(file("authority.json"), "utf8")),
      ERASURE_RAILS_EVIDENCE_OUT: output,
      ERASURE_FIXTURE_RAISE: "0",
    },
  });
  const { facts } = railsEvidenceSchema.parse(
    openPlan(await readFile(output, "utf8"), vectors.key, "rails-evidence"),
  );
  const at = (customer: string) =>
    facts.find((fact) => fact.evidence.customerIds.includes(customer))?.evidence;
  assert.deepEqual(at("cus_account")?.subscriptionIds, ["sub_account"]);
  assert.deepEqual(at("cus_direct")?.subscriptionIds, ["sub_legacy"]);
  // Stripe can't answer for the made-up ones. Rails still says that they run.
  assert.equal(at("cus_account")?.subscriptions.filter((plan) => plan.live).length, 3);
  assert.equal(at("cus_account")?.preAxiomLiveSubscriptions, 3);
  assert.equal(at("cus_direct")?.subscriptions.filter((plan) => plan.live).length, 5);
  // How long they were paid for, as nobody else can say it. A real one names its id.
  const plans = (customer: string) =>
    at(customer)?.subscriptions.map(({ stripeId, paidUntil }) => [stripeId, paidUntil]);
  assert.deepEqual(plans("cus_account"), [
    ["sub_account", null],
    [null, "2023-05-07T06:30:00.000Z"],
    [null, null],
    [null, "2023-05-07T06:30:00.000Z"],
  ]);
  assert.deepEqual(plans("cus_direct"), [
    ["sub_legacy", null],
    [null, "2023-05-07T00:00:00.000Z"],
    [null, "2023-05-07T06:30:00.000Z"],
    [null, "2023-05-07T06:30:00.000Z"],
    [null, null],
  ]);
});
