import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { openPlan } from "./erasure-cb-pass";
import { railsEvidenceSchema } from "./erasure-cb-evidence";
import { decryptTransport, transportLineFromCapture } from "./erasure-cb-transport";
import { sha, publicReceipt } from "./erasure-cb-model";
import { fixture, planFixture } from "./erasure-cb-preaxiom.fixtures";
import { sequence } from "./erasure-cb-sequence";
import { axiomAuthoritySchema } from "./erasure-cb-authority-contract";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import { fixtureCustodyRecord, fixtureCustodyBytes } from "./fixtures/erasure-cb/custody-authority";
import { fixtureAuthority } from "./fixtures/erasure-cb/completed-authority";

const run = promisify(execFile);
const file = (name: string) =>
  fileURLToPath(new URL(`./fixtures/erasure-cb/${name}`, import.meta.url));
const recipient = generateKeyPairSync("rsa", {
  modulusLength: 3072,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
void test("actual Ruby retains dangling own-login identities and the plan holds their collision", async () => {
  const vectors = z
    .object({ key: z.string() })
    .parse(JSON.parse(await readFile(file("normalization-vectors.json"), "utf8")));
  const email = "original@example.invalid",
    hmac = await suppressionHmac(email, vectors.key);
  const base = z
    .record(z.string(), z.array(z.record(z.string(), z.unknown())))
    .parse(JSON.parse(await readFile(file("rails-models.json"), "utf8")));
  const owner = base["User"]?.find((row) => row["id"] === 2);
  assert.ok(owner);
  Object.assign(owner, {
    email: "user_2_abcdef12@example.com",
    first_name: null,
    last_name: null,
    can_contact: false,
  });
  const dir = await mkdtemp(`${process.env["TMPDIR"] ?? tmpdir()}/preaxiom-dangling-`);
  const candidateBytes = await readFile(file("candidates.json"), "utf8"),
    candidates = z.object({ hmacs: z.array(z.string()) }).parse(JSON.parse(candidateBytes));
  const clocklessAuthority = fixtureAuthority({
      candidateBytes,
      candidateCount: candidates.hmacs.length,
      records: [],
    }),
    authorityPath = `${dir}/clockless-authority.json`;
  await writeFile(authorityPath, clocklessAuthority, { mode: 0o600, flag: "wx" });
  await sequence(
    ["clean", "dangling-owner", "dangling-contact", "ownerless-contact"] as const,
    async (kind) => {
      const models = structuredClone(base),
        optouts = models["Mailkick::OptOut"];
      assert.ok(optouts);
      optouts.push({
        active: true,
        list: null,
        email,
        email_hmac: hmac,
        created_at: "2022-01-01T00:00:00Z",
        user_type: "User",
        user_id: 2,
      });
      if (kind === "dangling-owner")
        optouts.push({
          active: true,
          list: null,
          email,
          email_hmac: hmac,
          created_at: "2022-01-01T00:00:00Z",
          user_type: "User",
          user_id: 999,
        });
      else if (kind === "dangling-contact" || kind === "ownerless-contact") {
        optouts.push({
          active: true,
          list: null,
          email,
          email_hmac: hmac,
          created_at: "2022-01-01T00:00:00Z",
          user_type: "Contact",
          user_id: 999,
        });
        if (kind === "ownerless-contact") models["Contact"]?.push({ id: 999, user_id: null });
      }
      const modelPath = `${dir}/models-${kind}.json`,
        output = `${dir}/sealed-${kind}`;
      await writeFile(modelPath, JSON.stringify(models), { mode: 0o600, flag: "wx" });
      const result = await run("ruby", [file("rails-runner.rb")], {
        env: {
          ...process.env,
          ERASURE_FIXTURE_RAISE: "0",
          ERASURE_FIXTURE_MODELS: modelPath,
          ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
          EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
          ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
          ERASURE_CANDIDATE_FILE: file("candidates.json"),
          ERASURE_DATE_AUTHORITY_FILE: authorityPath,
          ERASURE_DATE_AUTHORITY_SHA256: sha(clocklessAuthority),
          ERASURE_RAILS_EVIDENCE_OUT: output,
        },
      });
      const facts = railsEvidenceSchema.parse(
        openPlan(
          decryptTransport(
            transportLineFromCapture(result.stdout),
            recipient.privateKey,
          ).toString(),
          vectors.key,
          "rails-evidence",
        ),
      );
      const evidence = facts.facts.find((fact) => fact.hmac === hmac)?.evidence;
      assert.ok(evidence);
      assert.equal(evidence.erasureAt, null);
      assert.equal(evidence.preAxiomReadComplete, true);
      assert.equal(evidence.preAxiomUnresolvedBindings, kind === "clean" ? 0 : 1);
      if (kind === "dangling-owner")
        assert.ok(
          evidence.preAxiomBindings?.some((binding) => binding.railsUserId === "999"),
          "unresolvable identity must not disappear",
        );
      const input = await fixture();
      input.hmac = hmac;
      input.facts = evidence;
      const user = input.snapshot["egghead_User"]?.[0],
        tombstone = input.snapshot["egghead_ErasureSuppression"]?.[0];
      assert.ok(user && tombstone);
      Object.assign(user, { email, legacyRailsUserId: "2", fields: '{"legacyRailsUserId":"2"}' });
      tombstone["hmac"] = hmac;
      const plan = await planFixture(input, vectors.key);
      assert.equal(plan.candidates[0]?.group === "delete", kind === "clean");
      if (kind !== "clean") {
        const reason = kind === "dangling-owner" ? "AUTHORITY_SOURCE_CONFLICT" : "binding_unclear";
        assert.equal(plan.candidates[0]?.holdReason, reason);
        assert.deepEqual(
          publicReceipt({ plan, key: vectors.key, source: "fixture", schema: "fixture", asOf: 0 })
            .holdReasons,
          { [reason]: 1 },
        );
      }
    },
  );
});

void test("actual Ruby sealed binding facts use own opt-out HMAC after scramble, distinguish contacts and count live twins", async () => {
  const vectors = z
    .object({ key: z.string() })
    .parse(JSON.parse(await readFile(file("normalization-vectors.json"), "utf8")));
  const original = "original@example.invalid";
  const hmac = await suppressionHmac(original, vectors.key);
  const base = z
    .record(z.string(), z.array(z.record(z.string(), z.unknown())))
    .parse(JSON.parse(await readFile(file("rails-models.json"), "utf8")));
  const user = base["User"]?.find((row) => row["id"] === 2);
  assert.ok(user);
  Object.assign(user, {
    email: "user_2_abcdef12@example.com",
    first_name: null,
    last_name: null,
    can_contact: false,
  });
  const dir = await mkdtemp(`${process.env["TMPDIR"] ?? tmpdir()}/preaxiom-ruby-`);
  await sequence([false, true], async (twin) => {
    const models = structuredClone(base);
    const subscription = models["AccountSubscription"]?.[0];
    assert.ok(subscription);
    subscription["created_at"] = null;
    subscription["status"] = twin ? "trialing" : "canceled";
    // Rails has both spellings.
    const over = { ...subscription, created_at: "2021-01-01T00:00:00Z", status: "cancelled" };
    models["AccountSubscription"]?.push(over);
    models["Mailkick::OptOut"]?.push({
      active: true,
      list: null,
      email: "user_2_abcdef12@example.com",
      email_hmac: hmac,
      created_at: "2022-01-01T00:00:00Z",
      user_type: "User",
      user_id: 2,
    });
    if (twin)
      models["User"]?.push({
        id: 3,
        email: original,
        first_name: null,
        last_name: null,
        can_contact: true,
        current_sign_in_at: "2026-12-01T00:00:00Z",
        last_sign_in_at: "2026-12-01T00:00:00Z",
        created_at: "2020-01-01T00:00:00Z",
        stripe_customer_id: "cus_newer",
      });
    if (twin)
      models["Subscription"]?.push({
        user_id: 3,
        stripe_id: "cus_newer",
        stripe_subscription_id: "sub_newer",
        created_at: "2026-12-01T00:00:00Z",
        cancelled_on: null,
        state: "active",
      });
    const modelPath = `${dir}/models-${twin}.json`,
      output = `${dir}/sealed-${twin}`;
    await writeFile(modelPath, JSON.stringify(models), { mode: 0o600, flag: "wx" });
    const result = await run("ruby", [file("rails-runner.rb")], {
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
      },
    });
    assert.equal(result.stderr, "");
    assert.ok(
      result.stdout
        .trim()
        .split("\n")
        .every((line) => Buffer.byteLength(line) + 1 <= 150_000),
    );
    assert.equal(result.stdout.includes(original), false);
    const sealed = decryptTransport(
      transportLineFromCapture(result.stdout),
      recipient.privateKey,
    ).toString();
    assert.equal(sealed, await readFile(output, "utf8"));
    const facts = railsEvidenceSchema.parse(openPlan(sealed, vectors.key, "rails-evidence"));
    const evidence = facts.facts.find((fact) => fact.hmac === hmac)?.evidence;
    assert.ok(evidence);
    assert.deepEqual(evidence.preAxiomBindings, [
      {
        railsUserId: "2",
        optOutSource: "contact",
        scrambled: true,
        namesClear: true,
        canContact: false,
        otherLiveUsers: twin ? 1 : 0,
      },
      {
        railsUserId: "2",
        optOutSource: "login",
        scrambled: true,
        namesClear: true,
        canContact: false,
        otherLiveUsers: twin ? 1 : 0,
      },
    ]);
    // The deleted account's facts stand alone; the newer one is only named and dated.
    assert.equal(evidence.ownRailsUserId, twin ? "2" : undefined);
    assert.deepEqual(
      evidence.newerRailsAccounts,
      twin
        ? [{ railsUserId: "3", createdAt: "2020-01-01T00:00:00.000Z", neverUsed: false }]
        : undefined,
    );
    assert.equal(evidence.railsUserCount, twin ? 2 : 1);
    assert.deepEqual(evidence.customerIds, ["cus_account"]);
    assert.deepEqual(evidence.subscriptionIds, ["sub_account"]);
    assert.equal(evidence.userCreatedAt, "2020-02-01T00:00:00.000Z");
    assert.equal(evidence.lastSignInAt, null);
    assert.equal(evidence.resolvedRailsUserId, twin ? null : "2");
    assert.equal(evidence.preAxiomReadComplete, true);
    assert.equal(evidence.coverage, "partial"); // Missing temporal date, not a partial DB read.
    assert.equal(evidence.preAxiomLiveSubscriptions, twin ? 1 : 0);
    assert.deepEqual(
      evidence.subscriptions.map((plan) => plan.live),
      [false],
    );
    const bindings = JSON.stringify(evidence.preAxiomBindings);
    assert.equal(bindings.includes("@"), false);
    const tampered = JSON.parse(sealed);
    const envelope = z
      .object({ iv: z.string(), tag: z.string(), ciphertext: z.string() })
      .parse(tampered);
    assert.throws(() =>
      openPlan(JSON.stringify({ ...envelope, tag: "0".repeat(32) }), vectors.key, "rails-evidence"),
    );
  });
  const axiom = axiomAuthoritySchema.parse(
    JSON.parse(await readFile(file("authority.json"), "utf8")),
  );
  const event = axiom.records[0];
  assert.ok(event);
  await sequence(["emitted-completion", "readback-upper-bound"] as const, async (basis) => {
    const erasedAt = new Date(Date.parse(event.erasedAt) + 86_400_000).toISOString();
    const custody = fixtureCustodyBytes([
      fixtureCustodyRecord(event.hmac, {
        completionBasis: basis,
        erasedAt,
        completedAt: basis === "emitted-completion" ? erasedAt : null,
        checksCompletedAt: new Date(Date.parse(erasedAt) + 7_200_000).toISOString(),
      }),
    ]);
    const mixed = mergeCustodyAuthority({
      axiom,
      candidateBytes: await readFile(file("candidates.json"), "utf8"),
      custodyBytes: custody,
      custodySha256: sha(custody),
    });
    const authorityPath = `${dir}/${basis}-authority.json`,
      output = `${dir}/${basis}.sealed`;
    await writeFile(authorityPath, mixed.authorityBytes, { mode: 0o600, flag: "wx" });
    const result = await run("ruby", [file("rails-runner.rb")], {
      env: {
        ...process.env,
        ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
        ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
        ERASURE_CANDIDATE_FILE: file("candidates.json"),
        ERASURE_DATE_AUTHORITY_FILE: authorityPath,
        ERASURE_DATE_AUTHORITY_SHA256: sha(mixed.authorityBytes),
        ERASURE_RAILS_EVIDENCE_OUT: output,
      },
    });
    const facts = railsEvidenceSchema.parse(
      openPlan(
        decryptTransport(transportLineFromCapture(result.stdout), recipient.privateKey).toString(),
        vectors.key,
        "rails-evidence",
      ),
    );
    const evidence = facts.facts.find((row) => row.hmac === event.hmac)?.evidence;
    assert.ok(evidence);
    assert.equal(evidence.erasureAt, null);
    assert.equal(evidence.authorityConflict, basis === "emitted-completion");
    assert.equal(evidence.custodyUnresolvedUpperBound, basis === "readback-upper-bound");
  });
  const failedReadOut = `${dir}/failed-read.sealed`;
  await assert.rejects(
    run("ruby", [file("rails-runner.rb")], {
      env: {
        ...process.env,
        ERASURE_FIXTURE_RAISE: "1",
        ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
        EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
        ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
        ERASURE_CANDIDATE_FILE: file("candidates.json"),
        ERASURE_DATE_AUTHORITY_FILE: file("authority.json"),
        ERASURE_DATE_AUTHORITY_SHA256: sha(await readFile(file("authority.json"), "utf8")),
        ERASURE_RAILS_EVIDENCE_OUT: failedReadOut,
      },
    }),
    (error: unknown) => {
      const result = z.object({ stdout: z.string(), stderr: z.string() }).parse(error);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /RAILS_READ_OR_AUTHORITY_INVALID/);
      return true;
    },
  );
  await assert.rejects(readFile(failedReadOut));
  const oversized = structuredClone(base);
  for (let id = 100; id < 1100; id++) {
    oversized["User"]?.push({
      id,
      email: `user_${id}_abcdef12@example.com`,
      first_name: null,
      last_name: null,
      can_contact: false,
      current_sign_in_at: null,
      last_sign_in_at: null,
      created_at: "2020-01-01T00:00:00Z",
      stripe_customer_id: null,
    });
    oversized["Mailkick::OptOut"]?.push({
      active: true,
      list: null,
      email: `user_${id}_abcdef12@example.com`,
      email_hmac: hmac,
      created_at: "2022-01-01T00:00:00Z",
      user_type: "User",
      user_id: id,
    });
  }
  const oversizedPath = `${dir}/oversized-models.json`,
    oversizedOut = `${dir}/oversized.sealed`;
  await writeFile(oversizedPath, JSON.stringify(oversized), { mode: 0o600, flag: "wx" });
  const oversizedResult = await run("ruby", [file("rails-runner.rb")], {
    env: {
      ...process.env,
      ERASURE_FIXTURE_MODELS: oversizedPath,
      ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: vectors.key,
      ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
      ERASURE_CANDIDATE_FILE: file("candidates.json"),
      ERASURE_DATE_AUTHORITY_FILE: file("authority.json"),
      ERASURE_DATE_AUTHORITY_SHA256: sha(await readFile(file("authority.json"), "utf8")),
      ERASURE_RAILS_EVIDENCE_OUT: oversizedOut,
    },
  });
  // The authorized chunk protocol replaces the obsolete whole-envelope rejection.
  assert.equal(oversizedResult.stderr, "");
  const oversizedEnvelope = transportLineFromCapture(oversizedResult.stdout);
  assert.ok(Buffer.byteLength(oversizedEnvelope) > 150_000);
  const oversizedLines = oversizedResult.stdout.trimEnd().split("\n");
  assert.ok(oversizedLines.length >= 3);
  assert.ok(oversizedLines.every((line) => Buffer.byteLength(line) + 1 <= 150_000));
  const oversizedSealed = decryptTransport(oversizedEnvelope, recipient.privateKey).toString();
  assert.equal(oversizedSealed, await readFile(oversizedOut, "utf8"));
  const oversizedFacts = railsEvidenceSchema.parse(
    openPlan(oversizedSealed, vectors.key, "rails-evidence"),
  );
  const oversizedEvidence = oversizedFacts.facts.find((fact) => fact.hmac === hmac)?.evidence;
  assert.ok(oversizedEvidence?.preAxiomReadComplete);
  const bindingIds = new Set(
    oversizedEvidence.preAxiomBindings?.map((binding) => binding.railsUserId),
  );
  assert.ok(
    Array.from({ length: 1000 }, (_, index) => String(index + 100)).every((id) =>
      bindingIds.has(id),
    ),
  );
});
