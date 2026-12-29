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
import { markerRow } from "../apps/web/src/marketing/marker";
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
} from "./erasure-cb-native-request";
import { sha, TOMBSTONE } from "./erasure-cb-model";
import { inventory, queryRows } from "./erasure-cb-store";
import { schemaSql } from "./erasure-cb-reads";
import { sequence } from "./erasure-cb-sequence";
import { judgeSeal, readSealFacts, type SealBaseline } from "./legacy-identity-seal";
import { emptyHttp, fixture, key, runCli, type setup } from "./fixtures/erasure-cb/cli-fixture";

const INDEX_KEY = { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32) };
const MARKETING_KEY = "synthetic-marketing";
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
  loginAtAddress: true,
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
  /** A mark, as the deletion of this Rails id leaves one. */
  const mark = (railsUserId: string) =>
    legacyRailsIdMarker(railsUserId, indexKey).then((marker) =>
      db.execute(
        "INSERT INTO egghead_LegacyIdentityErasure (railsIdHmac,keyFingerprint) VALUES (?,?)",
        [marker, fingerprint],
      ),
    );
  /** The block Rails leaves for an address it deleted. */
  const blockedByRails = async (email: string) => {
    await db.execute(
      "INSERT INTO egghead_ErasureSuppression (hmac,source,createdAt) VALUES (?,'rails_mailkick','2026-05-01')",
      [await hash(email)],
    );
  };

  /** Pins the Rails evidence for exactly these addresses, and a request file if anybody asked. */
  const given = async (
    asked: { requests: NativeRequest[] },
    rails: readonly (readonly [string, Facts])[],
  ) => {
    runs++;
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
    argv = [...f.args];
    if (asked.requests.length) {
      const bytes = canonicalNativeRequests({ version: 2, approval: "fixture-review", ...asked });
      await writeFile(file, bytes);
      argv.push("--native-requests", file, "--native-requests-sha", nativeRequestSha(bytes));
    }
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
        sharedAddresses: z.object({ accounts: z.number(), sha256: z.string().nullable() }),
        timings: z.array(z.object({ rows: z.number() })),
        targets: z.array(
          z.object({ prefix: z.string(), group: z.string(), blockers: z.array(z.string()) }),
        ),
      })
      .parse(JSON.parse(await readFile(out(), "utf8")));
    return { code, ...receipt };
  };
  /** The private file about the last dry run's other old accounts, as the receipt has it. */
  const sharedFile = async (plan: {
    sharedAddresses: { accounts: number; sha256: string | null };
  }) => {
    const bytes = await readFile(`${out()}.shared-addresses.json`, "utf8");
    const { accounts } = z
      .object({ version: z.literal(2), accounts: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(bytes));
    assert.deepEqual(plan.sharedAddresses, { accounts: accounts.length, sha256: sha(bytes) });
    return accounts;
  };
  /** The opt-out list, with these on it: id, event, kind, and whose or where. */
  const optOuts = async (
    entries: readonly (readonly [string, string, "user" | "address", string])[],
  ) => {
    Object.assign(env, {
      EGGHEAD_MARKETING_OPT_OUT: "true",
      EGGHEAD_MARKETING_HMAC_KEY: MARKETING_KEY,
    });
    await db.query(
      await readFile(
        new URL("../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql", import.meta.url),
        "utf8",
      ),
    );
    await db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(MARKETING_KEY)]);
    await writeFile(f.schemaPath, await schemaSql(db, await inventory(db)));
    await sequence([...entries], async ([id, event, kind, of]) => {
      await db.execute(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES (?,?,?,?,'test','2020-01-01')",
        [id, event, kind, kind === "user" ? of : await suppressionHmac(of, MARKETING_KEY)],
      );
    });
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
    mark,
    blockedByRails,
    given,
    block,
    dry,
    handoff,
    apply,
    seal,
    left,
    sharedFile,
    optOuts,
    runs: () => runs,
  };
}
type World = Awaited<ReturnType<typeof world>>;
const inWorld = (run: (w: World, f: Fixture) => Promise<void>) =>
  fixture(async (f) => run(await world(f), f));

const deletedInRails = {
  erasureAt: "2026-05-01T00:00:00.000Z",
  authoritySource: "axiom-completed-deletion-start",
  activityAfterDeletion: 0,
  loginAtAddress: false,
};
/** Rails deleted the first, and the second has made an account at the address since. */
const newerAccountAt = (railsUserId: string, newer: string) =>
  railsAccount(railsUserId, {
    ...deletedInRails,
    firstDeletionStartedAt: deletedInRails.erasureAt,
    lastDeletionCompletedAt: deletedInRails.erasureAt,
    resolvedRailsUserId: null,
    railsUserCount: 2,
    ownRailsUserId: railsUserId,
    newerRailsAccounts: [{ railsUserId: newer, createdAt: "2026-05-02T00:00:00.000Z" }],
    preAxiomBindings: [
      {
        railsUserId,
        optOutSource: "login",
        scrambled: true,
        namesClear: true,
        canContact: false,
        otherLiveUsers: 1,
      },
    ],
  });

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

void test("Rails deletes the member who left: whoever has the address now holds, whatever the evidence has", () =>
  inWorld(async (w) => {
    await releasedAddress(w);
    await w.blockedByRails(FORMER);
    const {
      preAxiomBindings: _bindings,
      preAxiomUnresolvedBindings: _unresolved,
      preAxiomReadComplete: _read,
      preAxiomLiveSubscriptions: _live,
      loginAtAddress: _login,
      railsUserCount: _count,
      ...older
    } = railsAccount("101", {
      erasureAt: "2026-05-01T00:00:00.000Z",
      authoritySource: "axiom-completed-deletion-start",
      activityAfterDeletion: 0,
    });
    const today = { ...older, preAxiomBindings: [], preAxiomUnresolvedBindings: 0 };
    const refused = async () => {
      await w.given({ requests: [] }, [[FORMER, today]]);
      await held(w, ["RAILS_ACCOUNT_LEFT_ADDRESS", "binding_unclear"]);
      await w.given({ requests: [] }, [[FORMER, older]]);
      await held(w, ["RAILS_ACCOUNT_LEFT_ADDRESS"]);
    };
    await refused();
    // Deleted here since, and the record of their move with them.
    await w.db.execute("DELETE FROM egghead_User WHERE id = 'old'");
    await w.db.execute("DELETE FROM egghead_MemberEmailChange");
    await w.mark("101");
    await refused();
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

void test("Rails has the login at the old address and a contact at the new one: one account, and its login's facts", () =>
  inWorld(async (w) => {
    await w.person("old", HERE, "101");
    await w.moved("old", FORMER, HERE, "done");
    await w.listed(FORMER, "101");
    await w.seal();
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const live = { subscriptions: [{ createdAt: "2020-01-01T00:00:00.000Z", live: true }] };
    const both = (contact: Facts, login: Facts = {}): (readonly [string, Facts])[] => [
      [HERE, railsAccount("101", { loginAtAddress: false, ...contact })],
      [FORMER, railsAccount("101", login)],
    ];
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
        paysOnOldSite: false,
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
        paysOnOldSite: true,
      },
    ]);
    await w.given({ requests }, eachAt());
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101", "202"] });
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
    // An old opt-out leads to it, or the evidence is from before anybody asked for the login.
    await sequence([false, undefined], async (loginAtAddress) => {
      await w.given({ requests }, eachAt({ loginAtAddress }));
      await held(w, ["SHARED_ADDRESS_UNCLEAR"]);
    });
    // Nobody found there isn't a no if the exporter didn't say that it read everything.
    await w.given({ requests }, [
      [HERE, { ...nobody, preAxiomReadComplete: undefined }],
      [FORMER, railsAccount("101")],
    ]);
    await held(w, ["SHARED_ADDRESS_UNCLEAR"]);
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
