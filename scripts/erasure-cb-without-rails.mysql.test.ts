// Deleting a person whose Rails account isn't deleted first: old members by a
// reviewed direct request, new people at a released address, and addresses that
// more than one old account has. The real pass on MySQL, with made-up people.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  mysqlSignupRouteReaders,
  resolvePaidSignupRoute,
} from "../apps/web/src/signup/signup-route";
import { sealPlan, type CliDependencies } from "./erasure-cb-pass";
import {
  appendNativeSuppressions,
  canonicalNativeRequests,
  nativeRequestSha,
  type NativeRequest,
  type NativeRequestFile,
} from "./erasure-cb-native-request";
import { sha, TOMBSTONE } from "./erasure-cb-model";
import { inventory, queryRows } from "./erasure-cb-store";
import { schemaSql } from "./erasure-cb-reads";
import { sequence } from "./erasure-cb-sequence";
import { judgeSeal, readSealFacts, type SealBaseline } from "./legacy-identity-seal";
import { emptyHttp, fixture, key, runCli, type setup } from "./fixtures/erasure-cb/cli-fixture";

const INDEX_KEY = { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32) };
const RUN = "lii-20260101T000000Z-0badcafe";
const REQUESTED_AT = "2026-06-01T09:30:00.000Z";
/** Every move here happened long before anybody asked. */
const MOVED_AT = "2026-02-01 00:00:00";
const HERE = "member@example.invalid";
const FORMER = "former@example.invalid";
/** A member nobody asked about. An empty index is never a sealed one. */
const BYSTANDER = ["909", "bystander@example.invalid"] as const;

type Fixture = Awaited<ReturnType<typeof setup>>;
type Facts = Record<string, unknown>;

/** What the exporter says about an address no Rails user has. */
const nobody: Facts = {
  erasureAt: null,
  userCreatedAt: null,
  lastSignInAt: null,
  customerIds: [],
  subscriptions: [],
  purchases: [],
  coverage: "partial",
  railsUserCount: 0,
  resolvedRailsUserId: null,
  preAxiomReadComplete: true,
  preAxiomLiveSubscriptions: 0,
  preAxiomUnresolvedBindings: 0,
  preAxiomBindings: [],
};
/** And about an address exactly one has, whom nobody deleted. */
const railsAccount = (railsUserId: string, more: Facts = {}): Facts => ({
  ...nobody,
  userCreatedAt: "2015-01-01T00:00:00.000Z",
  lastSignInAt: "2025-01-01T00:00:00.000Z",
  coverage: "complete",
  railsUserCount: 1,
  resolvedRailsUserId: railsUserId,
  ...more,
});
const hash = (email: string) => suppressionHmac(email, key);

async function world(f: Fixture) {
  const { db } = f;
  await sequence(
    ["egghead_User", "egghead_Purchase", "egghead_ErasureSuppression"],
    async (table) => {
      await db.query(`DELETE FROM ${table}`);
    },
  );
  await sequence(["0001-legacy-identity-index", "0004-member-email-change"], async (name) => {
    const sql = await readFile(
      new URL(`../apps/web/src/signup/migrations/${name}.sql`, import.meta.url),
      "utf8",
    );
    const statements = sql
      .replace(/^--.*$/gm, "")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    await sequence(statements, async (statement) => {
      await db.query(statement);
    });
  });
  await writeFile(f.schemaPath, await schemaSql(db, await inventory(db)));
  const indexKey = await legacyIdentityKey(INDEX_KEY);
  const fingerprint = await legacyIdentityKeyFingerprint(indexKey);
  await db.execute(
    "INSERT INTO egghead_LegacyIdentityIndexRun (runId,inputSha256,rowCount,startedAt,startedDbAt,completedAt,keyFingerprint) VALUES (?,?,0,1,UTC_TIMESTAMP(3),?,?)",
    [RUN, "c".repeat(64), Date.now(), fingerprint],
  );
  const env = { ...f.env, ...INDEX_KEY };
  const file = path.join(f.dir, "requests.json");
  let runs = 0;
  let baseline: SealBaseline | null = null;
  let argv: string[] = [];

  const person = (id: string, email: string, railsUserId?: string) =>
    db.execute(
      "INSERT INTO egghead_User (id,email,name,createdAt,fields) VALUES (?,?,'Synthetic','2020-01-02 00:00:00',?)",
      [id, email, JSON.stringify(railsUserId ? { legacyRailsUserId: railsUserId } : {})],
    );
  const listed = async (email: string, railsUserId: string, paying = false) => {
    await db.execute(
      "INSERT INTO egghead_LegacyIdentityIndex (emailHmac,railsUserId,hasLiveRailsSubscription,refreshedAt,sourceRunId,sourceRunSeq) SELECT ?,?,?,1,runId,seq FROM egghead_LegacyIdentityIndexRun",
      [await legacyIdentityHmac(email, indexKey), railsUserId, paying ? 1 : 0],
    );
  };
  await listed(BYSTANDER[1], BYSTANDER[0]);
  const moved = async (id: string, from: string, to: string, state: "done" | "released") => {
    await db.execute(
      "INSERT INTO egghead_MemberEmailChange (id,userId,oldHmac,newHmac,state,createdAt) VALUES (?,?,?,?,?,?)",
      [randomUUID(), id, await hash(from), await hash(to), state, MOVED_AT],
    );
  };
  const request = async (email: string, more: Partial<NativeRequest> = {}) => ({
    hmac: await hash(email),
    requestedAt: REQUESTED_AT,
    reviewer: "fixture-reviewer",
    supportReference: "case-fixture",
    provenBy: "own-address" as const,
    ...more,
  });
  /** The new owner of a released address names their own account. */
  const newOwner = async (email: string, userId: string) =>
    request(email, { userId, askedHmac: await hash(email) });
  const shared = async (
    email: string,
    railsUserId: string,
    is: "same-person" | "somebody-else",
  ) => ({
    hmac: await hash(email),
    railsUserId,
    is,
    reviewer: "fixture-reviewer",
    supportReference: "case-fixture",
  });

  /** Pins a request file and the Rails evidence for exactly these addresses. */
  const given = async (
    asked: Pick<NativeRequestFile, "sharedAddresses"> & { requests: NativeRequest[] },
    rails: readonly (readonly [string, Facts])[],
  ) => {
    runs++;
    const bytes = canonicalNativeRequests({ version: 2, approval: "fixture-review", ...asked });
    await writeFile(file, bytes);
    const facts = await Promise.all(
      rails.map(async ([email, evidence]) => ({ hmac: await hash(email), evidence })),
    );
    const hmacs = facts.map((fact) => fact.hmac).toSorted();
    const evidence = sealPlan(
      {
        ...f.evidence,
        capturedAt: new Date().toISOString(),
        candidateSha256: sha(`${JSON.stringify({ version: 2, hmacs })}\n`),
        facts,
      },
      key,
      "rails-evidence",
    );
    await writeFile(f.railsPath, evidence);
    argv = [...f.args, "--native-requests", file, "--native-requests-sha", nativeRequestSha(bytes)];
    argv[argv.indexOf("--rails-sha") + 1] = sha(evidence);
  };
  /** What `pnpm erasure:native-request --apply` does after its preflight. */
  const block = (requests: readonly NativeRequest[]) => appendNativeSuppressions(db, requests, key);
  const out = () => path.join(f.dir, `dry-${runs}.json`);
  const dry = async (deps: CliDependencies = {}, options: string[] = []) => {
    const code = await runCli([...argv, ...options, "--out", out()], env, {
      http: emptyHttp,
      emit: f.emit,
      ...deps,
    });
    const receipt = z
      .object({
        expectedDeleteCount: z.number(),
        legacyIndexMarkers: z.number(),
        legacyIndexStays: z.number(),
        timings: z.array(z.object({ rows: z.number() })),
        targets: z.array(
          z.object({ prefix: z.string(), group: z.string(), blockers: z.array(z.string()) }),
        ),
      })
      .parse(JSON.parse(await readFile(out(), "utf8")));
    return { code, ...receipt };
  };
  /** The first handoff: whom the Rails evidence has to cover. */
  const handoff = async () => {
    const at = path.join(f.dir, "prepare.json");
    const pins = argv.slice(argv.indexOf("--native-requests"));
    const args = [...f.args.slice(0, 4), ...pins, "--native-preflight", "--out", at];
    assert.equal(await runCli(args, env, { http: emptyHttp, emit: f.emit }), 2);
    return z
      .object({ hmacs: z.array(z.string()) })
      .parse(JSON.parse(await readFile(`${at}.candidates.json`, "utf8"))).hmacs;
  };
  const apply = async (deps: CliDependencies = {}) => {
    const bytes = await readFile(out(), "utf8");
    const args = await f.applyArgs(out());
    // applyArgs starts from the fixture's own arguments, so take this run's.
    const writer = args.argv.slice(0, args.argv.indexOf("--source-proof"));
    const own = [...argv];
    for (const name of ["--source-proof", "--source-sha"])
      own[own.indexOf(name) + 1] = args.argv[args.argv.indexOf(name) + 1] ?? "";
    const rest = args.argv.slice(args.argv.indexOf("--receipt"));
    rest[rest.indexOf("--receipt-sha") + 1] = sha(bytes);
    rest[rest.indexOf("--out") + 1] = path.join(f.dir, `apply-${runs}.jsonl`);
    return runCli([...writer, ...own, ...rest], env, { http: emptyHttp, emit: f.emit, ...deps });
  };
  const rows = async () =>
    (
      await queryRows(
        db,
        "SELECT CONCAT(CAST(railsUserId AS CHAR), ':', emailHmac) AS entry FROM egghead_LegacyIdentityIndex ORDER BY entry",
      )
    ).map((row) => row["entry"]);
  const marks = async () =>
    (
      await queryRows(
        db,
        "SELECT railsIdHmac FROM egghead_LegacyIdentityErasure ORDER BY railsIdHmac",
      )
    ).map((row) => row["railsIdHmac"]);
  const seal = async () => {
    const facts = await readSealFacts(db, RUN, indexKey);
    baseline ??= { rows: facts.rows, marked: facts.marked, erasures: facts.erasures };
    const terms = {
      baseline,
      missing: 0,
      marked: null,
      leftOut: 0,
      leftOutSinceLastLoad: 0,
      trial: false,
    };
    return judgeSeal(facts, terms).problems;
  };
  /** Who is still here, whose rows, whose marks, and that the daily check is quiet. */
  const left = async (expected: {
    people: string[];
    rows: (readonly [string, string])[];
    marks: string[];
  }) => {
    assert.deepEqual(
      (await queryRows(db, "SELECT id FROM egghead_User ORDER BY id")).map((row) => row["id"]),
      expected.people,
    );
    assert.deepEqual(
      await rows(),
      (
        await Promise.all(
          [BYSTANDER, ...expected.rows].map(
            async ([railsUserId, email]) =>
              `${railsUserId}:${await legacyIdentityHmac(email, indexKey)}`,
          ),
        )
      ).toSorted(),
    );
    assert.deepEqual(
      await marks(),
      (await Promise.all(expected.marks.map((id) => legacyRailsIdMarker(id, indexKey)))).toSorted(),
    );
    assert.deepEqual(await seal(), []);
  };
  return {
    db,
    env,
    person,
    listed,
    moved,
    request,
    newOwner,
    shared,
    given,
    block,
    dry,
    handoff,
    apply,
    seal,
    left,
    sharedFile: () => `${out()}.shared-addresses.json`,
    runs: () => runs,
  };
}
type World = Awaited<ReturnType<typeof world>>;
const inWorld = (run: (w: World, f: Fixture) => Promise<void>) =>
  fixture(async (f) => run(await world(f), f));

/** The whole way: block, plan, delete. */
async function erased(w: World, requests: NativeRequest[], deps: CliDependencies = {}) {
  await w.block(requests);
  const plan = await w.dry(deps);
  assert.deepEqual(
    plan.targets.flatMap((target) => target.blockers),
    [],
  );
  assert.equal(plan.code, 0);
  assert.equal(await w.apply(deps), 0);
  return plan;
}
/** Planned, held for exactly these reasons, and nothing changed. */
async function held(w: World, codes: string[], deps: CliDependencies = {}) {
  const plan = await w.dry(deps);
  assert.equal(plan.expectedDeleteCount, 0);
  assert.deepEqual(
    [...new Set(plan.targets.flatMap((target) => target.blockers))].toSorted(),
    codes,
  );
  return plan;
}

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
    // The old member's customer is on the site too, and Rails names it under this address.
    await w.db.execute(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt) VALUES ('mc-old','old','account','cus_old','2020-01-01 00:00:00')",
    );
    const requests = [await w.newOwner(FORMER, "new")];
    await w.given({ requests }, [[FORMER, withOldCustomer]]);
    const plan = await erased(w, requests, { http: oldPlan });
    assert.equal(plan.legacyIndexMarkers, 0);
    assert.equal(plan.legacyIndexStays, 1);
    await w.left({ people: ["old"], rows: [["101", FORMER]], marks: [] });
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
    await held(w, ["NATIVE_REQUEST_INELIGIBLE"]);
  }));

void test("the old member was deleted by hand and their row stayed: the new owner holds, and nobody else", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.person("other", "other@example.invalid");
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'old'");
    const requests = [await w.newOwner(FORMER, "new"), await w.request("other@example.invalid")];
    await w.block(requests);
    await w.given({ requests }, [
      [FORMER, nobody],
      ["other@example.invalid", nobody],
    ]);
    const plan = await w.dry();
    assert.equal(plan.expectedDeleteCount, 1);
    assert.deepEqual(
      plan.targets.flatMap((target) => target.blockers),
      ["SHARED_ADDRESS_UNANSWERED"],
    );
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

/** Two old accounts at one address; only the first has an account here. */
async function sharedAddress(w: World, paying = false) {
  await w.person("old", HERE, "101");
  await w.listed(HERE, "101");
  await w.listed(HERE, "202", paying);
  assert.deepEqual(await w.seal(), []);
}
const oneRails = [[HERE, railsAccount("101")]] as const;
const bothRows = [
  ["101", HERE],
  ["202", HERE],
] as const;

void test("another old account at the address holds until somebody says whose it is", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, oneRails);
    await held(w, ["SHARED_ADDRESS_UNANSWERED"]);
    const { accounts } = z
      .object({ accounts: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(await readFile(w.sharedFile(), "utf8")));
    assert.deepEqual(accounts, [
      {
        hmac: await hash(HERE),
        railsUserId: "202",
        code: "SHARED_ADDRESS_UNANSWERED",
        hasAccountHere: false,
        paysOnOldSite: false,
      },
    ]);
    // An answer about another account, or another address, answers nothing here.
    const other = await w.shared("other@example.invalid", "202", "somebody-else");
    await sequence([await w.shared(HERE, "303", "same-person"), other], async (answer) => {
      await w.given({ requests, sharedAddresses: [answer] }, oneRails);
      await held(w, ["SHARED_ADDRESS_UNANSWERED"]);
    });
    await w.left({ people: ["old"], rows: [...bothRows], marks: [] });
  }));

void test("somebody else's row stays, by its id, and a lifted block opens nothing for it", () =>
  inWorld(async (w, f) => {
    await sharedAddress(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    const answers = [await w.shared(HERE, "202", "somebody-else")];
    await w.given({ requests, sharedAddresses: answers }, oneRails);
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

void test("the same person's second old account goes with them, and gets its own mark", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    const answers = [await w.shared(HERE, "202", "same-person")];
    await w.given({ requests, sharedAddresses: answers }, oneRails);
    const plan = await erased(w, requests);
    assert.equal(plan.legacyIndexMarkers, 2);
    assert.equal(plan.legacyIndexStays, 0);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("the same person's second old account still pays on the old site: both hold", () =>
  inWorld(async (w) => {
    await sharedAddress(w, true);
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const answers = [await w.shared(HERE, "202", "same-person")];
    await w.given({ requests, sharedAddresses: answers }, oneRails);
    await held(w, ["SHARED_ADDRESS_STILL_PAYS"]);
    // Somebody else's plan holds nobody.
    const theirs = [await w.shared(HERE, "202", "somebody-else")];
    await w.given({ requests, sharedAddresses: theirs }, oneRails);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
  }));

void test("the same person's second account here needs its own request; then both go in one run", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    const second = "second@example.invalid";
    await w.person("twin", second, "202");
    const one = await w.request(HERE, { oldMember: true });
    const two = await w.request(second, { oldMember: true });
    const answers = [await w.shared(HERE, "202", "same-person")];
    await w.block([one]);
    await w.given({ requests: [one], sharedAddresses: answers }, oneRails);
    await held(w, ["SHARED_ADDRESS_NEEDS_OWN_REQUEST"]);
    await w.block([two]);
    await w.given({ requests: [one, two], sharedAddresses: answers }, [
      ...oneRails,
      [second, railsAccount("202")],
    ]);
    const plan = await w.dry();
    assert.equal(plan.expectedDeleteCount, 2);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("somebody else who shares the address asks later, and their row goes then", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    const second = "second@example.invalid";
    await w.person("twin", second, "202");
    const requests = [await w.request(HERE, { oldMember: true })];
    const answers = [await w.shared(HERE, "202", "somebody-else")];
    await w.given({ requests, sharedAddresses: answers }, oneRails);
    await erased(w, requests);
    await w.left({ people: ["twin"], rows: [["202", HERE]], marks: ["101"] });
    const later = [await w.request(second, { oldMember: true })];
    await w.given({ requests: later }, [[second, railsAccount("202")]]);
    await erased(w, later);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("a row of somebody deleted already needs no answer and goes", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    const access = await legacyIdentityKey(INDEX_KEY);
    await w.db.execute(
      "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac,keyFingerprint) VALUES (?,?)",
      [await legacyRailsIdMarker("202", access), await legacyIdentityKeyFingerprint(access)],
    );
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.given({ requests }, oneRails);
    await erased(w, requests);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
  }));

void test("somebody Rails deleted holds the same way, and an answer needs no request of its own", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    await w.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'rails_mailkick','2026-05-01')",
      [await hash(HERE)],
    );
    const deletedInRails = [
      [
        HERE,
        railsAccount("101", {
          erasureAt: "2026-05-01T00:00:00.000Z",
          authoritySource: "axiom-completed-deletion-start",
          activityAfterDeletion: 0,
        }),
      ],
    ] as const;
    // No other test asks for a file with only an unrelated answer in it.
    const unrelated = [await w.shared("other@example.invalid", "202", "somebody-else")];
    await w.given({ requests: [], sharedAddresses: unrelated }, deletedInRails);
    await held(w, ["SHARED_ADDRESS_UNANSWERED"]);
    const answers = [await w.shared(HERE, "202", "somebody-else")];
    await w.given({ requests: [], sharedAddresses: answers }, deletedInRails);
    const plan = await w.dry();
    assert.equal(plan.expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [["202", HERE]], marks: ["101"] });
  }));

void test("somebody who came back to the old site under a new account isn't deleted by an answer", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    await w.db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'rails_mailkick','2026-05-01')",
      [await hash(HERE)],
    );
    const at = "2026-05-01T00:00:00.000Z";
    const facts = [
      [
        HERE,
        railsAccount("101", {
          erasureAt: at,
          authoritySource: "axiom-completed-deletion-start",
          firstDeletionStartedAt: at,
          lastDeletionCompletedAt: at,
          activityAfterDeletion: 0,
          resolvedRailsUserId: null,
          railsUserCount: 2,
          ownRailsUserId: "101",
          newerRailsAccounts: [{ railsUserId: "202", createdAt: "2026-05-02T00:00:00.000Z" }],
          preAxiomBindings: [
            {
              railsUserId: "101",
              optOutSource: "login",
              scrambled: true,
              namesClear: true,
              canContact: false,
              otherLiveUsers: 1,
            },
          ],
        }),
      ],
    ] as const;
    const answered = async (is: "same-person" | "somebody-else") => {
      const sharedAddresses = [await w.shared(HERE, "202", is)];
      await w.given({ requests: [], sharedAddresses }, facts);
      return w.dry();
    };
    assert.equal((await answered("same-person")).expectedDeleteCount, 0);
    // The new account is somebody else's: they keep it, and its row.
    assert.equal((await answered("somebody-else")).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [["202", HERE]], marks: ["101"] });
  }));

void test("the same person's second account appears here between the plan and the delete: both stay", () =>
  inWorld(async (w) => {
    await sharedAddress(w);
    const requests = [await w.request(HERE, { oldMember: true })];
    const sharedAddresses = [await w.shared(HERE, "202", "same-person")];
    await w.block(requests);
    await w.given({ requests, sharedAddresses }, oneRails);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(
      await w.apply({
        beforeTransaction: async () => {
          await w.person("second", "second@example.invalid", "202");
        },
      }),
      2,
    );
    await w.left({ people: ["old", "second"], rows: [...bothRows], marks: [] });
  }));

void test("a row that lands between the plan and the delete holds the person", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.listed(HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    await w.given({ requests }, oneRails);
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
