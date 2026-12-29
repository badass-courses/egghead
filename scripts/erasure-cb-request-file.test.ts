// The file of reviewed direct requests, and the rule for other old accounts at an
// address. No database. The pass itself: erasure-cb-without-rails.mysql.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RailsFacts } from "./erasure-cb-model";
import {
  applyNativeRequests,
  canonicalNativeRequests,
  parseNativeRequests,
  type NativeRequestFile,
} from "./erasure-cb-native-request";
import { railsFactSchema } from "./erasure-cb-evidence";
import { judgeNeighbour } from "./erasure-cb-shared-address";

const request = {
  hmac: "a".repeat(64),
  requestedAt: "2026-06-01T09:30:00.000Z",
  reviewer: "desk",
  supportReference: "case-1",
  provenBy: "answered-mail" as const,
};
const file = (more: Partial<NativeRequestFile>): NativeRequestFile => ({
  version: 2,
  approval: "desk-review-fixture",
  requests: [request],
  ...more,
});
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

void test("every request says how the account was proven, and a file from before that is named", () => {
  const { provenBy: _dropped, ...unproven } = request;
  assert.throws(() => parseNativeRequests(line({ ...file({}), requests: [unproven] })), {
    code: "NATIVE_REQUEST_FILE_INVALID",
  });
  assert.throws(
    () => parseNativeRequests(line({ ...file({}), requests: [{ ...request, provenBy: "phone" }] })),
    { code: "NATIVE_REQUEST_FILE_INVALID" },
  );
  // The real member can sign in while somebody else asks.
  assert.throws(
    () =>
      parseNativeRequests(line({ ...file({}), requests: [{ ...request, provenBy: "signed-in" }] })),
    { code: "NATIVE_REQUEST_FILE_INVALID" },
  );
  assert.throws(
    () => parseNativeRequests(line({ ...file({}), version: 1, requests: [unproven] })),
    { code: "NATIVE_REQUEST_FILE_OLD_VERSION" },
  );
  // Nobody is an old member by saying that they aren't.
  assert.throws(
    () => parseNativeRequests(line({ ...file({}), requests: [{ ...request, oldMember: false }] })),
    { code: "NATIVE_REQUEST_FILE_INVALID" },
  );
});

void test("the one accepted form: what the runbook shows, with an old member in it", () => {
  const bytes = canonicalNativeRequests(file({ requests: [{ ...request, oldMember: true }] }));
  assert.equal(
    bytes,
    `{"version":2,"approval":"desk-review-fixture","requests":[{"hmac":"${request.hmac}","requestedAt":"${request.requestedAt}","reviewer":"desk","supportReference":"case-1","provenBy":"answered-mail","oldMember":true}]}\n`,
  );
  assert.equal(canonicalNativeRequests(parseNativeRequests(bytes)), bytes);
  // Somebody Rails deleted before they came here: an old member, by the address alone.
  const cleared = { ...request, provenBy: "deleted-in-rails" as const, oldMember: true as const };
  const text = canonicalNativeRequests(file({ requests: [cleared] }));
  assert.ok(text.includes('"provenBy":"deleted-in-rails","oldMember":true}'));
  assert.equal(canonicalNativeRequests(parseNativeRequests(text)), text);
  const { oldMember: _left, ...notOld } = cleared;
  for (const wrong of [
    notOld,
    { ...notOld, onlyOnOldSite: true },
    { ...cleared, userId: "somebody", askedHmac: request.hmac },
  ])
    assert.throws(() => parseNativeRequests(line({ ...file({}), requests: [wrong] })), {
      code: "NATIVE_REQUEST_FILE_INVALID",
    });
  // Nobody files whose another account is: the evidence says it.
  for (const wrong of [{ ...file({}), sharedAddresses: [] }, file({ requests: [] })])
    assert.throws(() => parseNativeRequests(line(wrong)), { code: "NATIVE_REQUEST_FILE_INVALID" });
});

void test("evidence has to say when somebody last signed in, or that nobody ever did", () => {
  const facts = {
    erasureAt: null,
    userCreatedAt: "2015-01-01T00:00:00.000Z",
    customerIds: [],
    subscriptions: [],
    purchases: [],
    coverage: "complete",
  };
  assert.equal(railsFactSchema.safeParse({ ...facts, lastSignInAt: null }).success, true);
  assert.equal(railsFactSchema.safeParse(facts).success, false);
});

const own = (more: Partial<RailsFacts> = {}): RailsFacts => ({
  coverage: "complete",
  railsUserCount: 1,
  resolvedRailsUserId: "101",
  preAxiomReadComplete: true,
  preAxiomUnresolvedBindings: 0,
  preAxiomBindings: [],
  loginAtAddress: false,
  erasureAt: null,
  userCreatedAt: "2015-01-01T00:00:00.000Z",
  lastSignInAt: null,
  importedAt: null,
  customerIds: ["cus_one", "cus_two"],
  subscriptionIds: ["sub_one", "sub_two"],
  subscriptions: [
    { createdAt: "2020-01-01T00:00:00.000Z", live: false },
    { createdAt: "2021-01-01T00:00:00.000Z", live: false },
  ],
  purchases: [],
  ...more,
});

void test("one account's facts from two addresses: its login's, if both say the same", () => {
  const [here, former] = ["a".repeat(64), "b".repeat(64)] as const;
  const eligible = (contact: Partial<RailsFacts>, login: Partial<RailsFacts> = {}) => {
    const { rails, findings } = applyNativeRequests({
      requests: [{ ...request, hmac: here, oldMember: true }],
      rails: new Map([
        [here, own(contact)],
        [former, own({ loginAtAddress: true, lastSignInAt: request.requestedAt, ...login })],
      ]),
      candidates: new Set([here]),
      addressesAt: () => [],
      moved: [{ former, now: here, railsUserId: "101", released: false }],
      asOf: Date.parse("2026-06-02T00:00:00.000Z"),
    });
    // The login's facts, never the contact's.
    if (!findings.size) assert.equal(rails.get(here)?.lastSignInAt, request.requestedAt);
    return findings.size === 0;
  };
  assert.equal(eligible({}), true);
  // The order they come in says nothing.
  const { customerIds, subscriptionIds, subscriptions } = own();
  assert.equal(
    eligible({
      customerIds: customerIds.toReversed(),
      subscriptionIds: (subscriptionIds ?? []).toReversed(),
      subscriptions: subscriptions.toReversed(),
    }),
    true,
  );
  assert.equal(eligible({ loginAtAddress: true }), false);
  assert.equal(eligible({}, { loginAtAddress: false }), false);
  assert.equal(eligible({ customerIds: ["cus_one"] }), false);
  assert.equal(eligible({ subscriptionIds: ["sub_one"] }), false);
  assert.equal(eligible({ subscriptions: [] }), false);
  assert.equal(
    eligible({ subscriptions: subscriptions.map(({ createdAt }) => ({ createdAt, live: true })) }),
    false,
  );
  assert.equal(eligible({ erasureAt: "2026-05-01T00:00:00.000Z" }), false);
});

const judge = (more: Partial<Parameters<typeof judgeNeighbour>[0]>) =>
  judgeNeighbour({
    deleted: false,
    released: "no",
    askedFor: "yes",
    hasAccountHere: false,
    paysInRails: false,
    usedSince: false,
    ...more,
  });

void test("another old account at the address: what becomes of its rows, and who holds", () => {
  assert.deepEqual(judge({}), { goes: "account" });
  // Whatever an account has or pays doesn't matter once it is deleted, or has left.
  const everything = { hasAccountHere: true, paysInRails: true, usedSince: true };
  assert.deepEqual(judge({ ...everything, deleted: true }), { goes: "address" });
  assert.deepEqual(judge({ ...everything, released: "yes" }), { goes: "nothing" });
  assert.deepEqual(judge({ ...everything, askedFor: "no" }), { goes: "nothing" });
  const holds = (more: Parameters<typeof judge>[0]) => judge(more).hold;
  assert.equal(holds(everything), "SHARED_ADDRESS_NEEDS_OWN_REQUEST");
  assert.equal(holds({ ...everything, askedFor: "unclear" }), "SHARED_ADDRESS_NEEDS_OWN_REQUEST");
  assert.equal(holds({ askedFor: "unclear", paysInRails: true }), "SHARED_ADDRESS_UNCLEAR");
  assert.equal(holds({ paysInRails: true, usedSince: true }), "SHARED_ADDRESS_STILL_PAYS");
  // A move is on record, but no longer whose: Rails' yes doesn't settle that.
  assert.deepEqual(judge({ released: "unreadable" }), {
    goes: "nothing",
    hold: "SHARED_ADDRESS_UNCLEAR",
  });
  assert.equal(
    holds({ released: "unreadable", hasAccountHere: true }),
    "SHARED_ADDRESS_NEEDS_OWN_REQUEST",
  );
  assert.deepEqual(judge({ released: "unreadable", deleted: true }), { goes: "address" });
  assert.deepEqual(judge({ released: "unreadable", askedFor: "no" }), { goes: "nothing" });
  assert.equal(holds({ usedSince: true }), "SHARED_ADDRESS_USED_SINCE");
});
