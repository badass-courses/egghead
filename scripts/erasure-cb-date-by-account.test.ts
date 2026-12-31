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
  /** Other times for the deletion that names no address. */
  runs?: Partial<typeof deletion>;
  heldByAddress?: string[];
  /** The log named the address, so the date comes from there. */
  dated?: Parameters<typeof fixtureAuthority>[0]["records"];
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
      : [{ account: railsAccountHmac(input.account ?? "2", key), ...deletion, ...input.runs }],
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

void test("evidence says whether the account signs in with this address, or only an opt-out leads to it", async () => {
  const cases: [string, Case, boolean][] = [
    ["its login has the address", { models: setEmail(address) }, true],
    ["its login moved on", { models: setEmail("moved@example.invalid") }, false],
    ["it is erased", {}, false],
  ];
  await sequence(cases, async ([name, input, expected]) => {
    const evidence = await evidenceFor(input);
    assert.equal(evidence.resolvedRailsUserId, "2", name);
    assert.equal(evidence.loginAtAddress, expected, name);
  });
  // Two accounts: nobody's login speaks for both.
  assert.equal((await evidenceFor(threeAccounts())).loginAtAddress, false);
});

// One address, three accounts in a row. The first was deleted years ago, and Rails still
// has its opt-out. So the deletion of the second made no opt-out for this address: only
// the log says whose it was. The third is live.
const older = "user_4_0a1b2c3d@example.com";
const threeAccounts = (change?: (models: Models) => void): Case => ({
  dated: [{ hmac, erasedAt: "2026-04-09T22:54:48.121Z", account: railsAccountHmac("2", key) }],
  models: (models) => {
    const [user] = models["User"] ?? [];
    models["User"]?.push(
      { ...user, id: 3, email: address, created_at: "2026-04-09T22:55:13.000Z" },
      { ...user, id: 4, email: older, created_at: "2016-01-01T00:00:00.000Z" },
    );
    setOptOut({ user_id: 4, email: older, created_at: "2019-02-07T10:00:00.000Z" })(models);
    // The account's own row came from a repeat run, on the scrambled address.
    optOut({
      user_type: "User",
      user_id: 2,
      email: "user_2_abcdef12@example.com",
      email_hmac: null,
      created_at: "2026-04-09T22:56:02.200Z",
    })(models);
    change?.(models);
  },
});
const at = (time: string) => ({ created_at: time, updated_at: time });
/** What Rails has of an account that somebody only asked a sign-in link for. */
const onlyAskedFor = {
  // Rails writes it again when it makes the contact and the mark.
  created_at: "2026-04-09T22:55:13.123Z",
  updated_at: "2026-04-09T22:55:13.171Z",
  // The mark: a method on the model, not a column.
  "unverified_email?": true,
  sign_in_count: 0,
  current_sign_in_at: null,
  last_sign_in_at: null,
  confirmed_at: null,
  managed_subscription_id: null,
  discord_id: null,
  stripe_customer_id: null,
  provider: "magic",
  uid: null,
};
const setUser = (id: number, row: Record<string, unknown>) => (models: Models) => {
  Object.assign(models["User"]?.find((user) => user["id"] === id) ?? {}, row);
};
void test("a newer account was never used only if nobody signed in to it and it has nothing", async () => {
  const neverUsed = async (change?: (models: Models) => void) => {
    const evidence = await evidenceFor(
      threeAccounts((models) => {
        setUser(3, onlyAskedFor)(models);
        // What comes with every account, and what others have.
        models["Contact"]?.push({ id: 8, user_id: 3 });
        models["LessonView"] = [{ user_id: 1, ...at("2026-12-01T00:00:00Z") }];
        change?.(models);
      }),
    );
    assert.equal(evidence.newerRailsAccounts?.length, 1);
    return evidence.newerRailsAccounts[0]?.neverUsed;
  };
  assert.equal(await neverUsed(), true);
  assert.equal(await neverUsed(setUser(3, { updated_at: "2026-04-09T22:55:18.123Z" })), true);
  const later = "2026-12-01T00:00:00Z";
  const columns: [string, unknown][] = [
    ["sign_in_count", 1],
    ["sign_in_count", null],
    ["current_sign_in_at", later],
    ["last_sign_in_at", later],
    ["confirmed_at", later],
    ["unverified_email?", false],
    ["updated_at", "2026-04-09T22:55:18.124Z"],
    ["updated_at", "2026-04-09T22:55:13.122Z"],
    ["updated_at", null],
    ["managed_subscription_id", 5],
    ["discord_id", "d"],
    ["stripe_customer_id", "cus_newer"],
  ];
  await sequence(columns, async ([column, value]) =>
    assert.equal(
      await neverUsed(setUser(3, { [column]: value })),
      false,
      `${column} ${String(value)}`,
    ),
  );
  // A column this Rails doesn't have says nothing about anybody.
  await sequence(
    Object.keys(onlyAskedFor).filter(
      (name) => !/^(?:created_at|stripe_customer_id|provider|uid)$/.test(name),
    ),
    async (column) => {
      const without = await neverUsed((models) => {
        const account = models["User"]?.find((user) => user["id"] === 3);
        if (account) Reflect.deleteProperty(account, column);
      });
      assert.equal(without, false, `without ${column}`);
    },
  );
  const rows: [string, Record<string, unknown>][] = [
    ["Subscription", { user_id: 3, created_at: later, state: "canceled", cancelled_on: later }],
    ["AccountUser", { user_id: 3, account_id: 99 }],
    ["Account", { id: 9, owner_user_id: 3 }],
    ["SellablePurchase", { user_id: 3, created_at: later, purchase_state: "refunded" }],
    ["Gift", { user_id: 3, created_at: later }],
    ["Transaction", { user_id: 3 }],
    ["LessonView", { user_id: 3, ...at(later) }],
    ["SeriesProgress", { user_id: 3, ...at(later) }],
    ["SessionActivation", { user_id: 3, ...at(later) }],
    ["Doorkeeper::AccessToken", { resource_owner_id: 3, ...at(later) }],
    ["Doorkeeper::AccessGrant", { resource_owner_id: 3, ...at(later) }],
  ];
  await sequence(rows, async ([model, row]) =>
    assert.equal(await neverUsed((models) => void models[model]?.push(row)), false, model),
  );
});
void test("the log says whose address it was when an older deleted account still has the opt-out", async () => {
  const evidence = await evidenceFor(threeAccounts());
  assert.equal(evidence.ownRailsUserId, "2");
  assert.deepEqual(evidence.newerRailsAccounts, [
    { railsUserId: "3", createdAt: "2026-04-09T22:55:13.000Z", neverUsed: false },
  ]);
  assert.deepEqual(
    evidence.preAxiomBindings?.map((row) => [
      row.railsUserId,
      row.optOutSource,
      row.otherLiveUsers,
    ]),
    [["2", "log", 1]],
  );
  assert.equal(evidence.preAxiomUnresolvedBindings, 0);
  assert.equal(evidence.railsUserCount, 3);
  assert.equal(evidence.coverage, "complete");

  // The older opt-out can be on that account's contact. Then its user counts.
  const onContact = (change?: (models: Models) => void) =>
    threeAccounts((models) => {
      models["Contact"]?.push({ id: 9, user_id: 4, email: older });
      setOptOut({ user_type: "Contact", user_id: 9 })(models);
      change?.(models);
    });
  assert.equal((await evidenceFor(onContact())).ownRailsUserId, "2");

  const held: [string, Case][] = [
    [
      "the older contact's user is live",
      onContact(setUser(4, { email: "someone@example.invalid" })),
    ],
    [
      "the older contact has no user",
      onContact((models) => {
        for (const contact of models["Contact"] ?? [])
          if (contact["id"] === 9) contact["user_id"] = null;
      }),
    ],
    [
      "the older contact's opt-out isn't hashed",
      onContact(setOptOut({ email: address, email_hmac: null })),
    ],
    ["the older account is live", threeAccounts(setUser(4, { email: "someone@example.invalid" }))],
    [
      "the older account has another account's scrambled address",
      threeAccounts(setUser(4, { email: "user_5_0a1b2c3d@example.com" })),
    ],
    [
      "the older account is gone",
      threeAccounts((models) => {
        models["User"] = models["User"]?.filter((user) => user["id"] !== 4) ?? [];
      }),
    ],
    [
      "the older account's opt-out isn't hashed",
      threeAccounts(setOptOut({ email: address, email_hmac: null })),
    ],
    [
      "a second older account is live",
      threeAccounts(optOut({ user_type: "User", user_id: 1, ...deletionOptOut })),
    ],
    [
      "an opt-out names a contact that is gone",
      threeAccounts(optOut({ user_type: "Contact", user_id: 999 })),
    ],
    ["the account isn't erased", threeAccounts(setEmail("someone@example.invalid"))],
    [
      "the log names an account that Rails doesn't have",
      { ...threeAccounts(), dated: [{ hmac, erasedAt: "2026-04-09T22:54:48.121Z" }] },
    ],
  ];
  await sequence(held, async ([name, input]) => {
    const other = await evidenceFor(input);
    assert.equal(other.ownRailsUserId, undefined, name);
    assert.equal(other.newerRailsAccounts, undefined, name);
  });
});

const withoutNewer = (models: Models) => {
  models["User"] = models["User"]?.filter((user) => user["id"] !== 3) ?? [];
};
// Without a newer account, the opt-outs alone say whose facts to read. If the log names
// somebody else, those facts aren't the deleted person's.
void test("facts of another account than the log names never count as the person's", async () => {
  const erasedAt = "2026-04-09T22:54:48.121Z";
  const account = railsAccountHmac("2", key);
  const viewed = (models: Models) => {
    models["LessonView"] = [{ user_id: 4, ...at("2026-05-01T00:00:00.000Z") }];
  };
  const other: [string, Case][] = [
    ["both deleted, and nobody has the address now", threeAccounts(withoutNewer)],
    [
      "the older one did something later",
      threeAccounts((models) => {
        withoutNewer(models);
        viewed(models);
      }),
    ],
    ["the log names an account that Rails doesn't have", { dated: [{ hmac, erasedAt }] }],
    [
      "the log names an account without an opt-out",
      { dated: [{ hmac, erasedAt, account: railsAccountHmac("1", key) }] },
    ],
    [
      "a receipt gives the date, and the log still names the account",
      {
        dated: [
          { hmac, erasedAt: "2026-02-06T01:00:00.000Z", account: railsAccountHmac("1", key) },
        ],
        custody: {
          completionBasis: "run-start-lower-bound",
          erasedAt: "2026-02-06T00:59:00.000Z",
          completedAt: "2026-02-06T01:00:01.000Z",
          timeEvidence: [
            {
              source: "issued-command",
              recordedAt: "2026-02-06T01:00:00.000Z",
              receiptSha256: "a".repeat(64),
            },
          ],
        },
      },
    ],
  ];
  await sequence(other, async ([name, input]) => {
    const evidence = await evidenceFor(input);
    assert.equal(evidence.resolvedRailsUserId, null, name);
    assert.equal(evidence.coverage, "partial", name);
    assert.equal(evidence.activityAfterDeletion, undefined, name);
  });

  // The usual case: log and opt-out name the same account, erased or not.
  const usual: [string, Case][] = [
    ["erased", { dated: [{ hmac, erasedAt, account }] }],
    [
      "opted out years before",
      {
        dated: [{ hmac, erasedAt, account }],
        models: setOptOut({ created_at: "2019-01-01T00:00:00.000Z" }),
      },
    ],
    ["has the address again", { dated: [{ hmac, erasedAt, account }], models: setEmail(address) }],
  ];
  await sequence(usual, async ([name, input]) => {
    const evidence = await evidenceFor(input);
    assert.equal(evidence.resolvedRailsUserId, "2", name);
    assert.equal(evidence.coverage, "complete", name);
    assert.equal(evidence.activityAfterDeletion, 0, name);
  });
});

void test("a deletion the log names doesn't use the opt-outs to say whose address it was", async () => {
  // Account 2 has the hashed opt-out, and the log says the address was account 4's.
  const evidence = await evidenceFor({
    ...threeAccounts((models) => {
      setOptOut({ user_id: 2, email: "user_2_abcdef12@example.com" })(models);
    }),
    dated: [{ hmac, erasedAt: "2026-04-09T22:54:48.121Z", account: railsAccountHmac("4", key) }],
  });
  assert.equal(evidence.ownRailsUserId, "4");
});

void test("what Rails says about sign-ins and activity after the deletion", async () => {
  const signIns = (row: Record<string, unknown>) => ({ models: setUser(2, row) });
  const later = "2026-12-01T11:00:00.000Z";
  const earlier = "2026-12-01T10:59:00.000Z";
  const both = { current_sign_in_at: later, last_sign_in_at: earlier };
  const seen: [string, Case, (string | null)[], boolean][] = [
    ["none", signIns({}), [null, null], false],
    ["one", signIns({ current_sign_in_at: later }), [later, null], false],
    [
      "two from one IP address",
      signIns({ ...both, current_sign_in_ip: "192.0.2.1", last_sign_in_ip: "192.0.2.1" }),
      [later, earlier],
      true,
    ],
    [
      "two from different ones",
      signIns({ ...both, current_sign_in_ip: "192.0.2.1", last_sign_in_ip: "192.0.2.2" }),
      [later, earlier],
      false,
    ],
    ["two without", signIns(both), [later, earlier], false],
    [
      "two, one without",
      signIns({ ...both, current_sign_in_ip: "192.0.2.1", last_sign_in_ip: "" }),
      [later, earlier],
      false,
    ],
  ];
  await sequence(seen, async ([name, input, times, same]) => {
    const evidence = await evidenceFor(input);
    assert.deepEqual([evidence.lastSignInAt, evidence.previousSignInAt], times, name);
    assert.equal(evidence.sameSignInIp, same, name);
    assert.equal(JSON.stringify(evidence).includes("192.0.2"), false, name);
  });
  // Only the account's own, from the last completion if that's within ten minutes of
  // the first start, and otherwise from the start. The model has the same ten minutes.
  const owners = {
    LessonView: "user_id",
    SeriesProgress: "user_id",
    SessionActivation: "user_id",
    "Doorkeeper::AccessToken": "resource_owner_id",
    "Doorkeeper::AccessGrant": "resource_owner_id",
  };
  const tenMinutes = "2026-11-28T10:10:00.000Z";
  const starts = [
    { lastCompletedAt: tenMinutes, from: tenMinutes, before: "2026-11-28T10:09:59.999Z" },
    {
      lastCompletedAt: "2026-11-28T10:10:00.001Z",
      from: deletion.firstStartedAt,
      before: "2026-11-28T09:59:59.999Z",
    },
  ];
  await sequence(starts, async ({ lastCompletedAt, from, before }) => {
    await sequence(Object.entries(owners), async ([model, column]) => {
      const { activityAfterDeletion } = await evidenceFor({
        runs: { lastCompletedAt },
        models: (models) => {
          models[model] = [
            { [column]: 2, ...at(from) },
            { [column]: 2, ...at(before) },
            { [column]: 1, ...at(from) },
          ];
        },
      });
      assert.equal(activityAfterDeletion, 1, `${model}, last run over at ${lastCompletedAt}`);
    });
  });
  // The account was used between two runs that are days apart.
  const between = (models: Models) => {
    models["LessonView"] = [{ user_id: 2, ...at("2026-11-29T10:00:00.000Z") }];
  };
  assert.equal((await evidenceFor({ models: between })).activityAfterDeletion, 1);
  const named = { hmac, erasedAt: deletion.firstStartedAt, account: railsAccountHmac("2", key) };
  const { lastCompletedAt } = deletion;
  const twice = [{ ...named, lastCompletedAt }];
  assert.equal((await evidenceFor({ dated: twice })).activityAfterDeletion, 0);
  assert.equal((await evidenceFor({ dated: twice, models: between })).activityAfterDeletion, 1);
  // Someone who goes on with an old lesson makes no new row.
  const resumed = await evidenceFor({
    models: (models) => {
      models["SeriesProgress"] = [
        { user_id: 2, created_at: "2020-01-01T00:00:00.000Z", updated_at: later },
      ];
    },
  });
  assert.equal(resumed.activityAfterDeletion, 1);
  assert.equal((await evidenceFor({})).activityAfterDeletion, 0);
  // A receipt's own completion is where its count begins.
  assert.equal((await evidenceFor({ custody: {} })).activityAfterDeletion, 0);
  const afterReceipt = await evidenceFor({
    custody: {},
    models: (models) => {
      models["LessonView"] = [
        { user_id: 2, ...at("2026-02-06T01:00:00.000Z") },
        { user_id: 2, ...at("2026-02-06T00:59:59.999Z") },
      ];
    },
  });
  assert.equal(afterReceipt.activityAfterDeletion, 1);
  // A receipt can know only that its run hadn't started before a certain time.
  const lateReceipt = (completedAt: string | null, viewedAt: string) =>
    evidenceFor({
      custody: {
        completionBasis: "run-start-lower-bound",
        erasedAt: "2026-02-06T00:59:00.000Z",
        completedAt,
        timeEvidence: [
          {
            source: "issued-command",
            recordedAt: "2026-02-06T01:00:00.000Z",
            receiptSha256: "a".repeat(64),
          },
        ],
      },
      models: (models) => {
        models["LessonView"] = [{ user_id: 2, ...at(viewedAt) }];
      },
    });
  const receipts: [string | null, string, number][] = [
    ["2026-02-06T01:09:00.000Z", "2026-02-06T01:05:00.000Z", 0],
    ["2026-02-06T01:09:00.000Z", "2026-02-06T01:09:00.000Z", 1],
    ["2026-02-06T02:30:00.000Z", "2026-02-06T01:05:00.000Z", 1],
    ["2026-02-06T02:30:00.000Z", "2026-02-06T00:58:59.999Z", 0],
    [null, "2026-02-06T01:05:00.000Z", 1],
  ];
  await sequence(receipts, async ([completedAt, viewedAt, count]) => {
    const evidence = await lateReceipt(completedAt, viewedAt);
    assert.equal(evidence.activityAfterDeletion, count, `${completedAt}, viewed at ${viewedAt}`);
  });
});
