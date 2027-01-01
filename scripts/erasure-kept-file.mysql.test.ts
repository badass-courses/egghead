// Deleting people once Rails is off: the real pass on evidence made from the kept file,
// and the command for people who never had an account here. On MySQL, with made-up
// people. After each deletion the daily check of the sealed index has to stay quiet.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { markerRow } from "../apps/web/src/marketing/marker";
import { deliveryRow } from "../apps/web/src/old-mail/lookup";
import { z } from "zod";
import { NATIVE_SIGNUP_INTENT_STATES } from "../apps/web/src/db/native-signup-intents";
import { legacyIdentityHmac, legacyIdentityKey } from "../apps/web/src/signup/legacy-identity-hmac";
import { identityTokenIdentifiers } from "../apps/web/src/signup/native-signup-identifiers";
import { errorCode } from "./erasure-cb-evidence";
import { runKeptFile } from "./erasure-cb-kept-file";
import { openKeptFile, sealKeptFile } from "./erasure-cb-kept-file-model";
import { sha } from "./erasure-cb-model";
import {
  canonicalNativeRequests,
  nativeRequestSha,
  parseNativeRequests,
  type NativeRequest,
} from "./erasure-cb-native-request";
import { type CliDependencies } from "./erasure-cb-pass";
import { sequence } from "./erasure-cb-sequence";
import { queryRows } from "./erasure-cb-store";
import { printOldSiteOnly, runOldSiteOnly } from "./erasure-old-site-only";
import { emptyHttp, key, type setup } from "./fixtures/erasure-cb/cli-fixture";
import { fixtureConnect } from "./fixtures/erasure-cb/connection";
import {
  erased,
  hash,
  held,
  HERE,
  INDEX_KEY,
  inWorld,
  railsAccount,
  type World,
} from "./fixtures/erasure-cb/without-rails-world";
import { sealEvidence } from "./fixtures/erasure-cb/rails-evidence";

type Fixture = Awaited<ReturnType<typeof setup>>;
type Pinned = { readonly path: string; readonly sha: string };

/** Rails closed after everybody here asked, as nobody can sign in there any more. */
const CLOSED = "2026-06-02T00:00:00.000Z";
const TAKEN = "2026-06-02T01:00:00.000Z";
const OLD_ONLY = "old-only@example.invalid";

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
type Exported = ReturnType<typeof person> & { plans: object[]; purchases: object[] };
const plan = (more: object = {}) => ({
  createdAt: "2020-01-01T00:00:00.000Z",
  stripeId: null,
  running: true,
  paidUntil: null,
  ...more,
});
let files = 0;
async function save(f: Fixture, bytes: string): Promise<Pinned> {
  const at = path.join(f.dir, `private-${files++}`);
  await writeFile(at, bytes, { mode: 0o600 });
  return { path: at, sha: sha(bytes) };
}
const migration = (name: string) =>
  readFile(new URL(`../apps/web/src/${name}.sql`, import.meta.url), "utf8");
const command = (w: World, argv: string[], now = Date.now) =>
  runKeptFile(argv, w.env, { connect: fixtureConnect, now });

/** The kept file, made the way an operator makes it. */
async function keep(
  w: World,
  f: Fixture,
  people: Exported[],
  deletions: object[] = [],
  approval = "synthetic-approval",
  life: { readonly until: string; readonly now?: () => number } = {
    until: "2099-01-01T00:00:00.000Z",
  },
  deleted: string[] = [],
) {
  const rows = [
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
    },
  ];
  const exported = await save(f, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const last = await save(
    f,
    sealEvidence({ ...f.evidence, capturedAt: TAKEN, facts: deletions }, key),
  );
  const out = path.join(f.dir, `kept-${files++}`);
  const built = z
    .object({
      keptSha256: z.string(),
      kept: z.number(),
      droppedAsDeleted: z.number(),
      openDeletions: z.number(),
      openDeletionsWithoutId: z.number(),
      deletedInRailsAndBack: z.number(),
      unknownToRails: z.number(),
      scrambledHere: z.number(),
      newestAccountAt: z.string().nullable(),
      newestPurchaseAt: z.string().nullable(),
    })
    .parse(
      await command(
        w,
        [
          "--build",
          "--export",
          exported.path,
          "--export-sha",
          exported.sha,
          "--deletions",
          last.path,
          "--deletions-sha",
          last.sha,
          "--closed-at",
          CLOSED,
          "--keep-until",
          life.until,
          "--approval",
          approval,
          "--out",
          out,
        ],
        life.now,
      ),
    );
  return { path: out, sha: built.keptSha256, ...built };
}
/** First handoff, the kept file's evidence, and the pass takes it. */
async function ask(w: World, f: Fixture, requests: NativeRequest[], file: Pinned) {
  await w.given({ requests }, []);
  // The preflight is for the time before the block.
  const blocked = (await blocks(w)).length > 0;
  await w.handoff(blocked ? [] : ["--native-preflight"]);
  const candidates = path.join(f.dir, `prepare-${w.runs()}.json.candidates.json`);
  const out = path.join(f.dir, `evidence-${files++}`);
  await command(w, [
    "--evidence",
    "--kept",
    file.path,
    "--kept-sha",
    file.sha,
    "--candidates",
    candidates,
    "--out",
    out,
  ]);
  await w.pinned({ requests }, await readFile(out, "utf8"));
}
const drop = async (w: World, f: Fixture, file: Pinned) => {
  const out = path.join(f.dir, `kept-${files++}`);
  const { keptSha256, dropped } = z
    .object({ keptSha256: z.string(), dropped: z.number(), destroy: z.string() })
    .parse(
      await command(w, [
        "--drop-deleted",
        "--kept",
        file.path,
        "--kept-sha",
        file.sha,
        "--out",
        out,
      ]),
    );
  return { path: out, sha: keptSha256, dropped };
};
const peopleIn = async (file: Pinned) =>
  openKeptFile(await readFile(file.path), key).people.map((row) => row.id);

/** Stripe has one plan, under this id. `gone`: it doesn't have it. `silent`: no answer. */
const stripeSays =
  (id: string, answer: "active" | "canceled" | "gone" | "silent", created = 100): typeof fetch =>
  (raw) => {
    const url = new URL(raw instanceof Request ? raw.url : raw);
    if (url.pathname !== `/v1/subscriptions/${id}`)
      return Promise.resolve(Response.json({ data: [], has_more: false }));
    if (answer === "silent")
      return Promise.reject(Object.assign(new Error("slow"), { name: "TimeoutError" }));
    return Promise.resolve(
      answer === "gone"
        ? new Response("{}", { status: 404 })
        : Response.json({ id, created, status: answer, customer: "cus_old" }),
    );
  };

void test("an old member goes on the kept file's evidence, and then from the file", () =>
  inWorld(async (w, f) => {
    await w.person("old", HERE, "101");
    await w.listed(HERE, "101");
    await w.seal();
    const requests = [await w.request(HERE, { oldMember: true })];
    const file = await keep(w, f, [person("101", HERE), person("102", "other@example.invalid")]);
    await ask(w, f, requests, file);
    await erased(w, requests);
    await w.left({ people: [], rows: [], marks: ["101"] });
    // Whoever is deleted can't stand in the file as if they were still there.
    const candidates = await save(
      f,
      `${JSON.stringify({ version: 2, hmacs: [await hash(HERE)] })}\n`,
    );
    const evidence = (kept: Pinned) =>
      command(w, [
        "--evidence",
        "--kept",
        kept.path,
        "--kept-sha",
        kept.sha,
        "--candidates",
        candidates.path,
        "--out",
        path.join(f.dir, `evidence-${files++}`),
      ]);
    await assert.rejects(evidence(file), { code: "KEPT_FILE_HAS_DELETED_PEOPLE" });
    const left = await drop(w, f, file);
    assert.equal(left.dropped, 1);
    assert.deepEqual(await peopleIn(left), ["102"]);
    assert.deepEqual(z.object({ known: z.number() }).parse(await evidence(left)), { known: 0 });
    // Nobody can be put back by making the file once more from the same export.
    const again = await keep(w, f, [person("101", HERE)]);
    assert.equal(again.droppedAsDeleted, 1);
    assert.equal(again.kept, 0);
  }));

void test("a plan with a Stripe id: Stripe's word counts, and no word holds", () =>
  inWorld(async (w, f) => {
    await w.person("old", HERE, "101");
    await w.listed(HERE, "101", true);
    await w.seal();
    const requests = [await w.request(HERE, { oldMember: true })];
    const file = await keep(w, f, [
      person("101", HERE, { plans: [plan({ stripeId: "sub_kept" })] }),
    ]);
    await w.block(requests);
    const says = async (answer: Parameters<typeof stripeSays>[1]) => {
      await ask(w, f, requests, file);
      const { expectedDeleteCount, targets } = await w.dry({
        http: stripeSays("sub_kept", answer),
      });
      return { expectedDeleteCount, group: targets[0]?.group, blockers: targets[0]?.blockers };
    };
    assert.deepEqual(await says("active"), {
      expectedDeleteCount: 0,
      group: "paid",
      blockers: [],
    });
    const gone = await says("gone");
    assert.equal(gone.expectedDeleteCount, 0);
    assert.ok(gone.blockers?.includes("STRIPE_ID_UNRESOLVED"));
    const silent = await says("silent");
    assert.equal(silent.expectedDeleteCount, 0);
    assert.ok(silent.blockers?.includes("STRIPE_READ_TIMEOUT"));
    assert.deepEqual(await says("canceled"), {
      expectedDeleteCount: 1,
      group: "delete",
      blockers: [],
    });
  }));

void test("a plan without one runs until its date, and holds without a date", () =>
  inWorld(async (w, f) => {
    await w.person("old", HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const expected = [
      [{ paidUntil: "2026-06-03T00:00:00.000Z" }, "delete"],
      [{ paidUntil: "2098-01-01T00:00:00.000Z" }, "paid"],
      [{ paidUntil: null }, "paid"],
    ] as const;
    await sequence(expected, async ([more, group]) => {
      await ask(w, f, requests, await keep(w, f, [person("101", HERE, { plans: [plan(more)] })]));
      assert.deepEqual(
        (await w.dry()).targets.map((target) => target.group),
        [group],
      );
    });
  }));

void test("another old account at the address: Stripe says whether it pays, not a mark that can't change", () =>
  inWorld(async (w, f) => {
    await w.person("member", HERE);
    await w.listed(HERE, "101", true);
    await w.seal();
    const requests = [await w.request(HERE)];
    const file = await keep(w, f, [
      person("101", HERE, { plans: [plan({ stripeId: "sub_kept" })] }),
    ]);
    await w.block(requests);
    await ask(w, f, requests, file);
    const running = await w.dry({ http: stripeSays("sub_kept", "active") });
    assert.deepEqual(
      running.targets.map((target) => target.group),
      ["paid"],
    );
    // One that doesn't end by itself still holds by the file alone.
    await ask(w, f, requests, await keep(w, f, [person("101", HERE, { plans: [plan()] })]));
    await held(w, ["SHARED_ADDRESS_STILL_PAYS"]);
    await ask(w, f, requests, file);
    const over: CliDependencies = { http: stripeSays("sub_kept", "canceled") };
    assert.equal((await w.dry(over)).code, 0);
    assert.equal(await w.apply(over), 0);
    await w.left({ people: [], rows: [], marks: ["101"] });
  }));

void test("the apply takes the evidence of the same file as its dry run, and no other", () =>
  inWorld(async (w, f) => {
    await w.person("old", HERE, "101");
    const requests = [await w.request(HERE, { oldMember: true })];
    await w.block(requests);
    const people = [person("101", HERE)];
    const file = await keep(w, f, people);
    await ask(w, f, requests, file);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    const planned = w.runs();
    // Evidence from another file, sealed as well as the first.
    const other = await keep(w, f, people, [], "another-approval");
    const candidates = path.join(f.dir, `prepare-${planned - 1}.json.candidates.json`);
    const evidence = async (kept: Pinned) => {
      const out = path.join(f.dir, `evidence-${files++}`);
      await command(w, [
        "--evidence",
        "--kept",
        kept.path,
        "--kept-sha",
        kept.sha,
        "--candidates",
        candidates,
        "--out",
        out,
      ]);
      return readFile(out, "utf8");
    };
    await w.repinned(await evidence(other));
    await assert.rejects(w.apply(), { code: "ERASURE_AUTHORITY_CHANGED" });
    // The same file, asked again: the evidence is newer, and that's the point of it.
    await w.repinned(await evidence(file));
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101"] });
  }));

void test("Rails deleted somebody shortly before it closed: the pass finishes on their last evidence", () =>
  inWorld(async (w, f) => {
    await w.person("old", HERE, "101");
    await w.listed(HERE, "101");
    await w.seal();
    await w.blockedByRails(HERE);
    const last = {
      hmac: await hash(HERE),
      evidence: {
        ...f.evidence.facts[0]?.evidence,
        erasureAt: "2026-05-01T00:00:00.000Z",
        railsUserCount: 1,
        resolvedRailsUserId: "101",
        preAxiomReadComplete: true,
      },
    };
    const file = await keep(w, f, [], [last]);
    await ask(w, f, [], file);
    assert.equal((await w.dry()).expectedDeleteCount, 1);
    assert.equal(await w.apply(), 0);
    await w.left({ people: [], rows: [], marks: ["101"] });
    assert.equal((await drop(w, f, file)).dropped, 1);
  }));

const privateList = async (at: string) => {
  const list: unknown = JSON.parse(await readFile(at, "utf8"));
  return { list, mode: (await stat(at)).mode & 0o777 };
};

void test("Rails deleted somebody we still have, and the last evidence misses them: no file until that is settled", () =>
  inWorld(async (w, f) => {
    await w.person("old", HERE, "101");
    await w.person("other", "other@example.invalid", "102");
    await w.blockedByRails(HERE);
    const evidence = {
      ...f.evidence.facts[0]?.evidence,
      railsUserCount: 1,
      resolvedRailsUserId: "101",
      preAxiomReadComplete: true,
    };
    const build = (deletions: object[] = []) =>
      keep(w, f, [], deletions, "synthetic-approval", undefined, ["101", "999"]);
    // A list of an earlier try is there: this one replaces it.
    const next = (name: string) => path.join(f.dir, `kept-${files + 2}.${name}.json`);
    const old = { version: 1, accounts: [{ userId: "old", railsUserId: "101" }] };
    const at = next("missing-deletions");
    await writeFile(at, "of an earlier try", { mode: 0o600 });
    await assert.rejects(build(), { code: "KEPT_DELETIONS_MISSING:1" });
    assert.deepEqual(await privateList(at), { list: old, mode: 0o600 });
    // Another person's deletion at the same address doesn't stand for theirs.
    const another = {
      hmac: await hash(HERE),
      evidence: { ...evidence, resolvedRailsUserId: "55" },
    };
    await assert.rejects(build([another]), { code: "KEPT_DELETIONS_MISSING:1" });
    // The evidence has them, by their Rails id or by their address.
    const elsewhere = { hmac: await hash("before@example.invalid"), evidence };
    assert.equal((await build([elsewhere])).openDeletionsWithoutId, 0);
    const nameless = {
      hmac: await hash(HERE),
      evidence: { ...evidence, resolvedRailsUserId: null, authorityConflict: true },
    };
    const { openDeletions, openDeletionsWithoutId } = await build([nameless]);
    assert.deepEqual([openDeletions, openDeletionsWithoutId], [1, 1]);
    // They came back and proved the address: they stay, and that's settled.
    await w.db.query("UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP()");
    const lists = [next("came-back"), next("unknown-to-rails")] as const;
    const back = await build();
    assert.deepEqual([back.deletedInRailsAndBack, back.unknownToRails], [1, 1]);
    // They are named for a person to look at, and so is whoever Rails doesn't have at all.
    assert.deepEqual(await privateList(lists[0]), { list: old, mode: 0o600 });
    assert.deepEqual(await privateList(lists[1]), {
      list: { version: 1, accounts: [{ userId: "other", railsUserId: "102" }] },
      mode: 0o600,
    });
    await w.db.query("UPDATE egghead_ErasureSuppression SET liftedAt = NULL");
    await assert.rejects(build(), { code: "KEPT_DELETIONS_MISSING:1" });
    // Deleted here as well, and this is a new account of theirs.
    await w.mark("101");
    assert.equal((await build()).deletedInRailsAndBack, 0);
  }));

void test("somebody who came here with the address Rails left behind is listed and doesn't stop the file", () =>
  inWorld(async (w, f) => {
    const build = (deleted: string[]) =>
      keep(w, f, [], [], "synthetic-approval", undefined, deleted);
    const next = (name: string) => path.join(f.dir, `kept-${files + 2}.${name}.json`);
    const scrambled = { version: 1, accounts: [{ userId: "scrambled", railsUserId: "101" }] };
    await w.person("scrambled", "User_101_0a1b2c3d@Example.com", "101");
    const at = next("scrambled-here");
    const { scrambledHere, openDeletions, kept } = await build(["101", "102"]);
    assert.deepEqual([scrambledHere, openDeletions, kept], [1, 0, 0]);
    assert.deepEqual(await privateList(at), { list: scrambled, mode: 0o600 });
    // Rails doesn't have that account among its deleted ones, so it isn't one of these.
    const unknown = next("unknown-to-rails");
    // And no list of an earlier try is left to say otherwise.
    const earlier = next("scrambled-here");
    await writeFile(earlier, "of an earlier try", { mode: 0o600 });
    assert.equal((await build([])).scrambledHere, 0);
    await assert.rejects(readFile(earlier), { code: "ENOENT" });
    assert.deepEqual((await privateList(unknown)).list, scrambled);
    // The scrambled address of another account, or one that only looks like it, says
    // nothing about this one.
    await w.person("another", "user_1020_0a1b2c3d@example.com", "102");
    const missing = next("missing-deletions");
    const listed = next("scrambled-here");
    await assert.rejects(build(["101", "102"]), { code: "KEPT_DELETIONS_MISSING:1" });
    assert.deepEqual((await privateList(missing)).list, {
      version: 1,
      accounts: [{ userId: "another", railsUserId: "102" }],
    });
    assert.deepEqual((await privateList(listed)).list, scrambled);
    await sequence(
      ["user_102_0a1b2c3d@example.org", "user_102_0a1b2c3@example.com", "user_102@example.com"],
      async (email) => {
        await w.db.query("UPDATE egghead_User SET email = ? WHERE id = 'another'", [email]);
        await assert.rejects(build(["101", "102"]), { code: "KEPT_DELETIONS_MISSING:1" });
      },
    );
  }));

void test("once somebody with a scrambled address is cleared, the next file has nobody like that", () =>
  inWorld(async (w, f) => {
    const scrambled = "User_101_0a1b2c3d@Example.com";
    const build = async () => {
      const deleted = ["101", "102"];
      const built = await keep(w, f, [], [], "synthetic-approval", undefined, deleted);
      return [built.scrambledHere, built.unknownToRails, built.deletedInRailsAndBack];
    };
    await w.person("old", scrambled, "101");
    await w.person("other", "user_102_0a1b2c3d@example.com", "102");
    await w.listed(OLD_ONLY, "103");
    await w.seal();
    assert.deepEqual(await build(), [2, 0, 0]);
    const requests = [
      await w.request(scrambled, { oldMember: true, provenBy: "deleted-in-rails" }),
    ];
    const rails = railsAccount("101", { loginAtAddress: false });
    await w.given({ requests }, [[scrambled, rails]]);
    await erased(w, requests);
    assert.deepEqual(await build(), [1, 0, 0]);
    await w.left({ people: ["other"], rows: [["103", OLD_ONLY]], marks: ["101"] });
  }));

void test("an address that is only somebody's contact: the evidence says nobody, and the operator is told", () =>
  inWorld(async (w, f) => {
    const file = await keep(w, f, [
      person("101", "login@example.invalid", { contacts: [HERE] }),
      person("102", OLD_ONLY),
    ]);
    const told = async (addresses: string[]) => {
      const hmacs = await Promise.all(addresses.map((address) => hash(address)));
      const candidates = await save(f, `${JSON.stringify({ version: 2, hmacs })}\n`);
      const out = path.join(f.dir, `evidence-${files++}`);
      const argv = ["--kept", file.path, "--kept-sha", file.sha, "--candidates", candidates.path];
      const { contactOnly, known } = z
        .object({ contactOnly: z.number(), known: z.number() })
        .parse(await command(w, ["--evidence", ...argv, "--out", out]));
      const list = `${out}.contact-only.json`;
      return {
        contactOnly,
        known,
        list: await readFile(list, "utf8").then(
          (text): unknown => JSON.parse(text),
          () => null,
        ),
        mode: await stat(list).then(
          ({ mode }) => mode & 0o777,
          () => null,
        ),
      };
    };
    assert.deepEqual(await told([HERE, OLD_ONLY]), {
      contactOnly: 1,
      known: 1,
      list: { version: 1, hmacs: [await hash(HERE)] },
      mode: 0o600,
    });
    assert.deepEqual(await told([OLD_ONLY, "nobody@example.invalid"]), {
      contactOnly: 0,
      known: 1,
      list: null,
      mode: null,
    });
  }));

void test("a kept file with a deletion from before the last questions gives no evidence for that person", () =>
  inWorld(async (w, f) => {
    const deletedFact = railsAccount("101", {
      erasureAt: "2026-05-01T00:00:00.000Z",
      preAxiomReadComplete: true,
    });
    const deletion = { hmac: await hash(HERE), evidence: deletedFact };
    const file = await keep(w, f, [person("102", OLD_ONLY)], [deletion]);
    const now = openKeptFile(await readFile(file.path), key);
    const older = now.deletions.map(
      ({ hmac, evidence: { loginAtAddress: _asked, ...evidence } }) => ({
        hmac,
        evidence,
      }),
    );
    const at = path.join(f.dir, `kept-${files++}`);
    const bytes = sealKeptFile({ ...now, deletions: older }, key);
    await writeFile(at, bytes, { mode: 0o600 });
    const pin = createHash("sha256").update(bytes).digest("hex");
    const evidenceFor = async (address: string) => {
      const hmacs = [await hash(address)];
      const candidates = await save(f, `${JSON.stringify({ version: 2, hmacs })}\n`);
      const out = path.join(f.dir, `evidence-${files++}`);
      const argv = ["--kept", at, "--kept-sha", pin, "--candidates", candidates.path];
      return command(w, ["--evidence", ...argv, "--out", out]);
    };
    await assert.rejects(evidenceFor(HERE), { code: "RAILS_EVIDENCE_OUTDATED" });
    assert.equal(z.object({ known: z.number() }).parse(await evidenceFor(OLD_ONLY)).known, 1);
  }));

void test("the wrong index key can't make deleted people look present", () =>
  inWorld(async (w, f) => {
    const file = await keep(w, f, [person("101", HERE)]);
    await w.mark("101");
    const argv = ["--drop-deleted", "--kept", file.path, "--kept-sha", file.sha, "--out"];
    const wrong = { ...w.env, EGGHEAD_LEGACY_IDENTITY_HMAC_KEY: "b2".repeat(32) };
    await assert.rejects(
      runKeptFile([...argv, path.join(f.dir, "wrong")], wrong, { connect: fixtureConnect }),
      { code: "LEGACY_INDEX_KEY_MISMATCH" },
    );
    await assert.rejects(
      command(w, [...argv.slice(0, 4), "f".repeat(64), "--out", path.join(f.dir, "sha")]),
      { code: "FILE_SHA_MISMATCH" },
    );
    await assert.rejects(command(w, ["--build", "--evidence"]), { code: "INPUT_INVALID" });
  }));

void test("past its date the file answers nobody, and it is never one that others can read", () =>
  inWorld(async (w, f) => {
    const people = [person("101", OLD_ONLY)];
    // Made in time, and its time is over by now.
    const file = await keep(w, f, people, [], "synthetic-approval", {
      until: "2026-06-03T00:00:00.000Z",
      now: () => Date.parse(TAKEN),
    });
    const candidates = await save(f, `${JSON.stringify({ version: 2, hmacs: [] })}\n`);
    const out = path.join(f.dir, "too-late");
    const kept = ["--kept", file.path, "--kept-sha", file.sha, "--out", out];
    await sequence(
      [["--evidence", "--candidates", candidates.path], ["--drop-deleted"]],
      async (mode) => {
        await assert.rejects(command(w, [...mode, ...kept]), { code: "KEPT_FILE_EXPIRED" });
      },
    );
    await assert.rejects((await oldSite(w, f, file)).dry(), { code: "KEPT_FILE_EXPIRED" });
    const good = await keep(w, f, people);
    await chmod(good.path, 0o640);
    await assert.rejects(
      command(w, ["--drop-deleted", "--kept", good.path, "--kept-sha", good.sha, "--out", out]),
      { code: "PRIVATE_FILE_REQUIRED" },
    );
  }));

void test("a deleted person is found wherever they stand in a large file", () =>
  inWorld(async (w, f) => {
    const people = Array.from({ length: 5001 }, (_, index) =>
      person(String(1001 + index), `many-${index}@example.invalid`),
    );
    await w.mark("6001");
    // And an account here that Rails doesn't have, behind all of theirs. One names nobody.
    await w.db.query("INSERT INTO egghead_User (id,email,fields) VALUES ?", [
      [...people.map((row) => row.id), "9999", null].map((id) => [
        `here-${id}`,
        `here-${id}@example.invalid`,
        JSON.stringify(id === null ? {} : { legacyRailsUserId: id }),
      ]),
    ]);
    const file = await keep(w, f, people);
    assert.deepEqual([file.kept, file.droppedAsDeleted, file.unknownToRails], [5000, 1, 1]);
    // From the export as it is, so that somebody can compare it with Rails.
    assert.deepEqual([file.newestAccountAt, file.newestPurchaseAt], [people[0]?.createdAt, null]);
  }));

/** One request for somebody only on the old site, their address, and a way to run it. */
async function oldSite(
  w: World,
  f: Fixture,
  file: Pinned,
  more: { request?: Partial<NativeRequest>; address?: string } = {},
) {
  const request = await w.request(OLD_ONLY, { onlyOnOldSite: true, ...more.request });
  const bytes = canonicalNativeRequests({
    version: 2,
    approval: "fixture-review",
    requests: [request],
  });
  const asked = await save(f, bytes);
  const address = await save(f, JSON.stringify({ email: more.address ?? OLD_ONLY }));
  const at = path.join(f.dir, `old-site-${files++}`);
  const argv = [
    "--request",
    asked.path,
    "--request-sha",
    nativeRequestSha(bytes),
    "--address",
    address.path,
    "--kept",
    file.path,
    "--kept-sha",
    file.sha,
    "--database",
    f.database,
    "--branch",
    "main",
    "--plan",
    at,
  ];
  const outcome = z.object({
    state: z.string(),
    planSha256: z.string().optional(),
    holds: z.array(z.string()).optional(),
    elsewhere: z.array(z.string()).optional(),
    alreadyDone: z.boolean().optional(),
    indexRows: z.number().optional(),
    feedTokens: z.number().optional(),
    spentSignups: z.number().optional(),
    spentLinks: z.number().optional(),
    refusals: z.number().optional(),
    otherAddresses: z.array(z.string()).optional(),
    indexRowsElsewhere: z.number().optional(),
    alsoContactOf: z.number().optional(),
    newAccountHere: z.boolean().optional(),
    accountBoundToDeleted: z.boolean().optional(),
    refusalsLeft: z.number().optional(),
    otherAddressesUnowned: z.array(z.string()).optional(),
    otherAddressesOfOthers: z.number().optional(),
  });
  const env = { ...w.env, EGGHEAD_ERASURE_OLD_SITE_ONLY_APPROVED: "true" };
  const dry = async (http = emptyHttp) =>
    outcome.parse(await runOldSiteOnly(argv, env, { connect: fixtureConnect, http }));
  const apply = async (planSha256 = "", options: { http?: typeof fetch; env?: object } = {}) =>
    outcome.parse(
      await runOldSiteOnly(
        [...argv, "--apply", "--expect-plan", planSha256],
        { ...env, ...options.env },
        { connect: fixtureConnect, http: options.http ?? emptyHttp },
      ),
    );
  return { request, argv, env, at, dry, apply };
}
const feedToken = (w: World, railsUserId: string, userId: string) =>
  w.db.execute(
    "INSERT INTO egghead_LegacyFeedToken (id,userId,legacyRailsUserId,tokenSha256) VALUES (?,?,?,?)",
    [`token-${railsUserId}`, userId, railsUserId, sha(railsUserId)],
  );
const blocks = async (w: World) =>
  (await queryRows(w.db, "SELECT hmac, source FROM egghead_ErasureSuppression")).map((row) => [
    row["hmac"],
    row["source"],
  ]);

void test("somebody only on the old site: their rows and feed token go, a mark and the block stay", () =>
  inWorld(async (w, f) => {
    await w.person("member", "member2@example.invalid", "102");
    await w.listed(OLD_ONLY, "101");
    await w.listed("member2@example.invalid", "102");
    await feedToken(w, "101", "nobody-any-more");
    await feedToken(w, "102", "member");
    await w.seal();
    const file = await keep(w, f, [
      person("101", OLD_ONLY, {
        customerIds: ["cus_old"],
        plans: [plan({ stripeId: "sub_kept" })],
        purchases: [
          {
            createdAt: "2018-01-01T00:00:00.000Z",
            unrefunded: true,
            own: true,
            chargeId: "ch_old",
          },
        ],
      }),
      person("102", "member2@example.invalid"),
    ]);
    const http = stripeSays("sub_kept", "canceled");
    const run = await oldSite(w, f, file);
    const planned = await run.dry(http);
    assert.equal(planned.state, "ready");
    assert.equal(planned.indexRows, 1);
    assert.equal(planned.feedTokens, 1);
    // The plan names no address, and nothing is written yet.
    assert.doesNotMatch(await readFile(run.at, "utf8"), /@|example/);
    assert.deepEqual(await blocks(w), []);
    const done = await run.apply(planned.planSha256, { http });
    assert.equal(done.state, "deleted");
    assert.deepEqual(await blocks(w), [[await hash(OLD_ONLY), "cb_native_request"]]);
    await w.left({
      people: ["member"],
      rows: [["102", "member2@example.invalid"]],
      marks: ["101"],
    });
    const tokens = await queryRows(w.db, "SELECT id FROM egghead_LegacyFeedToken");
    assert.deepEqual(
      tokens.map((row) => row["id"]),
      ["token-102"],
    );
    // Cut off after its commit, or run twice by mistake: it says so, and writes nothing.
    assert.equal((await run.apply(planned.planSha256, { http })).alreadyDone, true);
    // The kept file still has them, and lets nobody forget it.
    const left = await drop(w, f, file);
    assert.equal(left.dropped, 1);
    assert.deepEqual(await peopleIn(left), ["102"]);
    const later = await (await oldSite(w, f, left)).dry(http);
    assert.deepEqual(later.holds, ["OLD_SITE_NOBODY_AT_ADDRESS", "OLD_SITE_ALREADY_BLOCKED"]);
    // Nobody left for the pass, and the block doesn't stop it.
    await ask(w, f, [], left);
    assert.equal((await w.dry()).expectedDeleteCount, 0);
  }));

void test("somebody only on the old site holds whenever they aren't only there, or not plainly", () =>
  inWorld(async (w, f) => {
    const indexKey = await legacyIdentityKey(INDEX_KEY);
    await w.listed(OLD_ONLY, "101");
    const contact = "contact@example.invalid";
    const file = await keep(w, f, [person("101", OLD_ONLY, { contacts: [contact] })]);
    const hmac = await hash(OLD_ONLY);
    await w.db.query(await migration("signup/migrations/0002-native-signup-intent"));
    const cases: [string, string[], () => Promise<unknown>, string][] = [
      [
        "an account at the address",
        ["OLD_SITE_ACCOUNT_HERE", "OLD_SITE_FOUND_ELSEWHERE"],
        () => w.person("here", OLD_ONLY),
        "DELETE FROM egghead_User",
      ],
      [
        // They came back with a first account of their own, and that lifted the block.
        "an account at the address, whose block is lifted",
        ["OLD_SITE_ACCOUNT_HERE", "OLD_SITE_ALREADY_BLOCKED", "OLD_SITE_FOUND_ELSEWHERE"],
        async () => {
          await w.person("here", OLD_ONLY);
          await w.blockedByRails(OLD_ONLY);
          await w.db.query("UPDATE egghead_ErasureSuppression SET liftedAt = UTC_TIMESTAMP()");
        },
        "DELETE u, b FROM egghead_User u CROSS JOIN egghead_ErasureSuppression b",
      ],
      [
        "an account that came from this one",
        ["OLD_SITE_ACCOUNT_HERE"],
        () => w.person("here", "elsewhere@example.invalid", "101"),
        "DELETE FROM egghead_User",
      ],
      [
        "a feed token of somebody with an account",
        ["OLD_SITE_ACCOUNT_HERE"],
        async () => {
          await w.person("here", "elsewhere@example.invalid");
          await feedToken(w, "101", "here");
        },
        "DELETE u, t FROM egghead_User u JOIN egghead_LegacyFeedToken t ON t.userId = u.id",
      ],
      [
        "a link a sign-up sent",
        ["OLD_SITE_SIGNUP_STARTED"],
        () =>
          w.db.execute(
            "INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES (?,'t','2037-01-01 00:00:00','2026-01-01 00:00:00')",
            [`signup-checkout:${hmac}`],
          ),
        "DELETE FROM egghead_VerificationToken",
      ],
      [
        "a sign-up that began",
        ["OLD_SITE_SIGNUP_STARTED"],
        () =>
          w.db.execute(
            "INSERT INTO egghead_NativeSignupIntent (identityHmac,intentId,state,expiresAt) VALUES (?,'synthetic-intent','started','2037-01-01')",
            [hmac],
          ),
        "DELETE FROM egghead_NativeSignupIntent",
      ],
      [
        "somebody was moved onto the address",
        ["OLD_SITE_ADDRESS_MOVED"],
        () => w.moved("gone", "a@example.invalid", OLD_ONLY, "done"),
        "DELETE FROM egghead_MemberEmailChange",
      ],
      [
        "somebody was moved off it",
        ["OLD_SITE_ADDRESS_MOVED"],
        () => w.moved("gone", OLD_ONLY, "a@example.invalid", "released"),
        "DELETE FROM egghead_MemberEmailChange",
      ],
      [
        "another old account at the address",
        ["OLD_SITE_SHARED_ADDRESS"],
        () => w.listed(OLD_ONLY, "777"),
        "DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 777",
      ],
      [
        "the address is blocked",
        ["OLD_SITE_ALREADY_BLOCKED"],
        () => w.blockedByRails(OLD_ONLY),
        "DELETE FROM egghead_ErasureSuppression",
      ],
      [
        "the address in somebody's fields",
        ["OLD_SITE_FOUND_ELSEWHERE"],
        async () => {
          await w.person("other", "elsewhere@example.invalid");
          await w.db.execute("UPDATE egghead_User SET fields = JSON_OBJECT('note', ?)", [OLD_ONLY]);
        },
        "DELETE FROM egghead_User",
      ],
      [
        "an account at another address they had there",
        ["OLD_SITE_OTHER_ADDRESS_HERE"],
        () => w.person("here", contact),
        "DELETE FROM egghead_User",
      ],
      [
        "a sign-up with that one",
        ["OLD_SITE_OTHER_ADDRESS_HERE"],
        async () =>
          w.db.execute(
            "INSERT INTO egghead_VerificationToken (identifier,token,expires,createdAt) VALUES (?,'t','2037-01-01 00:00:00','2026-01-01 00:00:00')",
            [`signup-checkout:${await hash(contact)}`],
          ),
        "DELETE FROM egghead_VerificationToken",
      ],
      [
        "a sign-up with that one that began",
        ["OLD_SITE_OTHER_ADDRESS_HERE"],
        async () =>
          w.db.execute(
            "INSERT INTO egghead_NativeSignupIntent (identityHmac,intentId,state,expiresAt) VALUES (?,'synthetic-intent','started','2037-01-01')",
            [await hash(contact)],
          ),
        "DELETE FROM egghead_NativeSignupIntent",
      ],
      [
        "somebody was moved off that one",
        ["OLD_SITE_OTHER_ADDRESS_HERE"],
        () => w.moved("gone", contact, "a@example.invalid", "done"),
        "DELETE FROM egghead_MemberEmailChange",
      ],
      [
        "somebody was moved onto that one",
        ["OLD_SITE_OTHER_ADDRESS_HERE"],
        () => w.moved("gone", "a@example.invalid", contact, "done"),
        "DELETE FROM egghead_MemberEmailChange",
      ],
    ];
    await sequence(cases, async ([name, codes, change, undo]) => {
      const run = await oldSite(w, f, file);
      const planned = await run.dry();
      assert.equal(planned.state, "ready", name);
      await change();
      assert.deepEqual((await (await oldSite(w, f, file)).dry()).holds, codes, name);
      // It came after the plan was approved: nothing is written either.
      assert.deepEqual((await run.apply(planned.planSha256)).holds, codes, name);
      await w.db.query(undo);
    });
    assert.deepEqual(await blocks(w), []);
    const [row] = await queryRows(
      w.db,
      "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndex WHERE emailHmac = ?",
      [await legacyIdentityHmac(OLD_ONLY, indexKey)],
    );
    assert.equal(row?.["n"], 1);
    await w.left({ people: [], rows: [["101", OLD_ONLY]], marks: [] });
  }));

void test("another address of theirs is somebody else's login: only an account here that isn't that one's holds", () =>
  inWorld(async (w, f) => {
    const contact = "contact@example.invalid";
    await w.listed(OLD_ONLY, "101");
    await w.listed(contact, "102");
    await w.seal();
    const file = await keep(w, f, [
      person("101", OLD_ONLY, { contacts: [contact] }),
      person("102", contact, { contacts: [OLD_ONLY] }),
    ]);
    const dry = async () => (await oldSite(w, f, file)).dry();
    const run = await oldSite(w, f, file);
    // Nobody's here at all.
    const nobody = await dry();
    assert.deepEqual([nobody.state, nobody.otherAddressesOfOthers], ["ready", 0]);
    // An account that names nobody from Rails, or somebody else than who had that login.
    await sequence([undefined, "777"], async (railsUserId) => {
      await w.person("here", contact, railsUserId);
      const { holds, otherAddresses, otherAddressesOfOthers } = await dry();
      assert.deepEqual(holds, ["OLD_SITE_OTHER_ADDRESS_HERE"]);
      assert.equal(otherAddressesOfOthers, 0);
      assert.ok(otherAddresses?.includes("egghead_User.email"));
      await w.db.query("DELETE FROM egghead_User");
    });
    // Nor does a block of it, from a deletion long ago.
    await w.blockedByRails(contact);
    assert.equal((await dry()).state, "ready");
    await w.db.query("DELETE FROM egghead_ErasureSuppression");
    // The other old account's own. Nothing of theirs is touched, whatever it is.
    await w.person("here", contact, "102");
    await feedToken(w, "102", "here");
    await w.moved("here", "before@example.invalid", contact, "done");
    const planned = await run.dry();
    assert.equal(planned.state, "ready");
    // That their login is that one's contact is said, and holds nobody.
    assert.equal(planned.alsoContactOf, 1);
    // So is that the other address was left alone as that one's.
    assert.equal(planned.otherAddressesOfOthers, 1);
    // Rows that only name that one's account are that one's, whoever they belong to.
    await w.person("invited", "invited@example.invalid");
    await w.db.query(
      "INSERT INTO egghead_Session (sessionToken,userId,expires) VALUES ('here','invited','2037-01-01')",
    );
    assert.equal((await dry()).state, "ready");
    // Somebody else has the address in a row: that can be this person.
    await w.db.execute(
      "UPDATE egghead_User SET fields = JSON_OBJECT('note', ?) WHERE id = 'invited'",
      [contact],
    );
    const theirs = await dry();
    assert.deepEqual(theirs.holds, ["OLD_SITE_OTHER_ADDRESS_HERE"]);
    assert.deepEqual(theirs.otherAddresses, ["egghead_User.fields"]);
    assert.equal(theirs.otherAddressesOfOthers, 1);
    await w.db.query("DELETE FROM egghead_Session");
    await w.db.query("DELETE FROM egghead_User WHERE id = 'invited'");
    // They had it here themselves, in an account that doesn't say so, and left it.
    await w.person("unbound", "moved@example.invalid");
    await w.moved("unbound", contact, "moved@example.invalid", "released");
    assert.deepEqual((await dry()).holds, ["OLD_SITE_OTHER_ADDRESS_HERE"]);
    // Also if that happens after the plan was approved.
    assert.deepEqual((await run.apply(planned.planSha256)).holds, ["OLD_SITE_OTHER_ADDRESS_HERE"]);
    await w.db.query("DELETE FROM egghead_MemberEmailChange WHERE userId = 'unbound'");
    await w.db.query("DELETE FROM egghead_User WHERE id = 'unbound'");
    // A row that says of nobody whose it is: only said.
    await w.db.execute(
      "INSERT INTO egghead_Tag (id,type,fields) VALUES ('note','note',JSON_OBJECT('note', ?))",
      [contact],
    );
    const unowned = await dry();
    assert.equal(unowned.state, "ready");
    assert.deepEqual(unowned.otherAddressesUnowned, ["egghead_Tag.fields"]);
    await w.db.query("DELETE FROM egghead_Tag WHERE id = 'note'");
    assert.equal((await run.apply(planned.planSha256)).state, "deleted");
    assert.deepEqual(await blocks(w), [[await hash(OLD_ONLY), "cb_native_request"]]);
    assert.equal((await queryRows(w.db, "SELECT id FROM egghead_LegacyFeedToken")).length, 1);
    await w.left({ people: ["here"], rows: [["102", contact]], marks: ["101"] });
  }));

void test("the index doesn't have them at the address: the file and the index disagree, so they hold", () =>
  inWorld(async (w, f) => {
    const file = await keep(w, f, [person("101", OLD_ONLY)]);
    const holds = async () => (await (await oldSite(w, f, file)).dry()).holds;
    assert.deepEqual(await holds(), ["OLD_SITE_NOT_IN_INDEX"]);
    await w.listed("before@example.invalid", "101");
    assert.deepEqual(await holds(), ["OLD_SITE_NOT_IN_INDEX"]);
    await w.listed(OLD_ONLY, "101");
    assert.equal(await holds(), undefined);
  }));

void test("an account made while it ran: they are deleted, and it says that somebody is here again", () =>
  inWorld(async (w, f) => {
    await w.listed(OLD_ONLY, "101");
    const file = await keep(w, f, [person("101", OLD_ONLY)]);
    const run = await oldSite(w, f, file);
    const { planSha256 } = await run.dry();
    await w.db.query(
      `CREATE TRIGGER signed_up AFTER INSERT ON egghead_LegacyIdentityErasure FOR EACH ROW INSERT INTO egghead_User (id,email,name,createdAt,fields) VALUES ('again','${OLD_ONLY}','Synthetic',UTC_TIMESTAMP(),JSON_OBJECT())`,
    );
    const said = async () => {
      const { state, newAccountHere, accountBoundToDeleted, alreadyDone } =
        await run.apply(planSha256);
      return { state, newAccountHere, accountBoundToDeleted, alreadyDone };
    };
    const first = { state: "deleted", newAccountHere: true, accountBoundToDeleted: false };
    assert.deepEqual(await said(), { ...first, alreadyDone: undefined });
    assert.deepEqual(await said(), { ...first, alreadyDone: true });
    await w.db.query("DROP TRIGGER signed_up");
    // The block is still there, and the pass doesn't take the new account for the old one.
    await ask(w, f, [], await drop(w, f, file));
    const { expectedDeleteCount, targets } = await w.dry();
    assert.equal(expectedDeleteCount, 0);
    assert.deepEqual(
      targets.map((target) => target.group),
      ["erasure-time-unknown"],
    );
    assert.equal((await queryRows(w.db, "SELECT id FROM egghead_User")).length, 1);
    await w.db.query("DELETE FROM egghead_User");
    // One that names the deleted Rails account isn't simply new, wherever it is.
    const nobodyHere = { state: "deleted", newAccountHere: false, accountBoundToDeleted: false };
    assert.deepEqual(await said(), { ...nobodyHere, alreadyDone: true });
    await sequence([OLD_ONLY, "elsewhere@example.invalid"], async (email) => {
      await w.person("bound", email, "101");
      const bound = { ...nobodyHere, accountBoundToDeleted: true, alreadyDone: true };
      assert.deepEqual(await said(), bound, email);
      await w.db.query("DELETE FROM egghead_User");
    });
  }));

void test("somebody only on the old site: Stripe, their own plans and later use hold", () =>
  inWorld(async (w, f) => {
    await w.listed(OLD_ONLY, "101");
    const later = "2026-06-01T10:00:00.000Z";
    const withPlan = { plans: [plan({ stripeId: "sub_kept" })] };
    const cases: [object, string[], typeof fetch?][] = [
      [withPlan, ["OLD_SITE_STILL_PAYS"], stripeSays("sub_kept", "active")],
      [withPlan, ["OLD_SITE_EVIDENCE_INCOMPLETE"], stripeSays("sub_kept", "gone")],
      [withPlan, ["OLD_SITE_EVIDENCE_INCOMPLETE"], stripeSays("sub_kept", "silent")],
      [{ plans: [plan()] }, ["OLD_SITE_STILL_PAYS"]],
      [{ plans: [plan({ createdAt: null, running: false })] }, ["OLD_SITE_EVIDENCE_INCOMPLETE"]],
      // Made in Stripe after they asked, and over again since.
      [
        withPlan,
        ["OLD_SITE_USED_SINCE"],
        stripeSays("sub_kept", "canceled", Date.parse(later) / 1000),
      ],
      [{ lastSignInAt: later }, ["OLD_SITE_USED_SINCE"]],
      [{ createdAt: later }, ["OLD_SITE_USED_SINCE"]],
      [{ plans: [plan({ createdAt: later, running: false })] }, ["OLD_SITE_USED_SINCE"]],
      [
        { purchases: [{ createdAt: later, unrefunded: true, own: true, chargeId: null }] },
        ["OLD_SITE_USED_SINCE"],
      ],
    ];
    await sequence(cases, async ([more, codes, http]) => {
      const file = await keep(w, f, [person("101", OLD_ONLY, more)]);
      assert.deepEqual((await (await oldSite(w, f, file)).dry(http)).holds, codes);
    });
    // Whose address it is there: a contact's, two people's, or somebody Rails deleted.
    const contact = person("101", "login@example.invalid", { contacts: [OLD_ONLY] });
    const two = [person("101", OLD_ONLY), person("103", OLD_ONLY.toUpperCase())];
    const open = {
      hmac: await hash(OLD_ONLY),
      evidence: { ...f.evidence.facts[0]?.evidence, preAxiomReadComplete: true },
    };
    const who: [Exported[], object[], string[]][] = [
      [[contact], [], ["OLD_SITE_CONTACT_ONLY", "OLD_SITE_SHARED_ADDRESS"]],
      [two, [], ["OLD_SITE_SEVERAL_AT_ADDRESS", "OLD_SITE_SHARED_ADDRESS"]],
      [
        [],
        [open],
        ["OLD_SITE_DELETION_OPEN", "OLD_SITE_NOBODY_AT_ADDRESS", "OLD_SITE_SHARED_ADDRESS"],
      ],
    ];
    await sequence(who, async ([people, deletions, codes]) => {
      const file = await keep(w, f, people, deletions);
      assert.deepEqual((await (await oldSite(w, f, file)).dry()).holds, codes);
    });
    // Their customer from Rails is somebody's here.
    await w.person("other", "elsewhere@example.invalid");
    await w.db.execute(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES ('mc','other','ma','cus_old',1)",
    );
    const file = await keep(w, f, [person("101", OLD_ONLY, { customerIds: ["cus_old"] })]);
    const found = await (await oldSite(w, f, file)).dry();
    assert.deepEqual(found.holds, ["OLD_SITE_FOUND_ELSEWHERE"]);
    assert.deepEqual(found.elsewhere, ["egghead_MerchantCustomer.identifier"]);
  }));

void test("only the approved plan is applied, on its own database, and only within the hour", () =>
  inWorld(async (w, f) => {
    await w.listed(OLD_ONLY, "101");
    await w.seal();
    const file = await keep(w, f, [person("101", OLD_ONLY)]);
    const run = await oldSite(w, f, file);
    const { planSha256 } = await run.dry();
    await assert.rejects(run.apply("0".repeat(64)), { code: "PLAN_MISMATCH" });
    const no = { env: { EGGHEAD_ERASURE_OLD_SITE_ONLY_APPROVED: undefined } };
    await assert.rejects(run.apply(planSha256, no), { code: "APPROVAL_REQUIRED" });
    const readOnly = { env: { EGGHEAD_DB_READ_ONLY: "session" } };
    await assert.rejects(run.apply(planSha256, readOnly), { code: "APPROVAL_REQUIRED" });
    const somebody = { env: { EGGHEAD_ERASURE_OPERATOR: undefined } };
    await assert.rejects(run.apply(planSha256, somebody), { code: "LOCKJAW_OPERATOR_REQUIRED" });
    // A second row landed: it isn't what was approved.
    await w.listed("before@example.invalid", "101");
    await assert.rejects(run.apply(planSha256), { code: "PLAN_MISMATCH" });
    await w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 101");
    assert.deepEqual((await run.apply(planSha256)).holds, ["OLD_SITE_NOT_IN_INDEX"]);
    await w.listed(OLD_ONLY, "101");
    // Another branch, another file, and a plan from yesterday.
    const swap = (name: string, value: string) => {
      const argv = [...run.argv, "--apply", "--expect-plan", planSha256 ?? ""];
      argv[argv.indexOf(name) + 1] = value;
      return runOldSiteOnly(argv, run.env, { connect: fixtureConnect, http: emptyHttp });
    };
    await assert.rejects(swap("--branch", "copy"), { code: "PLAN_MISMATCH" });
    await assert.rejects(swap("--database", "another"), { code: "WRONG_DATABASE" });
    const other = await keep(w, f, [person("101", OLD_ONLY)], [], "another-approval");
    await assert.rejects(
      runOldSiteOnly(
        [
          ...run.argv,
          "--apply",
          "--expect-plan",
          planSha256 ?? "",
          "--kept",
          other.path,
          "--kept-sha",
          other.sha,
        ],
        run.env,
        { connect: fixtureConnect, http: emptyHttp },
      ),
      { code: "PLAN_MISMATCH" },
    );
    const old = (await readFile(run.at, "utf8")).replace(
      /"createdAt":"[^"]*"/,
      `"createdAt":"${new Date(Date.now() - 3_600_001).toISOString()}"`,
    );
    const stale = await save(f, old);
    await assert.rejects(
      runOldSiteOnly(
        [...run.argv, "--apply", "--expect-plan", stale.sha, "--plan", stale.path],
        run.env,
        { connect: fixtureConnect, http: emptyHttp },
      ),
      { code: "PLAN_EXPIRED" },
    );
    assert.deepEqual(await blocks(w), []);
    await w.left({ people: [], rows: [["101", OLD_ONLY]], marks: [] });
    assert.equal((await run.apply(planSha256)).state, "deleted");
    await w.left({ people: [], rows: [], marks: ["101"] });
    // "Already done" is about this plan only: not another database, file or request.
    assert.equal((await run.apply(planSha256)).alreadyDone, true);
    await assert.rejects(swap("--branch", "copy"), { code: "PLAN_MISMATCH" });
    const instead = async (argv: string[]) =>
      runOldSiteOnly(
        [...run.argv, "--apply", "--expect-plan", planSha256 ?? "", ...argv],
        run.env,
        {
          connect: fixtureConnect,
          http: emptyHttp,
        },
      );
    await assert.rejects(instead(["--kept", other.path, "--kept-sha", other.sha]), {
      code: "PLAN_MISMATCH",
    });
    const later = await oldSite(w, f, file, { request: { supportReference: "case-later" } });
    await assert.rejects(instead(later.argv.slice(0, 4)), { code: "PLAN_MISMATCH" });
  }));

/** Until another connection waits for a lock on this table. */
async function lockWaited(w: World, table: string, triesLeft = 200): Promise<void> {
  const [row] = await queryRows(
    w.db,
    "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = ?",
    [table],
  );
  if (Number(row?.["n"]) > 0) return;
  assert.ok(triesLeft > 0, `nobody waited for ${table}`);
  await setTimeout(25);
  await lockWaited(w, table, triesLeft - 1);
}

/** Something changes after the run's last check, while it waits for the index's lock. */
async function refusedUnderLock(
  w: World,
  f: Fixture,
  apply: () => Promise<{ state: string }>,
  change: () => Promise<unknown>,
) {
  const load = await fixtureConnect(f.env["ERASURE_CB_DATABASE_URL"] ?? "", "read-write");
  try {
    await load.beginTransaction();
    await load.query("SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE");
    const applied = apply().then(
      (done) => done.state,
      (error: unknown) => errorCode(error),
    );
    await lockWaited(w, "egghead_LegacyIdentityIndexLock");
    await change();
    await load.commit();
    assert.equal(await applied, "OLD_SITE_ROWS_CHANGED");
  } finally {
    await load.end();
  }
}

const indexHash = async (email: string) =>
  legacyIdentityHmac(email, await legacyIdentityKey(INDEX_KEY));

void test("what changes while it runs is seen under the lock, or read back afterwards", () =>
  inWorld(async (w, f) => {
    await w.listed(OLD_ONLY, "101");
    await feedToken(w, "101", "nobody-any-more");
    const contact = "contact@example.invalid";
    const shared = "shared@example.invalid";
    await w.person("theirs", shared, "102");
    const file = await keep(w, f, [
      person("101", OLD_ONLY, { contacts: [contact, shared] }),
      person("102", shared),
    ]);
    const run = await oldSite(w, f, file);
    const { planSha256 } = await run.dry();
    // While a load holds the index: another old account at the address, theirs at another
    // address instead, somebody moved onto another address of theirs, or moved off one
    // that somebody else has here.
    const own = "UPDATE egghead_LegacyIdentityIndex SET emailHmac = ? WHERE railsUserId = 101";
    const changes: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [
        () => w.listed(OLD_ONLY, "777"),
        () => w.db.query("DELETE FROM egghead_LegacyIdentityIndex WHERE railsUserId = 777"),
      ],
      [
        async () => w.db.execute(own, [await indexHash("before@example.invalid")]),
        async () => w.db.execute(own, [await indexHash(OLD_ONLY)]),
      ],
      [
        () => w.moved("gone", "a@example.invalid", contact, "done"),
        () => w.db.query("DELETE FROM egghead_MemberEmailChange"),
      ],
      [
        () => w.moved("gone", shared, "a@example.invalid", "released"),
        () => w.db.query("DELETE FROM egghead_MemberEmailChange"),
      ],
    ];
    await sequence(changes, async ([change, undo]) => {
      await refusedUnderLock(w, f, () => run.apply(planSha256), change);
      assert.deepEqual(await blocks(w), []);
      await undo();
    });
    await w.left({ people: ["theirs"], rows: [["101", OLD_ONLY]], marks: [] });
    // Something of theirs is there again by the time it looks.
    await w.db.query(
      "CREATE TRIGGER came_back AFTER INSERT ON egghead_LegacyIdentityErasure FOR EACH ROW INSERT INTO egghead_LegacyFeedToken (id,userId,legacyRailsUserId,tokenSha256) VALUES ('back','nobody',101,REPEAT('e',64))",
    );
    await assert.rejects(run.apply(planSha256), { code: "OLD_SITE_READBACK_FAILED" });
  }));

void test("their refusals of marketing mail go with them, unless one is somebody else's too", () =>
  inWorld(async (w, f) => {
    const listKey = "synthetic-marketing-key";
    const list = {
      EGGHEAD_MARKETING_OPT_OUT: "true",
      EGGHEAD_MARKETING_HMAC_KEY: listKey,
    };
    const address = await suppressionHmac(OLD_ONLY, listKey);
    const other = await suppressionHmac("other@example.invalid", listKey);
    await w.listed(OLD_ONLY, "101");
    // The key and the switch, and no list yet: that isn't the database they are for.
    const early = await oldSite(w, f, await keep(w, f, [person("101", OLD_ONLY)]));
    await assert.rejects(
      runOldSiteOnly(
        early.argv,
        { ...early.env, ...list },
        { connect: fixtureConnect, http: emptyHttp },
      ),
      { code: "MARKETING_LIST_UNAVAILABLE" },
    );
    await w.db.query(await migration("marketing/migrations/0001-marketing-opt-out"));
    const refused = (
      id: string,
      event: string,
      kind: string,
      identifier: string,
      originalId: string | null = null,
    ) =>
      w.db.execute(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt,originalId) VALUES (?,?,?,?,'synthetic','2024-01-01',?)",
        [id, event.repeat(64), kind, identifier, originalId],
      );
    const left = async () =>
      (await queryRows(w.db, "SELECT id FROM egghead_MarketingOptOut ORDER BY id")).map(
        (row) => row["id"],
      );
    // One refusal of the address with their profile, two of the profile alone, and two of
    // their contact, one of which points back to the first. One was copied from a refusal
    // that isn't there. And somebody else's, by an id that only looks like theirs.
    await refused("own-0", "7", "cio", "profile-1");
    await refused("own-1", "a", "address", address);
    await refused("own-2", "a", "cio", "profile-1", "link");
    await refused("own-3", "b", "cio", "profile-1");
    await refused("own-4", "c", "contact", "guid-1", "own-1");
    await refused("own-5", "d", "contact", "guid-1");
    await refused("zz-other", "e", "contact", "profile-1");
    // A marker of the list's key is nobody's refusal, even in the same event.
    await refused("zz-marker", "a", "key", "synthetic-marker");
    await refused("zz-third", "f", "address", other);
    const file = await keep(w, f, [person("101", OLD_ONLY)]);
    const again = async () => {
      const { argv, env, at } = await oldSite(w, f, file);
      const run = (more: string[], own: object = list) =>
        runOldSiteOnly(
          [...argv, ...more],
          { ...env, ...own },
          { connect: fixtureConnect, http: emptyHttp },
        );
      return { run, at };
    };
    const unavailable = { code: "MARKETING_LIST_UNAVAILABLE" };
    const marker = markerRow(listKey);
    const mark = (row: object) => w.db.query("INSERT INTO egghead_MarketingOptOut SET ?", [row]);
    const unmark = () =>
      w.db.query("DELETE FROM egghead_MarketingOptOut WHERE id = ?", [marker.id]);
    // The right key, but the list doesn't say that it is, or says that it is another one.
    await assert.rejects((await again()).run([]), unavailable);
    await mark(markerRow("another-synthetic-key"));
    await assert.rejects((await again()).run([]), unavailable);
    await unmark();
    // Not even a list that was made with the block list's key.
    await mark(markerRow(key));
    const blockKey = { ...list, EGGHEAD_MARKETING_HMAC_KEY: key };
    await assert.rejects((await again()).run([], blockKey), unavailable);
    await unmark();
    await mark(marker);
    // The list is there, and the switch or the key isn't, or the key isn't its own.
    const wrong = [
      {},
      { ...list, EGGHEAD_MARKETING_OPT_OUT: "" },
      { ...list, EGGHEAD_MARKETING_HMAC_KEY: "another-synthetic-key" },
      { ...list, EGGHEAD_MARKETING_HMAC_KEY: "" },
      { ...list, EGGHEAD_MARKETING_HMAC_KEY: `${listKey}\n` },
    ];
    await sequence(wrong, async (own) => {
      await assert.rejects((await again()).run([], own), unavailable);
    });
    const all = [
      marker.id,
      "own-0",
      "own-1",
      "own-2",
      "own-3",
      "own-4",
      "own-5",
      "zz-marker",
      "zz-other",
      "zz-third",
    ];
    const links: [string, string, string, string | null][] = [
      ["d", "user", "a-member", null],
      ["b", "address", other, null],
      ["9", "address", other, "own-5"],
      // Only the one that a refusal of theirs was copied from says that it's a member's.
      ["9", "user", "a-member", null],
      // Two profiles of one kind: one of them is somebody else's, whoever that is.
      ["d", "cio", "profile-2", null],
      ["a", "contact", "guid-2", null],
    ];
    await sequence(links, async ([event, kind, identifier, originalId]) => {
      await refused("link", event, kind, identifier, originalId);
      const outcome = z.object({ holds: z.array(z.string()) }).parse(await (await again()).run([]));
      assert.deepEqual(outcome.holds, ["OLD_SITE_REFUSAL_SHARED"], `${event} ${kind}`);
      await w.db.query("DELETE FROM egghead_MarketingOptOut WHERE id = 'link'");
    });
    const ready = z.object({ planSha256: z.string(), refusals: z.number() });
    const approved = await again();
    const planned = ready.parse(await approved.run([]));
    assert.equal(planned.refusals, 6);
    // One more since then: not what was approved.
    await refused("own-6", "8", "cio", "profile-1");
    const apply = () => approved.run(["--apply", "--expect-plan", planned.planSha256]);
    await assert.rejects(apply(), { code: "PLAN_MISMATCH" });
    assert.deepEqual(await left(), [...all, "own-6"].toSorted());
    await w.db.query("DELETE FROM egghead_MarketingOptOut WHERE id = 'own-6'");
    // The list gets another key while it runs. Seen under the lock, and nothing goes.
    const load = await fixtureConnect(f.env["ERASURE_CB_DATABASE_URL"] ?? "", "read-write");
    try {
      await load.beginTransaction();
      await load.query("SELECT id FROM egghead_LegacyIdentityIndexLock WHERE id = 1 FOR UPDATE");
      const applied = apply().then(
        () => "deleted",
        (error: unknown) => errorCode(error),
      );
      await lockWaited(w, "egghead_LegacyIdentityIndexLock");
      await unmark();
      await mark(markerRow("another-synthetic-key"));
      await load.commit();
      assert.equal(await applied, "MARKETING_LIST_UNAVAILABLE");
    } finally {
      await load.end();
    }
    assert.deepEqual(await blocks(w), []);
    await unmark();
    await mark(marker);
    assert.deepEqual(await left(), all);
    const others = () =>
      queryRows(
        w.db,
        "SELECT * FROM egghead_MarketingOptOut WHERE id = ? OR id LIKE 'zz-%' ORDER BY id",
        [marker.id],
      );
    const untouched = await others();
    await apply();
    assert.deepEqual(await left(), [marker.id, "zz-marker", "zz-other", "zz-third"]);
    assert.deepEqual(await others(), untouched);
    await w.left({ people: [], rows: [], marks: ["101"] });
    // One that comes in afterwards doesn't undo the deletion. It is said.
    const later = z.object({
      state: z.string(),
      alreadyDone: z.boolean(),
      refusalsLeft: z.number(),
    });
    const finished = { state: "deleted", alreadyDone: true };
    assert.deepEqual(later.parse(await apply()), { ...finished, refusalsLeft: 0 });
    await refused("own-7", "7", "address", address);
    assert.deepEqual(later.parse(await apply()), { ...finished, refusalsLeft: 1 });
  }));

void test("old mail shortcuts are removed for an old-site-only person without a refusal", () =>
  inWorld(async (w, f) => {
    const previous = process.env;
    try {
      const listKey = "synthetic-marketing-key";
      const list = { EGGHEAD_MARKETING_OPT_OUT: "true", EGGHEAD_MARKETING_HMAC_KEY: listKey };
      process.env = { ...w.env, ...list };
      await w.listed(OLD_ONLY, "101");
      await w.db.query(await migration("marketing/migrations/0001-marketing-opt-out"));
      await w.db.query(await migration("old-mail/migrations/0001-old-mail"));
      await w.db.query("INSERT INTO egghead_MarketingOptOut SET ?", [markerRow(listKey)]);
      const file = await keep(w, f, [person("101", OLD_ONLY)]);
      const block = await hash(OLD_ONLY);
      const contact = "co_123456789abcd";
      await w.person("other", "current@example.invalid");
      await w.db.execute("UPDATE egghead_User SET fields=? WHERE id='other'", [
        JSON.stringify({ legacyContactId: contact }),
      ]);
      const shared = deliveryRow(
        Buffer.alloc(24, 3).toString("base64url"),
        contact,
        block,
        "d".repeat(64),
        false,
      );
      const earlier = deliveryRow(
        Buffer.alloc(24, 4).toString("base64url"),
        contact,
        "e".repeat(64),
        "f".repeat(64),
        true,
      );
      await w.db.query("INSERT INTO egghead_MarketingDeliveryLink SET ?", [shared]);
      await w.db.query("INSERT INTO egghead_MarketingDeliveryLink SET ?", [earlier]);
      await w.db.execute(
        "INSERT INTO egghead_MarketingDeliveryLink VALUES (REPEAT('a',64),?,REPEAT('a',64),REPEAT('1',64),REPEAT('x',59),1), (REPEAT('b',64),REPEAT('d',64),REPEAT('b',64),REPEAT('1',64),REPEAT('y',59),1), (REPEAT('c',64),REPEAT('d',64),REPEAT('c',64),NULL,NULL,1)",
        [block],
      );
      const { argv, env } = await oldSite(w, f, file);
      const run = (more: string[]) =>
        runOldSiteOnly(
          [...argv, ...more],
          { ...env, ...list },
          { connect: fixtureConnect, http: emptyHttp },
        );
      const ready = z
        .object({ deliveryLinks: z.number(), planSha256: z.string() })
        .parse(await run([]));
      assert.equal(ready.deliveryLinks, 2);
      const result = await run(["--apply", "--expect-plan", ready.planSha256]);
      assert.deepEqual(
        z.object({ state: z.string(), deliveryLinksLeft: z.number() }).parse(result),
        {
          state: "deleted",
          deliveryLinksLeft: 0,
        },
      );
      assert.deepEqual(
        await queryRows(
          w.db,
          "SELECT deliveryHash FROM egghead_MarketingDeliveryLink ORDER BY deliveryHash",
        ),
        ["c".repeat(64), shared.deliveryHash, earlier.deliveryHash]
          .toSorted()
          .map((deliveryHash) => ({ deliveryHash })),
      );
    } finally {
      process.env = previous;
    }
  }));

void test("the choices saved before their mail was stopped go with the refusals, unless they may be somebody else's", () =>
  inWorld(async (w, f) => {
    const listKey = "synthetic-marketing-key";
    const list = { EGGHEAD_MARKETING_OPT_OUT: "true", EGGHEAD_MARKETING_HMAC_KEY: listKey };
    const address = await suppressionHmac(OLD_ONLY, listKey);
    await w.listed(OLD_ONLY, "101");
    await w.db.query(await migration("marketing/migrations/0001-marketing-opt-out"));
    const delivery = await readFile(
      new URL("../apps/web/src/marketing/migrations/0002-marketing-delivery.sql", import.meta.url),
      "utf8",
    );
    await sequence(
      delivery
        .replace(/^--.*$/gm, "")
        .split(";")
        .filter((statement) => statement.trim()),
      async (statement) => {
        await w.db.query(statement);
      },
    );
    const marker = markerRow(listKey);
    await w.db.query("INSERT INTO egghead_MarketingOptOut SET ?", [marker]);
    const refused = (id: string, event: string, kind: string, identifier: string) =>
      w.db.execute(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES (?,?,?,?,'synthetic','2024-01-01')",
        [id, event.repeat(64), kind, identifier],
      );
    const saved = (cioId: string, refusalId: string) =>
      w.db.execute(
        "INSERT INTO egghead_MarketingSavedChoice (cioId,choices,readAt,refusalId) VALUES (?,'{\"topics\":{\"topic_5\":true}}','2024-01-01',?)",
        [cioId, refusalId],
      );
    const unsaved = (cioId: string) =>
      w.db.execute("DELETE FROM egghead_MarketingSavedChoice WHERE cioId = ?", [cioId]);
    const left = async () => ({
      refusals: (await queryRows(w.db, "SELECT id FROM egghead_MarketingOptOut ORDER BY id")).map(
        (row) => row["id"],
      ),
      choices: (
        await queryRows(w.db, "SELECT cioId FROM egghead_MarketingSavedChoice ORDER BY cioId")
      ).map((row) => row["cioId"]),
    });
    const file = await keep(w, f, [person("101", OLD_ONLY)]);
    const again = async () => {
      const { argv, env } = await oldSite(w, f, file);
      return (more: string[]) =>
        runOldSiteOnly(
          [...argv, ...more],
          { ...env, ...list },
          { connect: fixtureConnect, http: emptyHttp },
        );
    };
    // Their address, their contact, and a member's own refusal with that member's profile.
    await refused("own-1", "a", "address", address);
    await refused("own-2", "a", "contact", "guid-1");
    await refused("zz-1", "b", "user", "a-member");
    await refused("zz-2", "b", "cio", "Profile-1");
    await saved("Profile-1", "zz-1");
    await saved("profile-2", "nobody-knows");
    // Found through the contact alone: nothing in the list names the profile.
    await saved("profile-1", "own-2");
    const holds = async () =>
      z.object({ holds: z.array(z.string()) }).parse(await (await again())([])).holds;
    const shared = ["OLD_SITE_REFUSAL_SHARED"];
    // A second profile at the same contact: one of the two can be somebody else's.
    await saved("profile-3", "own-2");
    assert.deepEqual(await holds(), shared);
    await unsaved("profile-3");
    // Two more had this address when its mail was stopped. The address is theirs alone.
    await saved("profile-4", "own-1");
    await saved("profile-5", "own-1");
    // Unless the list knows one of them as somebody else's.
    await refused("link-0", "d", "cio", "profile-5");
    await refused("link-9", "d", "user", "a-member");
    assert.deepEqual(await holds(), shared);
    await w.db.query("DELETE FROM egghead_MarketingOptOut WHERE id IN ('link-0','link-9')");
    // So many that not all of them are read: the list's word about one could be missed.
    const many = Array.from({ length: 99 }, (_, n) => `a-${String(n).padStart(3, "0")}`);
    await sequence(many, async (profile) => {
      await saved(profile, "own-1");
    });
    assert.deepEqual(await holds(), shared);
    await w.db.query("DELETE FROM egghead_MarketingSavedChoice WHERE cioId LIKE 'a-%'");
    // The list says that the profile is a member's.
    await refused("link-1", "c", "cio", "profile-1");
    await refused("link-2", "c", "user", "a-member");
    assert.deepEqual(await holds(), shared);
    await w.db.query("DELETE FROM egghead_MarketingOptOut WHERE id = 'link-1'");
    // The profile is theirs, and the choice was saved for that member's refusal.
    await unsaved("profile-1");
    await refused("own-3", "a", "cio", "profile-1");
    await saved("profile-1", "link-2");
    assert.deepEqual(await holds(), shared);
    await w.db.query("DELETE FROM egghead_MarketingOptOut WHERE id = 'link-2'");
    // That refusal is gone, and the profile is still theirs.
    const run = await again();
    const ready = z.object({
      state: z.literal("ready"),
      planSha256: z.string(),
      refusals: z.number(),
      savedChoices: z.number(),
    });
    const planned = ready.parse(await run([]));
    assert.deepEqual([planned.refusals, planned.savedChoices], [3, 3]);
    const apply = () => run(["--apply", "--expect-plan", planned.planSha256]);
    // Gone since the plan, then gone or changed under the lock.
    await unsaved("profile-1");
    await assert.rejects(apply(), { code: "PLAN_MISMATCH" });
    await saved("profile-1", "own-2");
    const changes: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [() => unsaved("profile-1"), () => saved("profile-1", "own-2")],
      [() => saved("profile-3", "own-1"), () => unsaved("profile-3")],
      [
        () => refused("link-3", "a", "user", "a-member"),
        () => w.db.query("DELETE FROM egghead_MarketingOptOut WHERE id = 'link-3'"),
      ],
    ];
    await sequence(changes, async ([change, undo]) => {
      await refusedUnderLock(w, f, apply, change);
      assert.deepEqual(await blocks(w), []);
      await undo();
    });
    const done = z.object({ state: z.string(), savedChoicesLeft: z.number() });
    assert.deepEqual(done.parse(await apply()), { state: "deleted", savedChoicesLeft: 0 });
    assert.deepEqual(await left(), {
      refusals: [marker.id, "zz-1", "zz-2"].toSorted(),
      choices: ["Profile-1", "profile-2"],
    });
    await w.left({ people: [], rows: [], marks: ["101"] });
    assert.deepEqual(done.parse(await apply()), { state: "deleted", savedChoicesLeft: 0 });
  }));

void test("a sign-up's link that has run out holds nobody", () =>
  inWorld(async (w, f) => {
    const contact = "contact@example.invalid";
    await w.listed(OLD_ONLY, "101");
    const file = await keep(w, f, [person("101", OLD_ONLY, { contacts: [contact] })]);
    const holds = async () => (await (await oldSite(w, f, file)).dry()).holds;
    await sequence([OLD_ONLY, contact], async (email) => {
      await w.db.execute(
        "INSERT INTO egghead_VerificationToken (identifier,token,expires) VALUES (?,'t',NOW() - INTERVAL 1 MINUTE)",
        [`signup-checkout:${await hash(email)}`],
      );
    });
    assert.equal(await holds(), undefined);
    await w.db.query("UPDATE egghead_VerificationToken SET expires = NOW() + INTERVAL 1 HOUR");
    assert.deepEqual(await holds(), ["OLD_SITE_SIGNUP_STARTED", "OLD_SITE_OTHER_ADDRESS_HERE"]);
  }));

/** A sign-up as the daily clean-up leaves it once it has run out, and what else is set. */
const signup = (w: World, hmac: string, more: Record<string, string | number> = {}) =>
  w.db.query("INSERT INTO egghead_NativeSignupIntent SET ?", [
    {
      identityHmac: hmac,
      intentId: `intent-${hmac.slice(0, 20)}`,
      state: "started",
      expiresAt: "2026-06-01 00:00:00",
      ...more,
    },
  ]);
const signupLink = (w: World, identifier: string, minutes: number) =>
  w.db.query(
    "INSERT INTO egghead_VerificationToken (identifier,token,expires) VALUES (?,'t',NOW() + INTERVAL ? MINUTE)",
    [identifier, minutes],
  );

void test("only a sign-up that ran out unpaid holds nobody, at the address and at their others", () =>
  inWorld(async (w, f) => {
    const contact = "contact@example.invalid";
    await w.listed(OLD_ONLY, "101");
    await w.db.query(await migration("signup/migrations/0002-native-signup-intent"));
    const file = await keep(w, f, [person("101", OLD_ONLY, { contacts: [contact] })]);
    const holds = async () => (await (await oldSite(w, f, file)).dry()).holds;
    const cases: Record<string, string | number>[] = [
      ...NATIVE_SIGNUP_INTENT_STATES.filter((state) => state !== "started").map((state) => ({
        state,
      })),
      { expiresAt: "2037-01-01 00:00:00" },
      { attempt: 1 },
      { attemptStartedAt: "2026-05-01 00:00:00" },
      { attemptOrder: "{}" },
      { sessionId: "cs_synthetic" },
      { sessionExpiresAt: "2026-05-02 00:00:00" },
      { userId: "somebody" },
      // Its address is still there, so the daily clean-up hasn't seen that it ran out.
      { email: "typed@example.invalid" },
    ];
    const addresses: [string, string][] = [
      [OLD_ONLY, "OLD_SITE_SIGNUP_STARTED"],
      [contact, "OLD_SITE_OTHER_ADDRESS_HERE"],
    ];
    await sequence(addresses, async ([email, reason]) => {
      const hmac = await hash(email);
      await signup(w, hmac);
      assert.equal(await holds(), undefined, email);
      await w.db.query("DELETE FROM egghead_NativeSignupIntent");
      await sequence(cases, async (more) => {
        await signup(w, hmac, more);
        assert.deepEqual(await holds(), [reason], JSON.stringify(more));
        await w.db.query("DELETE FROM egghead_NativeSignupIntent");
      });
    });
  }));

void test("a sign-up that ran out unpaid goes with them, as many rows as the plan says", () =>
  inWorld(async (w, f) => {
    const contact = "contact@example.invalid";
    const [own, theirs, other] = await Promise.all(
      [OLD_ONLY, contact, "other@example.invalid"].map(hash),
    );
    assert.ok(own && theirs && other);
    await w.listed(OLD_ONLY, "101");
    await w.db.query(await migration("signup/migrations/0002-native-signup-intent"));
    const file = await keep(w, f, [person("101", OLD_ONLY, { contacts: [contact] })]);
    const [first = "", second = ""] = identityTokenIdentifiers(own);
    // Planned without any, one that is there under the lock isn't left behind in silence.
    const none = await oldSite(w, f, file);
    const without = await none.dry();
    assert.deepEqual([without.spentSignups, without.spentLinks], [0, 0]);
    const applyNone = () => none.apply(without.planSha256);
    await refusedUnderLock(w, f, applyNone, () => signup(w, own));
    await w.db.query("DELETE FROM egghead_NativeSignupIntent");
    await refusedUnderLock(w, f, applyNone, () => signupLink(w, first, -1));
    await w.db.query("DELETE FROM egghead_VerificationToken");
    await sequence([own, theirs, other], async (hmac) => {
      await signup(w, hmac);
    });
    const kept = [`signup-checkout:${theirs}`, `signup-checkout:${other}`];
    await sequence([first, ...kept], async (identifier) => {
      await signupLink(w, identifier, -1);
    });
    const left = async () =>
      new Set(
        (
          await queryRows(
            w.db,
            "SELECT identityHmac AS id FROM egghead_NativeSignupIntent UNION ALL SELECT identifier FROM egghead_VerificationToken",
          )
        ).map((row) => row["id"]),
      );
    const before = await left();
    assert.equal(before.size, 6);
    const run = await oldSite(w, f, file);
    const { planSha256, ...planned } = await run.dry();
    assert.deepEqual([planned.spentSignups, planned.spentLinks], [1, 1]);
    // One row more than was approved, of either kind, and one fewer.
    await signupLink(w, second, -1);
    await assert.rejects(run.apply(planSha256), { code: "PLAN_MISMATCH" });
    await w.db.execute("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [second]);
    await w.db.execute("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [own]);
    await assert.rejects(run.apply(planSha256), { code: "PLAN_MISMATCH" });
    await signup(w, own);
    assert.deepEqual(await left(), before);
    assert.deepEqual(await blocks(w), []);
    // Between the check and the lock: one more has run out, or somebody began again.
    const changes: [() => Promise<unknown>, () => Promise<unknown>][] = [
      [
        () => signupLink(w, second, -1),
        () => w.db.execute("DELETE FROM egghead_VerificationToken WHERE identifier = ?", [second]),
      ],
      [
        () => w.db.execute("DELETE FROM egghead_NativeSignupIntent WHERE identityHmac = ?", [own]),
        () => signup(w, own),
      ],
      [
        () =>
          w.db.execute(
            "UPDATE egghead_NativeSignupIntent SET expiresAt = '2037-01-01' WHERE identityHmac = ?",
            [own],
          ),
        () =>
          w.db.execute(
            "UPDATE egghead_NativeSignupIntent SET expiresAt = '2026-06-01' WHERE identityHmac = ?",
            [own],
          ),
      ],
    ];
    await sequence(changes, async ([change, undo]) => {
      await refusedUnderLock(w, f, () => run.apply(planSha256), change);
      await undo();
    });
    const done = await run.apply(planSha256);
    assert.deepEqual([done.state, done.spentSignups, done.spentLinks], ["deleted", 1, 1]);
    // Only the address they wrote from is proved. The rest is the daily clean-up's.
    assert.deepEqual(await left(), new Set([theirs, other, ...kept]));
    await w.left({ people: [], rows: [], marks: ["101"] });
    assert.equal((await run.apply(planSha256)).alreadyDone, true);
  }));

void test("an id that very many refusals share is nobody's to delete by", () =>
  inWorld(async (w, f) => {
    const list = {
      EGGHEAD_MARKETING_OPT_OUT: "true",
      EGGHEAD_MARKETING_HMAC_KEY: "synthetic-marketing-key",
    };
    const address = await suppressionHmac(OLD_ONLY, list.EGGHEAD_MARKETING_HMAC_KEY);
    await w.listed(OLD_ONLY, "101");
    await w.db.query(await migration("marketing/migrations/0001-marketing-opt-out"));
    await w.db.query("INSERT INTO egghead_MarketingOptOut SET ?", [
      markerRow(list.EGGHEAD_MARKETING_HMAC_KEY),
    ]);
    await w.db.query(
      "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ('own',REPEAT('a',64),'address',?,'synthetic','2024-01-01'), ('own-id',REPEAT('a',64),'cio','shared','synthetic','2024-01-01')",
      [address],
    );
    const run = await oldSite(w, f, await keep(w, f, [person("101", OLD_ONLY)]));
    const holds = async () =>
      z.object({ holds: z.array(z.string()).optional() }).parse(
        await runOldSiteOnly(
          run.argv.map((value) => (value === run.at ? `${run.at}-${files++}` : value)),
          { ...run.env, ...list },
          { connect: fixtureConnect, http: emptyHttp },
        ),
      ).holds;
    const more = (count: number, from: number) =>
      w.db.query(
        "INSERT INTO egghead_MarketingOptOut (id,eventKey,kind,identifier,source,refusedAt) VALUES ?",
        [
          Array.from({ length: count }, (_, index) => [
            `many-${from + index}`,
            sha(`event-${from + index}`),
            "cio",
            "shared",
            "synthetic",
            "2024-01-01",
          ]),
        ],
      );
    await more(98, 0);
    assert.equal(await holds(), undefined);
    await more(1, 98);
    assert.deepEqual(await holds(), ["OLD_SITE_REFUSAL_SHARED"]);
  }));

void test("every row of an old account goes, and the daily check says that it was more than one", () =>
  inWorld(async (w, f) => {
    await w.listed(OLD_ONLY, "101");
    await w.listed("before@example.invalid", "101", true);
    await w.seal();
    const run = await oldSite(w, f, await keep(w, f, [person("101", OLD_ONLY)]));
    const planned = await run.dry();
    assert.equal(planned.indexRows, 2);
    assert.equal(planned.indexRowsElsewhere, 1);
    assert.equal((await run.apply(planned.planSha256)).state, "deleted");
    const [rows] = await queryRows(
      w.db,
      "SELECT COUNT(*) AS n FROM egghead_LegacyIdentityIndex WHERE railsUserId = 101",
    );
    assert.equal(rows?.["n"], 0);
    // It expects one row for each mark. The runbook says what to tell it.
    assert.deepEqual(await w.seal(), ["rows_missing"]);
  }));

void test("a request belongs to one of the two commands, and to one address", () =>
  inWorld(async (w, f) => {
    await w.person("old", HERE, "102");
    await w.listed(OLD_ONLY, "101");
    const file = await keep(w, f, [person("101", OLD_ONLY)]);
    const wrong = await oldSite(w, f, file, { request: { onlyOnOldSite: undefined } });
    await assert.rejects(wrong.dry(), { code: "OLD_SITE_REQUEST_INVALID" });
    const elsewhere = await oldSite(w, f, file, { address: "other@example.invalid" });
    await assert.rejects(elsewhere.dry(), { code: "OLD_SITE_ADDRESS_MISMATCH" });
    // It names one kind of person.
    const both = { version: 2, approval: "fixture-review", requests: [] } as const;
    const twoKinds = await w.request(OLD_ONLY, { onlyOnOldSite: true, oldMember: true });
    assert.throws(
      () => parseNativeRequests(canonicalNativeRequests({ ...both, requests: [twoKinds] })),
      { code: "NATIVE_REQUEST_FILE_INVALID" },
    );
    const future = { requestedAt: "2098-01-01T00:00:01.000Z" };
    await assert.rejects((await oldSite(w, f, file, { request: future })).dry(), {
      code: "NATIVE_REQUEST_DATE_INVALID",
    });
    await w.given({ requests: [await w.request(HERE, { onlyOnOldSite: true })] }, []);
    await assert.rejects(w.dry(), { code: "NATIVE_REQUEST_ONLY_ON_OLD_SITE" });
    // As a command: codes only, and an exit code for each outcome.
    const run = await oldSite(w, f, file);
    const deps = { connect: fixtureConnect, http: emptyHttp };
    assert.equal(await printOldSiteOnly(run.argv, run.env, deps), 0);
    // The plan is there already.
    assert.equal(await printOldSiteOnly(run.argv, run.env, deps), 1);
    await w.blockedByRails(OLD_ONLY);
    assert.equal(await printOldSiteOnly((await oldSite(w, f, file)).argv, run.env, deps), 2);
  }));
