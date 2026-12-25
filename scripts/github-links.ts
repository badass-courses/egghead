#!/usr/bin/env node
// Make the new site's GitHub links match Rails, or clear one member's note that
// they turned GitHub off. Dry run unless `--apply`. Steps, handling and codes:
// docs/runbooks/github-links.md.
//
// Each change is its own short transaction, which locks the member and checks
// everything again. So a run that stops partway is finished by running it again.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { bridgeHash } from "../apps/web/src/access/access-bridge-model";
import { GITHUB_DISCONNECTED_FIELD } from "../apps/web/src/coursebuilder/github-disconnected";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { openPaidJournal, readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { sourceFingerprint } from "./erasure-cb-evidence";
import {
  clearRequestSchema,
  decisionsSchema,
  emailSha256,
  GithubLinksRefused,
  isFresh,
  isSecondPerson,
  messageSchema,
  parsePlanText,
  parseRailsExport,
  personSchema,
  planLinks,
  planText,
  PRODUCTION_SITES,
  refuseLinks,
  siteSchema,
  type Addition,
  type ClearPlan,
  type Link,
  type LinksPlan,
  type Member,
  type Move,
  type RailsRow,
  type Removal,
} from "./github-links-model";

const HELP =
  "usage: github:links (--rails <file> --site <origin> [--decisions <file>] | --clear-note <file>) --made-by <name> --plan <file> --database <name> --branch <name>\n" +
  "       github:links --apply --plan <file> --expect-plan <sha256> --approved-by <name> --approval-message <id> --receipt <file> --database <name> --branch <name>";

export type LinksDeps = {
  readonly db: Connection;
  /** The database this run is connected to, keyed; never its credentials. */
  readonly target: string;
  readonly hash: (email: string) => Promise<string>;
  /** Whether the new site offers GitHub sign-in now. */
  readonly githubIsOn: (site: string) => Promise<boolean>;
};

// --- Reading ----------------------------------------------------------------

const CHUNK = 500;
const PAGE = 1000;
const NOTE = `$.${GITHUB_DISCONNECTED_FIELD}`;
const TOKEN =
  "(refresh_token IS NOT NULL OR access_token IS NOT NULL OR oauth_token IS NOT NULL OR oauth_token_secret IS NOT NULL OR id_token IS NOT NULL)";
const bit = z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1);
const memberRow = z.object({
  id: z.string(),
  email: z.string(),
  railsId: z.string().nullable(),
  banned: bit,
  /** The note as stored, or null when there is none. */
  note: z.string().nullable(),
});
type MemberRow = z.infer<typeof memberRow>;
const linkRow = z.object({ github: z.string(), userId: z.string(), token: bit });

/** `fields` itself stays in the database: these are the only parts used. */
const MEMBER_COLUMNS = `id, email, legacyRailsUserId AS railsId,
  COALESCE(role = 'banned' OR JSON_UNQUOTE(JSON_EXTRACT(fields, '$.isBanned')) IN ('true', '1'), 0) AS banned,
  CAST(JSON_EXTRACT(fields, '${NOTE}') AS CHAR) AS note`;

async function select<Row>(
  db: Connection,
  row: z.ZodType<Row>,
  sql: string,
  values: (string | number)[],
) {
  const [rows] = await db.query(sql, values);
  return z.array(row).parse(rows);
}
const chunks = <T>(values: readonly T[]) =>
  Array.from({ length: Math.ceil(values.length / CHUNK) }, (_, n) =>
    values.slice(n * CHUNK, (n + 1) * CHUNK),
  );
/** `sql` ends in an open IN list for one chunk of values. */
async function selectIn<Row>(
  db: Connection,
  row: z.ZodType<Row>,
  sql: string,
  values: readonly string[],
  rest = "",
) {
  const unique = [...new Set(values)];
  const found = await mapInOrder(chunks(unique), (part) =>
    select(db, row, `${sql} IN (${part.map(() => "?").join(", ")})${rest}`, part),
  );
  return found.flat();
}

async function readLinks(db: Connection, after = ""): Promise<Link[]> {
  const page = await select(
    db,
    linkRow,
    `SELECT providerAccountId AS github, userId, ${TOKEN} AS token FROM egghead_Account WHERE provider = 'github' AND providerAccountId > ? ORDER BY providerAccountId LIMIT ?`,
    [after, PAGE],
  );
  const last = page.at(-1);
  return last && page.length === PAGE ? [...page, ...(await readLinks(db, last.github))] : page;
}

/** Everyone with a link here, and everyone Rails has a GitHub account for. */
async function readMembers(db: Connection, rails: readonly RailsRow[], links: readonly Link[]) {
  const query = (column: string) => `SELECT ${MEMBER_COLUMNS} FROM egghead_User WHERE ${column}`;
  const rows = [
    ...(await selectIn(
      db,
      memberRow,
      query("id"),
      links.map((link) => link.userId),
    )),
    ...(await selectIn(
      db,
      memberRow,
      query("legacyRailsUserId"),
      rails.map((row) => row.id),
    )),
  ];
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

/** Only a GitHub account that several Rails accounts have needs these two. */
async function readUse(db: Connection, rails: readonly RailsRow[], rows: readonly MemberRow[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { github } of rails) (seen.has(github) ? shared : seen).add(github);
  const railsIds = new Set(rails.filter((row) => shared.has(row.github)).map((row) => row.id));
  const userIds = rows
    .filter((row) => row.railsId && railsIds.has(row.railsId))
    .map(({ id }) => id);
  const user = z.object({ userId: z.string() });
  const sessions = await selectIn(
    db,
    user,
    "SELECT DISTINCT userId FROM egghead_Session WHERE userId",
    userIds,
  );
  const pro = await selectIn(
    db,
    user,
    "SELECT DISTINCT userId FROM egghead_Entitlement WHERE userId",
    userIds,
    " AND deletedAt IS NULL AND (expiresAt IS NULL OR expiresAt > CURRENT_TIMESTAMP(3)) AND entitlementType IN ('egghead_all_access_subscription', 'egghead_lifetime_access', 'egghead_staff_special_access', 'egghead_membership_access')",
  );
  return {
    read: new Set(userIds),
    signedIn: new Set(sessions.map((row) => row.userId)),
    pro: new Set(pro.map((row) => row.userId)),
  };
}

async function describeMembers(
  deps: LinksDeps,
  rows: readonly MemberRow[],
  use: Awaited<ReturnType<typeof readUse>>,
): Promise<Member[]> {
  const hashes = new Map(
    await mapInOrder(rows, async (row) => [row.id, await deps.hash(row.email)] as const),
  );
  const suppressed = new Set(
    (
      await selectIn(
        deps.db,
        z.object({ hmac: z.string() }),
        "SELECT hmac FROM egghead_ErasureSuppression WHERE liftedAt IS NULL AND hmac",
        [...hashes.values()],
      )
    ).map((row) => row.hmac),
  );
  return rows.map((row) => ({
    userId: row.id,
    railsId: row.railsId,
    emailSha256: emailSha256(row.email),
    erased: isErasureSentinelUser(row),
    suppressed: suppressed.has(hashes.get(row.id) ?? ""),
    banned: row.banned,
    disconnected: row.note !== null,
    signedIn: use.read.has(row.id) ? use.signedIn.has(row.id) : null,
    pro: use.read.has(row.id) ? use.pro.has(row.id) : null,
  }));
}

type Draft = { readonly madeBy: string; readonly now: number };

/** Read both sides and work out the changes. Writes nothing. */
export async function planGithubLinks(
  deps: LinksDeps,
  input: Draft & {
    readonly railsText: string;
    readonly decisions: unknown;
    readonly site: string;
  },
): Promise<LinksPlan> {
  const rails = parseRailsExport(input.railsText);
  if (!isFresh(rails.takenAt, input.now)) return refuseLinks("RAILS_EXPORT_EXPIRED");
  const { decisions } = decisionsSchema.parse(input.decisions);
  const links = await readLinks(deps.db);
  const rows = await readMembers(deps.db, rails.rows, links);
  const members = await describeMembers(deps, rows, await readUse(deps.db, rails.rows, rows));
  return {
    format: "egghead-github-links/v1",
    createdAt: new Date(input.now).toISOString(),
    target: deps.target,
    madeBy: input.madeBy,
    railsTakenAt: rails.takenAt,
    railsSha256: bridgeHash(input.railsText),
    site: input.site,
    ...planLinks({ rails: rails.rows, members, links, decisions }),
  };
}

// --- Changing ---------------------------------------------------------------

const errno = (error: unknown) => z.object({ errno: z.number() }).safeParse(error).data?.errno;
const written = z.object({ affectedRows: z.number() });

/** All of it, or none. A Disconnect and a GitHub sign-in lock the member first
 * too, so this waits for them, and they wait for this. */
async function inTransaction<T>(db: Connection, work: () => Promise<T>): Promise<T> {
  await db.beginTransaction();
  try {
    const result = await work();
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
async function readMember(db: Connection, userId: string, lock: "" | " FOR UPDATE") {
  const rows = await select(
    db,
    memberRow,
    `SELECT ${MEMBER_COLUMNS} FROM egghead_User WHERE id = ?${lock}`,
    [userId],
  );
  return rows.find((row) => row.id === userId);
}
const lockLinks = (db: Connection, column: "providerAccountId" | "userId", value: string) =>
  select(
    db,
    linkRow,
    `SELECT providerAccountId AS github, userId, ${TOKEN} AS token FROM egghead_Account WHERE provider = 'github' AND ${column} = ? FOR UPDATE`,
    [value],
  );
/** Locked, an erasure that begins now waits until this is finished. With no row
 * to lock yet, that takes REPEATABLE READ, which every apply sets. */
async function isSuppressed(deps: LinksDeps, email: string, lock: "" | " FOR SHARE") {
  const rows = await select(
    deps.db,
    z.object({ hmac: z.string() }),
    `SELECT hmac FROM egghead_ErasureSuppression WHERE hmac = ? AND liftedAt IS NULL${lock}`,
    [await deps.hash(email)],
  );
  return rows.length > 0;
}

type Outcome = "done" | "already" | "skipped" | "busy";

async function deleteLink(db: Connection, github: string, userId: string) {
  const [result] = await db.query(
    "DELETE FROM egghead_Account WHERE provider = 'github' AND providerAccountId = ? AND userId = ?",
    [github, userId],
  );
  if (written.parse(result).affectedRows !== 1) throw new Error("GitHub link not removed");
}
/** The same row the import writes. */
async function insertLink(db: Connection, github: string, userId: string) {
  const [result] = await db.query(
    "INSERT INTO egghead_Account (userId, type, provider, providerAccountId) VALUES (?, 'oauth', 'github', ?)",
    [userId, github],
  );
  if (written.parse(result).affectedRows !== 1) throw new Error("GitHub link not added");
}
const isAsPlanned = (row: MemberRow, change: Removal | Move | Addition) =>
  row.railsId === change.railsId && emailSha256(row.email) === change.emailSha256;
/** Whether the member can still have this link. Their row must be locked. */
async function canStillHave(
  deps: LinksDeps,
  row: MemberRow | undefined,
  change: Move | Addition,
): Promise<boolean> {
  return (
    row !== undefined &&
    isAsPlanned(row, change) &&
    row.note === null &&
    !row.banned &&
    !isErasureSentinelUser(row) &&
    (await lockLinks(deps.db, "userId", row.id)).length === 0 &&
    !(await isSuppressed(deps, row.email, " FOR SHARE"))
  );
}

/** Only the row that was planned: this GitHub account, on this member, with no
 * token. A member who isn't as they were keeps what they have. */
async function removeLink({ db }: LinksDeps, change: Removal): Promise<Outcome> {
  return inTransaction(db, async () => {
    const member = await readMember(db, change.userId, " FOR UPDATE");
    const [link] = await lockLinks(db, "providerAccountId", change.github);
    if (link?.userId !== change.userId) return "already";
    if (!member || link.token) return "skipped";
    // A Disconnect is only about their note. Support may have cleared it since.
    const stands =
      change.why === "disconnected" ? member.note !== null : isAsPlanned(member, change);
    if (!stands) return "skipped";
    await deleteLink(db, change.github, change.userId);
    return "done";
  });
}

/** From one member to the other, or not at all. */
async function moveLink(deps: LinksDeps, change: Move): Promise<Outcome> {
  const { db } = deps;
  return inTransaction(db, async () => {
    const members = await mapInOrder([change.from, change.userId].toSorted(), (userId) =>
      readMember(db, userId, " FOR UPDATE"),
    );
    const [link] = await lockLinks(db, "providerAccountId", change.github);
    if (link?.userId === change.userId) return "already";
    if (link?.userId !== change.from || link.token) return "skipped";
    const to = members.find((row) => row?.id === change.userId);
    if (!(await canStillHave(deps, to, change))) return "skipped";
    await deleteLink(db, change.github, change.from);
    await insertLink(db, change.github, change.userId);
    return "done";
  });
}

async function addLink(deps: LinksDeps, change: Addition): Promise<Outcome> {
  const { db } = deps;
  return inTransaction(db, async () => {
    const row = await readMember(db, change.userId, " FOR UPDATE");
    const held = await lockLinks(db, "providerAccountId", change.github);
    if (held.length > 0) return held[0]?.userId === change.userId ? "already" : "skipped";
    if (!(await canStillHave(deps, row, change))) return "skipped";
    await insertLink(db, change.github, change.userId);
    return "done";
  });
}

/** Once members sign in with GitHub here, Rails is no longer right about links. */
async function requireGithubOff(deps: LinksDeps, site: string) {
  if (await deps.githubIsOn(site)) refuseLinks("GITHUB_SIGN_IN_ON");
}

type Journal = Awaited<ReturnType<typeof openPaidJournal>>;

/** Another run or a sign-in had the same rows. Running again finishes it. */
const isBusy = (error: unknown) => [1062, 1205, 1213].includes(errno(error) ?? 0);

async function applyLinks(deps: LinksDeps, plan: LinksPlan, journal: Journal) {
  const tally = { removed: 0, moved: 0, added: 0, already: 0, skipped: 0, busy: 0 };
  const one = async (
    done: "removed" | "moved" | "added",
    change: Removal | Move | Addition,
    work: Promise<Outcome>,
  ) => {
    const outcome = await work.catch((error: unknown) => {
      if (isBusy(error)) return "busy" as const;
      throw error;
    });
    tally[outcome === "done" ? done : outcome] += 1;
    await journal.append({
      at: new Date(Date.now()).toISOString(),
      action: { removed: "remove", moved: "move", added: "add" }[done],
      outcome,
      userId: change.userId,
      github: change.github,
      why: "why" in change ? change.why : "decided",
      supportReference: "supportReference" in change ? change.supportReference : null,
      ...("from" in change ? { from: change.from } : {}),
    });
  };
  // First, so a GitHub account that moves is free, and nobody has two.
  await mapInOrder(plan.removals, (change) => one("removed", change, removeLink(deps, change)));
  // It can be turned on during a run. These two are what that would make wrong.
  await requireGithubOff(deps, plan.site);
  await mapInOrder(plan.moves, (change) => one("moved", change, moveLink(deps, change)));
  await requireGithubOff(deps, plan.site);
  await mapInOrder(plan.additions, (change) => one("added", change, addLink(deps, change)));
  return tally;
}

// --- Clearing one member's note ----------------------------------------------

/** The member's note, or null if they have none. The plan reads it unlocked,
 * so a read-only login can make one. */
async function clearableNote(deps: LinksDeps, userId: string, lock: boolean) {
  const row = await readMember(deps.db, userId, lock ? " FOR UPDATE" : "");
  if (!row) return refuseLinks("ACCOUNT_NOT_FOUND");
  if (isErasureSentinelUser(row)) return refuseLinks("ACCOUNT_ERASED");
  if (await isSuppressed(deps, row.email, lock ? " FOR SHARE" : ""))
    return refuseLinks("ADDRESS_SUPPRESSED");
  return row.banned ? refuseLinks("ACCOUNT_BANNED") : row.note;
}

export async function planClearNote(
  deps: LinksDeps,
  input: Draft & { readonly request: unknown },
): Promise<ClearPlan> {
  const request = clearRequestSchema.parse(input.request);
  const note = await clearableNote(deps, request.userId, false);
  if (note === null) return refuseLinks("NO_NOTE");
  return {
    format: "egghead-github-note-clear/v1",
    createdAt: new Date(input.now).toISOString(),
    target: deps.target,
    madeBy: input.madeBy,
    userId: request.userId,
    supportReference: request.supportReference,
    note,
  };
}

/** Take out this one key and keep every other. It gives back no link: GitHub
 * finds the member by the address they have verified there. */
async function clearNote(deps: LinksDeps, plan: ClearPlan) {
  const { db } = deps;
  return inTransaction(db, async () => {
    const note = await clearableNote(deps, plan.userId, true);
    if (note === null) return "already" as const;
    // They turned GitHub off again since. That one wasn't approved.
    if (note !== plan.note) return refuseLinks("CHANGED_SINCE");
    await db.query("UPDATE egghead_User SET fields = JSON_REMOVE(fields, ?) WHERE id = ?", [
      NOTE,
      plan.userId,
    ]);
    if ((await readMember(db, plan.userId, " FOR UPDATE"))?.note !== null)
      throw new Error("The note is still there");
    return "done" as const;
  });
}

// --- The command -------------------------------------------------------------

const required = (value: string | undefined) => value || refuseLinks("INPUT_INVALID");
/** A missing, open or malformed private file: say so, never what it holds. */
const usable = async <T>(work: () => Promise<T>) => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GithubLinksRefused) throw error;
    return refuseLinks("INPUT_INVALID");
  }
};
const loadJson = async (path: string): Promise<unknown> => JSON.parse(await readPaidPrivate(path));

export type Connect = (options: {
  database: string;
  branch: string;
  apply: boolean;
  /** Null when clearing a note, which works whether or not sign-in is on. */
  site: string | null;
}) => Promise<LinksDeps>;

export async function runGithubLinks(argv: string[], connect: Connect) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      rails: { type: "string" },
      decisions: { type: "string" },
      "clear-note": { type: "string" },
      "made-by": { type: "string" },
      plan: { type: "string" },
      apply: { type: "boolean", default: false },
      "expect-plan": { type: "string" },
      "approved-by": { type: "string" },
      "approval-message": { type: "string" },
      site: { type: "string" },
      receipt: { type: "string" },
      database: { type: "string" },
      branch: { type: "string" },
    },
  });
  const planPath = required(values.plan);
  const where = { database: required(values.database), branch: required(values.branch) };
  const drafting = [
    values.rails,
    values["clear-note"],
    values["made-by"],
    values.decisions,
    values.site,
  ];
  const applying = [
    values["expect-plan"],
    values["approved-by"],
    values["approval-message"],
    values.receipt,
  ];
  if ((values.apply ? drafting : applying).some((value) => value !== undefined))
    refuseLinks("INPUT_INVALID");

  if (!values.apply) {
    if (Boolean(values.rails) === Boolean(values["clear-note"])) refuseLinks("INPUT_INVALID");
    if ((values.decisions || values.site) && !values.rails) refuseLinks("INPUT_INVALID");
    const site = values.rails ? siteSchema.safeParse(values.site).data : "";
    if (site === undefined) return refuseLinks("INPUT_INVALID");
    const madeBy = personSchema.safeParse(values["made-by"]).data ?? refuseLinks("INPUT_INVALID");
    const draft = { madeBy, now: Date.now() };
    const request = values["clear-note"];
    const files = await usable(async () => ({
      request: request ? clearRequestSchema.parse(await loadJson(request)) : null,
      railsText: values.rails ? await readPaidPrivate(values.rails) : "",
      decisions: values.decisions
        ? decisionsSchema.parse(await loadJson(values.decisions))
        : { version: 1, decisions: [] },
    }));
    if (values.rails) await usable(async () => parseRailsExport(files.railsText));
    const deps = await connect({ ...where, apply: false, site: site || null });
    try {
      if (!files.request) await requireGithubOff(deps, site);
      const plan = files.request
        ? await planClearNote(deps, { ...draft, request: files.request })
        : await planGithubLinks(deps, { ...draft, ...files, site });
      await usable(() => writeBridgePrivate(planPath, planText(plan)));
      const planSha256 = bridgeHash(planText(plan));
      return plan.format === "egghead-github-links/v1"
        ? {
            mode: "dry-run",
            planSha256,
            remove: plan.removals.length,
            move: plan.moves.length,
            add: plan.additions.length,
            forAPerson: plan.people.length,
            counts: plan.counts,
          }
        : { mode: "dry-run", planSha256, clearNote: 1 };
    } finally {
      await deps.db.end();
    }
  }

  const plan = await usable(async () =>
    parsePlanText(await readPaidPrivate(planPath), values["expect-plan"]),
  );
  const approvedBy =
    personSchema.safeParse(values["approved-by"]).data ?? refuseLinks("INPUT_INVALID");
  const approvalMessage =
    messageSchema.safeParse(values["approval-message"]).data ?? refuseLinks("INPUT_INVALID");
  if (!isSecondPerson(plan.madeBy, approvedBy)) refuseLinks("SECOND_PERSON_REQUIRED");
  // A links plan is only as fresh as the Rails export it was made from.
  const readAt = plan.format === "egghead-github-links/v1" ? plan.railsTakenAt : plan.createdAt;
  if (!isFresh(readAt, Date.now())) refuseLinks("PLAN_EXPIRED");
  const receiptPath = required(values.receipt);
  const site = plan.format === "egghead-github-links/v1" ? plan.site : null;
  const deps = await connect({ ...where, apply: true, site });
  try {
    if (plan.target !== deps.target) refuseLinks("WRONG_DATABASE");
    if (site !== null) await requireGithubOff(deps, site);
    await deps.db.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const journal = await usable(() => openPaidJournal(receiptPath));
    try {
      // On disk before anything changes: whose plan this is, and who agreed.
      await journal.append({
        format: "egghead-github-links-receipt/v1",
        at: new Date(Date.now()).toISOString(),
        planSha256: bridgeHash(planText(plan)),
        planFormat: plan.format,
        madeBy: plan.madeBy,
        approvedBy,
        approvalMessage,
      });
      if (plan.format === "egghead-github-links/v1")
        return { mode: "apply", ...(await applyLinks(deps, plan, journal)) };
      const outcome = await clearNote(deps, plan).catch((error: unknown) =>
        isBusy(error) ? refuseLinks("TRY_AGAIN") : Promise.reject(error),
      );
      await journal.append({
        at: new Date(Date.now()).toISOString(),
        action: "clearNote",
        outcome,
        userId: plan.userId,
        note: plan.note,
        supportReference: plan.supportReference,
      });
      return { mode: "apply", clearNote: outcome };
    } finally {
      await journal.close();
    }
  } finally {
    await deps.db.end();
  }
}

/** The site's public list of ways to sign in. An answer that isn't that list
 * proves nothing, so it stops the run. */
export async function readGithubIsOn(site: string) {
  try {
    const response = await fetch(`${site}/api/auth/providers`, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const listed = z.record(z.string(), z.looseObject({ id: z.string() }));
    const ways = Object.keys(listed.parse(response.ok ? await response.json() : null));
    if (ways.length === 0) throw new Error("No way to sign in");
    return ways.includes("github");
  } catch {
    return refuseLinks("SITE_UNREADABLE");
  }
}

/** The operator's own database login, from the environment. */
export const connectFromEnvironment: Connect = async (options) => {
  const url = getDatabaseUrl();
  const safety = options.apply
    ? assertCommerceWritesAllowed(url)
    : assertDatabaseUrlForRuntime(url);
  if (safety.database !== options.database) refuseLinks("WRONG_DATABASE");
  // Another site with GitHub off says nothing about this database's own.
  if (
    safety.runtime === "production" &&
    options.site !== null &&
    !PRODUCTION_SITES.includes(options.site)
  )
    refuseLinks("WRONG_SITE");
  if (
    options.apply &&
    (process.env["EGGHEAD_GITHUB_LINKS_APPROVED"] !== "true" ||
      (process.env["EGGHEAD_DB_READ_ONLY"] ?? "").trim() !== "")
  )
    refuseLinks("APPROVAL_REQUIRED");
  const key = required(process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"]);
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(url));
  try {
    // Under the wrong key nobody looks suppressed. The erasure pass recorded
    // the right key's fingerprint.
    const [row] = await select(
      db,
      z.object({ fingerprint: z.string().nullable() }),
      "SELECT suppressionKeyFingerprint AS fingerprint FROM egghead_LegacyIdentityIndexLock WHERE id = 1",
      [],
    );
    if (row?.fingerprint !== (await suppressionKeyFingerprint(key))) refuseLinks("KEY_MISMATCH");
  } catch (error) {
    await db.end();
    throw error;
  }
  return {
    db,
    target: sourceFingerprint(url, key, options.branch),
    hash: (email) => suppressionHmac(email, key),
    githubIsOn: readGithubIsOn,
  };
};

/** Run it and print the outcome: counts and codes, never a member. Returns the
 * exit code, which is 1 while anything in the plan is still undone. */
export async function printGithubLinks(
  ...input: Parameters<typeof runGithubLinks>
): Promise<0 | 1> {
  try {
    const result = await runGithubLinks(...input);
    console.log(JSON.stringify(result));
    return "skipped" in result && result.skipped + result.busy > 0 ? 1 : 0;
  } catch (error) {
    // Codes only: a driver or a parser can quote an address.
    const code = error instanceof GithubLinksRefused ? error.code : "UNEXPECTED_FAILURE";
    console.error(JSON.stringify({ event: "github_links_refused", code }));
    if (code === "INPUT_INVALID" || error instanceof TypeError) console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printGithubLinks(process.argv.slice(2), connectFromEnvironment);
