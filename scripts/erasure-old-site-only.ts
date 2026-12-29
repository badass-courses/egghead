// Deletes somebody who only ever had an account on the old site
// (docs/runbooks/erasure-kept-file.md, "Somebody who only has the old account").
//
// The erasure pass works by accounts here, and they have none. What we have about
// them is their rows in the sign-up index, maybe an old feed token and a refusal of
// marketing mail, and their line in the kept file. This takes all but the last, leaves
// the deletion mark and blocks the address. `erasure:kept-file --drop-deleted` takes
// the last.
//
// One person per run. The dry run writes a plan, the apply takes its fingerprint and
// checks everything again. Anything that isn't plain holds, and nothing is written.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { suppressionHmac, normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import {
  legacyIdentityHmac,
  legacyRailsIdMarker,
} from "../apps/web/src/signup/legacy-identity-hmac";
import {
  identityTokenIdentifiers,
  NATIVE_SIGNUP_INTENT_TABLE,
} from "../apps/web/src/signup/native-signup-identifiers";
import { readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { date } from "./erasure-cb-date";
import { errorCode, refuse, sourceFingerprint } from "./erasure-cb-evidence";
import { readPinned } from "./erasure-cb-kept-file";
import {
  assertKept,
  byLogin,
  openKeptFile,
  personFacts,
  type KeptFile,
} from "./erasure-cb-kept-file-model";
import { LEGACY_INDEX_TABLE, type LegacyIndexAccess } from "./erasure-cb-legacy-index";
import {
  deletedRailsIds,
  fenceLegacyIndexWriter,
  legacyIndexAccess,
  recordLegacyIndexErasure,
} from "./erasure-cb-legacy-index-db";
import { retainedWriterPolicies, type Column, type RailsFacts } from "./erasure-cb-model";
import {
  appendNativeSuppressions,
  NATIVE_REQUEST_AUTHORITY,
  NATIVE_REQUEST_SOURCE,
  readNativeRequests,
  type NativeRequest,
} from "./erasure-cb-native-request";
import { discover } from "./erasure-cb-reads";
import { sequence } from "./erasure-cb-sequence";
import { connect, inventory, queryRows, type Db } from "./erasure-cb-store";
import { readStripe } from "./erasure-cb-stripe";
import {
  assertRefusalKey,
  deleteRefusals,
  readRefusals,
  refusalKey,
} from "./erasure-old-site-only-refusals";

const PLAN_MAX_AGE_MS = 60 * 60 * 1000;
const FEED_TOKEN_TABLE = "egghead_LegacyFeedToken";
const MOVES_TABLE = "egghead_MemberEmailChange";

/** Everything one decision rests on. Counts and yes or no, no address. */
export type OldSiteFacts = {
  /** How many old accounts the kept file has at the address. */
  readonly atAddress: number;
  /** The address is only one of somebody's other addresses there. */
  readonly onlyAContact: boolean;
  /** Rails deleted whoever had it, and that deletion isn't finished here. */
  readonly openDeletion: boolean;
  readonly accountHere: boolean;
  readonly signupStarted: boolean;
  /** An operator moved a member off or onto the address. */
  readonly moved: boolean;
  readonly othersAtAddress: number;
  /** The sign-up index has them at the address as well. */
  readonly listedAtAddress: boolean;
  /** Another address they had there is in use here: by an account, a sign-up or a move. */
  readonly otherAddressHere: boolean;
  /** A refusal of marketing mail at the address hangs together with somebody else's. */
  readonly refusalShared: boolean;
  readonly blocked: boolean;
  /** Places in our database that name them, besides the ones this deletes from. */
  readonly elsewhere: readonly string[];
  readonly complete: boolean;
  readonly pays: boolean;
  readonly usedSince: boolean;
};

/** Every reason to hold, so that nobody has to come back for the next one. */
export function judgeOldSiteOnly(facts: OldSiteFacts): string[] {
  return Object.entries({
    // Their account here takes the old one with it. That is the pass's work.
    OLD_SITE_ACCOUNT_HERE: facts.accountHere,
    OLD_SITE_SIGNUP_STARTED: facts.signupStarted,
    OLD_SITE_DELETION_OPEN: facts.openDeletion,
    OLD_SITE_NOBODY_AT_ADDRESS: facts.atAddress === 0 && !facts.onlyAContact,
    OLD_SITE_CONTACT_ONLY: facts.atAddress === 0 && facts.onlyAContact,
    OLD_SITE_SEVERAL_AT_ADDRESS: facts.atAddress > 1,
    OLD_SITE_ADDRESS_MOVED: facts.moved,
    OLD_SITE_SHARED_ADDRESS: facts.othersAtAddress > 0,
    // The file and the index disagree about who had it.
    OLD_SITE_NOT_IN_INDEX: facts.atAddress === 1 && !facts.listedAtAddress,
    OLD_SITE_OTHER_ADDRESS_HERE: facts.otherAddressHere,
    OLD_SITE_REFUSAL_SHARED: facts.refusalShared,
    OLD_SITE_ALREADY_BLOCKED: facts.blocked,
    OLD_SITE_FOUND_ELSEWHERE: facts.elsewhere.length > 0,
    OLD_SITE_EVIDENCE_INCOMPLETE: !facts.complete,
    OLD_SITE_STILL_PAYS: facts.pays,
    OLD_SITE_USED_SINCE: facts.usedSince,
  }).flatMap(([code, holds]) => (holds ? [code] : []));
}

const hmacSchema = z.string().regex(/^[a-f0-9]{64}$/);
const planSchema = z.strictObject({
  format: z.literal("egghead-erasure-old-site-only/v1"),
  createdAt: z.iso.datetime(),
  /** Which database it was made against. */
  source: hmacSchema,
  requestSha256: hmacSchema,
  keptSha256: hmacSchema,
  hmac: hmacSchema,
  railsUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  indexRows: z.number().int().nonnegative(),
  feedTokens: z.number().int().nonnegative(),
  refusals: z.number().int().nonnegative(),
});
type OldSitePlan = z.infer<typeof planSchema>;
const planText = (plan: OldSitePlan) => `${JSON.stringify(planSchema.parse(plan))}\n`;
const shaOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** What becomes of them outside this database. Said on every run, so nobody assumes. */
export const OUTSIDE = {
  stripe: "stays: customers and invoices are bookkeeping. This only checks that no plan runs",
  customerIo: "by hand: delete the person",
  kit: "by hand: delete the subscriber",
  front: "by hand, after the last answer",
  otherAddresses: "not blocked: only the address they wrote from is",
  keptFile: "run erasure:kept-file --drop-deleted next",
  oldDatabase: "still has them, and so do its snapshots, until they are destroyed",
} as const;

type Keyed = Extract<LegacyIndexAccess, { kind: "keyed" }>;
type Subject = {
  readonly email: string;
  readonly hmac: string;
  readonly railsUserId: string | null;
  /** Hashes of the other addresses the old site had for them, without somebody else's. */
  readonly contacts: readonly string[];
  /** The key of the marketing refusals, if the database has them. */
  readonly refusalsKey: string | null;
};
const ids = z.array(z.object({ id: z.string() }));
const marksFor = (values: readonly string[]) => values.map(() => "?").join(", ");

/** What the database says now. `lock` holds back new rows until the caller commits. */
async function readHere(
  db: Db,
  columns: readonly Column[],
  access: Keyed,
  { email, hmac, railsUserId, contacts, refusalsKey }: Subject,
  lock: "" | " FOR SHARE" = "",
) {
  const has = (table: string) => columns.some((column) => column.table === table);
  const read = async (table: string, sql: string, values: string[]) =>
    has(table) ? ids.parse(await queryRows(db, `${sql}${lock}`, values)).map((row) => row.id) : [];
  const users = await read("egghead_User", "SELECT id FROM egghead_User WHERE email = ?", [email]);
  const bound = railsUserId
    ? await read("egghead_User", "SELECT id FROM egghead_User WHERE legacyRailsUserId = ?", [
        railsUserId,
      ])
    : [];
  const tokens =
    railsUserId && has(FEED_TOKEN_TABLE)
      ? z
          .array(z.object({ id: z.string(), userId: z.string() }))
          .parse(
            await queryRows(
              db,
              `SELECT id, userId FROM ${FEED_TOKEN_TABLE} WHERE legacyRailsUserId = ?${lock}`,
              [railsUserId],
            ),
          )
      : [];
  // A token of somebody's who has an account here is that account's.
  const owners = tokens.map((token) => token.userId);
  const holders = owners.length
    ? await read(
        "egghead_User",
        `SELECT id FROM egghead_User WHERE id IN (${marksFor(owners)})`,
        owners,
      )
    : [];
  const signups = async (at: readonly string[]) => {
    if (!at.length) return 0;
    const identifiers = at.flatMap((one) => identityTokenIdentifiers(one));
    const intents = await read(
      NATIVE_SIGNUP_INTENT_TABLE,
      `SELECT intentId AS id FROM ${NATIVE_SIGNUP_INTENT_TABLE} WHERE identityHmac IN (${marksFor(at)})`,
      [...at],
    );
    const links = await read(
      "egghead_VerificationToken",
      `SELECT identifier AS id FROM egghead_VerificationToken WHERE identifier IN (${marksFor(identifiers)})`,
      identifiers,
    );
    return intents.length + links.length;
  };
  const moves = async (at: readonly string[]) =>
    at.length
      ? (
          await read(
            MOVES_TABLE,
            `SELECT id FROM ${MOVES_TABLE} WHERE oldHmac IN (${marksFor(at)}) OR newHmac IN (${marksFor(at)})`,
            [...at, ...at],
          )
        ).length
      : 0;
  const blocks = await read(
    "egghead_ErasureSuppression",
    "SELECT hmac AS id FROM egghead_ErasureSuppression WHERE hmac = ?",
    [hmac],
  );
  const listedAt = await legacyIdentityHmac(email, access.key);
  const listed = z
    .array(z.object({ emailHmac: z.string(), id: z.string() }))
    .parse(
      await queryRows(
        db,
        `SELECT emailHmac, CAST(railsUserId AS CHAR) AS id FROM ${LEGACY_INDEX_TABLE} WHERE emailHmac = ? OR railsUserId = ?${lock}`,
        [listedAt, railsUserId ?? "0"],
      ),
    );
  const refusals = await readRefusals(db, refusalsKey, email, lock && " FOR UPDATE");
  const own = listed.filter((row) => row.id === railsUserId);
  const atAddress = own.filter((row) => row.emailHmac === listedAt).length;
  return {
    accountHere: users.length + bound.length + holders.length > 0,
    signupStarted: (await signups([hmac])) > 0,
    moved: (await moves([hmac])) > 0,
    otherAddressHere: (await signups(contacts)) + (await moves(contacts)) > 0,
    blocked: blocks.length > 0,
    othersAtAddress: listed.length - own.length,
    listedAtAddress: atAddress > 0,
    indexRows: own.length,
    indexRowsElsewhere: own.length - atAddress,
    feedTokens: tokens.length,
    refusals: refusals.ids,
    refusalShared: refusals.shared,
  };
}

const places = (hits: readonly { readonly table: string; readonly column: string }[]) =>
  [...new Set(hits.map((hit) => `${hit.table}.${hit.column}`))].toSorted();

/**
 * Every other place that has the address, or an id of theirs at Stripe. And every place
 * that has another address the old site knew for them, unless that one is somebody else's.
 */
async function readElsewhere(
  db: Db,
  columns: Column[],
  key: string,
  { hmac, contacts }: Pick<Subject, "hmac" | "contacts">,
  rail: RailsFacts | null,
  file: KeptFile,
) {
  const theirs = [
    ...(rail?.customerIds ?? []),
    ...(rail?.subscriptionIds ?? []),
    ...(rail?.purchases ?? []).flatMap((purchase) => purchase.chargeId ?? []),
  ];
  const found = await discover(db, columns, key, {
    fullPayloads: true,
    requiredHashes: [hmac, ...contacts],
    requiredSubjects: theirs.map((id) => ({ id, hmac, memberships: [] })),
  });
  // Another old account's login, and the account here at that address is that one's.
  // Then it's somebody else's, and says nothing about this person.
  const theirsHere: string[] = [];
  const logins = byLogin(file.people);
  await sequence([...contacts], async (contact) => {
    const others = new Set((logins.get(contact) ?? []).map((entry) => entry.id));
    const accounts = found.hits
      .filter(
        (hit) => hit.hmac === contact && hit.table === "egghead_User" && hit.column === "email",
      )
      .flatMap((hit) => hit.owner ?? []);
    if (!others.size || !accounts.length) return;
    const bound = z
      .array(z.object({ railsUserId: z.string().nullable() }))
      .parse(
        await queryRows(
          db,
          `SELECT CAST(legacyRailsUserId AS CHAR) AS railsUserId FROM egghead_User WHERE id IN (${marksFor(accounts)})`,
          accounts,
        ),
      );
    if (bound.every((row) => row.railsUserId !== null && others.has(row.railsUserId)))
      theirsHere.push(contact);
  });
  const own = contacts.filter((contact) => !theirsHere.includes(contact));
  return {
    elsewhere: places(
      found.hits
        .filter((hit) => hit.hmac === hmac)
        // The writers' own ledgers keep Stripe's ids, also after the pass.
        .filter((hit) => hit.kind === "email" || !retainedWriterPolicies.has(hit.table)),
    ),
    otherAddresses: places(found.hits.filter((hit) => own.includes(hit.hmac))),
    own,
  };
}

async function readFacts(input: {
  readonly db: Db;
  readonly columns: Column[];
  readonly access: Keyed;
  readonly key: string;
  readonly refusalsKey: string | null;
  readonly stripeKey: string;
  readonly http: typeof fetch | undefined;
  readonly file: KeptFile;
  readonly request: NativeRequest;
  readonly email: string;
  readonly now: number;
}) {
  const { db, columns, access, key, file, request, email, now } = input;
  const { hmac } = request;
  const people = byLogin(file.people).get(hmac) ?? [];
  const person = people.length === 1 ? people[0] : undefined;
  const requestedAt = Date.parse(request.requestedAt);
  const rail = person ? personFacts(person, now) : null;
  const {
    elsewhere,
    otherAddresses,
    own: contacts,
  } = await readElsewhere(db, columns, key, { hmac, contacts: person?.contacts ?? [] }, rail, file);
  const here = await readHere(db, columns, access, {
    email,
    hmac,
    railsUserId: person?.id ?? null,
    contacts,
    refusalsKey: input.refusalsKey,
  });
  const contactOf = file.people.filter(
    (entry) => entry.id !== person?.id && entry.contacts.includes(hmac),
  ).length;
  const stripe = rail
    ? (
        await readStripe({
          key: input.stripeKey,
          hmacKey: key,
          identities: [
            {
              id: rail.resolvedRailsUserId ?? "",
              hmac,
              emails: [email],
              customerIds: [],
              rails: {
                ...rail,
                erasureAt: new Date(requestedAt).toISOString(),
                authoritySource: NATIVE_REQUEST_AUTHORITY,
              },
            },
          ],
          asOf: now,
          onFault: () => {},
          ...(input.http ? { http: input.http } : {}),
        })
      ).get(rail.resolvedRailsUserId ?? "")
    : undefined;
  const after = (value: string | null | undefined) => (date(value) ?? -Infinity) > requestedAt;
  const facts: OldSiteFacts = {
    ...here,
    atAddress: people.length,
    onlyAContact: !people.length && contactOf > 0,
    openDeletion: file.deletions.some((row) => row.hmac === hmac),
    elsewhere,
    otherAddressHere: here.otherAddressHere || otherAddresses.length > 0,
    // Nobody to ask about isn't a missing answer: another line says that already.
    // Stripe's answer is never complete for a line in the file that isn't.
    complete: !rail || (stripe?.complete === true && !stripe.coverageGaps?.length),
    pays:
      rail !== null && ((stripe?.live ?? 0) > 0 || rail.subscriptions.some((plan) => plan.live)),
    usedSince:
      rail !== null &&
      ([rail.userCreatedAt, rail.lastSignInAt].some(after) ||
        rail.subscriptions.some((plan) => after(plan.createdAt)) ||
        rail.purchases.some((purchase) => after(purchase.createdAt)) ||
        (stripe?.latest ?? 0) > requestedAt ||
        (stripe?.paidChargesAfterErasure ?? 0) > 0),
  };
  // Whose contact it also is proves nothing, so it holds nobody. But it is said.
  const said = { elsewhere, otherAddresses, alsoContactOf: contactOf };
  return { facts, here, said, railsUserId: person?.id ?? null, contacts };
}

/** All of it, or nothing. */
async function deletePerson(input: {
  readonly db: Db;
  readonly columns: Column[];
  readonly access: Keyed;
  readonly key: string;
  readonly refusalsKey: string | null;
  readonly plan: OldSitePlan;
  readonly request: NativeRequest;
  readonly email: string;
  readonly contacts: readonly string[];
}) {
  const { db, columns, access, plan, email, contacts, refusalsKey } = input;
  const subject = {
    email,
    hmac: plan.hmac,
    railsUserId: plan.railsUserId,
    contacts,
    refusalsKey,
  };
  const removed = async (sql: string, expected: number) => {
    const [result] = await db.execute({ sql, timeout: 5000 }, [plan.railsUserId]);
    if (z.object({ affectedRows: z.number() }).parse(result).affectedRows !== expected)
      refuse("OLD_SITE_ROWS_CHANGED");
  };
  await db.beginTransaction();
  try {
    // No load and no other deletion writes the index until this commits.
    await fenceLegacyIndexWriter(db, access);
    await assertRefusalKey(db, refusalsKey, " FOR SHARE");
    const now = await readHere(db, columns, access, subject, " FOR SHARE");
    if (
      now.accountHere ||
      now.signupStarted ||
      now.moved ||
      now.blocked ||
      now.othersAtAddress ||
      now.otherAddressHere ||
      !now.listedAtAddress ||
      now.refusalShared ||
      now.refusals.length !== plan.refusals ||
      now.indexRows !== plan.indexRows ||
      now.feedTokens !== plan.feedTokens
    )
      refuse("OLD_SITE_ROWS_CHANGED");
    await appendNativeSuppressions(db, [input.request], input.key);
    await removed(`DELETE FROM ${LEGACY_INDEX_TABLE} WHERE railsUserId = ?`, plan.indexRows);
    if (plan.feedTokens)
      await removed(`DELETE FROM ${FEED_TOKEN_TABLE} WHERE legacyRailsUserId = ?`, plan.feedTokens);
    await deleteRefusals(db, now.refusals);
    await recordLegacyIndexErasure(
      db,
      access,
      [await legacyRailsIdMarker(plan.railsUserId, access.key)],
      shaOf(planText(plan)),
    );
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

const required = (value: string | undefined) => value || refuse("INPUT_INVALID");

export async function runOldSiteOnly(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: { readonly connect?: typeof connect; readonly http?: typeof fetch } = {},
) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      request: { type: "string" },
      "request-sha": { type: "string" },
      address: { type: "string" },
      kept: { type: "string" },
      "kept-sha": { type: "string" },
      plan: { type: "string" },
      "expect-plan": { type: "string" },
      database: { type: "string" },
      branch: { type: "string" },
      apply: { type: "boolean", default: false },
    },
  });
  const key = required(env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  const raw = required(env["ERASURE_CB_DATABASE_URL"]);
  const stripeKey = required(env["ERASURE_STRIPE_READ_KEY"]);
  const planPath = required(values.plan);
  const branch = required(values.branch);
  if (new URL(raw).pathname.slice(1) !== required(values.database)) refuse("WRONG_DATABASE");
  const source = sourceFingerprint(raw, key, branch);
  if (values.apply) {
    // As the pass: only the custodian of the credentials writes.
    if (env["EGGHEAD_ERASURE_OPERATOR"] !== "Lockjaw") refuse("LOCKJAW_OPERATOR_REQUIRED");
    if (
      env["EGGHEAD_ERASURE_OLD_SITE_ONLY_APPROVED"] !== "true" ||
      (env["EGGHEAD_DB_READ_ONLY"] ?? "").trim() !== ""
    )
      refuse("APPROVAL_REQUIRED");
  }
  const { file: requests, sha256: requestSha256 } = readNativeRequests(
    values.request,
    values["request-sha"],
  );
  const [request, ...more] = requests.requests;
  if (!request || more.length || !request.onlyOnOldSite) refuse("OLD_SITE_REQUEST_INVALID");
  const { email } = z
    .strictObject({ email: z.string().refine((value) => normalizeSuppressionEmail(value) !== "") })
    .parse(JSON.parse(await readPaidPrivate(required(values.address))));
  if ((await suppressionHmac(email, key)) !== request.hmac) refuse("OLD_SITE_ADDRESS_MISMATCH");
  const address = normalizeSuppressionEmail(email);
  const now = Date.now();
  if (!(Date.parse(request.requestedAt) <= now)) refuse("NATIVE_REQUEST_DATE_INVALID");
  const file = openKeptFile(await readPinned(values.kept, values["kept-sha"]), key);
  assertKept(file, now);
  const keptSha256 = required(values["kept-sha"]);
  const approved = values.apply ? await readPaidPrivate(planPath) : null;
  const plan = approved === null ? null : planSchema.parse(JSON.parse(approved));
  if (plan) {
    if (shaOf(planText(plan)) !== required(values["expect-plan"])) refuse("PLAN_MISMATCH");
    if (
      plan.source !== source ||
      plan.requestSha256 !== requestSha256 ||
      plan.keptSha256 !== keptSha256 ||
      plan.hmac !== request.hmac
    )
      refuse("PLAN_MISMATCH");
  }

  const db = await (deps.connect ?? connect)(raw, values.apply ? "read-write" : "read-only");
  try {
    const columns = await inventory(db);
    const access = await legacyIndexAccess(db, columns, env, key);
    if (access.kind !== "keyed") return refuse("LEGACY_INDEX_ABSENT");
    const refusalsKey = refusalKey(columns, env, key);
    await assertRefusalKey(db, refusalsKey);
    /** Whether they are gone. Null if not, or if it isn't this command that did it. */
    const done = async (railsUserId: string) => {
      const here = await readHere(db, columns, access, {
        email: address,
        hmac: request.hmac,
        railsUserId,
        contacts: [],
        refusalsKey,
      });
      const marked = await deletedRailsIds(db, access, [railsUserId]);
      const [block] = await queryRows(
        db,
        "SELECT source, liftedAt FROM egghead_ErasureSuppression WHERE hmac = ?",
        [request.hmac],
      );
      const gone =
        marked.has(railsUserId) &&
        block?.["source"] === NATIVE_REQUEST_SOURCE &&
        block["liftedAt"] === null &&
        here.indexRows + here.feedTokens + here.refusals.length === 0;
      // An account made while this ran is new. It stays, and the pass holds it as returned.
      return gone ? { newAccountHere: here.accountHere } : null;
    };
    // A run that was cut off after its commit: say so instead of holding.
    const before = plan && (await done(plan.railsUserId));
    if (before)
      return { mode: "apply", state: "deleted", alreadyDone: true, ...before, outside: OUTSIDE };
    if (plan && !(now - Date.parse(plan.createdAt) <= PLAN_MAX_AGE_MS)) refuse("PLAN_EXPIRED");
    const { facts, here, said, railsUserId, contacts } = await readFacts({
      db,
      columns,
      access,
      key,
      refusalsKey,
      stripeKey,
      http: deps.http,
      file,
      request,
      email: address,
      now,
    });
    const holds = judgeOldSiteOnly(facts);
    if (holds.length || railsUserId === null)
      return {
        mode: values.apply ? "apply" : "dry-run",
        state: "held",
        holds,
        ...said,
      };
    const drafted = {
      format: "egghead-erasure-old-site-only/v1",
      createdAt: plan?.createdAt ?? new Date(now).toISOString(),
      source,
      requestSha256,
      keptSha256,
      hmac: request.hmac,
      railsUserId,
      indexRows: here.indexRows,
      feedTokens: here.feedTokens,
      refusals: here.refusals.length,
    } as const satisfies OldSitePlan;
    const planSha256 = shaOf(planText(drafted));
    const { indexRows, feedTokens, refusals } = drafted;
    const counts = {
      indexRows,
      indexRowsElsewhere: here.indexRowsElsewhere,
      feedTokens,
      refusals,
      alsoContactOf: said.alsoContactOf,
    };
    if (!plan) {
      await writeBridgePrivate(planPath, planText(drafted));
      return { mode: "dry-run", state: "ready", planSha256, ...counts, outside: OUTSIDE };
    }
    if (planSha256 !== values["expect-plan"]) refuse("PLAN_MISMATCH");
    await deletePerson({
      db,
      columns,
      access,
      key,
      refusalsKey,
      plan,
      request,
      email: address,
      contacts,
    });
    const after = await done(plan.railsUserId);
    if (!after) return refuse("OLD_SITE_READBACK_FAILED");
    return { mode: "apply", state: "deleted", planSha256, ...counts, ...after, outside: OUTSIDE };
  } finally {
    await db.end();
  }
}

/** Run it and print the outcome. 0: ready or deleted, 2: held, 1: refused. */
export async function printOldSiteOnly(
  ...input: Parameters<typeof runOldSiteOnly>
): Promise<0 | 1 | 2> {
  try {
    const result = await runOldSiteOnly(...input);
    console.log(JSON.stringify(result));
    return result.state === "held" ? 2 : 0;
  } catch (error) {
    // Codes only: a driver or Stripe message can quote an address.
    console.error(JSON.stringify({ event: "old_site_only_refused", code: errorCode(error) }));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printOldSiteOnly(process.argv.slice(2), process.env);
