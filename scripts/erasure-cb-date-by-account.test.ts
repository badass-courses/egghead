// A deletion that Rails logged without an address: when may the account's own
// log date it? The real Ruby reader decides, on in-memory models.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { axiomAuthoritySchema } from "./erasure-cb-authority-contract";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import { railsAccountHmac } from "./erasure-cb-deletion-log";
import { railsEvidenceSchema } from "./erasure-cb-evidence";
import { sha } from "./erasure-cb-model";
import { openPlan } from "./erasure-cb-pass";
import { sequence } from "./erasure-cb-sequence";
import { fixtureAuthority } from "./fixtures/erasure-cb/completed-authority";
import { fixtureCustodyBytes, fixtureCustodyRecord } from "./fixtures/erasure-cb/custody-authority";

const run = promisify(execFile);
const file = (name: string) =>
  fileURLToPath(new URL(`./fixtures/erasure-cb/${name}`, import.meta.url));
const recipient = generateKeyPairSync("rsa", {
  modulusLength: 3072,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const { key } = z
  .object({ key: z.string() })
  .parse(JSON.parse(await readFile(file("normalization-vectors.json"), "utf8")));
const address = "original@example.invalid";
const hmac = await suppressionHmac(address, key);
const candidateBytes = await readFile(file("candidates.json"), "utf8");
const dir = await mkdtemp(path.join(process.env["TMPDIR"] ?? homedir(), "erasure-by-account-"));
/** Rails opted this address out, hashed, a few milliseconds into the deletion. */
const deletionOptOut = { email_hmac: hmac, created_at: "2026-11-28T10:00:00.012Z" };
const deletion = {
  firstStartedAt: "2026-11-28T10:00:00.000Z",
  firstCompletedAt: "2026-11-28T10:00:02.000Z",
  // It ran again two days later, on the scrambled account.
  lastCompletedAt: "2026-11-30T10:00:02.000Z",
};
type Models = Record<string, Record<string, unknown>[]>;
type Case = {
  models?: (models: Models) => void;
  account?: string;
  heldByAddress?: string[];
  /** The log named the address, so the date comes from there. */
  dated?: { hmac: string; erasedAt: string }[];
  custody?: Parameters<typeof fixtureCustodyRecord>[1];
};

let runs = 0;
async function evidenceFor(input: Case) {
  const models = z
    .record(z.string(), z.array(z.record(z.string(), z.unknown())))
    .parse(JSON.parse(await readFile(file("rails-models.json"), "utf8")));
  // Account 2 was erased. The opt-out from that deletion says whose address it was.
  Object.assign(models["User"]?.find((row) => row["id"] === 2) ?? {}, {
    email: "user_2_abcdef12@example.com",
  });
  Object.assign(models["Mailkick::OptOut"]?.[0] ?? {}, {
    user_type: "User",
    user_id: 2,
    email: "user_2_abcdef12@example.com",
    ...deletionOptOut,
  });
  input.models?.(models);
  let authority = fixtureAuthority({
    candidateBytes,
    candidateCount: 3,
    records: input.dated ?? [],
    withoutAddress: input.dated
      ? []
      : [{ account: railsAccountHmac(input.account ?? "2", key), ...deletion }],
    heldByAddress: input.heldByAddress ?? [],
  });
  if (input.custody) {
    const custodyBytes = fixtureCustodyBytes([fixtureCustodyRecord(hmac, input.custody)]);
    authority = mergeCustodyAuthority({
      axiom: axiomAuthoritySchema.parse(JSON.parse(authority)),
      candidateBytes,
      custodyBytes,
      custodySha256: sha(custodyBytes),
    }).authorityBytes;
  }
  const name = path.join(dir, String(++runs));
  await writeFile(`${name}.models.json`, JSON.stringify(models));
  await writeFile(`${name}.authority.json`, authority);
  await run("ruby", [file("rails-runner.rb")], {
    env: {
      ...process.env,
      ERASURE_FIXTURE_RAISE: "0",
      ERASURE_FIXTURE_MODELS: `${name}.models.json`,
      ERASURE_SUPPRESSION_HMAC_KEY: key,
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
      ERASURE_EVIDENCE_RECIPIENT_PUBLIC_KEY_PEM: recipient.publicKey,
      ERASURE_CANDIDATE_FILE: file("candidates.json"),
      ERASURE_DATE_AUTHORITY_FILE: `${name}.authority.json`,
      ERASURE_DATE_AUTHORITY_SHA256: sha(authority),
      ERASURE_RAILS_EVIDENCE_OUT: `${name}.sealed`,
    },
  });
  const sealed = railsEvidenceSchema.parse(
    openPlan(await readFile(`${name}.sealed`, "utf8"), key, "rails-evidence"),
  );
  const evidence = sealed.facts.find((fact) => fact.hmac === hmac)?.evidence;
  assert.ok(evidence);
  assert.equal(
    sealed.facts.filter((fact) => fact.evidence.erasureAt !== null).length,
    evidence.erasureAt === null ? 0 : 1,
    "nobody else gets a date",
  );
  return evidence;
}
const setEmail = (email: string) => (models: Models) => {
  Object.assign(models["User"]?.find((row) => row["id"] === 2) ?? {}, { email });
};
/** Changes the opt-out that the deletion made. */
const setOptOut = (row: Record<string, unknown>) => (models: Models) => {
  Object.assign(models["Mailkick::OptOut"]?.[0] ?? {}, row);
};
const optOut = (row: Record<string, unknown>) => (models: Models) => {
  models["Mailkick::OptOut"]?.push({ active: true, list: null, email: address, ...row });
};

void test("an erased account's own log dates its address, from the first start", async () => {
  const evidence = await evidenceFor({});
  assert.equal(evidence.erasureAt, deletion.firstStartedAt);
  assert.equal(evidence.firstDeletionStartedAt, deletion.firstStartedAt);
  assert.equal(evidence.lastDeletionCompletedAt, deletion.lastCompletedAt);
  assert.equal(evidence.authoritySource, "axiom-completed-deletion-start");
  // Two opt-outs for one account are still one account.
  const both = await evidenceFor({ models: optOut({ user_type: "Contact", user_id: 7 }) });
  assert.equal(both.erasureAt, deletion.firstStartedAt);
  // The opt-out can be as early as the first start or as late as the first completion.
  await sequence(["firstStartedAt", "firstCompletedAt"] as const, async (edge) => {
    const own = await evidenceFor({ models: setOptOut({ created_at: deletion[edge] }) });
    assert.equal(own.erasureAt, deletion.firstStartedAt, edge);
  });
});

void test("an older address of the account doesn't get the date of its deletion", async () => {
  // Somebody else has that address now and is asked about too. The account opted out
  // under it years ago. evidenceFor() checks that nobody else gets a date.
  const evidence = await evidenceFor({
    models: optOut({
      user_type: "User",
      user_id: 2,
      email: "user_2_abcdef12@example.com",
      email_hmac: await suppressionHmac("case+tag@example.invalid", key),
      created_at: "2019-05-01T10:00:00.000Z",
    }),
  });
  assert.equal(evidence.erasureAt, deletion.firstStartedAt);
});

void test("an unhashed opt-out from a repeat run changes nothing", async () => {
  // The first start named the address. The repeat ran on the scrambled account.
  const erasedAt = "2026-04-09T22:54:48.121Z";
  const evidence = await evidenceFor({
    dated: [{ hmac, erasedAt }],
    models: (models) => {
      setOptOut({ created_at: "2026-04-09T22:54:48.133Z" })(models);
      optOut({
        user_type: "User",
        user_id: 2,
        email: "user_2_abcdef12@example.com",
        email_hmac: null,
        created_at: "2026-04-09T22:54:48.500Z",
      })(models);
    },
  });
  assert.equal(evidence.erasureAt, erasedAt);
});

const undated: Record<string, Case> = {
  // They came back after a deletion the log doesn't have, and this is only the repeat.
  // The account was opted out already, so the repeat made no row.
  "the account was erased before the log begins": {
    models: setOptOut({ created_at: "2025-11-03T10:00:00.012Z" }),
  },
  // The account had this address once. It was deleted under another one.
  "the deletion erased another address of the account": {
    models: (models) => {
      setOptOut({ created_at: "2019-05-01T10:00:00.000Z" })(models);
      optOut({
        user_type: "User",
        user_id: 2,
        email: "user_2_abcdef12@example.com",
        email_hmac: "b".repeat(64),
        created_at: deletionOptOut.created_at,
      })(models);
    },
  },
  // Rails opts the contacts out in the same deletion. Somebody else can have the address.
  "the address belongs only to a contact of the account": {
    models: (models) => {
      setOptOut({ email_hmac: "b".repeat(64) })(models);
      optOut({
        user_type: "Contact",
        user_id: 7,
        email: "user_2_abcdef12_contact_7@example.com",
        ...deletionOptOut,
      })(models);
    },
  },
  "they had opted out before they were deleted": {
    models: setOptOut({ created_at: "2022-09-22T10:00:00.000Z" }),
  },
  "the opt-out from the deletion isn't hashed": {
    models: setOptOut({ email: address, email_hmac: null }),
  },
  "the opt-out has no date": { models: setOptOut({ created_at: null }) },
  "the opt-out is a millisecond older than the first start": {
    models: setOptOut({ created_at: "2026-11-28T09:59:59.999Z" }),
  },
  "the opt-out is from between two deletions of the account": {
    models: setOptOut({ created_at: "2026-11-29T10:00:00.000Z" }),
  },
  "the opt-out is a millisecond newer than the first completion": {
    models: setOptOut({ created_at: "2026-11-28T10:00:02.001Z" }),
  },
  "the account isn't erased": { models: setEmail("someone@example.invalid") },
  "the scrambled address has another account's id": {
    models: setEmail("user_3_abcdef12@example.com"),
  },
  "the scrambled address is a character short": { models: setEmail("user_2_abcdef1@example.com") },
  "there is something after the scrambled address": {
    models: setEmail("user_2_abcdef12@example.com\n"),
  },
  "the log is another account's": { account: "3" },
  "the log does name this address, without a clear date": { heldByAddress: [hmac] },
  "its opt-outs name two accounts": { models: optOut({ user_type: "User", user_id: 1 }) },
  "one of its opt-outs names an account that is gone": {
    models: optOut({ user_type: "User", user_id: 999 }),
  },
  "one of its opt-outs names a contact that is gone": {
    models: optOut({ user_type: "Contact", user_id: 999 }),
  },
  "no opt-out names an account": {
    models: (models) => {
      models["Mailkick::OptOut"] = [];
    },
  },
  "a custody receipt says the time isn't proven": {
    custody: { completionBasis: "readback-upper-bound", completedAt: null },
  },
};
void test("anything that doesn't agree leaves the address without a date", async () => {
  await sequence(Object.entries(undated), async ([name, input]) => {
    const evidence = await evidenceFor(input);
    assert.equal(evidence.erasureAt, null, name);
    assert.equal(evidence.authoritySource, undefined, name);
    assert.equal(evidence.firstDeletionStartedAt, undefined, name);
  });
});

void test("a custody receipt's date comes before the account's own log", async () => {
  const evidence = await evidenceFor({ custody: {} });
  assert.equal(evidence.erasureAt, "2026-02-06T01:00:00.000Z");
  assert.equal(evidence.authoritySource, "custody-erase-receipt");
  assert.equal(evidence.firstDeletionStartedAt, null);
  assert.equal(evidence.lastDeletionCompletedAt, null);
});

void test("whether any address still leads to the account", async () => {
  const contacts = (...emails: string[]) => ({
    models: (models: Models) => {
      models["Contact"] = emails.map((email, index) => ({ id: 7 + index, user_id: 2, email }));
    },
  });
  const own = "user_2_abcdef12@example.com";
  const extra = "user_2_abcdef12_contact_8@example.com";
  const cases: [string, Case, boolean][] = [
    ["its contact has the same address", contacts(own), true],
    ["a second contact has its own form of it", contacts(own, extra), true],
    ["a second contact has another address", contacts(own, address), false],
    ["a second contact has a third one's form", contacts(own, extra.replace("8", "9")), false],
    ["its contact has an older scrambled address", contacts("user_2_00000000@example.com"), false],
    ["no contact has the account's address", contacts(address, extra), false],
    [
      "the account isn't erased",
      {
        models: (models) => {
          setEmail(address)(models);
          contacts(address).models(models);
        },
      },
      false,
    ],
    [
      "the account has another account's scrambled address",
      {
        models: (models) => {
          setEmail(own.replace("2", "3"))(models);
          contacts(own.replace("2", "3")).models(models);
        },
      },
      false,
    ],
  ];
  await sequence(cases, async ([name, input, expected]) => {
    assert.equal((await evidenceFor(input)).onlyOwnScrambledAddress, expected, name);
  });
});
