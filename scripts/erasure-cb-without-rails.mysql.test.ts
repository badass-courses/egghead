// Deleting a person whose Rails account isn't deleted first: old members by a
// reviewed direct request, new people at a released address, and addresses that
// more than one old account has. The real pass on MySQL, with made-up people.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { markerRow } from "../apps/web/src/marketing/marker";
import { contactHash } from "../apps/web/src/old-mail/identity";
import { deliveryRow } from "../apps/web/src/old-mail/lookup";
import {
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
} from "../apps/web/src/signup/signup-route";
import { refusalsLeft } from "./erasure-cb-late-refusals";
import { openPlan, sealPlan, type CliDependencies } from "./erasure-cb-pass";
import { errorCode, refuse } from "./erasure-cb-evidence";
import { sha, TOMBSTONE } from "./erasure-cb-model";
import { schemaSql } from "./erasure-cb-reads";
import { inventory, queryRows } from "./erasure-cb-store";
import { sequence } from "./erasure-cb-sequence";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { emptyHttp, key, runCli } from "./fixtures/erasure-cb/cli-fixture";
import {
  BYSTANDER,
  FORMER,
  HERE,
  MARKETING_KEY,
  deletedInRails,
  erased,
  hash,
  held,
  inWorld,
  newerAccountAt,
  nobody,
  railsAccount,
  type Facts,
  type World,
} from "./fixtures/erasure-cb/without-rails-world";

void test("an old member who never moved goes by a reviewed request, with their row and one mark", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.person("other", "other@example.invalid", "102");
    await w.listed(HERE, "101", true);
    await w.listed("other@example.invalid", "102");
    await w.seal();
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, [[HERE, railsAccount("101")]]);
    // The preflight says the same before anything is written.
    assert.equal((await w.dry({}, ["--native-preflight"])).expectedDeleteCount, 1);
    await w.given({ requests }, [[HERE, railsAccount("101")]]);
    const plan = await erased(w, requests);
    assert.equal(plan.legacyIndexMarkers, 1);
    assert.equal(plan.legacyIndexStays, 0);
    assert.deepEqual(plan.sharedAddresses, { accounts: 0, sha256: null });
    await w.left({
      people: ["other"],
      rows: [["102", "other@example.invalid"]],
      marks: ["101"],
    });
    // The same request again finds nobody, and says so.
    await w.given({ requests }, []);
    await assert.rejects(w.dry(), { code: "NATIVE_REQUEST_SUBJECT_NOT_DISCOVERED" });
    await assert.rejects(w.block(requests), { code: "NATIVE_REQUEST_ALREADY_SUPPRESSED" });
  }));

/** The address Rails left behind for account 101 when it deleted it. */
const SCRAMBLED = "User_101_0a1b2c3d@example.com";
const deletedBefore = { oldMember: true, provenBy: "deleted-in-rails" } as const;
const holds = (blockers: string | string[] | null) =>
  Array.isArray(blockers) && blockers.includes("NATIVE_REQUEST_INELIGIBLE");
/** What Rails says about that address: its account has it, and nobody can sign in there. */
const scrambledAccount = (id = "101", more: Facts = {}) =>
  railsAccount(id, { loginAtAddress: false, ...more });

void test("somebody Rails had deleted before they came here goes by the address it left behind", () =>
  inWorld(async (w) => {
    await w.person("old", SCRAMBLED, "101");
    await w.person("other", "other@example.invalid", "102");
    await w.listed("other@example.invalid", "102");
    await w.db.query("UPDATE egghead_User SET name = 'A Name' WHERE id = 'old'");
    await w.db.query(
      "INSERT INTO egghead_ResourceProgress (userId,resourceId,completedAt,createdAt,updatedAt,fields) VALUES ('old','lesson','2020-01-01','2020-01-01','2020-01-01','{}')",
    );
    await w.seal();
    // The pass doesn't find them by itself: that address was never blocked.
    await w.given({ requests: [] }, []);
    assert.deepEqual(await w.handoff([]), []);
    const requests = [await w.request(SCRAMBLED, deletedBefore)];
    const rails = [[SCRAMBLED, scrambledAccount()]] as const;
    await w.given({ requests }, rails);
    assert.equal((await w.dry({}, ["--native-preflight"])).expectedDeleteCount, 1);
    await w.given({ requests }, rails);
    const plan = await erased(w, requests);
    assert.equal(plan.legacyIndexMarkers, 1);
    await w.left({
      people: ["other"],
      rows: [["102", "other@example.invalid"]],
      marks: ["101"],
    });
    const progress = await queryRows(w.db, "SELECT userId FROM egghead_ResourceProgress");
    assert.deepEqual(progress, []);
  }));

void test("deleted in Rails before: only the scrambled address of their own account says so, and nothing else can come from it", () =>
  inWorld(async (w) => {
    /** Null if they would go, or what holds them or refuses the whole file. */
    const answer = async (
      email: string,
      more: Parameters<World["request"]>[1],
      facts = scrambledAccount(),
      railsUserId = "101",
    ) => {
      await w.db.query("DELETE FROM egghead_User");
      await w.person("old", email, railsUserId);
      await w.given({ requests: [await w.request(email, more)] }, [[email, facts]]);
      try {
        const { expectedDeleteCount, targets } = await w.dry({}, ["--native-preflight"]);
        return expectedDeleteCount === 1 ? null : targets.flatMap(({ blockers }) => blockers);
      } catch (error) {
        return errorCode(error);
      }
    };
    const refused = "NATIVE_REQUEST_PROOF_WRONG_FOR_ADDRESS";
    assert.equal(await answer(SCRAMBLED, deletedBefore), null);
    // A real address, and ones that only look like it, stop everybody in the file.
    await sequence(
      [
        HERE,
        "user_101_0a1b2c3d@example.org",
        "user_101@example.com",
        "user_1010_0a1b2c3d@example.com",
      ],
      async (email) => {
        assert.deepEqual(await answer(email, deletedBefore), refused, email);
      },
    );
    assert.deepEqual(await answer(SCRAMBLED, deletedBefore, scrambledAccount("102")), refused);
    // Rails says that nobody has the address, or two do.
    await sequence([nobody, scrambledAccount("101", { railsUserCount: 2 })], async (facts) => {
      assert.ok(holds(await answer(SCRAMBLED, deletedBefore, facts)));
    });
    // The account here is another one's.
    assert.ok(holds(await answer(SCRAMBLED, deletedBefore, scrambledAccount(), "102")));
    // Nobody can write to us from there, or answer a mail.
    await sequence(["own-address", "answered-mail"] as const, async (provenBy) => {
      assert.deepEqual(await answer(SCRAMBLED, { oldMember: true, provenBy }), refused);
      assert.equal(await answer(HERE, { oldMember: true, provenBy }, railsAccount("101")), null);
    });
  }));

void test("deleted in Rails before: a member who is still in Rails and was moved to such an address holds", () =>
  inWorld(async (w) => {
    const dry = async (address: string, at: Facts) => {
      const requests = [await w.request(address, deletedBefore)];
      await w.given({ requests }, [
        [address, at],
        [FORMER, railsAccount("101")],
      ]);
      const { expectedDeleteCount, targets } = await w.dry({}, ["--native-preflight"]);
      assert.equal(expectedDeleteCount, 0);
      return targets.map(({ blockers }) => blockers);
    };
    // Rails has nobody at the address, so their own facts are the ones where they were.
    // An address with their own number in it doesn't say either that Rails deleted them.
    const another = "user_999_0a1b2c3d@example.com";
    await sequence([SCRAMBLED, another], async (address) => {
      await w.db.query("DELETE FROM egghead_User");
      await w.db.query("DELETE FROM egghead_MemberEmailChange");
      await w.person("old", address, "101");
      await w.moved("old", FORMER, address, "done");
      assert.deepEqual(await dry(address, nobody), [["NATIVE_REQUEST_INELIGIBLE"]], address);
    });
    // Rails has the account it deleted there, and the index has it there as well.
    await w.listed(another, "999");
    assert.ok(holds((await dry(another, scrambledAccount("999")))[0] ?? null));
    // Or it is deleted here already.
    await w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 999");
    await w.mark("999");
    assert.ok(holds((await dry(another, scrambledAccount("999")))[0] ?? null));
  }));

void test("deleted in Rails before, and somebody uses the account here: they hold, and nobody else does", () =>
  inWorld(async (w) => {
    const another = "user_102_0a1b2c3d@example.com";
    await w.person("old", SCRAMBLED, "101");
    await w.person("other", another, "102");
    const requests = [
      await w.request(SCRAMBLED, deletedBefore),
      await w.request(another, deletedBefore),
    ];
    const prefix = requests[0]?.hmac.slice(0, 16);
    /** What becomes of the first, and of the other. */
    const groups = async () => {
      await w.given({ requests }, [
        [SCRAMBLED, scrambledAccount()],
        [another, scrambledAccount("102")],
      ]);
      const { targets } = await w.dry({}, ["--native-preflight"]);
      return targets
        .toSorted((one, two) => Number(two.prefix === prefix) - Number(one.prefix === prefix))
        .map((target) => target.group);
    };
    assert.deepEqual(await groups(), ["delete", "delete"]);
    await w.db.query(
      "INSERT INTO egghead_Session (sessionToken,userId,expires) VALUES ('session','old','2026-01-01')",
    );
    assert.deepEqual(await groups(), ["returned", "delete"]);
    await w.db.query("DELETE FROM egghead_Session");
    await w.db.query(
      "INSERT INTO egghead_Account (userId,type,provider,providerAccountId) VALUES ('old','oauth','github','4242')",
    );
    assert.deepEqual(await groups(), ["returned", "delete"]);
    await w.db.query("DELETE FROM egghead_Account");
    // Something they did here after the file was written.
    await w.db.query(
      "INSERT INTO egghead_ResourceProgress (userId,resourceId,completedAt,createdAt,updatedAt,fields) VALUES ('old','lesson','2026-06-02','2026-06-02','2026-06-02','{}')",
    );
    assert.deepEqual(await groups(), ["returned", "delete"]);
  }));

void test("deleted in Rails before, with a plan Rails still calls running: Stripe says it, or its own date", () =>
  inWorld(async (w) => {
    const scrambled = [await w.request(SCRAMBLED, deletedBefore)];
    const ordinary = [await w.request(HERE, { oldMember: true })];
    const asked: string[] = [];
    /** Stripe has this one plan. Without a status it never had it. */
    const stripe =
      (id: string, status: string | null): typeof fetch =>
      (raw, init) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        if (!url.pathname.startsWith("/v1/subscriptions/")) return emptyHttp(raw, init);
        asked.push(url.pathname.slice("/v1/subscriptions/".length));
        return Promise.resolve(
          status !== null && url.pathname.endsWith(`/${id}`)
            ? Response.json({ id, status, created: 100, customer: "cus_old" })
            : Response.json({ error: { code: "resource_missing" } }, { status: 404 }),
        );
      };
    const answer = async (
      plan: Facts,
      status: string | null = null,
      who: "scrambled" | "ordinary" = "scrambled",
      subscriptionIds = typeof plan["stripeId"] === "string" ? [plan["stripeId"]] : [],
    ) => {
      await w.db.query("DELETE FROM egghead_User");
      const email = who === "scrambled" ? SCRAMBLED : HERE;
      await w.person("old", email, "101");
      const plans = {
        subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true, ...plan }],
        subscriptionIds,
      };
      const facts =
        who === "scrambled" ? scrambledAccount("101", plans) : railsAccount("101", plans);
      await w.given({ requests: who === "scrambled" ? scrambled : ordinary }, [[email, facts]]);
      const { targets } = await w.dry({ http: stripe("sub_old", status) }, ["--native-preflight"]);
      return targets.map(({ group, blockers }) => [group].concat(blockers.toSorted()));
    };
    const old = { stripeId: "sub_old", paidUntil: "2020-02-01T00:00:00.000Z" };
    await sequence(["canceled", "incomplete_expired"], async (status) => {
      assert.deepEqual(await answer(old, status), [["delete"]], status);
    });
    assert.ok(asked.includes("sub_old"));
    // It runs, or is still owed.
    await sequence(["active", "trialing", "past_due", "unpaid"], async (status) => {
      assert.deepEqual(await answer(old, status), [["paid"]], status);
    });
    // Not over yet, or Stripe can't find it. That it was only paid until 2020 says nothing.
    await sequence(["incomplete", "paused"], async (status) => {
      assert.deepEqual(await answer(old, status), [["paid", "Stripe evidence missing"]], status);
    });
    assert.deepEqual(await answer(old), [
      ["held: unresolved coverage", "STRIPE_ID_UNRESOLVED", "Stripe evidence missing"],
    ]);
    // Nobody asked Stripe about this one, so it said nothing.
    assert.deepEqual(await answer(old, null, "scrambled", []), [["paid"]]);
    // Stripe never had this one, and Rails says until when it was paid.
    const gift = { stripeId: null, paidUntil: "2023-12-01T00:00:00.000Z" };
    assert.deepEqual(await answer(gift), [["delete"]]);
    assert.deepEqual(await answer({ ...gift, paidUntil: "2099-01-01T00:00:00.000Z" }), [["paid"]]);
    assert.deepEqual(await answer({ ...gift, paidUntil: null }), [["paid"]]);
    // For everybody else Rails' own word still holds them.
    assert.deepEqual(await answer(old, "canceled", "ordinary"), [["paid"]]);
    assert.deepEqual(await answer(gift, null, "ordinary"), [["paid"]]);
  }));

void test("deleted in Rails before, with a plan Rails has no id for: a plan the customer has at Stripe holds them", () =>
  inWorld(async (w) => {
    await w.person("old", SCRAMBLED, "101");
    const requests = [await w.request(SCRAMBLED, deletedBefore)];
    const over = {
      createdAt: "2020-01-01T00:00:00.000Z",
      live: true,
      stripeId: null,
      paidUntil: "2023-12-01T00:00:00.000Z",
    };
    const facts = scrambledAccount("101", { customerIds: ["cus_old"], subscriptions: [over] });
    /** The customer has one plan at Stripe, in this state. */
    const answer = async (status: string) => {
      const http: typeof fetch = (raw, init) => {
        const url = new URL(raw instanceof Request ? raw.url : raw);
        return url.pathname === "/v1/subscriptions" &&
          url.searchParams.get("customer") === "cus_old"
          ? Promise.resolve(
              Response.json({ data: [{ id: "sub_new", created: 100, status }], has_more: false }),
            )
          : emptyHttp(raw, init);
      };
      await w.given({ requests }, [[SCRAMBLED, facts]]);
      const plan = await w.dry({ http }, ["--native-preflight"]);
      return [plan.expectedDeleteCount, plan.targets.map((target) => target.group)];
    };
    assert.deepEqual(await answer("canceled"), [1, ["delete"]]);
    await sequence(["active", "trialing", "past_due", "unpaid"], async (status) => {
      assert.deepEqual(await answer(status), [0, ["paid"]], status);
    });
    // Stripe's answer isn't a whole one.
    await sequence(["incomplete", "paused"], async (status) => {
      const [goes] = await answer(status);
      assert.equal(goes, 0, status);
    });
  }));

void test("the access we wrote ourselves when a course was merged goes with the person, and holds nobody", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.person("other", "other@example.invalid", "102");
    await w.listed(HERE, "101");
    await w.listed("other@example.invalid", "102");
    await w.seal();
    // Written after they asked: they did nothing for it.
    await sequence(
      [
        ["bought", "rails_sellable_purchase", "old", "101"],
        ["merged", "course_copy_merge", "old", "101"],
        ["others", "course_copy_merge", "other", "102"],
      ],
      async ([id, sourceType, userId, railsUserId]) => {
        await w.db.execute(
          "INSERT INTO egghead_Entitlement (id,entitlementType,userId,sourceType,sourceId,metadata,createdAt,updatedAt) VALUES (?,'egghead_playlist_access',?,?,'4242',?,'2026-06-02','2026-06-02')",
          [
            id ?? "",
            userId ?? "",
            sourceType ?? "",
            JSON.stringify({ railsUserId, railsSellablePurchaseId: "4242" }),
          ],
        );
      },
    );
    const requests = [await w.request(HERE, { oldMember: true })];
    const rails = [[HERE, railsAccount("101")]] as const;
    // Real activity after that still holds them.
    await w.db.query(
      "INSERT INTO egghead_ResourceProgress (userId,resourceId,completedAt,createdAt,updatedAt,fields) VALUES ('old','lesson','2026-06-02','2026-06-02','2026-06-02','{}')",
    );
    await w.given({ requests }, rails);
    const { targets } = await w.dry({}, ["--native-preflight"]);
    assert.deepEqual(
      targets.map((target) => target.group),
      ["returned"],
    );
    await w.db.query("DELETE FROM egghead_ResourceProgress");
    await w.given({ requests }, rails);
    await erased(w, requests);
    assert.deepEqual(
      (await queryRows(w.db, "SELECT id FROM egghead_Entitlement")).map((row) => row["id"]),
      ["others"],
    );
  }));

void test("a request has to say that somebody is an old member, and only then", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.person("new", "new@example.invalid");
    await w.listed(HERE, "101");
    const both: [string, Facts][] = [
      [HERE, railsAccount("101")],
      ["new@example.invalid", nobody],
    ];
    const wrong = [
      await w.request(HERE),
      await w.request("new@example.invalid", { oldMember: true }),
    ];
    await w.block(wrong);
    await w.given({ requests: wrong }, both);
    await held(w, ["NATIVE_REQUEST_INELIGIBLE"]);
    // Rails has somebody else at the address.
    const requests = [
      await w.request(HERE, { oldMember: true }),
      await w.request("new@example.invalid"),
    ];
    await w.given({ requests }, [[HERE, railsAccount("999")], both[1] ?? assert.fail()]);
    const plan = await w.dry();
    assert.equal(plan.expectedDeleteCount, 1);
    const old = plan.targets.find((target) => target.group !== "delete");
    assert.ok(old?.blockers.includes("NATIVE_REQUEST_INELIGIBLE"));
  }));

void test("Rails facts that aren't one whole account's never stand in for an old member", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const unclear: Facts[] = [
      nobody,
      railsAccount("101", { railsUserCount: 2 }),
      railsAccount("101", { coverage: "partial" }),
      railsAccount("101", { preAxiomUnresolvedBindings: 1 }),
      railsAccount("101", { authorityConflict: true }),
      railsAccount("101", { custodyUnresolvedUpperBound: true }),
      railsAccount("101", {
        preAxiomBindings: [
          {
            railsUserId: "102",
            optOutSource: "contact",
            scrambled: false,
            namesClear: false,
            canContact: true,
            otherLiveUsers: 1,
          },
        ],
      }),
      // Rails deleted them: that deletion decides, not this request.
      railsAccount("101", {
        erasureAt: "2026-05-01T00:00:00.000Z",
        authoritySource: "axiom-completed-deletion-start",
        activityAfterDeletion: 0,
      }),
    ];
    await sequence(unclear, async (facts) => {
      await w.given({ requests }, [[HERE, facts]]);
      const plan = await w.dry();
      assert.equal(plan.expectedDeleteCount, 0);
      assert.ok(plan.targets[0]?.blockers.includes("NATIVE_REQUEST_INELIGIBLE"));
    });
  }));

void test("an old member who pays, or came back after asking, holds", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, [
      [
        HERE,
        railsAccount("101", {
          subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true }],
        }),
      ],
    ]);
    assert.deepEqual(
      (await w.dry()).targets.map((target) => target.group),
      ["paid"],
    );
    await w.given({ requests }, [
      [HERE, railsAccount("101", { lastSignInAt: "2026-06-02T00:00:00.000Z" })],
    ]);
    assert.deepEqual(
      (await w.dry()).targets.map((target) => target.group),
      ["returned"],
    );
  }));

void test("somebody back with a first account and a plan is never deleted for the old account's sake", () =>
  inWorld(async (w) => {
    // Their old account is still on the old site, where its deletion never finished.
    await w.blockedByRails(HERE);
    await w.db.query("UPDATE egghead_ErasureSuppression SET liftedAt = '2026-06-10'");
    await w.listed(HERE, "101");
    await w.person("new", HERE);
    await w.db.query("UPDATE egghead_User SET createdAt = '2026-06-10'");
    await sequence(
      [
        "INSERT INTO egghead_Organization (id,name,personalOrganizationUserId,createdAt) VALUES ('org','Personal','new','2026-06-10')",
        "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,role,createdAt) VALUES ('seat','org','new','new','owner','2026-06-10')",
        "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('customer','new','merchant','cus_new','2026-06-10')",
        "INSERT INTO egghead_MerchantSubscription (id,organizationId,merchantAccountId,identifier,merchantCustomerId,merchantProductId,createdAt) VALUES ('merchant-plan','org','merchant','sub_new','customer','product','2026-06-10')",
        "INSERT INTO egghead_Subscription (id,organizationId,productId,merchantSubscriptionId,status,fields,createdAt) VALUES ('plan','org','product','merchant-plan','active','{}','2026-06-10')",
      ],
      async (sql) => {
        await w.db.query(sql);
      },
    );
    const requests = [await w.request(HERE, { oldMember: true })];

    // Lifted: the pass finds nobody at the address, and a request for it stops the whole run.
    await w.given({ requests: [] }, []);
    const quiet = await w.dry();
    assert.deepEqual([quiet.expectedDeleteCount, quiet.targets], [0, []]);
    await w.given({ requests }, []);
    await assert.rejects(w.dry(), { code: "NATIVE_REQUEST_SUBJECT_NOT_DISCOVERED" });
    await assert.rejects(w.block(requests), { code: "NATIVE_REQUEST_ALREADY_SUPPRESSED" });

    // Blocked again: nothing takes the account here for the old one.
    await w.db.query("UPDATE egghead_ErasureSuppression SET liftedAt = NULL");
    const groups = async (asked: typeof requests, facts: Facts, status: string) => {
      await w.given({ requests: asked }, [[HERE, facts]]);
      const { expectedDeleteCount, targets } = await w.dry({
        http: (raw, init) =>
          new URL(raw instanceof Request ? raw.url : raw).pathname === "/v1/subscriptions/sub_new"
            ? Promise.resolve(
                Response.json({
                  id: "sub_new",
                  status,
                  created: Date.parse("2026-06-10") / 1000,
                  customer: "cus_new",
                }),
              )
            : emptyHttp(raw, init),
      });
      assert.equal(expectedDeleteCount, 0);
      return targets.map(({ group, blockers }) => [group].concat(blockers.toSorted()));
    };
    // It isn't the account that a request for the old one is about. The old site's block
    // isn't one that a request here can use either.
    const old = railsAccount("101");
    const paid = [["paid", "NATIVE_REQUEST_INELIGIBLE"]];
    assert.deepEqual(await groups(requests, old, "active"), paid);
    assert.deepEqual(await groups(requests, old, "canceled"), paid);
    // Nobody asked here, and the old account is still there.
    const stillThere = [["erasure-time-unknown"]];
    assert.deepEqual(await groups([], old, "active"), stillThere);
    assert.deepEqual(await groups([], old, "canceled"), stillThere);
    // The old site finished its deletion after all. Nothing says that this one came from it.
    const gone = railsAccount("101", deletedInRails);
    const unclear = [["held: unresolved coverage", "binding_unclear"]];
    assert.deepEqual(await groups([], gone, "active"), unclear);
    assert.deepEqual(await groups([], gone, "canceled"), unclear);
    // Nobody is on the old site any more, and the request is for this very account. Our own
    // row holds it, also when Stripe calls the plan over.
    await w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 101");
    const own = [await w.request(HERE)];
    assert.deepEqual(await groups(own, nobody, "active"), paid);
    assert.deepEqual(await groups(own, nobody, "canceled"), paid);

    // They pressed the button and never bought. Nor is that one the old one.
    await sequence(["Subscription", "MerchantSubscription", "MerchantCustomer"], async (table) => {
      await w.db.query(`DELETE FROM egghead_${table}`);
    });
    assert.deepEqual(await groups([], old, "none"), stillThere);
    assert.deepEqual(await groups([], gone, "none"), unclear);
    assert.deepEqual(await groups(requests, old, "none"), [
      ["returned", "NATIVE_REQUEST_INELIGIBLE"],
    ]);
    assert.equal((await queryRows(w.db, "SELECT id FROM egghead_User")).length, 1);
  }));

void test("the index has Rails' account at another request's address: that settles nothing here", () =>
  inWorld(async (w) => {
    const second = "second@example.invalid";
    await w.person("here", HERE);
    await w.person("second", second);
    // Its login is here in Rails, and a contact of it there. The index was loaded before.
    await w.listed(second, "202");
    const requests = [await w.request(HERE), await w.request(second)];
    await w.block(requests);
    await w.given({ requests }, [
      [HERE, railsAccount("202")],
      [second, railsAccount("202", { loginAtAddress: false })],
    ]);
    const { targets } = await held(w, ["NATIVE_REQUEST_INELIGIBLE", "SHARED_ADDRESS_UNCLEAR"]);
    const at = (await hash(HERE)).slice(0, 16);
    assert.deepEqual(targets.find(({ prefix }) => prefix === at)?.blockers, [
      "NATIVE_REQUEST_INELIGIBLE",
    ]);
  }));

/** The old member moved away, and somebody new has the address they left. */
async function releasedAddress(w: World) {
  await w.person("old", HERE, "101");
  await w.person("new", FORMER);
  await w.moved("old", FORMER, HERE, "released");
  await w.listed(FORMER, "101");
  assert.deepEqual(await w.seal(), []);
}
/** Stripe knows a running plan under the old member's customer from Rails. */
const oldPlan: typeof fetch = (raw) => {
  const url = new URL(raw instanceof Request ? raw.url : raw);
  const theirs = url.searchParams.get("customer") === "cus_old";
  return Promise.resolve(
    Response.json({
      data:
        url.pathname === "/v1/subscriptions" && theirs
          ? [{ id: "sub_old", created: 100, status: "active" }]
          : [],
      has_more: false,
    }),
  );
};
const withOldCustomer = railsAccount("101", { customerIds: ["cus_old"] });

void test("an old member who moved goes by their Rails id; whoever has the address now stays", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, [
      [HERE, nobody],
      [FORMER, railsAccount("101")],
    ]);
    await erased(w, requests);
    await w.left({ people: ["new"], rows: [], marks: ["101"] });
  }));

void test("the evidence for a member who moved has to cover the address Rails still has", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, []);
    assert.deepEqual(
      await w.handoff(),
      (await Promise.all([HERE, FORMER].map((email) => hash(email)))).toSorted(),
    );
    await w.block(requests);
    await w.given({ requests }, [[HERE, nobody]]);
    await assert.rejects(w.dry(), { code: "RAILS_CANDIDATE_SET_MISMATCH" });
    // Another account's facts under the former address aren't theirs either.
    await w.given({ requests }, [
      [HERE, nobody],
      [FORMER, railsAccount("555")],
    ]);
    await held(w, ["NATIVE_REQUEST_INELIGIBLE"]);
    // Their plan from Rails runs under the address they left.
    await w.given({ requests }, [
      [HERE, nobody],
      [FORMER, withOldCustomer],
    ]);
    assert.deepEqual(
      (await w.dry({ http: oldPlan })).targets.map((target) => target.group),
      ["paid"],
    );
  }));

void test("somebody new at a released address goes alone: the old member keeps account, row and plan", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    // They have a row at another address as well. Only the one here has to be released.
    await w.listed("before@example.invalid", "101");
    // The old member's customer is on the site too, and Rails names it under this address.
    await w.db.execute(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc-old','old','account','cus_old','2020-01-01 00:00:00')",
    );
    const requests = [await w.newOwner(FORMER, "new")];
    await w.given({ requests }, [[FORMER, withOldCustomer]]);
    const plan = await erased(w, requests, { http: oldPlan });
    assert.equal(plan.legacyIndexMarkers, 0);
    assert.equal(plan.legacyIndexStays, 1);
    await w.left({
      people: ["old"],
      rows: [
        ["101", FORMER],
        ["101", "before@example.invalid"],
      ],
      marks: [],
    });
    assert.deepEqual(
      await queryRows(w.db, "SELECT userId, identifier FROM egghead_MerchantCustomer"),
      [{ userId: "old", identifier: "cus_old" }],
    );
  }));

void test("a former address that wasn't released is nobody's to delete by", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.person("new", FORMER);
    await w.moved("old", FORMER, HERE, "done");
    await w.listed(FORMER, "101");
    const requests = [await w.request(FORMER)];
    await w.block(requests);
    await w.given({ requests }, [[FORMER, railsAccount("101")]]);
    await held(w, ["SHARED_ADDRESS_NEEDS_OWN_REQUEST"]);
    // Without a row in the index, Rails still has the old member there.
    await w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 101");
    await w.given({ requests }, [[FORMER, railsAccount("101")]]);
    await held(w, ["NATIVE_REQUEST_INELIGIBLE", "RAILS_ACCOUNT_LEFT_ADDRESS"]);
  }));

void test("the old member was deleted by hand: nobody can say whose the move was, so the new owner holds unless Rails says no", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.listed("before@example.invalid", "101");
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'old'");
    const requests = [await w.newOwner(FORMER, "new")];
    await w.block(requests);
    // Rails deleted them too, and nobody has the address there: nothing to go by.
    await w.given({ requests }, [[FORMER, nobody]]);
    const without = await w.dry();
    assert.equal(without.expectedDeleteCount, 1);
    assert.equal(without.legacyIndexStays, 1);
    assert.equal(without.legacyIndexMarkers, 0);
    // Rails never heard of the move. Its yes would take all of somebody else's rows.
    await w.given({ requests }, [[FORMER, railsAccount("101")]]);
    await held(w, ["SHARED_ADDRESS_UNCLEAR"]);
    await w.given({ requests }, [[FORMER, nobody]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({
      people: [],
      rows: [
        ["101", FORMER],
        ["101", "before@example.invalid"],
      ],
      marks: [],
    });
  }));

void test("a mark for the member deleted by hand settles it, also when their rows are gone already", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'old'");
    const requests = [await w.newOwner(FORMER, "new")];
    await w.block(requests);
    await w.given({ requests }, [[FORMER, railsAccount("101")]]);
    await held(w, ["SHARED_ADDRESS_UNCLEAR"]);
    // What a reviewed statement does: their row goes, and one mark comes.
    await w.db.execute("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 101");
    await w.mark("101");
    await w.given({ requests }, [[FORMER, railsAccount("101")]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101"] });
  }));

void test("the old member has a mark, whatever the record of their move says: only the row here goes", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'old'");
    await w.mark("101");
    const requests = [await w.newOwner(FORMER, "new")];
    await w.given({ requests }, [[FORMER, railsAccount("101")]]);
    await erased(w, requests);
    await w.left({ people: [], rows: [], marks: ["101"] });
  }));

void test("Rails has an old account at the address that isn't in the index: nobody settled it, so it holds", () =>
  inWorld(async (w) => {
    await w.person("new", HERE);
    await w.listed("elsewhere@example.invalid", "202");
    const requests = [await w.request(HERE)];
    await w.block(requests);
    await w.given({ requests }, [[HERE, railsAccount("202")]]);
    await held(w, ["NATIVE_REQUEST_INELIGIBLE"]);
  }));

void test("evidence from an exporter that didn't ask everything is refused by name, before anybody is read", () =>
  inWorld(async (w, f) => {
    await w.person("asked", HERE, "101");
    await w.listed(HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const plan = {
      createdAt: "2020-01-01T00:00:00.000Z",
      live: false,
      stripeId: null,
      paidUntil: "2023-12-01T00:00:00.000Z",
    };
    const facts = (more: object = {}, plans: object = {}) =>
      railsAccount("101", { subscriptions: [{ ...plan, ...plans }], ...more });
    const older = [
      facts({ loginAtAddress: undefined }),
      facts({}, { stripeId: undefined }),
      facts({}, { paidUntil: undefined }),
    ];
    const unread: CliDependencies = { connect: () => assert.fail("somebody was read") };
    const outdated = { code: "RAILS_EVIDENCE_OUTDATED" };
    await sequence(older, async (evidence) => {
      await w.given({ requests }, [[HERE, evidence]]);
      await assert.rejects(w.dry(unread), outdated);
    });
    // Asked, and there was nothing: that goes through.
    await w.given({ requests }, [[HERE, facts({}, { paidUntil: null })]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    // An approved dry run can't be applied with older evidence either.
    const approved = await readFile(f.railsPath, "utf8");
    const { loginAtAddress: _login, ...before } = facts({}, { paidUntil: null });
    const sealed = z.looseObject({}).parse(openPlan(approved, key, "rails-evidence"));
    const hmac = await hash(HERE);
    const old = { ...sealed, facts: [{ hmac, evidence: before }] };
    await w.repinned(sealPlan(old, key, "rails-evidence"));
    await assert.rejects(w.apply(unread), outdated);
    await w.repinned(approved);
    assert.equal(await w.apply(), 0);
  }));

/** Rails deleted this account, in evidence that doesn't say how many it has there. */
const olderDeletion = (railsUserId: string): Facts => {
  const {
    preAxiomBindings: _bindings,
    preAxiomUnresolvedBindings: _unresolved,
    preAxiomReadComplete: _read,
    preAxiomLiveSubscriptions: _live,
    loginAtAddress: _login,
    railsUserCount: _count,
    ...older
  } = railsAccount(railsUserId, {
    erasureAt: "2026-05-01T00:00:00.000Z",
    authoritySource: "axiom-completed-deletion-start",
    activityAfterDeletion: 0,
  });
  return older;
};

void test("a member without a Rails id left the address, and Rails deletes the old account there: whoever has it now holds", () =>
  inWorld(async (w) => {
    await w.person("left", HERE);
    await w.person("new", FORMER);
    await w.moved("left", FORMER, HERE, "released");
    await w.blockedByRails(FORMER);
    await w.given({ requests: [] }, [[FORMER, olderDeletion("101")]]);
    await held(w, ["RAILS_ACCOUNT_LEFT_ADDRESS"]);
    // They have it again, so it is theirs.
    await w.db.query("DELETE FROM egghead_User WHERE id = 'new'");
    await w.db.execute("UPDATE egghead_User SET email = ? WHERE id = 'left'", [FORMER]);
    await w.given({ requests: [] }, [[FORMER, olderDeletion("101")]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
  }));

void test("Rails deletes the member who left: whoever has the address now holds, whatever the evidence has", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.blockedByRails(FORMER);
    const older = olderDeletion("101");
    const today = { ...older, preAxiomBindings: [], preAxiomUnresolvedBindings: 0 };
    const refused = async () => {
      await w.given({ requests: [] }, [[FORMER, today]]);
      await held(w, ["RAILS_ACCOUNT_LEFT_ADDRESS", "binding_unclear"]);
      await w.given({ requests: [] }, [[FORMER, older]]);
      await held(w, ["RAILS_ACCOUNT_LEFT_ADDRESS"]);
    };
    await refused();
    // Deleted here by hand since, with their rows and without a mark. The record of the
    // move doesn't say any more whose it was, and it may well be this one's.
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'old'");
    await w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 101");
    await refused();
    const { resolvedRailsUserId: _resolved, ...nameless } = older;
    await w.given({ requests: [] }, [[FORMER, nameless]]);
    await held(w, ["RAILS_ACCOUNT_LEFT_ADDRESS"]);
    // By the pass: a mark, and the record is gone as well.
    await w.db.execute("DELETE FROM egghead_MemberEmailChange");
    await w.mark("101");
    await refused();
  }));

void test("Rails deletes whoever has the address by their own Rails id: a move nobody can be named for holds nobody", () =>
  inWorld(async (w) => {
    await w.person("next", FORMER, "505");
    await w.moved("deleted-by-hand", FORMER, HERE, "released");
    await w.blockedByRails(FORMER);
    await w.given({ requests: [] }, [[FORMER, railsAccount("505", deletedInRails)]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["505"] });
  }));

void test("Rails deletes the member who left, and a newer Rails account is at the address: the new owner here holds", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.blockedByRails(FORMER);
    const refused = async () => {
      await w.given({ requests: [] }, [[FORMER, newerAccountAt("101", "303")]]);
      await held(w, ["RAILS_ACCOUNT_LEFT_ADDRESS", "binding_unclear"]);
    };
    await refused();
    // Deleted here since, and the record of their move with them.
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'old'");
    await w.db.execute("DELETE FROM egghead_MemberEmailChange");
    await w.mark("101");
    await refused();
  }));

void test("an old member moved onto a released address: their own Rails facts count, not the previous owner's", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'new'");
    const third = "third@example.invalid";
    await w.person("next", FORMER, "303");
    await w.moved("next", third, FORMER, "done");
    await w.listed(third, "303");
    const requests = [
      await w.request(FORMER, {
        oldMember: true,
        userId: "next",
        askedHmac: await hash(FORMER),
      }),
    ];
    // The previous owner's plan runs, and holds nobody but them.
    await w.given({ requests }, [
      [FORMER, withOldCustomer],
      [third, railsAccount("303")],
    ]);
    assert.deepEqual(
      await w.handoff(),
      (await Promise.all([FORMER, third].map((email) => hash(email)))).toSorted(),
    );
    const plan = await erased(w, requests, { http: oldPlan });
    assert.equal(plan.legacyIndexStays, 1);
    await w.left({ people: ["old"], rows: [["101", FORMER]], marks: ["303"] });
  }));

void test("Rails wasn't read in full at the address a member has now: they hold, with nothing in the index there", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.moved("old", FORMER, HERE, "done");
    await w.listed(FORMER, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await sequence([undefined, false], async (preAxiomReadComplete) => {
      await w.given({ requests }, [
        [HERE, { ...nobody, preAxiomReadComplete }],
        [FORMER, railsAccount("101")],
      ]);
      await held(w, ["NATIVE_REQUEST_INELIGIBLE", "PRE_AXIOM_PARTIAL_READ"]);
    });
    await w.given({ requests }, [
      [HERE, nobody],
      [FORMER, railsAccount("101")],
    ]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
  }));

void test("a member who moved twice, or away and back, is found where Rails still has them", () =>
  inWorld(async (w) => {
    const middle = "middle@example.invalid";
    await w.person("old", HERE, "101");
    await w.moved("old", FORMER, middle, "done");
    await w.moved("old", middle, HERE, "done");
    await w.listed(FORMER, "101");
    const back = "back@example.invalid";
    const away = "away@example.invalid";
    await w.person("back", back, "404");
    await w.moved("back", back, away, "done");
    await w.moved("back", away, back, "done");
    await w.listed(back, "404");
    await w.seal();
    const requests = [
      await w.request(HERE, { oldMember: true }),
      await w.request(back, { oldMember: true }),
    ];
    await w.given({ requests }, [
      [HERE, nobody],
      [middle, nobody],
      [FORMER, railsAccount("101")],
      [back, railsAccount("404")],
      [away, nobody],
    ]);
    await erased(w, requests);
    await w.left({ people: [], rows: [], marks: ["101", "404"] });
  }));

/** One account of Rails at both addresses. */
const both = (contact: Facts, login: Facts = {}): (readonly [string, Facts])[] => [
  [HERE, railsAccount("101", { loginAtAddress: false, ...contact })],
  [FORMER, railsAccount("101", login)],
];

void test("Rails has the login at the old address and a contact at the new one: one account, and its login's facts", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.moved("old", FORMER, HERE, "done");
    await w.listed(FORMER, "101");
    await w.seal();
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const live = { subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true }] };
    // Two logins, none, or two sets that disagree on a plan, a customer or a deletion.
    await sequence(
      [
        both({ loginAtAddress: true }),
        both({}, { loginAtAddress: false }),
        both(live),
        both({}, live),
        both({ customerIds: ["cus_old"] }),
        both({
          erasureAt: "2026-05-01T00:00:00.000Z",
          authoritySource: "axiom-completed-deletion-start",
          activityAfterDeletion: 0,
        }),
      ],
      async (facts) => {
        await w.given({ requests }, facts);
        await held(w, ["NATIVE_REQUEST_INELIGIBLE"]);
      },
    );
    await w.given({ requests }, both(live, live));
    assert.deepEqual(
      (await w.dry()).targets.map((target) => target.group),
      ["paid"],
    );
    await w.given({ requests }, both({}));
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101"] });
  }));

void test("Rails deleted a member who moved away here: that deletion decides, not their request", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, [
      [HERE, nobody],
      [
        FORMER,
        railsAccount("101", {
          erasureAt: "2026-05-01T00:00:00.000Z",
          authoritySource: "axiom-completed-deletion-start",
          activityAfterDeletion: 0,
        }),
      ],
    ]);
    await held(w, ["NATIVE_REQUEST_INELIGIBLE"]);
  }));

void test("an account here without a Rails id is nobody's old account, whatever Rails has at the address", () =>
  inWorld(async (w) => {
    await w.person("unlinked", HERE);
    await w.listed(HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, [[HERE, railsAccount("101")]]);
    await held(w, ["NATIVE_REQUEST_INELIGIBLE"]);
  }));

for (const first of ["old", "new"] as const)
  void test(`both people of a released address go, the ${first} one first, and the check stays quiet`, () =>
    inWorld(async (w) => {
      await releasedAddress(w);
      const leaver = async () => {
        const requests = [await w.request(HERE, { oldMember: true })];
        await w.given({ requests }, [
          [HERE, nobody],
          [FORMER, railsAccount("101")],
        ]);
        await erased(w, requests);
      };
      const owner = async () => {
        // Once the old member is gone, so is the record of their move: nobody to
        // tell apart, and the request names no account.
        const requests = [
          first === "new" ? await w.newOwner(FORMER, "new") : await w.request(FORMER),
        ];
        await w.given({ requests }, [[FORMER, withOldCustomer]]);
        return erased(w, requests, { http: oldPlan });
      };
      if (first === "old") {
        await leaver();
        await w.left({ people: ["new"], rows: [], marks: ["101"] });
        // Their customer's row stays without a name, and Rails still has the customer at
        // this address. It isn't the new owner's.
        await w.db.execute(
          "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc-old',?,'account','cus_old','2020-01-01 00:00:00')",
          [TOMBSTONE],
        );
        // Their account and their entry on the block list, and no row of the old member's.
        assert.deepEqual((await owner()).timings, [{ rows: 2 }]);
        assert.deepEqual(await queryRows(w.db, "SELECT id, userId FROM egghead_MerchantCustomer"), [
          { id: "mc-old", userId: TOMBSTONE },
        ]);
      } else {
        await owner();
        await w.left({ people: ["old"], rows: [["101", FORMER]], marks: [] });
        await leaver();
      }
      await w.left({ people: [], rows: [], marks: ["101"] });
    }));

/** An operator moved the member to an address that another old account has. */
async function movedOnto(w: World, paying = false) {
  await w.person("old", HERE, "101");
  await w.moved("old", FORMER, HERE, "done");
  await w.listed(FORMER, "101");
  await w.listed(HERE, "202", paying);
  assert.deepEqual(await w.seal(), []);
}
const theirRows = [
  ["101", FORMER],
  ["202", HERE],
] as const;
/** Rails still has each login where it was. */
const eachAt = (more: Facts = {}) =>
  [
    [HERE, railsAccount("202", more)],
    [FORMER, railsAccount("101")],
  ] as const;

void test("another old account that Rails has at the address goes too, with all its rows and its own mark", () =>
  inWorld(async (w) => {
    await movedOnto(w);
    await w.listed("before@example.invalid", "202");
    await w.seal();
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, eachAt());
    const plan = await erased(w, requests);
    // Nobody holds, and whoever approves the plan still sees who goes along.
    assert.deepEqual(await w.sharedFile(plan), [
      {
        hmac: await hash(HERE),
        personGoes: true,
        railsUserId: "202",
        goes: "account",
        code: null,
        hasAccountHere: false,
        paysInRails: false,
        paysInIndex: false,
      },
    ]);
    assert.equal(plan.legacyIndexMarkers, 2);
    assert.equal(plan.legacyIndexStays, 0);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("a new person's old account from Rails goes with them the same way", () =>
  inWorld(async (w) => {
    await w.person("new", HERE);
    await w.listed(HERE, "202");
    await w.seal();
    const requests = [await w.request(HERE)];
    await w.given({ requests }, [[HERE, railsAccount("202")]]);
    await erased(w, requests);
    await w.left({ people: [], rows: [], marks: ["202"] });
  }));

void test("the other old account pays: both hold, whoever says so", () =>
  inWorld(async (w) => {
    await movedOnto(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    // Rails.
    await w.given(
      { requests },
      eachAt({ subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true }] }),
    );
    await held(w, ["SHARED_ADDRESS_STILL_PAYS"]);
    // Stripe, when Rails has it as ended.
    await w.given({ requests }, eachAt({ customerIds: ["cus_old"] }));
    assert.deepEqual(
      (await w.dry({ http: oldPlan })).targets.map((target) => target.group),
      ["paid"],
    );
    await w.given({ requests }, eachAt({ customerIds: ["cus_old"] }));
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    // The index has it as paying since before the plan ended, and sealed it always
    // will. Rails and Stripe say that it's over, and they decide.
    await w.db.query(
      "UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = 1 WHERE railsUserId = 202",
    );
    await w.listed("before@example.invalid", "202", true);
    await w.given({ requests }, eachAt({ customerIds: ["cus_old"] }));
    assert.deepEqual(
      (await w.dry({ http: oldPlan })).targets.map((target) => target.group),
      ["paid"],
    );
    // Without facts that are surely this account's, the index is all there is to say so.
    await w.given({ requests }, eachAt({ loginAtAddress: false }));
    const plan = await held(w, ["SHARED_ADDRESS_UNCLEAR"]);
    assert.deepEqual(await w.sharedFile(plan), [
      {
        hmac: await hash(HERE),
        personGoes: false,
        railsUserId: "202",
        goes: "nothing",
        code: "SHARED_ADDRESS_UNCLEAR",
        hasAccountHere: false,
        paysInRails: null,
        paysInIndex: true,
      },
    ]);
    await w.given({ requests }, eachAt());
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("the index says that it pays, and was loaded after the evidence was taken: both hold", () =>
  inWorld(async (w) => {
    await movedOnto(w, true);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const loaded = (minutes: number) =>
      w.db.execute(
        "UPDATE egghead_LegacyIdentityIndexRun SET startedDbAt = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MINUTE)",
        [minutes],
      );
    const theirs = async (plan: Parameters<World["sharedFile"]>[0]) =>
      (await w.sharedFile(plan)).map(({ code, paysInRails, paysInIndex }) => ({
        code,
        paysInRails,
        paysInIndex,
      }));
    await loaded(1);
    await w.given({ requests }, eachAt());
    assert.deepEqual(await theirs(await held(w, ["SHARED_ADDRESS_UNCLEAR"])), [
      { code: "SHARED_ADDRESS_UNCLEAR", paysInRails: null, paysInIndex: true },
    ]);
    // Loaded later, and it doesn't pay: nothing speaks against the evidence.
    await w.db.query(
      "UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = 0 WHERE railsUserId = 202",
    );
    await w.given({ requests }, eachAt());
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    // Newer evidence decides again, and the approver still sees what the index says.
    await w.db.query(
      "UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = 1 WHERE railsUserId = 202",
    );
    await loaded(-1);
    await w.given({ requests }, eachAt());
    // The database's time is UTC, wherever the command runs.
    const zone = process.env["TZ"];
    process.env["TZ"] = "America/Los_Angeles";
    const plan = await w.dry().finally(() => {
      if (zone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = zone;
    });
    assert.equal(plan.expectedDeleteCount, 1);
    assert.deepEqual(await theirs(plan), [{ code: null, paysInRails: false, paysInIndex: true }]);
  }));

/** Stripe doesn't have the plan that Rails names. */
const planGone: typeof fetch = (raw) => {
  const url = new URL(raw instanceof Request ? raw.url : raw);
  return url.pathname === "/v1/subscriptions/sub_gone"
    ? Promise.resolve(Response.json({ error: { code: "resource_missing" } }, { status: 404 }))
    : emptyHttp(raw);
};

void test("the other old account has a plan that Stripe doesn't have: that isn't a plan that is over", () =>
  inWorld(async (w) => {
    await movedOnto(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, eachAt({ subscriptionIds: ["sub_gone"] }));
    await held(w, ["STRIPE_ID_UNRESOLVED", "Stripe evidence missing"], { http: planGone });
  }));

void test("the other old account was used after the request: both hold", () =>
  inWorld(async (w) => {
    await movedOnto(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const later = "2026-06-02T00:00:00.000Z";
    await sequence([{ lastSignInAt: later }, { userCreatedAt: later }], async (more) => {
      await w.given({ requests }, eachAt(more));
      await held(w, ["SHARED_ADDRESS_USED_SINCE"]);
    });
    // Rails deleted that one itself, so there is nothing left to use.
    await w.given({ requests }, eachAt({ erasureAt: later, loginAtAddress: false }));
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("evidence that doesn't say whose login is at the address holds", () =>
  inWorld(async (w) => {
    await movedOnto(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    // An old opt-out leads to it.
    await w.given({ requests }, eachAt({ loginAtAddress: false }));
    await held(w, ["SHARED_ADDRESS_UNCLEAR"]);
    // Nobody found there isn't a no if the exporter didn't say that it read everything.
    await w.given({ requests }, [
      [HERE, { ...nobody, preAxiomReadComplete: undefined }],
      [FORMER, railsAccount("101")],
    ]);
    await held(w, [
      "NATIVE_REQUEST_INELIGIBLE",
      "PRE_AXIOM_PARTIAL_READ",
      "SHARED_ADDRESS_UNCLEAR",
    ]);
    // Nor if an opt-out there leads to somebody it can't name.
    await w.given({ requests }, [
      [HERE, { ...nobody, preAxiomUnresolvedBindings: 1 }],
      [FORMER, railsAccount("101")],
    ]);
    await held(w, ["NATIVE_REQUEST_INELIGIBLE", "SHARED_ADDRESS_UNCLEAR", "binding_unclear"]);
    // Two accounts mixed into one set of facts: not even whose request it is is certain.
    await w.given({ requests }, eachAt({ railsUserCount: 2 }));
    await held(w, ["AUTHORITY_SOURCE_CONFLICT", "NATIVE_REQUEST_INELIGIBLE"]);
  }));

void test("an old account that left the address in Rails keeps its row, and holds nobody", () =>
  inWorld(async (w) => {
    await movedOnto(w, true);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, [
      [HERE, nobody],
      [FORMER, railsAccount("101")],
    ]);
    const plan = await erased(w, requests);
    assert.equal(plan.legacyIndexMarkers, 1);
    assert.equal(plan.legacyIndexStays, 1);
    await w.left({ people: [], rows: [["202", HERE]], marks: ["101"] });
  }));

void test("a login of theirs has another address than the account: what Rails has at one says nothing about the other", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.db.execute(
      "INSERT INTO egghead_Account (userId,type,provider,providerAccountId) VALUES ('old','email','legacy',?)",
      [FORMER],
    );
    // Rails deleted them, and only the login's address is on the block list.
    await w.blockedByRails(FORMER);
    const facts = [[FORMER, railsAccount("101", deletedInRails)]] as const;
    // An address in that column holds them already. The other account mustn't count
    // as settled because of it.
    const already = [
      "OAUTH_ACCOUNT_CREATION_UNKNOWN",
      "unmapped payload column: egghead_Account.providerAccountId",
    ];
    await w.given({ requests: [] }, facts);
    await held(w, already);
    await w.listed(HERE, "202");
    await w.given({ requests: [] }, facts);
    await held(w, [already[0] ?? "", "SHARED_ADDRESS_UNCLEAR", already[1] ?? ""]);
    // At the address the evidence is about, it does say.
    await w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 202");
    await w.listed(FORMER, "202");
    await w.given({ requests: [] }, facts);
    await held(w, already);
  }));

void test("the index has Rails' account at another address of theirs: that settles nothing at this one", () =>
  inWorld(async (w) => {
    await w.person("new", HERE);
    await w.db.execute(
      "INSERT INTO egghead_Account (userId,type,provider,providerAccountId) VALUES ('new','email','legacy',?)",
      [FORMER],
    );
    // Both are on the block list, so the pass knows both as theirs, and holds for that alone.
    await w.blockedByRails(HERE);
    const requests = [await w.request(FORMER)];
    await w.block(requests);
    const at = async (address: string) => {
      await w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 202");
      await w.listed(address, "202");
      await w.given({ requests }, [[FORMER, railsAccount("202")]]);
      const blockers = new Set((await w.dry()).targets.flatMap((target) => target.blockers));
      assert.ok(blockers.has("MULTIPLE_SUPPRESSED_IDENTITIES_FOR_USER"));
      return blockers.has("NATIVE_REQUEST_INELIGIBLE");
    };
    assert.equal(await at(FORMER), false);
    assert.equal(await at(HERE), true);
  }));

void test("a no to marketing goes with whoever it is of, and the new owner's at a released address stays", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.optOuts([
      ["old-user", "theirs", "user", "old"],
      ["old-here", "theirs", "address", HERE],
      ["new-user", "mine", "user", "new"],
      ["new-address", "mine", "address", FORMER],
    ]);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, [
      [HERE, nobody],
      [FORMER, railsAccount("101")],
    ]);
    await erased(w, requests);
    await w.left({ people: ["new"], rows: [], marks: ["101"] });
    assert.deepEqual(
      await queryRows(w.db, "SELECT id, endedAt FROM egghead_MarketingOptOut ORDER BY id"),
      [
        { id: markerRow(MARKETING_KEY).id, endedAt: null },
        { id: "new-address", endedAt: null },
        { id: "new-user", endedAt: null },
      ],
    );
  }));

void test("a no to marketing of the other old account at the address goes with that account", () =>
  inWorld(async (w) => {
    await movedOnto(w);
    await w.optOuts([
      ["theirs", "from-rails", "address", HERE],
      ["somebody", "else", "address", BYSTANDER[1]],
    ]);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, eachAt());
    await erased(w, requests);
    assert.deepEqual(await queryRows(w.db, "SELECT id FROM egghead_MarketingOptOut ORDER BY id"), [
      { id: markerRow(MARKETING_KEY).id },
      { id: "somebody" },
    ]);
  }));

/** Two rows at one address, and Rails has only the first login there. */
async function oldRowHere(w: World) {
  await w.person("old", HERE, "101");
  await w.listed(HERE, "101");
  await w.listed(HERE, "202");
  assert.deepEqual(await w.seal(), []);
}

void test("a row that stays, stays by its id: the later scan lets it stand, and a lifted block opens nothing for it", () =>
  inWorld(async (w, f) => {
    await oldRowHere(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, [[HERE, railsAccount("101")]]);
    const plan = await erased(w, requests);
    assert.equal(plan.legacyIndexStays, 1);
    assert.equal(plan.legacyIndexMarkers, 1);
    await w.left({ people: [], rows: [["202", HERE]], marks: ["101"] });

    // The later read-only scan lets that one row stand, and no other.
    const pending = path.join(f.dir, `apply-${w.runs()}.jsonl.readback-sealed`);
    const later = async (name: string) =>
      runCli(
        [
          "--readback-only",
          pending,
          "--readback-sha",
          sha(await readFile(pending, "utf8")),
          "--source-proof",
          f.sourcePath,
          "--source-sha",
          sha(await readFile(f.sourcePath, "utf8")),
          "--out",
          path.join(f.dir, name),
        ],
        w.env,
        { http: emptyHttp, emit: f.emit, laterScanMs: 0 },
      );
    assert.equal(await later("later-1.jsonl"), 0);
    await w.listed(HERE, "303");
    await assert.rejects(later("later-2.jsonl"), { code: "LEGACY_INDEX_READBACK_FAILED" });

    // Whoever proves the address later isn't taken for the other old account.
    await w.db.execute("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 303");
    // The column the block list has for people deleted again; this fixture doesn't.
    await w.db.query("ALTER TABLE egghead_ErasureSuppression ADD reErasedAt timestamp(3) NULL");
    await w.db.execute("UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP()");
    const before = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
    process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = key;
    try {
      assert.deepEqual(
        await resolvePaidSignupRoute(
          { emailNormalized: HERE, now: Date.now() },
          mysqlSignupRouteReaders(w.db),
        ),
        { kind: "rails", reason: "suppressed" },
      );
    } finally {
      if (before === undefined) delete process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
      else process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"] = before;
    }
  }));

void test("the other old account has an account here: that one goes first, then this person", () =>
  inWorld(async (w) => {
    await movedOnto(w);
    await w.person("twin", "second@example.invalid", "202");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, eachAt());
    await held(w, ["SHARED_ADDRESS_NEEDS_OWN_REQUEST"]);
    // A request for that one doesn't delete it yet.
    await w.blockedByRails("second@example.invalid");
    await w.given({ requests }, [
      ...eachAt(),
      ["second@example.invalid", railsAccount("202", { loginAtAddress: false })],
    ]);
    const plan = await w.dry();
    assert.equal(plan.expectedDeleteCount, 0);
    assert.ok(
      plan.targets.some((target) => target.blockers.includes("SHARED_ADDRESS_NEEDS_OWN_REQUEST")),
    );
    await w.left({ people: ["old", "twin"], rows: [...theirRows], marks: [] });
    // Deleted now. The row at this address was put back by a load, say: it goes too.
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'twin'");
    await w.mark("202");
    await w.given({ requests }, [
      ...eachAt({ subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true }] }),
    ]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("somebody Rails deleted: a row that isn't at the address in Rails any more stays, and holds nobody", () =>
  inWorld(async (w) => {
    await oldRowHere(w);
    await w.blockedByRails(HERE);
    await w.given({ requests: [] }, [[HERE, railsAccount("101", deletedInRails)]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [["202", HERE]], marks: ["101"] });
  }));

void test("somebody Rails deleted, a newer Rails account there, and an account here that names neither: it holds", () =>
  inWorld(async (w) => {
    await w.person("unlinked", HERE);
    await w.listed(HERE, "101");
    await w.listed(HERE, "202");
    await w.blockedByRails(HERE);
    await w.given({ requests: [] }, [[HERE, newerAccountAt("101", "202")]]);
    const plan = await held(w, ["SHARED_ADDRESS_UNCLEAR", "binding_unclear"]);
    assert.deepEqual(
      (await w.sharedFile(plan)).map(({ railsUserId, code }) => [railsUserId, code]),
      [
        ["101", "SHARED_ADDRESS_UNCLEAR"],
        ["202", null],
      ],
    );
  }));

void test("somebody Rails deleted, and a newer Rails account at the address: that one keeps its row", () =>
  inWorld(async (w) => {
    await oldRowHere(w);
    await w.blockedByRails(HERE);
    await w.given({ requests: [] }, [[HERE, newerAccountAt("101", "202")]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [["202", HERE]], marks: ["101"] });
  }));

for (const [when, writes, deps] of [
  ["between the plan and the delete", 0, (add) => ({ beforeTransaction: add })],
  [
    "while the delete runs",
    1,
    (add) => ({ beforeRead: (phase) => (phase === "commit-check" ? add() : Promise.resolve()) }),
  ],
] satisfies [string, number, (add: () => Promise<void>) => CliDependencies][])
  void test(`the other old account gets an account here ${when}: everybody stays`, () =>
    inWorld(async (w) => {
      await movedOnto(w);
      const requests = [await w.request(HERE, { oldMember: true })];
      await w.block(requests);
      await w.given({ requests }, eachAt());
      assert.equal((await w.dry()).expectedDeleteCount, 1);
      const added = deps(async () => {
        await w.person("second", "second@example.invalid", "202");
      });
      let begun = 0;
      const beforeMutations = async () => {
        begun += 1;
      };
      assert.equal(await w.apply({ ...added, beforeMutations }), 2);
      // Seen as early as it can be: before the first row is written, if it was there by then.
      assert.equal(begun, writes);
      await w.left({ people: ["old", "second"], rows: [...theirRows], marks: [] });
    }));

for (const [what, change, rows] of [
  [
    "the index has it as paying",
    async (w) => {
      await w.db.query(
        "UPDATE egghead_LegacyIdentityIndex SET hasLiveRailsSubscription = 1 WHERE railsUserId = 202",
      );
    },
    [],
  ],
  [
    "it gets a row at another address",
    (w) => w.listed("later@example.invalid", "202"),
    [["202", "later@example.invalid"]],
  ],
] satisfies [string, (w: World) => Promise<void>, (readonly [string, string])[]][])
  void test(`the other old account changes between the plan and the delete, ${what}: everybody stays`, () =>
    inWorld(async (w) => {
      await movedOnto(w);
      const requests = [await w.request(HERE, { oldMember: true })];
      await w.block(requests);
      await w.given({ requests }, eachAt());
      assert.equal((await w.dry()).expectedDeleteCount, 1);
      let begun = 0;
      const beforeMutations = async () => {
        begun += 1;
      };
      assert.equal(await w.apply({ beforeTransaction: () => change(w), beforeMutations }), 2);
      assert.equal(begun, 0);
      await w.left({ people: ["old"], rows: [...theirRows, ...rows], marks: [] });
    }));

for (const [when, writes, deps] of [
  ["between the plan and the delete", 0, (add) => ({ beforeTransaction: add })],
  [
    "while the delete runs",
    1,
    (add) => ({ beforeRead: (phase) => (phase === "commit-check" ? add() : Promise.resolve()) }),
  ],
] satisfies [string, number, (add: () => Promise<void>) => CliDependencies][])
  void test(`the other old account is moved off the address, and that released, ${when}: everybody stays`, () =>
    inWorld(async (w) => {
      await movedOnto(w);
      const requests = [await w.request(HERE, { oldMember: true })];
      await w.block(requests);
      await w.given({ requests }, eachAt());
      assert.equal((await w.dry()).expectedDeleteCount, 1);
      const change = deps(async () => {
        await w.person("second", "second@example.invalid", "202");
        await w.moved("second", HERE, "second@example.invalid", "released");
      });
      let begun = 0;
      const beforeMutations = async () => {
        begun += 1;
      };
      assert.equal(await w.apply({ ...change, beforeMutations }), 2);
      assert.equal(begun, writes);
      await w.left({ people: ["old", "second"], rows: [...theirRows], marks: [] });
    }));

void test("a row that lands between the plan and the delete holds the person", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.listed(HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, [[HERE, railsAccount("101")]]);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(
      await w.apply({
        beforeTransaction: async () => {
          await w.listed(HERE, "202");
        },
      }),
      2,
    );
    assert.deepEqual(await queryRows(w.db, "SELECT id FROM egghead_User"), [{ id: "old" }]);
    assert.deepEqual(await queryRows(w.db, "SELECT * FROM egghead_LegacyIdentityErasure"), []);
  }));

const refusal = (kind: string, at: string, source = "test") => ({ kind, source, at, known: true });
const saved = (at: string) => ({ kind: "saved-choice", source: null, at, known: true });
/** Another refusal led there, so it can be somebody else's. */
const led = <T extends { known: boolean }>(row: T) => Object.assign({}, row, { known: false });
const noLinks = { theirs: 0, unsure: 0 };
const coded = z.array(z.looseObject({ row: z.string().regex(/^[a-f0-9]{16}$/) }));
/** The rows without the codes that find them again. */
const withoutCodes = (rows: unknown): unknown[] =>
  coded.parse(rows).map(({ row: _code, ...rest }) => rest);
/** How many shortcuts are theirs, and for how many nobody is sure. */
const linkCounts = (rows: unknown) => {
  const whose = coded.parse(rows).map((row) => row["whose"]);
  const count = (which: string) => whose.filter((one) => one === which).length;
  const counts = { theirs: count("theirs"), unsure: count("unsure") };
  assert.equal(counts.theirs + counts.unsure, whose.length);
  return counts;
};
const nothingLeft = { left: [], later: [], links: noLinks, disputed: [], addressSearched: true };
const clean = { ...nothingLeft, code: 0, done: 1, why: [] };
/** Nobody can say whose these are. The run goes on, the person isn't done. */
const inDoubt = (...disputed: unknown[]) => ({
  ...clean,
  done: 0,
  why: [["refusal_disputed"]],
  disputed,
});
/** One of those rows, and who else has its number. */
const doubt = (
  kind: string,
  claimedBy: "member" | "account" | null,
  at: string | null,
  source: string | null = "test",
) => ({ kind, source, at, claimedBy });
const doubtfulLink = (claimedBy: "member" | "account") => doubt("shortcut", claimedBy, null, null);
const notDone = (
  left: unknown[],
  later: unknown[] = [],
  links = noLinks,
  disputed: unknown[] = [],
) => ({
  ...nothingLeft,
  code: "MARKETING_REFUSAL_LEFT_AFTER_DELETE",
  done: 0,
  why: [["refusal_left", ...(disputed.length ? ["refusal_disputed"] : [])]],
  left,
  later,
  links,
  disputed,
});

const deletedRow = (table: string, row: Record<string, string | number | null>) => ({
  table,
  key: {},
  before: row,
  set: null,
});

/** A shortcut from an old mail: which mail, to which number, sent to which address. */
const mailTo = async (mail: number, contact: string | null, to: string) =>
  deliveryRow(
    Buffer.alloc(24, mail).toString("base64url"),
    contact,
    await suppressionHmac(to, key),
    await suppressionHmac(to, MARKETING_KEY),
    true,
  );

// The scan reads every text column for the account id and the address. These rows have neither.
void test("the later scan finds a refusal that names them only by a number, and lets a new one stand", (t) =>
  inWorld(async (w, f) => {
    const previous = process.env;
    t.after(() => {
      process.env = previous;
    });
    process.env = {
      ...previous,
      EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
      EGGHEAD_MARKETING_HMAC_KEY: MARKETING_KEY,
    };
    await w.person("old", HERE, "101");
    await w.person("other", "other@example.invalid", "102");
    await w.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyContactId', 'CO_Old0000000000') WHERE id = 'old'",
    );
    await w.listed(HERE, "101");
    await w.listed("other@example.invalid", "102");
    await w.optOuts([
      ["r-user", "e1", "user", "old"],
      ["r-contact", "e1", "contact", "co_old0000000000"],
      ["r-profile", "e1", "cio", "profile-old"],
      ["r-other", "e2", "user", "other"],
      ["r-shared", "e2", "contact", "co_shared"],
    ]);
    const migrations = await Promise.all(
      [
        "marketing/migrations/0002-marketing-delivery.sql",
        "old-mail/migrations/0001-old-mail.sql",
      ].map((file) => readFile(new URL(`../apps/web/src/${file}`, import.meta.url), "utf8")),
    );
    await sequence(
      migrations
        .join("\n")
        .replace(/^--.*$/gm, "")
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean),
      async (statement) => {
        await w.db.query(statement);
      },
    );
    const choice = (profile: string, refusalId: string, at: string) =>
      w.db.execute(
        "INSERT INTO egghead_MarketingSavedChoice (cioId,choices,readAt,refusalId) VALUES (?,'{}',?,?)",
        [profile, at, refusalId],
      );
    await choice("profile-old", "r-profile", "2020-01-01 00:00:00");
    const shortcut = async (...mail: Parameters<typeof mailTo>) =>
      w.db.query("INSERT INTO egghead_MarketingDeliveryLink SET ?", [await mailTo(...mail)]);
    await shortcut(1, "co_old0000000000", HERE);
    await shortcut(2, "co_other00000000", "other@example.invalid");
    // A number that only the mail to their address knew, and a mail with it to an older one.
    await shortcut(8, "co_mailonly00000", HERE);
    await shortcut(9, "co_mailonly00000", "older@example.invalid");
    // The same once more, with a number that nobody can open again.
    await shortcut(10, "co_unreadable000", HERE);
    await shortcut(11, "co_unreadable000", "older@example.invalid");
    const unreadable = () =>
      w.db.execute(
        "UPDATE egghead_MarketingDeliveryLink SET sealedContact = REPEAT('A', 68) WHERE contactHash = ?",
        [contactHash(MARKETING_KEY, "co_unreadable000")],
      );
    await unreadable();
    await writeFile(f.schemaPath, await schemaSql(w.db, await inventory(w.db)));
    await w.seal();
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, [[HERE, railsAccount("101")]]);
    await erased(w, requests);
    const remaining = async () =>
      (
        await queryRows(
          w.db,
          "SELECT id FROM egghead_MarketingOptOut WHERE kind <> 'key' ORDER BY id",
        )
      ).map((row) => row["id"]);
    assert.deepEqual(await remaining(), ["r-other", "r-shared"]);

    const shortcuts = async () =>
      (await queryRows(w.db, "SELECT COUNT(*) n FROM egghead_MarketingDeliveryLink"))[0]?.["n"];
    assert.equal(await shortcuts(), 1);

    const pending = path.join(f.dir, `apply-${w.runs()}.jsonl.readback-sealed`);
    const timeless = path.join(f.dir, "timeless.readback-sealed");
    let scans = 0;
    /** The codes of all rows in the last scan's answer. */
    let codes: string[] = [];
    const scan = async (
      deps: Partial<CliDependencies> = {},
      plan = pending,
      wait: Pick<CliDependencies, "laterScanMs"> = { laterScanMs: 0 },
    ) => {
      scans++;
      const out = path.join(f.dir, `later-${scans}.jsonl`);
      const code = await runCli(
        [
          "--readback-only",
          plan,
          "--readback-sha",
          sha(await readFile(plan, "utf8")),
          "--source-proof",
          f.sourcePath,
          "--source-sha",
          sha(await readFile(f.sourcePath, "utf8")),
          "--out",
          out,
        ],
        w.env,
        { http: emptyHttp, emit: f.emit, ...wait, ...deps },
      ).catch(errorCode);
      const written = await readFile(out, "utf8");
      const events = written
        .trim()
        .split("\n")
        .map((line) => z.looseObject({ event: z.string() }).parse(JSON.parse(line)));
      const done = z
        .object({
          done: z.array(z.unknown()),
          notDone: z.array(z.object({ why: z.array(z.string()) })),
          notDoneWhy: z.record(z.string(), z.number()),
          addressNotSearched: z.number(),
        })
        .parse(events.find(({ event }) => event === "people_done"));
      // One person here, so each of their reasons counts once.
      assert.deepEqual(
        done.notDoneWhy,
        Object.fromEntries(done.notDone.flatMap(({ why }) => why).map((reason) => [reason, 1])),
      );
      const found = events.find(({ event }) => event === "refusals_after_delete");
      assert.equal(done.addressNotSearched, found?.["addressSearched"] === false ? 1 : 0);
      if (found) assert.equal(found["deleteTimeKnown"], plan !== timeless);
      // Nobody's number, hash or row id.
      assert.doesNotMatch(written, /co_|profile-|late-|"e\d"|@/i);
      assert.doesNotMatch(JSON.stringify(found ?? null), /co_|profile-|late-|"e\d"|@|[a-f0-9]{64}/);
      codes = ["left", "later", "links", "disputed"].flatMap((part) =>
        coded.parse(found?.[part] ?? []).map(({ row }) => row),
      );
      return {
        code,
        done: done.done.length,
        why: done.notDone.map(({ why }) => why),
        left: withoutCodes(found?.["left"] ?? []),
        later: withoutCodes(found?.["later"] ?? []),
        links: linkCounts(found?.["links"] ?? []),
        disputed: withoutCodes(found?.["disputed"] ?? []),
        addressSearched: found?.["addressSearched"] ?? true,
      };
    };
    const late = (
      id: string,
      event: string,
      kind: string,
      identifier: string,
      at: string,
      source = "test",
    ) =>
      w.db.execute(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES (?,?,?,?,?,?)",
        [id, event, kind, identifier, source, at],
      );
    const clear = async () => {
      await w.db.execute("DELETE FROM egghead_MarketingOptOut WHERE id LIKE 'late-%'");
      await w.db.execute("DELETE FROM egghead_MarketingSavedChoice");
      await w.db.execute(
        "DELETE FROM egghead_MarketingDeliveryLink WHERE blockHash <> ? OR contactHash IS NULL",
        [await suppressionHmac("other@example.invalid", key)],
      );
    };
    const codesOf = async (table: string, column: string, where: string) =>
      (
        await queryRows(
          w.db,
          `SELECT LEFT(SHA2(${column}, 256), 16) AS code FROM ${table} WHERE ${where}`,
        )
      ).map((row) => z.string().parse(row["code"]));
    const sooner = "2026-06-01 09:00:00.000";
    const before = "2026-06-01 10:00:00.000";
    const after = "2099-01-01 00:00:00.000";
    // Another member's refusals are nobody's business here.
    assert.deepEqual(await scan(), clean);

    // Each way the list can name them. The number on the account counts in any spelling.
    await sequence(
      [
        ["contact", "co_old0000000000"],
        ["cio", "profile-old"],
        ["address", await suppressionHmac(HERE, MARKETING_KEY)],
      ] as const,
      async ([kind, identifier]) => {
        await late("late-1", "e9", kind, identifier, before);
        assert.deepEqual(await scan(), notDone([refusal(kind, before)]));
        await clear();
      },
    );

    // A profile nobody knew is found through the refusal, and so are its saved choices.
    await late("late-1", "e9", "contact", "co_old0000000000", before);
    await late("late-2", "e9", "cio", "profile-new", before);
    await choice("profile-new", "late-9", before);
    await choice("profile-odd", "late-1", before);
    assert.deepEqual(
      await scan(),
      notDone([
        led(refusal("cio", before)),
        refusal("contact", before),
        led(saved(before)),
        led(saved(before)),
      ]),
    );
    await clear();
    await choice("profile-old", "gone", before);
    assert.deepEqual(await scan(), notDone([saved(before)]));
    assert.deepEqual(codes, await codesOf("egghead_MarketingSavedChoice", "refusalId", "1 = 1"));
    await clear();

    // The unknown profile stands in another refusal too. Without the first one nobody could
    // find it any more, so it's in the same answer. So is the refusal a choice was saved for.
    await late("late-1", "e9", "contact", "co_old0000000000", before);
    await late("late-2", "e9", "cio", "profile-new", before);
    await late("late-3", "e8", "cio", "profile-new", before);
    await late("late-4", "e7", "contact", "co_new", before);
    await choice("profile-new", "late-4", before);
    assert.deepEqual(
      await scan(),
      notDone([
        led(refusal("cio", before)),
        led(refusal("cio", before)),
        refusal("contact", before),
        led(refusal("contact", before)),
        led(saved(before)),
      ]),
    );
    await clear();

    // An import or a report can put the time it was saved on an old refusal. Only a click
    // on our own page counts as said later, with what is saved for it.
    await late("late-1", "e9", "contact", "co_old0000000000", after);
    await choice("profile-old", "late-1", after);
    assert.deepEqual(await scan(), notDone([refusal("contact", after), saved(after)]));
    await clear();

    // An import brings the very shortcut back that was deleted, then one that went to another
    // address, then one without a number, and last one that only a former refusal leads to.
    await shortcut(1, "co_old0000000000", HERE);
    assert.deepEqual(await scan(), notDone([], [], { theirs: 1, unsure: 0 }));
    const here = await suppressionHmac(HERE, key);
    assert.deepEqual(
      codes,
      await codesOf("egghead_MarketingDeliveryLink", "deliveryHash", `blockHash = '${here}'`),
    );
    await clear();
    await shortcut(3, "co_old0000000000", "elsewhere@example.invalid");
    await shortcut(4, null, HERE);
    assert.deepEqual(await scan(), notDone([], [], { theirs: 2, unsure: 0 }));
    await clear();
    // The import leaves out the blocked address, but not the mail to the older one.
    await shortcut(9, "co_mailonly00000", "older@example.invalid");
    assert.deepEqual(await scan(), notDone([], [], { theirs: 1, unsure: 0 }));
    await shortcut(11, "co_unreadable000", "older@example.invalid");
    await unreadable();
    assert.deepEqual(await scan(), notDone([], [], { theirs: 2, unsure: 0 }));
    await w.db.execute("DELETE FROM egghead_MarketingDeliveryLink WHERE contactHash = ?", [
      contactHash(MARKETING_KEY, "co_unreadable000"),
    ]);
    // It proves nothing about a refusal: the pass left this one alone as well. But once the
    // shortcut is gone, nothing else says that it can be theirs.
    await late("late-1", "e7", "contact", "co_mailonly00000", before);
    assert.deepEqual(
      await scan(),
      notDone([], [], { theirs: 1, unsure: 0 }, [doubt("contact", null, before)]),
    );
    await w.db.execute("DELETE FROM egghead_MarketingDeliveryLink WHERE contactHash = ?", [
      contactHash(MARKETING_KEY, "co_mailonly00000"),
    ]);
    assert.deepEqual(await scan(), inDoubt(doubt("contact", null, before)));
    // What only that refusal leads to is in the same answer: once it's gone, nothing does.
    await late("late-2", "e7", "cio", "profile-beside", before);
    await choice("profile-beside", "late-2", before);
    await late("late-3", "e8", "cio", "profile-beside", sooner);
    await late("late-4", "e8", "contact", "co_beside", sooner);
    assert.deepEqual(
      await scan(),
      inDoubt(
        doubt("cio", null, sooner),
        doubt("contact", null, sooner),
        doubt("cio", null, before),
        doubt("contact", null, before),
        doubt("saved-choice", null, before, null),
      ),
    );
    await w.db.execute(
      "DELETE FROM egghead_MarketingOptOut WHERE id IN ('late-2','late-3','late-4')",
    );
    await w.db.execute("DELETE FROM egghead_MarketingSavedChoice");
    await shortcut(9, "co_mailonly00000", "older@example.invalid");
    // Two others claim the number, so it isn't shown to be anybody's. One claim alone doesn't
    // settle it either: an import can have written that line.
    await late("late-2", "e7", "user", "q", before);
    await late("late-3", "e8", "contact", "co_mailonly00000", before);
    await late("late-4", "e8", "user", "r", before);
    assert.deepEqual(
      await scan(),
      notDone([], [], { theirs: 1, unsure: 0 }, [
        doubt("contact", "member", before),
        doubt("contact", "member", before),
      ]),
    );
    await w.db.execute("DELETE FROM egghead_MarketingOptOut WHERE id IN ('late-3', 'late-4')");
    assert.deepEqual(
      await scan(),
      inDoubt(doubt("contact", "member", before), doubtfulLink("member")),
    );
    await late("late-3", "e8", "contact", "co_mailonly00000", before, "operator-link");
    await late("late-4", "e8", "user", "q", before, "operator-link");
    assert.deepEqual(await scan(), clean);
    await clear();
    await late("late-1", "e9", "contact", "co_old0000000000", before);
    await late("late-2", "e9", "contact", "co_new0000000000", sooner);
    await shortcut(5, "co_new0000000000", "elsewhere@example.invalid");
    assert.deepEqual(
      await scan(),
      notDone([led(refusal("contact", sooner)), refusal("contact", before)], [], {
        theirs: 0,
        unsure: 1,
      }),
    );
    await clear();
    // A number that another member has is theirs, also in a mail to this person's address. But
    // that mail is counted, until an operator has linked the number to that member.
    await w.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyContactId', 'CO_Other00000000') WHERE id = 'other'",
    );
    await shortcut(6, "co_other00000000", HERE);
    // The member's own shortcut with that number is listed too.
    assert.deepEqual(await scan(), inDoubt(doubtfulLink("account"), doubtfulLink("account")));
    await w.db.execute("UPDATE egghead_User SET fields = '{}' WHERE id = 'other'");
    assert.deepEqual(await scan(), notDone([], [], { theirs: 1, unsure: 1 }));
    await late("late-1", "e7", "user", "other", before, "operator-link");
    await late("late-2", "e7", "contact", "co_other00000000", before, "operator-link");
    assert.deepEqual(await scan(), clean);
    await clear();

    // A later line gives this person's numbers to another member. The pass would leave that
    // member's rows alone, so they are counted, and nothing fails.
    await late("late-1", "e9", "contact", "co_old0000000000", before);
    await late("late-2", "e9", "user", "q", before);
    await late("late-3", "e9", "cio", "profile-old", before);
    await choice("profile-old", "late-3", before);
    const three = ["cio", "contact"].map((kind) => doubt(kind, "member", before));
    const choiceInDoubt = doubt("saved-choice", "member", before, null);
    assert.deepEqual(await scan(), inDoubt(...three, choiceInDoubt));
    await late("late-4", "e7", "user", "q", before, "operator-link");
    await late("late-5", "e7", "contact", "co_old0000000000", before, "operator-link");
    assert.deepEqual(await scan(), inDoubt(doubt("cio", "member", before), choiceInDoubt));
    await late("late-6", "e7", "cio", "profile-old", before, "operator-link");
    assert.deepEqual(await scan(), clean);
    await clear();
    // A profile that the deletion didn't know, beside their number in that member's refusal.
    await late("late-1", "e9", "contact", "co_old0000000000", before);
    await late("late-2", "e9", "user", "q", before);
    await late("late-3", "e9", "cio", "profile-beside", before);
    await choice("profile-beside", "gone", before);
    await choice("profile-odd", "late-1", sooner);
    const oddChoice = doubt("saved-choice", null, sooner, null);
    assert.deepEqual(await scan(), inDoubt(oddChoice, ...three, choiceInDoubt));
    await late("late-4", "e7", "user", "q", before, "operator-link");
    await late("late-6", "e7", "cio", "profile-beside", before, "operator-link");
    assert.deepEqual(await scan(), inDoubt(oddChoice, doubt("contact", "member", before)));
    await late("late-5", "e7", "contact", "co_old0000000000", before, "operator-link");
    assert.deepEqual(await scan(), clean);
    await clear();
    // The unknown profile stands in another refusal too, and a contact beside it in a shortcut.
    // Each row's code finds it again.
    await late("late-1", "e9", "contact", "co_old0000000000", before);
    await late("late-2", "e9", "user", "q", before);
    await late("late-3", "e9", "cio", "profile-beside", before);
    await late("late-4", "e8", "cio", "profile-beside", sooner);
    await late("late-5", "e8", "contact", "co_second0000000", sooner);
    await shortcut(12, "co_second0000000", "elsewhere@example.invalid");
    await choice("profile-odd", "late-1", before);
    assert.deepEqual(
      await scan(),
      inDoubt(
        doubt("cio", "member", sooner),
        doubt("contact", null, sooner),
        ...three,
        doubt("saved-choice", null, before, null),
        doubt("shortcut", null, null, null),
      ),
    );
    assert.deepEqual(
      new Set(codes),
      new Set([
        ...(await codesOf("egghead_MarketingOptOut", "id", "id LIKE 'late-%' AND kind <> 'user'")),
        ...(await codesOf("egghead_MarketingSavedChoice", "refusalId", "cioId = 'profile-odd'")),
        ...(await codesOf(
          "egghead_MarketingDeliveryLink",
          "deliveryHash",
          `contactHash = '${contactHash(MARKETING_KEY, "co_second0000000")}'`,
        )),
      ]),
    );
    await clear();
    // Beside a row that is left over, or under the key of a deleted one, a profile that
    // another line gives to somebody else.
    await late("late-3", "e8", "user", "q", sooner);
    await late("late-4", "e8", "cio", "profile-stray", sooner);
    await late("late-1", "e1", "cio", "profile-stray", before);
    const stray = [doubt("cio", "member", sooner), doubt("cio", "member", before)];
    assert.deepEqual(await scan(), inDoubt(...stray));
    await w.db.execute("UPDATE egghead_MarketingOptOut SET eventKey = 'e9' WHERE id = 'late-1'");
    assert.deepEqual(await scan(), clean);
    await late("late-2", "e9", "contact", "co_old0000000000", before);
    assert.deepEqual(await scan(), notDone([refusal("contact", before)], [], noLinks, stray));
    assert.deepEqual(
      new Set(codes),
      new Set(await codesOf("egghead_MarketingOptOut", "id", "id IN ('late-1','late-2','late-4')")),
    );
    await clear();
    // The refusal that a choice in doubt was saved for, with another number.
    await late("late-1", "e9", "cio", "profile-old", before);
    await late("late-2", "e9", "user", "q", before);
    await late("late-3", "e8", "contact", "co_reason", sooner);
    await choice("profile-old", "late-3", before);
    assert.deepEqual(
      await scan(),
      inDoubt(doubt("contact", null, sooner), doubt("cio", "member", before), choiceInDoubt),
    );
    await clear();
    // The same two when the choice or the refusal is left over itself, and only the other one
    // is somebody else's.
    // No mail knew this profile, so nothing else leads there.
    await late("late-1", "e9", "cio", "profile-old", before);
    await choice("profile-stray", "late-1", before);
    await late("late-2", "e8", "user", "q", sooner);
    await late("late-3", "e8", "cio", "profile-stray", sooner);
    assert.deepEqual(
      await scan(),
      notDone([refusal("cio", before)], [], noLinks, [
        doubt("cio", "member", sooner),
        choiceInDoubt,
      ]),
    );
    await clear();
    await choice("profile-old", "late-3", before);
    await late("late-2", "e8", "user", "q", sooner);
    await late("late-3", "e8", "contact", "co_reason", sooner);
    assert.deepEqual(
      await scan(),
      notDone([saved(before)], [], noLinks, [doubt("contact", "member", sooner)]),
    );
    await clear();
    // A choice whose profile an operator has linked to somebody else leads nowhere.
    await late("late-1", "e7", "user", "q", before, "operator-link");
    await late("late-2", "e7", "cio", "profile-old", before, "operator-link");
    await late("late-3", "e8", "contact", "co_reason", before);
    await choice("profile-old", "late-3", before);
    assert.deepEqual(await scan(), clean);
    await clear();
    // It stops at a number on another account: the rest of that one is its own.
    await w.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyContactId', 'CO_Theirs0000000') WHERE id = 'other'",
    );
    await late("late-1", "e9", "contact", "co_mailonly00000", sooner);
    await late("late-2", "e9", "contact", "co_theirs0000000", before);
    await late("late-3", "e8", "contact", "co_theirs0000000", before);
    await shortcut(12, "co_theirs0000000", "elsewhere@example.invalid");
    assert.deepEqual(
      await scan(),
      inDoubt(doubt("contact", null, sooner), doubt("contact", "account", before)),
    );
    // Unless a mail to this person's address has that number.
    await shortcut(13, "co_theirs0000000", HERE);
    assert.deepEqual(
      await scan(),
      inDoubt(
        doubt("contact", null, sooner),
        doubt("contact", "account", before),
        doubt("contact", "account", before),
        doubtfulLink("account"),
        doubtfulLink("account"),
      ),
    );
    assert.deepEqual(
      new Set(codes.slice(-2)),
      new Set(
        await codesOf(
          "egghead_MarketingDeliveryLink",
          "deliveryHash",
          `contactHash = '${contactHash(MARKETING_KEY, "co_theirs0000000")}'`,
        ),
      ),
    );
    await w.db.execute("UPDATE egghead_User SET fields = '{}' WHERE id = 'other'");
    await clear();
    // What that member says later with the same number is a new no, so nobody has to look.
    await late("late-1", "e9", "contact", "co_old0000000000", after, "mail-page");
    await late("late-2", "e9", "user", "q", after, "mail-page");
    await late("late-3", "e9", "cio", "profile-old", after, "customerio-link");
    await choice("profile-old", "late-3", after);
    assert.deepEqual(await scan(), clean);
    await clear();

    // So is a click with a number that only the mail to this person's address knew.
    await late("late-1", "e9", "contact", "co_mailonly00000", after, "mail-page");
    assert.deepEqual(await scan(), clean);
    await clear();
    // An old one is in doubt, also when another account has that number now.
    await w.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyContactId', 'CO_MailOnly00000') WHERE id = 'other'",
    );
    await late("late-1", "e9", "contact", "co_mailonly00000", before);
    assert.deepEqual(await scan(), inDoubt(doubt("contact", "account", before)));
    await w.db.execute("UPDATE egghead_User SET fields = '{}' WHERE id = 'other'");
    await clear();

    // A report that comes again writes under the key of the deleted refusal, or saves a choice
    // for it, and names them only by a number that the deletion didn't know.
    await late("late-1", "e1", "cio", "profile-retry", before);
    assert.deepEqual(await scan(), notDone([led(refusal("cio", before))]));
    await clear();
    await late("late-1", "e1", "address", "0".repeat(64), before);
    assert.deepEqual(await scan(), notDone([led(refusal("address", before))]));
    await late("late-2", "e1", "user", "q", before);
    assert.deepEqual(await scan(), clean);
    await clear();
    await choice("profile-retry", "r-profile", before);
    assert.deepEqual(await scan(), notDone([led(saved(before))]));
    await late("late-1", "e9", "cio", "profile-retry", before);
    await late("late-2", "e9", "user", "q", before);
    assert.deepEqual(await scan(), inDoubt(doubt("cio", "member", before), choiceInDoubt));
    await clear();

    // The pass keeps the refusal of an address they no longer had: it's for whoever has the
    // address now. Only a number of theirs beside it is left over.
    await late("late-1", "e9", "address", await suppressionHmac(FORMER, MARKETING_KEY), before);
    assert.deepEqual(await scan(), clean);
    await late("late-2", "e9", "contact", "co_old0000000000", before);
    assert.deepEqual(await scan(), notDone([refusal("contact", before)]));
    await clear();

    // What couldn't be read in time isn't shown to be gone.
    const slow = await scan({
      beforeRead: async (phase) => {
        if (phase === "refusals-readback") refuse("TRANSACTION_READ_BUDGET_EXCEEDED");
      },
    });
    assert.deepEqual([slow.done, slow.why], [0, [["not_read"]]]);

    // Said again well after the delete, from an old mail. That one stays, and they are done.
    await late("late-1", "e9", "contact", "co_old0000000000", after, "mail-page");
    await choice("profile-old", "late-1", after);
    assert.deepEqual(await scan(), {
      ...clean,
      later: [refusal("contact", after, "mail-page"), saved(after)],
    });
    // So do the links in old mails, each in its own way.
    await sequence(
      [
        ["contact", "co_old0000000000", "old-mail-contact"],
        ["address", await suppressionHmac(HERE, MARKETING_KEY), "old-mail-address"],
        ["address", await suppressionHmac(HERE, MARKETING_KEY), "old-mail-typed"],
      ] as const,
      async ([kind, identifier, source]) => {
        await late("late-3", "e6", kind, identifier, after, source);
        const clicks = [refusal(kind, after, source), refusal("contact", after, "mail-page")];
        const { later, ...rest } = await scan();
        assert.deepEqual(rest, {
          code: 0,
          done: 1,
          why: [],
          left: [],
          links: noLinks,
          disputed: [],
          addressSearched: true,
        });
        assert.deepEqual(
          new Set(
            z
              .array(z.unknown())
              .parse(later)
              .map((row) => JSON.stringify(row)),
          ),
          new Set([...clicks, saved(after)].map((row) => JSON.stringify(row))),
        );
        await w.db.execute("DELETE FROM egghead_MarketingOptOut WHERE id = 'late-3'");
      },
    );
    // What the delivery adds to that click is as new as the click.
    await late("late-2", "e9", "cio", "profile-old", after, "customerio-link");
    assert.deepEqual(await scan(), {
      ...clean,
      later: [
        refusal("cio", after, "customerio-link"),
        refusal("contact", after, "mail-page"),
        saved(after),
      ],
    });
    // The same click, when the database couldn't say when it deleted them.
    const sealed = z
      .looseObject({ journal: z.array(z.looseObject({})) })
      .parse(openPlan(await readFile(pending, "utf8"), key));
    await writeFile(
      timeless,
      sealPlan(
        Object.assign({}, sealed, {
          journal: sealed.journal.map((event) =>
            "committedAt" in event ? Object.assign({}, event, { committedAt: null }) : event,
          ),
        }),
        key,
      ),
    );
    assert.deepEqual(
      await scan({}, timeless),
      notDone([
        refusal("cio", after, "customerio-link"),
        refusal("contact", after, "mail-page"),
        saved(after),
      ]),
    );
    // One from before is still one too many.
    await w.db.execute("DELETE FROM egghead_MarketingOptOut WHERE id = 'late-2'");
    await late("late-2", "e8", "contact", "co_old0000000000", before);
    assert.deepEqual(
      await scan(),
      notDone([refusal("contact", before)], [refusal("contact", after, "mail-page"), saved(after)]),
    );
    await clear();

    // A choice has the time the delivery read it, also for an old click. It's as old as that.
    await late("late-1", "e9", "contact", "co_old0000000000", before, "mail-page");
    await choice("profile-old", "late-1", after);
    assert.deepEqual(
      await scan(),
      notDone([refusal("contact", before, "mail-page"), saved(after)]),
    );
    await clear();

    // An old row under the same key as a new click is still an old one. So is an old choice.
    await late("late-1", "e9", "contact", "co_old0000000000", after, "mail-page");
    await late("late-2", "e9", "cio", "profile-old", before, "customerio-link");
    await choice("profile-old", "late-1", before);
    assert.deepEqual(
      await scan(),
      notDone(
        [refusal("cio", before, "customerio-link"), saved(before)],
        [refusal("contact", after, "mail-page")],
      ),
    );
    await clear();
    // What the delivery adds is only as new as its click, whatever its own time says.
    await late("late-1", "e9", "cio", "profile-old", after, "customerio-link");
    assert.deepEqual(await scan(), notDone([refusal("cio", after, "customerio-link")]));
    await late("late-2", "e9", "contact", "co_old0000000000", before, "mail-page");
    assert.deepEqual(
      await scan(),
      notDone([refusal("contact", before, "mail-page"), refusal("cio", after, "customerio-link")]),
    );
    await clear();

    // Without a test's own time, a scan is too soon until 15 minutes after the apply.
    const changed = async (name: string, change: Record<string, unknown>) => {
      const file = path.join(f.dir, `${name}.readback-sealed`);
      await writeFile(file, sealPlan(Object.assign({}, sealed, change), key));
      return file;
    };
    const savedAgo = (minutes: number) =>
      changed(`saved-${minutes}`, {
        savedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
      });
    assert.deepEqual((await scan({}, await savedAgo(14), {})).why, [["too_soon"]]);
    assert.deepEqual(await scan({}, await savedAgo(16), {}), clean);

    // No deleted account had the blocked address, so the list's hash of it is unknown.
    const people = z
      .array(z.looseObject({ changes: z.array(z.looseObject({ table: z.string() })) }))
      .parse(sealed["deleted"]);
    const elsewhere = await changed("elsewhere", {
      deleted: people.map((person) =>
        Object.assign({}, person, {
          changes: person.changes.map((change) =>
            change.table === "egghead_User"
              ? Object.assign({}, change, {
                  before: Object.assign({}, change["before"], {
                    email: "elsewhere@example.invalid",
                  }),
                })
              : change,
          ),
        }),
      ),
    });
    assert.deepEqual(await scan({}, elsewhere), { ...clean, addressSearched: false });

    // The real scan waits for requests from before the delete too, not only the function below.
    const soon = new Date(Date.now() + 60_000).toISOString().replace("T", " ").replace("Z", "");
    await late("late-1", "e9", "contact", "co_old0000000000", soon, "mail-page");
    assert.deepEqual((await scan()).later, [refusal("contact", soon, "mail-page")]);
    const early = await scan({ laterScanMs: 600_000 });
    assert.deepEqual(early.why, [["too_soon", "refusal_left"]]);
    assert.deepEqual(early.left, [refusal("contact", soon, "mail-page")]);
    await clear();

    // Somebody who said no without signing in. Their number is on their account, and a mixed-up
    // line of an import leads to their profile. Their contact is in doubt, the profile is
    // marked as one that can be somebody else's.
    await w.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyContactId', 'CO_Theirs0000000') WHERE id = 'other'",
    );
    await late("late-1", "e9", "contact", "co_old0000000000", before);
    await late("late-2", "e9", "cio", "profile-theirs", before);
    await late("late-3", "e8", "contact", "co_theirs0000000", before);
    await late("late-4", "e8", "cio", "profile-theirs", before);
    assert.deepEqual(
      await scan(),
      notDone(
        [led(refusal("cio", before)), led(refusal("cio", before)), refusal("contact", before)],
        [],
        noLinks,
        [doubt("contact", "account", before)],
      ),
    );
    await clear();

    // The number is another member's now, and an operator has checked that.
    await w.db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('late-1','e7','user','other','operator-link',?),('late-2','e7','contact','co_old0000000000','operator-link',?)",
      [before, before],
    );
    await late("late-3", "e9", "contact", "co_old0000000000", before);
    assert.deepEqual(await scan(), clean);
    // Their profile in the same refusal as this person's number isn't this person's either.
    await clear();
    await w.db.execute(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('late-1','e7','user','other','operator-link',?),('late-2','e7','cio','profile-theirs','operator-link',?)",
      [before, before],
    );
    await late("late-3", "e9", "contact", "co_old0000000000", before);
    await late("late-4", "e9", "cio", "profile-theirs", before);
    await choice("profile-theirs", "late-3", before);
    assert.deepEqual(await scan(), notDone([refusal("contact", before)]));
    await clear();

    // Each deleted row alone is enough to know a number. And without the exact time of the
    // delete, nothing counts as said later.
    const columns = await inventory(w.db);
    const hmac = await suppressionHmac(HERE, key);
    // It stays their number when a new account has it: the row can be from before.
    await w.db.execute(
      "UPDATE egghead_User SET fields = JSON_SET(fields, '$.legacyContactId', 'CO_Alone') WHERE id = 'other'",
    );
    await late("late-1", "e9", "contact", "co_alone", after, "mail-page");
    await late("late-2", "e8", "cio", "profile-alone", after, "mail-page");
    const foundAll = async (
      changes: ReturnType<typeof deletedRow>[],
      committedAt: string | null = null,
      without = "",
    ) => {
      const result = await refusalsLeft({
        db: w.db,
        columns: columns.filter((column) => column.table !== without),
        key,
        marketingKey: MARKETING_KEY,
        person: { id: "gone", hmac, changes },
        committedAt,
        requestsEndAfterMs: 15 * 60000,
        deadlineAt: performance.now() + 10000,
      });
      return {
        ...result,
        left: withoutCodes(result.left),
        later: withoutCodes(result.later),
        links: linkCounts(result.links),
        disputed: withoutCodes(result.disputed),
      };
    };
    const found = (
      table: string,
      row: Record<string, string | number | null>,
      committedAt: string | null = null,
      without = "",
    ) => foundAll([deletedRow(table, row)], committedAt, without);
    const nothing = { ...nothingLeft, addressSearched: false };
    const contact = { ...nothing, left: [refusal("contact", after, "mail-page")] };
    const profile = { ...nothing, left: [refusal("cio", after, "mail-page")] };
    assert.deepEqual(
      await found("egghead_User", { email: null, legacyContactId: "CO_Alone" }),
      contact,
    );
    assert.deepEqual(
      await found("egghead_MarketingOptOut", { kind: "contact", identifier: "co_alone" }),
      contact,
    );
    assert.deepEqual(
      await found("egghead_MarketingOptOut", { kind: "cio", identifier: "profile-alone" }),
      profile,
    );
    assert.deepEqual(
      await found("egghead_MarketingSavedChoice", { cioId: "profile-alone", refusalId: null }),
      profile,
    );
    // The pass deletes an address refusal only for the blocked address, so its hash is known.
    const blocked = await suppressionHmac(HERE, MARKETING_KEY);
    await late("late-3", "e7", "address", blocked, before);
    assert.deepEqual(
      await found("egghead_MarketingOptOut", { kind: "address", identifier: blocked }),
      { ...nothingLeft, left: [refusal("address", before)] },
    );
    await w.db.execute("DELETE FROM egghead_MarketingOptOut WHERE id = 'late-3'");
    // A request from before the delete can still be under way for 15 minutes.
    const linked = { kind: "contact", identifier: "co_alone" };
    assert.deepEqual(
      await found("egghead_MarketingOptOut", linked, "2098-12-31 23:45:00.000"),
      contact,
    );
    assert.deepEqual(await found("egghead_MarketingOptOut", linked, "2098-12-31 23:44:59.999"), {
      ...nothing,
      later: contact.left,
    });
    // A list that isn't there doesn't hide what the other two tables have.
    await choice("profile-alone", "late-2", before);
    await shortcut(12, "co_listless00000", "elsewhere@example.invalid");
    const LIST = "egghead_MarketingOptOut";
    assert.deepEqual(
      await found("egghead_MarketingSavedChoice", { cioId: "profile-alone" }, null, LIST),
      { ...nothing, left: [saved(before)] },
    );
    await w.db.execute("UPDATE egghead_User SET fields = '{}' WHERE id = 'other'");
    assert.deepEqual(
      await found("egghead_User", { email: null, legacyContactId: "co_listless00000" }, null, LIST),
      { ...nothing, links: { theirs: 1, unsure: 0 } },
    );
    await clear();
    // At a former address somebody else can be by now, so without a number nobody can say.
    await shortcut(7, null, FORMER);
    assert.deepEqual(
      (
        await found("egghead_MemberEmailChange", {
          userId: "gone",
          oldHmac: await suppressionHmac(FORMER, key),
        })
      ).links,
      { theirs: 0, unsure: 1 },
    );
    // So also for a number that only a deleted mail to a former address knew. One to the
    // blocked address proves it.
    await shortcut(8, "co_former0000000", "elsewhere@example.invalid");
    const known = async (to: string) =>
      (await found("egghead_MarketingDeliveryLink", await mailTo(1, "co_former0000000", to))).links;
    assert.deepEqual(await known(FORMER), { theirs: 0, unsure: 1 });
    // It isn't proof, but it leads to a refusal, and to a shortcut that another line claims.
    await late("late-3", "e7", "contact", "co_former0000000", before);
    const formerMail = await mailTo(1, "co_former0000000", FORMER);
    assert.deepEqual(await found("egghead_MarketingDeliveryLink", formerMail), {
      ...nothing,
      links: { theirs: 0, unsure: 1 },
      disputed: [doubt("contact", null, before)],
    });
    await late("late-4", "e7", "user", "q", before);
    assert.deepEqual(await found("egghead_MarketingDeliveryLink", formerMail), {
      ...nothing,
      disputed: [doubt("contact", "member", before), doubtfulLink("member")],
    });
    await w.db.execute("DELETE FROM egghead_MarketingOptOut WHERE id IN ('late-3', 'late-4')");
    assert.deepEqual(await known(HERE), { theirs: 1, unsure: 0 });
    // An import then gives their number to somebody else. The refusal is that member's. The
    // shortcut stays theirs, and after an operator's link to them, gone with them, the refusal
    // does too. Until an operator has linked the number to that member.
    await late("late-5", "e5", "user", "q", before);
    await late("late-6", "e5", "contact", "co_claimed000000", before);
    await shortcut(9, "co_claimed000000", "elsewhere@example.invalid");
    const claimed = { kind: "contact", identifier: "co_claimed000000" };
    assert.deepEqual(await found("egghead_MarketingOptOut", claimed), {
      ...nothing,
      links: { theirs: 1, unsure: 0 },
      disputed: [doubt("contact", "member", before)],
    });
    const checked = { ...claimed, source: "operator-link" };
    assert.deepEqual(await found("egghead_MarketingOptOut", checked), {
      ...nothing,
      left: [refusal("contact", before)],
      links: { theirs: 1, unsure: 0 },
    });
    // What is reported as left isn't counted once more beside a row in doubt.
    await late("late-9", "e5", "cio", "profile-claimed", before);
    assert.deepEqual(
      await foundAll([
        deletedRow("egghead_MarketingOptOut", checked),
        deletedRow("egghead_MarketingOptOut", { kind: "cio", identifier: "profile-claimed" }),
      ]),
      {
        ...nothing,
        left: [refusal("contact", before)],
        links: { theirs: 1, unsure: 0 },
        disputed: [doubt("cio", "member", before)],
      },
    );
    await w.db.execute("DELETE FROM egghead_MarketingOptOut WHERE id = 'late-9'");
    await late("late-7", "e4", "user", "q", before, "operator-link");
    await late("late-8", "e4", "contact", "co_claimed000000", before, "operator-link");
    assert.deepEqual(await found("egghead_MarketingOptOut", checked), nothing);
    assert.deepEqual(await found("egghead_MarketingOptOut", claimed), nothing);
    // Without the list's key nobody can say that nothing is left.
    await assert.rejects(
      refusalsLeft({
        db: w.db,
        columns,
        key,
        marketingKey: undefined,
        person: { id: "gone", hmac, changes: [] },
        committedAt: null,
        requestsEndAfterMs: 0,
        deadlineAt: performance.now() + 10000,
      }),
      /MARKETING_LIST_UNAVAILABLE/,
    );
  }));
