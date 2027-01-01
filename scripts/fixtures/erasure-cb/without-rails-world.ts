// The real pass on MySQL, with made-up people whose Rails account isn't deleted: a
// sign-up index with one member nobody asked about, the evidence, the requests, and
// the daily check of the sealed index after each deletion.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { markerRow } from "../../../apps/web/src/marketing/marker";
import {
  legacyIdentityHmac,
  legacyIdentityKey,
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
} from "../../../apps/web/src/signup/legacy-identity-hmac";
import { type CliDependencies } from "../../erasure-cb-pass";
import {
  appendNativeSuppressions,
  canonicalNativeRequests,
  nativeRequestSha,
  type NativeRequest,
} from "../../erasure-cb-native-request";
import { sha } from "../../erasure-cb-model";
import { inventory, queryRows } from "../../erasure-cb-store";
import { schemaSql } from "../../erasure-cb-reads";
import { sequence } from "../../erasure-cb-sequence";
import { judgeSeal, readSealFacts, type SealBaseline } from "../../legacy-identity-seal";
import { emptyHttp, fixture, key, runCli, type setup } from "./cli-fixture";
import { sealEvidence } from "./rails-evidence";

export const INDEX_KEY = { EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "a1".repeat(32) };
export const MARKETING_KEY = "synthetic-marketing";
const RUN = "lii-20260101T000000Z-0badcafe";
export const REQUESTED_AT = "2026-06-01T09:30:00.000Z";
/** Every move here happened long before anybody asked. */
const MOVED_AT = "2026-02-01 00:00:00";
export const HERE = "member@example.invalid";
export const FORMER = "former@example.invalid";
/** A member nobody asked about. An empty index is never a sealed one. */
export const BYSTANDER = ["909", "bystander@example.invalid"] as const;

export type Fixture = Awaited<ReturnType<typeof setup>>;
export type Facts = Record<string, unknown>;

/** What the exporter says about an address no Rails user has. */
export const nobody: Facts = {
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
export const railsAccount = (railsUserId: string, more: Facts = {}): Facts => ({
  ...nobody,
  userCreatedAt: "2015-01-01T00:00:00.000Z",
  lastSignInAt: "2025-01-01T00:00:00.000Z",
  coverage: "complete",
  railsUserCount: 1,
  resolvedRailsUserId: railsUserId,
  loginAtAddress: true,
  ...more,
});
export const hash = (email: string) => suppressionHmac(email, key);

export async function world(f: Fixture) {
  const { db } = f;
  await sequence(
    ["egghead_User", "egghead_Purchase", "egghead_ErasureSuppression"],
    async (table) => {
      await db.query(`DELETE FROM ${table}`);
    },
  );
  await sequence(["0001-legacy-identity-index", "0004-member-email-change"], async (name) => {
    const sql = await readFile(
      new URL(`../../../apps/web/src/signup/migrations/${name}.sql`, import.meta.url),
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

  /** Pins this evidence, and a request file if anybody asked. */
  const pinned = async (asked: { requests: NativeRequest[] }, evidence: string) => {
    runs++;
    await writeFile(f.railsPath, evidence);
    argv = [...f.args];
    if (asked.requests.length) {
      const bytes = canonicalNativeRequests({ version: 2, approval: "fixture-review", ...asked });
      await writeFile(file, bytes);
      argv.push("--native-requests", file, "--native-requests-sha", nativeRequestSha(bytes));
    }
    argv[argv.indexOf("--rails-sha") + 1] = sha(evidence);
  };
  /** Newer evidence for the plan there is. */
  const repinned = async (evidence: string) => {
    await writeFile(f.railsPath, evidence);
    argv[argv.indexOf("--rails-sha") + 1] = sha(evidence);
  };
  /** Pins the Rails evidence for exactly these addresses. */
  const given = async (
    asked: { requests: NativeRequest[] },
    rails: readonly (readonly [string, Facts])[],
  ) => {
    const facts = await Promise.all(
      rails.map(async ([email, evidence]) => ({ hmac: await hash(email), evidence })),
    );
    const hmacs = facts.map((fact) => fact.hmac).toSorted();
    const evidence = sealEvidence(
      {
        ...f.evidence,
        capturedAt: new Date().toISOString(),
        candidateSha256: sha(`${JSON.stringify({ version: 2, hmacs })}\n`),
        facts,
      },
      key,
    );
    await pinned(asked, evidence);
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
      .object({ version: z.literal(3), accounts: z.array(z.record(z.string(), z.unknown())) })
      .parse(JSON.parse(bytes));
    assert.deepEqual(plan.sharedAddresses, { accounts: accounts.length, sha256: sha(bytes) });
    return accounts;
  };
  /** The opt-out list, with these on it: id, event, kind, and whose or where. */
  const optOuts = async (
    entries: readonly (readonly [string, string, "user" | "address" | "contact" | "cio", string])[],
  ) => {
    Object.assign(env, {
      EGGHEAD_MARKETING_OPT_OUT: "true",
      EGGHEAD_MARKETING_HMAC_KEY: MARKETING_KEY,
    });
    await db.query(
      await readFile(
        new URL(
          "../../../apps/web/src/marketing/migrations/0001-marketing-opt-out.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    await db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(MARKETING_KEY)]);
    await writeFile(f.schemaPath, await schemaSql(db, await inventory(db)));
    await sequence([...entries], async ([id, event, kind, of]) => {
      await db.execute(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES (?,?,?,?,'test','2020-01-01')",
        [id, event, kind, kind === "address" ? await suppressionHmac(of, MARKETING_KEY) : of],
      );
    });
  };
  /** The first handoff: whom the Rails evidence has to cover. */
  const handoff = async (flags = ["--native-preflight"]) => {
    const at = path.join(f.dir, `prepare-${runs}.json`);
    const asked = argv.indexOf("--native-requests");
    const pins = asked < 0 ? [] : argv.slice(asked);
    const args = [...f.args.slice(0, 4), ...pins, ...flags, "--out", at];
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
    pinned,
    repinned,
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
export type World = Awaited<ReturnType<typeof world>>;
export const inWorld = (run: (w: World, f: Fixture) => Promise<void>) =>
  fixture(async (f) => run(await world(f), f));

export const deletedInRails = {
  erasureAt: "2026-05-01T00:00:00.000Z",
  authoritySource: "axiom-completed-deletion-start",
  activityAfterDeletion: 0,
  loginAtAddress: false,
};
/** Rails deleted the first, and the second has made an account at the address since. */
export const newerAccountAt = (railsUserId: string, newer: string) =>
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
export async function erased(w: World, requests: NativeRequest[], deps: CliDependencies = {}) {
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
export async function held(w: World, codes: string[], deps: CliDependencies = {}) {
  const plan = await w.dry(deps);
  assert.equal(plan.expectedDeleteCount, 0);
  assert.deepEqual(
    [...new Set(plan.targets.flatMap((target) => target.blockers))].toSorted(),
    codes,
  );
  return plan;
}
