// The kept file without a database: what goes in, what comes out, and what is refused.
// `readKeptExport` reads what scripts/sql/rails-kept-file.sql writes; that the two fit
// is rails-kept-file.pg.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import type { z } from "zod";
import { railsEvidenceSchema, railsFactSchema } from "./erasure-cb-evidence";
import {
  assertKept,
  buildKeptFile,
  contactOnly,
  keptFacts,
  keptRailsIds,
  newestIn,
  openKeptFile,
  readKeptExport,
  sealKeptFile,
  withoutPeople,
} from "./erasure-cb-kept-file-model";
import { onlyRailsAccount, railsNeverKnew } from "./erasure-cb-native-request";
import { accountsOfAnother, judgeOldSiteOnly, type OldSiteFacts } from "./erasure-old-site-only";

const key = "synthetic-kept-file-key";
const CLOSED = "2026-09-01T08:00:00.000Z";
const TAKEN = "2026-09-01T09:00:00.000Z";
const KEEP_UNTIL = "2027-09-01T00:00:00.000Z";
const NOW = Date.parse("2026-10-01T00:00:00.000Z");
const hash = (email: string) => suppressionHmac(email, key);

const person = (id: string, email: string, more: object = {}) => ({
  kind: "person",
  id,
  email,
  contacts: [email],
  createdAt: "2015-01-01T00:00:00.000Z",
  lastSignInAt: "2025-01-01T00:00:00.000Z",
  customerIds: [],
  plans: [],
  purchases: [],
  ...more,
});
const plan = (more: object = {}) => ({
  createdAt: "2020-01-01T00:00:00.000Z",
  stripeId: null,
  running: true,
  paidUntil: null,
  ...more,
});
type ExportRow = ReturnType<typeof person> & { plans: object[]; purchases: object[] };
const exported = (people: ExportRow[], counts: object = {}, deleted: string[] = []) =>
  Buffer.from(
    [
      { kind: "meta", format: "egghead-rails-kept-export/v1", takenAt: TAKEN },
      ...people,
      ...deleted.map((id) => ({ kind: "deleted", id })),
      {
        kind: "counts",
        people: people.length,
        scrambled: deleted.length,
        withoutAddress: 0,
        users: people.length + deleted.length,
        plans: people.reduce((sum, row) => sum + row.plans.length, 0),
        purchases: people.reduce((sum, row) => sum + row.purchases.length, 0),
        ...counts,
      },
    ]
      .map((row) => `${JSON.stringify(row)}\n`)
      .join(""),
  );
const evidence = (
  facts: { hmac: string; evidence: z.input<typeof railsFactSchema> }[] = [],
  capturedAt = TAKEN,
) =>
  railsEvidenceSchema.parse({
    version: 2,
    capturedAt,
    candidateSha256: "a".repeat(64),
    erasureDateAuthority: "synthetic",
    erasureAuthoritySha256: "b".repeat(64),
    facts,
  });
/** Rails deleted this account, and our own pass hasn't finished. */
const deletion = (more: object = {}): z.input<typeof railsFactSchema> => ({
  erasureAt: "2026-08-01T00:00:00.000Z",
  authoritySource: "axiom-completed-deletion-start",
  activityAfterDeletion: 0,
  userCreatedAt: "2015-01-01T00:00:00.000Z",
  lastSignInAt: null,
  customerIds: [],
  subscriptions: [],
  purchases: [],
  coverage: "complete",
  railsUserCount: 1,
  resolvedRailsUserId: "201",
  loginAtAddress: false,
  preAxiomReadComplete: true,
  ...more,
});
async function kept(
  people: ExportRow[],
  facts: Parameters<typeof evidence>[0] = [],
  more: object = {},
) {
  const { takenAt, people: read } = await readKeptExport(exported(people), key);
  return buildKeptFile({
    takenAt,
    people: read,
    evidence: evidence(facts),
    closedAt: CLOSED,
    keepUntil: KEEP_UNTIL,
    approval: "synthetic-approval",
    ...more,
  });
}
const factsOf = async (row: ExportRow, now = NOW) => {
  const [found] = keptFacts(await kept([row]), [await hash(row.email)], now);
  return found?.evidence ?? assert.fail();
};

void test("the file has no address, opens only with its key, and refuses a changed byte", async () => {
  const file = await kept([
    person("101", " Old@Example.invalid ", {
      contacts: ["other@example.invalid", "", "old@example.invalid"],
    }),
  ]);
  const bytes = sealKeptFile(file, key);
  assert.deepEqual(openKeptFile(bytes, key), file);
  assert.deepEqual(file.people[0]?.login, await hash("old@example.invalid"));
  // The login's own address isn't one of the others.
  assert.deepEqual(file.people[0]?.contacts, [await hash("other@example.invalid")]);
  assert.doesNotMatch(JSON.stringify(file), /@|example/i);
  assert.throws(() => openKeptFile(bytes, `${key}2`), { code: "KEPT_FILE_INVALID" });
  for (const at of [0, 9, 25, 40, bytes.length - 1]) {
    const changed = Buffer.from(bytes);
    changed[at] = (changed[at] ?? 0) ^ 1;
    assert.throws(() => openKeptFile(changed, key), { code: "KEPT_FILE_INVALID" });
  }
  assert.throws(() => openKeptFile(bytes.subarray(0, 20), key), { code: "KEPT_FILE_INVALID" });
});

void test("an export that was cut short, or doesn't add up, is refused without quoting it", async () => {
  const people = [person("101", "a@example.invalid"), person("102", "b@example.invalid")];
  const whole = exported(people);
  const cut = whole.subarray(0, whole.lastIndexOf("\n", whole.length - 2) + 1);
  await assert.rejects(readKeptExport(cut, key), { code: "KEPT_EXPORT_INVALID" });
  await assert.rejects(readKeptExport(whole.subarray(0, whole.length - 5), key), {
    code: "KEPT_FILE_CUT_SHORT",
  });
  await assert.rejects(readKeptExport(Buffer.concat([whole, whole]), key), {
    code: "KEPT_EXPORT_INVALID",
  });
  await Promise.all(
    [
      { people: 3 },
      { people: 3, users: 3 },
      { users: 3 },
      { scrambled: 1 },
      { scrambled: 1, users: 3 },
      { plans: 1 },
      { purchases: 1 },
    ].map((counts) =>
      assert.rejects(readKeptExport(exported(people, counts), key), {
        code: "KEPT_EXPORT_COUNTS_DIFFER",
      }),
    ),
  );
  const twice = [person("101", "a@example.invalid"), person("101", "b@example.invalid")];
  await assert.rejects(readKeptExport(exported(twice), key), { code: "KEPT_EXPORT_COUNTS_DIFFER" });
  // Rails deleted somebody, or has them. Not both.
  await assert.rejects(readKeptExport(exported(people, {}, ["101"]), key), {
    code: "KEPT_EXPORT_COUNTS_DIFFER",
  });
  assert.deepEqual((await readKeptExport(exported(people, {}, ["104"]), key)).deleted, ["104"]);
  const odd = exported([person("101", "a@example.invalid", { extra: "a@example.invalid" })]);
  await assert.rejects(readKeptExport(odd, key), (error: Error) => {
    assert.equal(error.message, "KEPT_EXPORT_INVALID");
    return true;
  });
  const { people: read, counts } = await readKeptExport(whole, key);
  assert.deepEqual(
    read.map((row) => row.id),
    ["101", "102"],
  );
  assert.equal(counts.people, 2);
});

void test("an address in another encoding is refused: its hash would be nobody's", async () => {
  const text = exported([person("101", "jürgen@example.invalid")]).toString();
  const { people } = await readKeptExport(Buffer.from(text), key);
  assert.equal(people[0]?.login, await hash("jürgen@example.invalid"));
  await assert.rejects(readKeptExport(Buffer.from(text, "latin1"), key), {
    code: "KEPT_EXPORT_INVALID",
  });
});

void test("anything written after Rails is said to have closed is refused, with how many wrote", async () => {
  const at = (time: string) => [
    { createdAt: time },
    { lastSignInAt: time },
    { plans: [plan({ createdAt: time })] },
    { purchases: [{ createdAt: time, unrefunded: true, own: true, chargeId: null }] },
  ];
  const others = person("102", "b@example.invalid", { createdAt: null, lastSignInAt: null });
  await Promise.all(
    at("2026-09-01T08:00:00.001Z").map((more) =>
      assert.rejects(kept([person("101", "a@example.invalid", more), others]), {
        code: "KEPT_WRITES_AFTER_CLOSING:1",
      }),
    ),
  );
  // Until then it could.
  await Promise.all(
    at(CLOSED).map(async (more) => kept([person("101", "a@example.invalid", more), others])),
  );
});

void test("an open deletion goes in only if Rails was read in full for it", async () => {
  const hmac = await hash("deleted@example.invalid");
  await Promise.all(
    [undefined, false].map((preAxiomReadComplete) =>
      assert.rejects(kept([], [{ hmac, evidence: deletion({ preAxiomReadComplete }) }]), {
        code: "KEPT_DELETIONS_INCOMPLETE",
      }),
    ),
  );
  // Nor if the exporter didn't ask everything yet.
  const over = { createdAt: "2020-01-01T00:00:00.000Z", live: true };
  const older = [
    { loginAtAddress: undefined },
    { subscriptions: [{ ...over, stripeId: null }] },
    { subscriptions: [{ ...over, paidUntil: null }] },
  ];
  await Promise.all(
    older.map((more) =>
      assert.rejects(kept([], [{ hmac, evidence: deletion(more) }]), {
        code: "RAILS_EVIDENCE_OUTDATED",
      }),
    ),
  );
  const asked = { subscriptions: [{ ...over, stripeId: null, paidUntil: null }] };
  assert.equal((await kept([], [{ hmac, evidence: deletion(asked) }])).deletions.length, 1);
  // Whoever isn't deleted is in the export, so their last evidence doesn't matter.
  const alive = {
    erasureAt: null,
    authoritySource: undefined,
    preAxiomReadComplete: undefined,
    loginAtAddress: undefined,
  };
  assert.deepEqual((await kept([], [{ hmac, evidence: deletion(alive) }])).deletions, []);
});

void test("nothing taken before Rails closed goes in, and the file ends on its date", async () => {
  const people = [person("101", "a@example.invalid")];
  const later = { closedAt: "2026-09-01T09:00:00.001Z" };
  await assert.rejects(kept(people, [], later), { code: "KEPT_EXPORT_BEFORE_CLOSING" });
  await assert.rejects(kept(people, [], { evidence: evidence([], "2026-09-01T07:59:59.999Z") }), {
    code: "KEPT_DELETIONS_BEFORE_CLOSING",
  });
  await assert.rejects(kept(people, [], { keepUntil: TAKEN }), { code: "KEPT_FILE_EXPIRED" });
  const file = await kept(people);
  assertKept(file, Date.parse(KEEP_UNTIL));
  assert.throws(() => assertKept(file, Date.parse(KEEP_UNTIL) + 1), { code: "KEPT_FILE_EXPIRED" });
});

void test("nobody, one login, a contact and two logins at an address", async () => {
  const people = [
    person("101", "one@example.invalid", { contacts: ["contact@example.invalid"] }),
    person("102", "two@example.invalid"),
    person("103", "TWO@example.invalid"),
  ];
  const at = ["nobody", "one", "contact", "two"].map((name) => hash(`${name}@example.invalid`));
  const facts = keptFacts(await kept(people), await Promise.all(at), NOW).map(
    (row) => row.evidence,
  );
  const [nobody, one, contact, two] = facts;
  if (!nobody || !one || !contact || !two) assert.fail();
  assert.equal(railsNeverKnew(nobody), true);
  assert.equal(onlyRailsAccount(one), "101");
  assert.equal(one.loginAtAddress, true);
  assert.equal(one.userCreatedAt, "2015-01-01T00:00:00.000Z");
  assert.equal(one.lastSignInAt, "2025-01-01T00:00:00.000Z");
  // As in Rails: a contact's address is nobody's login.
  assert.equal(railsNeverKnew(contact), true);
  assert.equal(two.railsUserCount, 2);
  assert.equal(onlyRailsAccount(two), null);
  assert.equal(railsNeverKnew(two), false);
  // But the file knows whose contact it is, and says so. Not when it's a login as well,
  // or one of an open deletion.
  const hmacs = await Promise.all(at);
  assert.deepEqual(contactOnly(await kept(people), hmacs), [hmacs[2]]);
  const login = person("104", "contact@example.invalid");
  assert.deepEqual(contactOnly(await kept([...people, login]), hmacs), []);
  const open = [{ hmac: hmacs[2] ?? "", evidence: deletion() }];
  assert.deepEqual(contactOnly(await kept(people, open), hmacs), []);
  // The pass takes all four.
  for (const found of facts) railsFactSchema.parse(found);
});

void test("a plan without a Stripe id runs until it was paid for, and forever without a date", async () => {
  const live = async (more: object, now = NOW) => {
    const facts = await factsOf(person("101", "a@example.invalid", { plans: [plan(more)] }), now);
    assert.equal(facts.preAxiomLiveSubscriptions, facts.subscriptions[0]?.live ? 1 : 0);
    return facts.subscriptions[0]?.live;
  };
  const until = { paidUntil: "2026-10-01T00:00:00.000Z" };
  assert.equal(await live(until, Date.parse(until.paidUntil) - 1), true);
  assert.equal(await live(until, Date.parse(until.paidUntil)), false);
  assert.equal(await live({ paidUntil: null }), true);
  assert.equal(await live({ paidUntil: null, running: false }), false);
});

void test("a plan with a Stripe id is Stripe's to answer, whatever Rails said last", async () => {
  const facts = await factsOf(
    person("101", "a@example.invalid", {
      customerIds: ["cus_two", "cus_one"],
      plans: [
        plan({ stripeId: "sub_one", paidUntil: "2030-01-01T00:00:00.000Z" }),
        plan({ stripeId: "sub_one" }),
        plan({ stripeId: "sub_two", running: false }),
      ],
    }),
  );
  assert.deepEqual(
    facts.subscriptions.map((row) => row.live),
    [false, false, false],
  );
  assert.deepEqual(facts.subscriptionIds, ["sub_one", "sub_two"]);
  assert.deepEqual(facts.customerIds, ["cus_one", "cus_two"]);
});

void test("purchases say whose they are, and one without a time makes the answer incomplete", async () => {
  const bought = {
    createdAt: "2026-01-01T00:00:00.000Z",
    unrefunded: true,
    own: true,
    chargeId: "ch_one",
  };
  const facts = await factsOf(
    person("101", "a@example.invalid", {
      purchases: [bought, { ...bought, own: false, unrefunded: false, chargeId: null }],
    }),
  );
  assert.equal(facts.coverage, "complete");
  assert.deepEqual(facts.purchases, [
    { createdAt: bought.createdAt, unrefunded: true, selfInitiated: true, chargeId: "ch_one" },
    { createdAt: bought.createdAt, unrefunded: false, selfInitiated: false, chargeId: null },
  ]);
  const untimed = [
    { purchases: [{ ...bought, createdAt: null }] },
    { plans: [plan({ createdAt: null })] },
  ];
  await Promise.all(
    untimed.map(async (more) => {
      const unclear = await factsOf(person("101", "a@example.invalid", more));
      assert.equal(unclear.coverage, "partial");
      assert.equal(onlyRailsAccount(unclear), null);
    }),
  );
});

void test("an open deletion keeps its last evidence as it was, and wins over a newer account", async () => {
  const at = await hash("deleted@example.invalid");
  const stays = deletion({
    resolvedRailsUserId: null,
    ownRailsUserId: "201",
    railsUserCount: 2,
    newerRailsAccounts: [
      { railsUserId: "301", createdAt: "2026-08-02T00:00:00.000Z", neverUsed: true },
    ],
  });
  const newer = person("301", "deleted@example.invalid");
  const live = {
    hmac: await hash("alive@example.invalid"),
    evidence: deletion({ erasureAt: null, authoritySource: undefined }),
  };
  const file = await kept([newer], [{ hmac: at, evidence: stays }, live]);
  // Somebody nobody deleted is in the export, not here.
  assert.deepEqual(
    file.deletions.map((row) => row.hmac),
    [at],
  );
  const [found] = keptFacts(openKeptFile(sealKeptFile(file, key), key), [at], NOW);
  assert.deepEqual(found?.evidence, railsFactSchema.parse(stays));
  assert.deepEqual(keptRailsIds(file).toSorted(), ["201", "301"]);
  // Once the pass has deleted them, the newer account is who has the address.
  const left = withoutPeople(file, new Set(["201"]));
  const [after] = keptFacts(left, [at], NOW);
  assert.equal(after && onlyRailsAccount({ authoritySource: undefined, ...after.evidence }), "301");
  // Evidence that doesn't know the newer account would take it for the deleted one.
  await assert.rejects(kept([newer], [{ hmac: at, evidence: deletion() }]), {
    code: "KEPT_DELETIONS_OUTDATED",
  });
});

const newer = (railsUserId: string) => ({ railsUserId, createdAt: "2026-08-02T00:00:00.000Z" });
void test("a newer account that is deleted by now goes from the open deletion too", async () => {
  const at = await hash("deleted@example.invalid");
  const binding = {
    railsUserId: "201",
    optOutSource: "login" as const,
    scrambled: true,
    namesClear: true,
    canContact: false,
  };
  const open = (accounts: string[]) =>
    deletion({
      resolvedRailsUserId: null,
      ownRailsUserId: "201",
      railsUserCount: 1 + accounts.length,
      newerRailsAccounts: accounts.map(newer),
      preAxiomBindings: [{ ...binding, otherLiveUsers: accounts.length }],
    });
  const file = await kept([], [{ hmac: at, evidence: open(["301", "302"]) }]);
  // Every id the file still has is looked for.
  assert.deepEqual(keptRailsIds(file).toSorted(), ["201", "301", "302"]);
  const evidenceWithout = (...ids: string[]) =>
    withoutPeople(file, new Set(ids)).deletions.map((row) => row.evidence);
  assert.deepEqual(evidenceWithout("999"), [railsFactSchema.parse(open(["301", "302"]))]);
  assert.deepEqual(evidenceWithout("301"), [railsFactSchema.parse(open(["302"]))]);
  // Nobody newer is left: an ordinary deletion of the one account.
  const alone = deletion({ preAxiomBindings: [{ ...binding, otherLiveUsers: 0 }] });
  assert.deepEqual(evidenceWithout("301", "302"), [railsFactSchema.parse(alone)]);
  assert.deepEqual(evidenceWithout("201"), []);
});

void test("deletions the evidence couldn't settle stay in the file too", async () => {
  const at = await hash("deleted@example.invalid");
  const unsettled = [
    { authorityConflict: true },
    { custodyUnresolvedUpperBound: true },
    { preAxiomUnresolvedBindings: 1 },
    {
      preAxiomBindings: [
        {
          railsUserId: "201",
          optOutSource: "login",
          scrambled: true,
          namesClear: true,
          canContact: false,
          otherLiveUsers: 0,
        },
      ],
    },
  ];
  await Promise.all(
    unsettled.map(async (more) => {
      const facts = deletion({ erasureAt: null, authoritySource: undefined, ...more });
      assert.equal((await kept([], [{ hmac: at, evidence: facts }])).deletions.length, 1);
    }),
  );
});

void test("people who were deleted go from the file, and only they", async () => {
  const file = await kept([person("101", "a@example.invalid"), person("102", "b@example.invalid")]);
  const left = withoutPeople(file, new Set(["101", "999"]));
  assert.deepEqual(
    left.people.map((row) => row.id),
    ["102"],
  );
  assert.deepEqual(left.header, file.header);
});

void test("somebody only on the old site: every reason to hold has its own code", () => {
  const plain: OldSiteFacts = {
    atAddress: 1,
    onlyAContact: false,
    openDeletion: false,
    accountHere: false,
    signupStarted: false,
    moved: false,
    othersAtAddress: 0,
    listedAtAddress: true,
    otherAddressHere: false,
    refusalShared: false,
    blocked: false,
    elsewhere: [],
    complete: true,
    pays: false,
    usedSince: false,
  };
  assert.deepEqual(judgeOldSiteOnly(plain), []);
  const each: [Partial<OldSiteFacts>, string][] = [
    [{ accountHere: true }, "OLD_SITE_ACCOUNT_HERE"],
    [{ signupStarted: true }, "OLD_SITE_SIGNUP_STARTED"],
    [{ openDeletion: true }, "OLD_SITE_DELETION_OPEN"],
    [{ atAddress: 0 }, "OLD_SITE_NOBODY_AT_ADDRESS"],
    [{ atAddress: 0, onlyAContact: true }, "OLD_SITE_CONTACT_ONLY"],
    [{ atAddress: 2 }, "OLD_SITE_SEVERAL_AT_ADDRESS"],
    [{ moved: true }, "OLD_SITE_ADDRESS_MOVED"],
    [{ othersAtAddress: 1 }, "OLD_SITE_SHARED_ADDRESS"],
    [{ listedAtAddress: false }, "OLD_SITE_NOT_IN_INDEX"],
    [{ otherAddressHere: true }, "OLD_SITE_OTHER_ADDRESS_HERE"],
    [{ refusalShared: true }, "OLD_SITE_REFUSAL_SHARED"],
    [{ blocked: true }, "OLD_SITE_ALREADY_BLOCKED"],
    [{ elsewhere: ["egghead_Comment.fields"] }, "OLD_SITE_FOUND_ELSEWHERE"],
    [{ complete: false }, "OLD_SITE_EVIDENCE_INCOMPLETE"],
    [{ pays: true }, "OLD_SITE_STILL_PAYS"],
    [{ usedSince: true }, "OLD_SITE_USED_SINCE"],
  ];
  for (const [change, code] of each)
    assert.deepEqual(judgeOldSiteOnly({ ...plain, ...change }), [code]);
  assert.equal(judgeOldSiteOnly({ ...plain, moved: true, pays: true }).length, 2);
});

void test("an address is another old account's only if every account here at it is that one's", () => {
  const others = new Set(["102", "103"]);
  const at = (owners: string[], bound: (string | null)[]) =>
    accountsOfAnother(
      owners.map((owner) => ({ owner })),
      bound.map((railsUserId) => ({ railsUserId })),
      others,
    );
  assert.deepEqual(at(["a", "a"], ["102"]), new Set(["a"]));
  assert.deepEqual(at(["a", "b"], ["102", "103"]), new Set(["a", "b"]));
  assert.equal(at(["a", "b"], ["102", null]), null);
  assert.equal(at(["a"], ["777"]), null);
  // An account that was gone when we asked whose it is, and a row that names none.
  assert.equal(at(["a", "b"], ["102"]), null);
  assert.equal(at(["a"], []), null);
  assert.equal(at([], []), null);
  assert.equal(accountsOfAnother([{ owner: "a" }, {}], [{ railsUserId: "102" }], others), null);
});

const bought = (createdAt: string | null) => ({
  createdAt,
  unrefunded: true,
  own: true,
  chargeId: null,
});
void test("the newest account and purchase are named, whoever they belong to", async () => {
  const { people } = await readKeptExport(
    exported([
      person("1", "a@example.invalid", {
        purchases: [bought("2026-08-02T00:00:00.000Z"), bought("2020-01-01T00:00:00.000Z")],
      }),
      person("2", "b@example.invalid", {
        createdAt: "2026-08-01T00:00:00.000Z",
        purchases: [bought(null)],
      }),
      person("3", "c@example.invalid", { createdAt: null }),
    ]),
    key,
  );
  assert.deepEqual(newestIn(people), {
    newestAccountAt: "2026-08-01T00:00:00.000Z",
    newestPurchaseAt: "2026-08-02T00:00:00.000Z",
  });
  assert.deepEqual(newestIn([]), { newestAccountAt: null, newestPurchaseAt: null });
});
