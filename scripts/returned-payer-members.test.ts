import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  LiftInputError,
  liftRowSchema,
  type LiftSnapshot,
} from "../apps/web/src/access/returned-payer-lift";
import { findLiftMembers } from "../apps/web/src/access/returned-payer-members";
import { returnedProofSchema } from "../apps/web/src/access/returned-payer-proof";

const KEY = "synthetic-members-key";
const CAPTURED = "2026-12-10T00:00:00.000Z";
type Listed = {
  email: string;
  railsUserIds?: string[];
  liftedAt?: string | null;
  liftRailsUserId?: string;
  liftedSource?: string;
};

const LIFTED = "2026-12-05T00:00:00.000Z";
const bySignIn = { liftedAt: LIFTED, fromSignIn: true };
/** The proof lists the rows in the order given here; the table gives them by hash. */
async function world(listed: Listed[], users: LiftSnapshot["users"], railsKey = KEY) {
  const entries = await Promise.all(
    listed.map(async (entry) => ({
      ...entry,
      hmac: await suppressionHmac(entry.email, KEY),
      railsHmac: await suppressionHmac(entry.email, railsKey),
    })),
  );
  const proof = returnedProofSchema.parse({
    format: "egghead-returned-payer-proof/v2",
    optOutsWithoutHash: 0,
    capturedAt: CAPTURED,
    challenge: "members",
    complete: true,
    coverage: ["users", "mailkick_opt_outs", "contacts", "oauth", "email_change_requests"],
    subjects: entries.map(({ hmac, railsHmac, railsUserIds = [] }) => ({
      hmac,
      paid: false,
      oauthOnly: false,
      bindings: [],
      // Rails can only file an account under a listed hash that its own key gives.
      liveUsers: (hmac === railsHmac ? railsUserIds : []).map((railsUserId) => ({
        railsUserId,
        identityHmac: hmac,
        createdAt: "2026-12-01T00:00:00.000Z",
        scrubbed: false,
        banned: false,
        plainAddress: true,
        lastActiveAt: null,
        addressRequestedAt: [],
      })),
    })),
  });
  const rows = entries
    .map(({ hmac, liftedAt = LIFTED, liftRailsUserId = null, liftedSource = "self sign-in" }) =>
      liftRowSchema.parse({
        hmac,
        source: "Sensitive Person source@example.test",
        createdAt: "2026-01-01T00:00:00.000Z",
        liftedAt,
        liftedSource: liftedAt && liftedSource,
        railsReturnedAt: null,
        railsReturnedUserId: liftRailsUserId,
        reErasedAt: null,
      }),
    )
    .toSorted((a, b) => a.hmac.localeCompare(b.hmac));
  return {
    proof,
    snapshot: { rows, users },
    key: KEY,
    now: Date.parse(CAPTURED) + 1000,
    maxAgeMs: 300_000,
  };
}
const known = {
  email: "known@example.test",
  railsUserIds: ["20"],
  liftRailsUserId: "20",
  liftedAt: "2026-12-06T00:00:00.000Z",
  liftedSource: "Sensitive Person",
};
const knownUser = { id: "cb20", email: "known@example.test", legacyRailsUserId: "20" };

void test("each lifted row leads to its members and Rails accounts, numbered as in the proof", async () => {
  const input = await world(
    [
      { email: "still-listed@example.test", railsUserIds: ["10"], liftedAt: null },
      known,
      { email: "nobody-here@example.test", railsUserIds: ["30"] },
      { email: "moved-in-rails@example.test" },
      { email: "nowhere@example.test" },
      { email: "twice@example.test", railsUserIds: ["50", "51"] },
    ],
    [
      { id: "cb10", email: "still-listed@example.test", legacyRailsUserId: "10" },
      knownUser,
      { id: "cb40", email: "moved-in-rails@example.test", legacyRailsUserId: "40" },
      { id: "cb51", email: "\t Twice@Example.TEST ", legacyRailsUserId: "51" },
      // The last match proves nothing about the key, which an earlier one did.
      { id: "cb50", email: "twice@example.test", legacyRailsUserId: null },
      { id: "cb60", email: "not-listed@example.test", legacyRailsUserId: "60" },
      { id: "cb70", email: "  ", legacyRailsUserId: "70" },
    ],
  );
  const rows = await findLiftMembers(input);
  assert.deepEqual(rows, [
    {
      row: 2,
      liftedAt: "2026-12-06T00:00:00.000Z",
      fromSignIn: false,
      liftRailsUserId: "20",
      members: [{ id: "cb20", railsUserId: "20" }],
      railsUserIds: ["20"],
    },
    { row: 3, ...bySignIn, liftRailsUserId: null, members: [], railsUserIds: ["30"] },
    {
      row: 4,
      ...bySignIn,
      liftRailsUserId: null,
      members: [{ id: "cb40", railsUserId: "40" }],
      railsUserIds: [],
    },
    { row: 5, ...bySignIn, liftRailsUserId: null, members: [], railsUserIds: [] },
    {
      row: 6,
      ...bySignIn,
      liftRailsUserId: null,
      members: [
        { id: "cb51", railsUserId: "51" },
        { id: "cb50", railsUserId: null },
      ],
      railsUserIds: ["50", "51"],
    },
  ]);
  const text = JSON.stringify(rows);
  assert.doesNotMatch(text, /@|Sensitive|[0-9a-f]{64}/);
  assert.equal(text.includes(KEY), false);
});

const refusesKey = (error: unknown) =>
  error instanceof LiftInputError &&
  error.message.startsWith("The key check failed") &&
  !/@|[0-9a-f]{64}/.test(error.message);

void test("a wrong key here refuses instead of showing rows without a member", async () => {
  const input = await world([known], [knownUser]);
  await assert.rejects(findLiftMembers({ ...input, key: "another-key" }), refusesKey);
});

void test("a wrong key in Rails refuses instead of showing rows without a Rails account", async () => {
  await assert.rejects(
    findLiftMembers(await world([known], [knownUser], "another-key")),
    refusesKey,
  );
});

void test("the key counts as checked only when both sides lead to the same person", async () => {
  const other = { ...knownUser, legacyRailsUserId: "21" };
  await assert.rejects(findLiftMembers(await world([known], [other])), refusesKey);
  const unlinked = { ...knownUser, legacyRailsUserId: null };
  await assert.rejects(findLiftMembers(await world([known], [unlinked])), refusesKey);
});

void test("an address that is still blocked can prove the key", async () => {
  const input = await world(
    [{ ...known, liftedAt: null }, { email: "nowhere@example.test" }],
    [knownUser],
  );
  assert.deepEqual(await findLiftMembers(input), [
    { row: 2, ...bySignIn, liftRailsUserId: null, members: [], railsUserIds: [] },
  ]);
});

void test("with nothing lifted the list is empty, but an old proof still refuses", async () => {
  const input = await world([{ email: "nowhere@example.test", liftedAt: null }], []);
  assert.deepEqual(await findLiftMembers(input), []);
  await assert.rejects(findLiftMembers({ ...input, now: input.now + 300_000 }), /too old/);
});

void test("a lifted row the proof doesn't have refuses", async () => {
  const input = await world([known, { email: "new-lift@example.test" }], [knownUser]);
  input.proof.subjects.pop();
  await assert.rejects(
    findLiftMembers(input),
    (error: unknown) =>
      error instanceof LiftInputError && error.message.includes("every lifted row"),
  );
});

void test("an old or future proof refuses", async () => {
  const input = await world([known], [knownUser]);
  const at = Date.parse(CAPTURED);
  await assert.rejects(
    findLiftMembers({ ...input, now: at + 300_001 }),
    (error: unknown) => error instanceof LiftInputError && error.message.includes("too old"),
  );
  await assert.rejects(findLiftMembers({ ...input, now: at - 1 }), /stale or future/);
});
