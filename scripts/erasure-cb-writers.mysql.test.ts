// The erasure pass against the real writers, on native MySQL 8 with real locks.
// The pass takes locks in its own order, so it and a writer can deadlock. These
// tests prove the writer's side: a writer MySQL stops loses no event. Native
// fixture only; never consumes a DATABASE_URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import {
  stripeCustomerSubscriptionUpdated,
  stripeSubscriptionCheckoutSessionComplete,
} from "../apps/web/src/inngest/stripe-subscription";
import { isLockConflict } from "../apps/web/src/subscriptions/store";
import { emit, fixture, http, runCli, WITNESS_EVENT } from "./fixtures/erasure-cb/cli-fixture";
import {
  RENEWED,
  ballastTable,
  count,
  grantWriter,
  journalOf,
  localStatus,
  pausing,
  seedEndedPlan,
  seedPreferences,
  seedRailsGrant,
  seedSubscription,
  untilLockWait,
  usersNamed,
  withSubscriptionWriter,
  type Fixture,
} from "./fixtures/erasure-cb/writers";

/** What the worker says about a plan whose owner was erased. It also alerts. */
const SKIPPED_ERASED_PLAN = { status: "skipped", reason: "incomplete-subscription-row" };
const grantLedger = async (f: Fixture) => [
  await count(f, "SELECT COUNT(*) AS n FROM GrantEventClaim"),
  await count(
    f,
    `SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId <> '${WITNESS_EVENT}'`,
  ),
];
void test("a grant event MySQL stops in a deadlock answers 503, leaves nothing behind, and is redelivered", async () =>
  fixture(async (f) => {
    await seedRailsGrant(f);
    await seedPreferences(f);
    await f.dry();
    const { deliver, conflicts } = grantWriter(f);
    let first: Promise<Response> | undefined;
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http,
        emit,
        // The pass holds the grant row. The handler takes its index entry, then waits.
        beforeMutations: async () => {
          first = deliver();
          await untilLockWait(f);
        },
      }),
      0,
    );
    assert.equal((await first)?.status, 503);
    assert.deepEqual(conflicts, [1213], "MySQL stopped the handler, not the pass");
    assert.deepEqual(await grantLedger(f), [0, 0], "no claim may hide the redelivery");
    assert.equal(await usersNamed(f, "target"), 0);
    const again = await deliver();
    assert.equal(again.status, 200);
    assert.deepEqual(await grantLedger(f), [1, 1]);
  }));

void test("a grant event that wins the deadlock is saved, and the pass holds that person", async () =>
  fixture(async (f) => {
    await seedRailsGrant(f);
    await ballastTable(f);
    await f.dry();
    const { deliver, conflicts } = grantWriter(f, { heavy: true });
    let first: Promise<Response> | undefined;
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http,
        emit,
        beforeMutations: async () => {
          first = deliver();
          await untilLockWait(f);
        },
      }),
      2,
    );
    assert.equal((await first)?.status, 200);
    assert.deepEqual(conflicts, []);
    assert.deepEqual(await grantLedger(f), [1, 1]);
    assert.equal(await usersNamed(f, "target"), 1);
    assert.ok((await journalOf(f)).includes("DEADLOCK_RETRY"));
    assert.equal(
      await count(f, "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE expiresAt <= NOW()"),
      1,
      "the grant end was written",
    );
  }));

void test("a grant event that waits too long for the pass answers 503 and is redelivered", async () =>
  fixture(async (f) => {
    await seedRailsGrant(f);
    await f.dry();
    const { deliver, conflicts } = grantWriter(f, { lockWaitSeconds: 1 });
    const statuses: number[] = [];
    const apply = await f.applyArgs();
    assert.equal(
      await runCli(apply.argv, f.env, {
        http,
        emit,
        beforeMutations: async () => {
          statuses.push((await deliver()).status);
        },
      }),
      0,
    );
    assert.deepEqual(statuses, [503]);
    assert.deepEqual(conflicts, [1205]);
    assert.deepEqual(await grantLedger(f), [0, 0]);
    assert.equal((await deliver()).status, 200);
  }));

/** Run the pass; just before its nth matching lock, let the writer get in and wait. */
async function collide(
  f: Fixture,
  input: {
    at: RegExp;
    nth?: number;
    start: () => Promise<unknown>;
    late?: () => Promise<unknown>;
  },
) {
  let seen = 0;
  let armed = false;
  let writing: Promise<unknown> | undefined;
  const apply = await f.applyArgs();
  const code = await runCli(apply.argv, f.env, {
    http,
    emit,
    beforeTransaction: async () => {
      await input.late?.();
      armed = true;
    },
    connect: pausing(async (sql) => {
      if (!armed || !input.at.test(sql) || ++seen !== (input.nth ?? 1)) return;
      writing = input.start();
      // Keep a rejection handled until the test looks at it.
      writing.catch(() => undefined);
      await untilLockWait(f);
    }),
  }).then(
    (value) => ({ exit: value }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
  assert.ok(writing, "the pass never reached the lock this test pauses at");
  return { code, writing };
}

for (const heavy of [false, true])
  void test(`a subscription event that deadlocks with the pass is run again (${heavy ? "pass" : "writer"} stopped)`, async () =>
    fixture(async (f) => {
      await seedEndedPlan(f);
      await ballastTable(f);
      await f.dry();
      await withSubscriptionWriter(f, { heavy }, async (writer) => {
        // The pass has the access row and wants the subscription; the writer has
        // the subscription and wants the access row.
        const { code, writing } = await collide(f, {
          at: /egghead_Subscription.*FOR UPDATE/,
          start: async () => writer.deliver("canceled", "sub_saved", "cus_saved"),
        });
        const result = await writing;
        if (heavy) {
          assert.equal(writer.attempts(), 1);
          assert.equal(z.object({ status: z.string() }).parse(result).status, "applied");
          assert.deepEqual(code, { exit: 2 });
          assert.ok((await journalOf(f)).includes("DEADLOCK_RETRY"));
          assert.equal(await usersNamed(f, "target"), 1);
          assert.equal(await localStatus(f, "saved"), "canceled");
        } else {
          assert.equal(writer.attempts(), 2, "the whole transaction ran again");
          assert.deepEqual(code, { exit: 0 });
          assert.equal(await usersNamed(f, "target"), 0);
          assert.deepEqual(result, SKIPPED_ERASED_PLAN);
        }
      });
    }));

void test("a subscription event that keeps waiting throws an ordinary error, so Inngest retries it", async () =>
  fixture(async (f) => {
    await seedEndedPlan(f);
    await f.dry();
    await withSubscriptionWriter(f, { lockWaitSeconds: 1 }, async (writer) => {
      let thrown: unknown;
      const apply = await f.applyArgs();
      const code = await runCli(apply.argv, f.env, {
        http,
        emit,
        beforeMutations: async () => {
          try {
            await writer.deliver("canceled", "sub_saved", "cus_saved");
          } catch (error) {
            thrown = error;
          }
        },
      });
      assert.equal(code, 0);
      assert.equal(writer.attempts(), 3);
      assert.ok(isLockConflict(thrown), "the lock error itself leaves the step");
      assert.ok(thrown instanceof Error && thrown.name !== "NonRetriableError");
      // The retry finds the plan row without a name on it.
      assert.deepEqual(
        await writer.deliver("canceled", "sub_saved", "cus_saved"),
        SKIPPED_ERASED_PLAN,
      );
    });
  }));

// A team the person isn't in when the pass plans them, and joins just before
// the pass locks their rows. It then locks the team's organization and seats.
const LATE_ROWS = {
  "a seat in someone else's team":
    "INSERT INTO egghead_OrganizationMembership (id,organizationId,invitedById,userId) VALUES ('z-late','org_team','owner','target')",
  "an invitation they sent":
    "INSERT INTO egghead_OrganizationMembership (id,organizationId,invitedById,userId) VALUES ('z-late','org_team','target','member')",
};
for (const [name, sql] of Object.entries(LATE_ROWS))
  for (const heavy of [false, true])
    void test(`a team's renewal survives a deadlock over shared rows: ${name} (${heavy ? "pass" : "writer"} stopped)`, async () =>
      fixture(async (f) => {
        await seedSubscription(f, {
          name: "team",
          owner: "owner",
          kind: "team",
          seats: [{ membership: "a-owner", user: "owner", invitedBy: "owner" }],
        });
        await ballastTable(f);
        await f.dry();
        await withSubscriptionWriter(f, { heavy }, async (writer) => {
          const { code, writing } = await collide(f, {
            late: () => f.db.query(sql),
            at: /egghead_OrganizationMembership.*FOR UPDATE/,
            nth: 2,
            start: async () => writer.deliver("renewed", "sub_team", "cus_team"),
          });
          const result = await writing;
          assert.deepEqual(
            z.object({ status: z.string() }).parse(result),
            { status: "applied" },
            "the renewal is written either way",
          );
          assert.equal(writer.attempts(), heavy ? 1 : 2);
          assert.equal(
            await count(
              f,
              "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE userId = 'owner' AND deletedAt IS NULL AND UNIX_TIMESTAMP(expiresAt) = ?",
              [String(RENEWED)],
            ),
            1,
          );
          assert.equal(await usersNamed(f, "target"), 1, "nobody is deleted");
          assert.deepEqual(code, { exit: 2 }, "held, and the run went on to its end");
        });
      }));

void test("an invitation without a key seats nobody on a team whose owner was deleted", async () =>
  fixture(async (f) => {
    const inviteKey = "5d2b7c1e-0000-4000-8000-000000000001";
    await seedEndedPlan(f);
    await f.db.query(
      `UPDATE egghead_Subscription SET fields = JSON_SET(fields, '$.membershipKind', 'team', '$.seats', 5, '$.membershipState.kind', 'team', '$.membershipState.seats', 5, '$.teamInviteKey', '${inviteKey}') WHERE id = 'local_saved'`,
    );
    await f.dry();
    const apply = await f.applyArgs();
    assert.equal(await runCli(apply.argv, f.env, { http, emit }), 0);
    assert.equal(await usersNamed(f, "target"), 0);
    await withSubscriptionWriter(f, {}, async (writer) => {
      const accept = (key: string | null) => writer.accept("local_saved", key, "invited");
      assert.equal(await accept(null), "not-found");
      assert.equal(await accept(inviteKey), "not-found");
      // Even if the row had its organization back and its plan ran, the key that stayed is enough.
      await f.db.query(
        "UPDATE egghead_Subscription SET organizationId = 'org_saved' WHERE id = 'local_saved'",
      );
      assert.equal(await accept(null), "not-found");
      assert.equal(await accept(inviteKey), "assigned", "only the key was in the way");
    });
  }));

void test("both subscription functions keep Inngest's retries", () => {
  for (const fn of [stripeCustomerSubscriptionUpdated, stripeSubscriptionCheckoutSessionComplete])
    assert.notEqual(fn.opts.retries, 0);
});
