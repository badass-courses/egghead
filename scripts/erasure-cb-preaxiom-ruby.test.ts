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
import { decryptTransport } from "./erasure-cb-transport";
import { sha } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";
import { axiomAuthoritySchema } from "./erasure-cb-authority-contract";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import { fixtureCustodyRecord, fixtureCustodyBytes } from "./fixtures/erasure-cb/custody-authority";

const run = promisify(execFile);
const file = (name: string) =>
  fileURLToPath(new URL(`./fixtures/erasure-cb/${name}`, import.meta.url));
const recipient = generateKeyPairSync("rsa", {
  modulusLength: 3072,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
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
    models["Mailkick::OptOut"]?.push({
      active: true,
      list: null,
      email: "user_2_abcdef12@example.com",
      email_hmac: hmac,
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
        current_sign_in_at: null,
        last_sign_in_at: null,
        created_at: "2020-01-01T00:00:00Z",
        stripe_customer_id: null,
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
    assert.ok(Buffer.byteLength(result.stdout) <= 150_000);
    assert.equal(result.stdout.includes(original), false);
    const sealed = decryptTransport(result.stdout, recipient.privateKey).toString();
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
    assert.equal(evidence.resolvedRailsUserId, twin ? null : "2");
    assert.equal(evidence.preAxiomReadComplete, true);
    assert.equal(evidence.coverage, "partial"); // Missing temporal date, not a partial DB read.
    assert.equal(evidence.preAxiomLiveSubscriptions, twin ? 1 : 0);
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
        decryptTransport(result.stdout, recipient.privateKey).toString(),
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
      user_type: "User",
      user_id: id,
    });
  }
  const oversizedPath = `${dir}/oversized-models.json`,
    oversizedOut = `${dir}/oversized.sealed`;
  await writeFile(oversizedPath, JSON.stringify(oversized), { mode: 0o600, flag: "wx" });
  await assert.rejects(
    run("ruby", [file("rails-runner.rb")], {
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
    }),
    (error: unknown) => {
      const result = z.object({ stdout: z.string(), stderr: z.string() }).parse(error);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /RAILS_READ_OR_AUTHORITY_INVALID/);
      return true;
    },
  );
  await assert.rejects(readFile(oversizedOut));
});
