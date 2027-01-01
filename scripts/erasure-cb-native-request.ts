// Reviewed direct erasure requests (Piston, 3n4r7w65kru5s and 3n4r7yccaduor).
//
// A person who only ever had a CourseBuilder account has no Rails erasure, so
// no Axiom event or custody receipt can certify one. Neither can one for a member
// from Rails who is deleted here before Rails deletes them. The desk reviews their
// direct request instead. This module owns that reviewed file, the suppression
// rows it adds, and the seam that lets an eligible request stand in for the
// missing erasure time. It never touches custody, Axiom or the Rails contract.
//
// Order of work, each step waiting on the one before:
// 1. Support verifies the person and cancels any live subscription.
// 2. The desk writes the canonical request file; Lockjaw pins its SHA.
// 3. A read-only preflight: the CB pass's dry run with `--native-preflight`
//    treats each request as a provisional tombstone and runs the full
//    eligibility, Stripe and activity checks (Sol r1).
// 4. `pnpm erasure:native-request --apply` checks that preflight receipt, then
//    adds each request's suppression row (source `cb_native_request`). It
//    writes nothing if any subject would hold, and names why, or if a recorded
//    email change since the preflight could mean someone else. Sign-in, signup
//    starts and fulfilment refuse the address from then on.
// 5. The CB pass runs as usual with `--native-requests` and the same pin.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import type { RowDataPacket } from "mysql2";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import {
  isRailsScrubbedEmail,
  isRailsScrubbedEmailOf,
} from "../apps/web/src/access/blocked-people";
import {
  assertDatabaseUrlForRuntime,
  getDatabaseUrl,
  mysqlConnectionOptionsFromUrl,
} from "../apps/web/src/db/local-docker";
import { date } from "./erasure-cb-date";
import { errorCode, refuse, sourceFingerprint } from "./erasure-cb-evidence";
import type { Column, RailsFacts } from "./erasure-cb-model";

/** The suppression `source` a native request writes. Rails loads use `rails_mailkick`. */
export const NATIVE_REQUEST_SOURCE = "cb_native_request";
/** The authority source a qualifying native subject carries in plans and receipts. */
export const NATIVE_REQUEST_AUTHORITY = "cb-native-request";
/** The single finding an ineligible request adds; the subject holds, others continue. */
export const NATIVE_REQUEST_INELIGIBLE = "NATIVE_REQUEST_INELIGIBLE";

const DELETED_IN_RAILS = "deleted-in-rails";

const hmacSchema = z.string().regex(/^[a-f0-9]{64}$/);
const nativeRequestSchema = z.strictObject({
  /** The address's suppression HMAC, never the address. */
  hmac: hmacSchema,
  /** When the person's own message arrived, copied from its received header and
   * converted to UTC. Never estimated, and never when it was filed. A date alone
   * means midnight UTC, so it must be the UTC date. Too late a time can erase
   * the address's new owner. At most milliseconds. */
  requestedAt: z.union([
    z.iso.date(),
    z.iso.datetime().refine((value) => !/\.\d{4,}Z$/.test(value)),
  ]),
  reviewer: z.string().trim().min(1).max(120),
  /** The desk's case reference; never an address, name or provider id. */
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  /**
   * How they showed that the account is theirs:
   * - `own-address`: they wrote from the account's address and answered there;
   * - `answered-mail`: they wrote from another one, and said yes to the deletion in
   *   their answer to a mail we sent to the account's address.
   * A sign-in proves nothing: the real member can sign in while somebody else asks.
   *
   * `deleted-in-rails`: nobody asked us. Rails deleted them, and their account came here
   * afterwards, with the scrambled address that was left. Only that address proves it.
   */
  provenBy: z.enum(["own-address", "answered-mail", DELETED_IN_RAILS]),
  /** The account came from Rails. Its own Rails id, never its address, says who it
   * is there. Left out, the run accepts only someone Rails never knew. */
  oldMember: z.literal(true).optional(),
  /** They have an account on the old site and none here. Only `erasure:old-site-only`
   * takes such a request: the pass works by accounts here. */
  onlyOnOldSite: z.literal(true).optional(),
  /** The exact account, when the address alone could mean someone else. */
  userId: z.string().min(1).max(255).optional(),
  /** With `userId` only: the HMAC of the address the person first asked about.
   * The run checks that the account had it when they asked. */
  askedHmac: hmacSchema.optional(),
});
export type NativeRequest = z.infer<typeof nativeRequestSchema>;
export const nativeRequestFileSchema = z.strictObject({
  version: z.literal(2),
  approval: z.string().trim().min(1).max(200),
  requests: z.array(nativeRequestSchema).min(1).max(100),
});
export type NativeRequestFile = z.infer<typeof nativeRequestFileSchema>;

/** The one accepted byte form: requests sorted by HMAC, compact JSON, one newline. */
export function canonicalNativeRequests(file: NativeRequestFile): string {
  const parsed = nativeRequestFileSchema.parse(file);
  return `${JSON.stringify({
    version: parsed.version,
    approval: parsed.approval,
    requests: parsed.requests
      .map((request) => ({
        hmac: request.hmac,
        requestedAt: request.requestedAt,
        reviewer: request.reviewer,
        supportReference: request.supportReference,
        provenBy: request.provenBy,
        // JSON leaves absent ones out.
        oldMember: request.oldMember,
        onlyOnOldSite: request.onlyOnOldSite,
        userId: request.userId,
        askedHmac: request.askedHmac,
      }))
      .toSorted((a, b) => a.hmac.localeCompare(b.hmac)),
  })}\n`;
}

/** SHA-256 of the exact bytes (a string is hashed as its UTF-8 bytes). */
export const nativeRequestSha = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** Strict UTF-8 without a BOM; anything else refuses rather than being repaired. */
export function decodeNativeRequestBytes(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return refuse("NATIVE_REQUEST_FILE_ENCODING");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refuse("NATIVE_REQUEST_FILE_ENCODING");
  }
}

/** A time of day with its seconds. Exact midnight is far more often a bare date
 * that something filled in than a message that arrived then. */
const isExactTime = (requestedAt: string) =>
  /T\d{2}:\d{2}:\d{2}/.test(requestedAt) && Date.parse(requestedAt) % 86_400_000 !== 0;

/** Strict and canonical: duplicate keys, reordering or reformatting all refuse.
 *
 * A request that names its account needs the time of day. Its proof is which
 * move came first after the request, and a bare date means midnight: a member
 * moved off an address that morning would look like they asked about it, when
 * the person who took the address next asked that afternoon.
 */
export function parseNativeRequests(bytes: string): NativeRequestFile {
  let file: NativeRequestFile;
  try {
    const parsed: unknown = JSON.parse(bytes);
    // It doesn't say how anybody proved their account.
    if (z.object({ version: z.literal(1) }).safeParse(parsed).success)
      return refuse("NATIVE_REQUEST_FILE_OLD_VERSION");
    file = nativeRequestFileSchema.parse(parsed);
  } catch (error) {
    return refuse(
      errorCode(error) === "NATIVE_REQUEST_FILE_OLD_VERSION"
        ? "NATIVE_REQUEST_FILE_OLD_VERSION"
        : "NATIVE_REQUEST_FILE_INVALID",
    );
  }
  if (new Set(file.requests.map((request) => request.hmac)).size !== file.requests.length)
    refuse("NATIVE_REQUEST_FILE_INVALID");
  // An account and the address it is claimed from only mean something together.
  if (file.requests.some(({ userId, askedHmac }) => (userId === undefined) !== !askedHmac))
    refuse("NATIVE_REQUEST_FILE_INVALID");
  if (
    file.requests.some(
      ({ onlyOnOldSite, oldMember, userId }) => onlyOnOldSite && (oldMember || userId),
    )
  )
    refuse("NATIVE_REQUEST_FILE_INVALID");
  // Nobody else can have such an address, and its account came from Rails.
  if (
    file.requests.some(
      ({ provenBy, oldMember, userId }) =>
        provenBy === DELETED_IN_RAILS && (!oldMember || userId !== undefined),
    )
  )
    refuse("NATIVE_REQUEST_FILE_INVALID");
  if (file.requests.some((request) => request.userId && !isExactTime(request.requestedAt)))
    refuse("NATIVE_REQUEST_TIME_REQUIRED");
  if (canonicalNativeRequests(file) !== bytes) refuse("NATIVE_REQUEST_FILE_NONCANONICAL");
  return file;
}

/** Reads and pins the file by the SHA of its exact bytes. */
export function readNativeRequests(path: string | undefined, expected: string | undefined) {
  if (!path || !expected) return refuse("NATIVE_REQUEST_PIN_REQUIRED");
  // Sol r1 B1: pin the raw bytes, then decode strictly and require canonical text.
  const raw = readFileSync(path);
  if (nativeRequestSha(raw) !== expected) refuse("NATIVE_REQUEST_PIN_REQUIRED");
  return { file: parseNativeRequests(decodeNativeRequestBytes(raw)), sha256: expected };
}

/** For the pass and its writer: somebody without an account here isn't theirs. */
export function readPassRequests(path: string | undefined, expected: string | undefined) {
  const requests = readNativeRequests(path, expected);
  if (requests.file.requests.some((request) => request.onlyOnOldSite))
    refuse("NATIVE_REQUEST_ONLY_ON_OLD_SITE");
  return requests;
}

/** The writer reads only these fields of the pass's preflight dry-run receipt. */
const preflightReceiptSchema = z.object({
  mode: z.literal("dry-run"),
  asOf: z.iso.datetime(),
  nativePreflight: z.literal(true),
  nativeRequestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  blockers: z.array(z.string()),
  targets: z.array(
    z.object({
      prefix: z.string().regex(/^[a-f0-9]{16}$/),
      group: z.string(),
      blockers: z.array(z.string()),
    }),
  ),
});
/**
 * Macroscope M2: the preflight must have read the database the writer is about
 * to write. The writer's `--confirm-database` must name its own URL's database,
 * and its URL must give the preflight's source fingerprint (host, port,
 * database, branch; not credentials). A staging preflight never authorizes a
 * production write.
 *
 * PlanetScale branch credentials share host, port and database, so the URL
 * can't tell branches apart (PR 177 fix r1, B1). The operator names the target
 * branch independently with `--confirm-branch`; it must equal the receipt's
 * branch, and the fingerprint is recomputed under the confirmed branch.
 */
export function checkPreflightSource(input: {
  receiptBytes: Uint8Array;
  databaseUrl: string;
  key: string;
  confirmDatabase: string;
  confirmBranch: string;
}): void {
  let receipt: { source: string; branch: string };
  try {
    receipt = z
      .object({ source: z.string().regex(/^[a-f0-9]{64}$/), branch: z.string().min(1) })
      .parse(JSON.parse(decodeNativeRequestBytes(input.receiptBytes)));
  } catch {
    return refuse("NATIVE_PREFLIGHT_RECEIPT_INVALID");
  }
  if (new URL(input.databaseUrl).pathname.slice(1) !== input.confirmDatabase)
    refuse("NATIVE_REQUEST_WRONG_DATABASE");
  if (receipt.branch !== input.confirmBranch) refuse("NATIVE_REQUEST_WRONG_BRANCH");
  if (sourceFingerprint(input.databaseUrl, input.key, input.confirmBranch) !== receipt.source)
    refuse("NATIVE_PREFLIGHT_SOURCE_MISMATCH");
}

/** How long a preflight stays usable: eligibility can change, so keep it short. */
export const NATIVE_PREFLIGHT_MAX_AGE_MS = 60 * 60 * 1000;
export type NativePreflightHold = {
  readonly supportReference: string;
  readonly prefix: string;
  readonly reason: string;
};

/**
 * Sol r1: the writer adds suppression only for subjects the pass would erase.
 * The preflight receipt must be the pass's own dry run under `--native-preflight`
 * for this exact request file, fresh, with no run-level blocker, and every
 * request must be a `delete` target with no blocker. Returns every subject
 * that would hold, with a value-free reason; the writer writes nothing then.
 */
export function checkNativePreflight(input: {
  receiptBytes: Uint8Array;
  receiptSha: string | undefined;
  requests: readonly NativeRequest[];
  requestSha: string;
  now: number;
}): NativePreflightHold[] {
  if (!input.receiptSha || nativeRequestSha(input.receiptBytes) !== input.receiptSha)
    return refuse("NATIVE_PREFLIGHT_PIN_REQUIRED");
  let receipt: z.infer<typeof preflightReceiptSchema>;
  try {
    receipt = preflightReceiptSchema.parse(
      JSON.parse(decodeNativeRequestBytes(input.receiptBytes)),
    );
  } catch {
    return refuse("NATIVE_PREFLIGHT_RECEIPT_INVALID");
  }
  if (receipt.nativeRequestSha256 !== input.requestSha) refuse("NATIVE_PREFLIGHT_FILE_MISMATCH");
  const age = input.now - Date.parse(receipt.asOf);
  if (age < 0 || age > NATIVE_PREFLIGHT_MAX_AGE_MS) refuse("NATIVE_PREFLIGHT_EXPIRED");
  if (receipt.blockers.length) refuse("NATIVE_PREFLIGHT_RUN_BLOCKED");
  return input.requests.flatMap((request) => {
    const prefix = request.hmac.slice(0, 16);
    const targets = receipt.targets.filter((target) => target.prefix === prefix);
    const target = targets[0];
    const reason =
      targets.length !== 1 || !target
        ? "NO_SINGLE_TARGET"
        : [
            target.group === "delete" ? null : `GROUP:${target.group}`,
            target.blockers.length ? `BLOCKED:${target.blockers.toSorted().join(",")}` : null,
          ]
            .filter((part) => part !== null)
            .join(";");
    return reason ? [{ supportReference: request.supportReference, prefix, reason }] : [];
  });
}

/** A request's moment as epoch ms; date-only is midnight UTC. */
export function requestedAtMs(request: NativeRequest): number {
  return Date.parse(request.requestedAt);
}

/** True only when Rails has no trace of this subject at all. The model still
 * checks the CB side (no Rails binding on the user, what happens to any other
 * account's index row, the suppression row's source).
 *
 * The exporter's `coverage` is `complete` only for exactly one Rails user, so a
 * subject with none is always `partial`; and `resolvedRailsUserId` is null for
 * none or several. Only `railsUserCount === 0` proves none, so it is required,
 * and `partial` is accepted only then. `preAxiomReadComplete` says that the
 * exporter read everything. Evidence without either never qualifies. */
export function railsNeverKnew(rail: RailsFacts | undefined): boolean {
  return (
    rail !== undefined &&
    rail.railsUserCount === 0 &&
    rail.preAxiomReadComplete === true &&
    (rail.coverage === "complete" || rail.coverage === "partial") &&
    rail.erasureAt === null &&
    rail.authoritySource === undefined &&
    rail.authorityConflict !== true &&
    rail.custodyUnresolvedUpperBound !== true &&
    (rail.preAxiomBindings?.length ?? 0) === 0 &&
    (rail.preAxiomUnresolvedBindings ?? 0) === 0 &&
    (rail.resolvedRailsUserId ?? null) === null &&
    rail.userCreatedAt === null &&
    rail.lastSignInAt === null &&
    rail.importedAt === null &&
    rail.customerIds.length === 0 &&
    (rail.subscriptionIds?.length ?? 0) === 0 &&
    rail.subscriptions.length === 0 &&
    rail.purchases.length === 0
  );
}

/** Somebody an operator moved off `former`, by hash, and the address they have now. */
export type MovedMember = {
  readonly former: string;
  readonly now: string;
  readonly railsUserId: string;
  /** The address they left was opened to somebody else. */
  readonly released: boolean;
};

/** What Rails says about somebody it never knew. */
const UNKNOWN_TO_RAILS: RailsFacts = {
  coverage: "partial",
  railsUserCount: 0,
  resolvedRailsUserId: null,
  preAxiomReadComplete: true,
  preAxiomLiveSubscriptions: 0,
  preAxiomUnresolvedBindings: 0,
  preAxiomBindings: [],
  authorityConflict: false,
  custodyUnresolvedUpperBound: false,
  erasureAt: null,
  userCreatedAt: null,
  lastSignInAt: null,
  importedAt: null,
  customerIds: [],
  subscriptionIds: [],
  subscriptions: [],
  purchases: [],
};

/** These facts are one Rails account's, whole and unmixed. Returns its id. */
export function onlyRailsAccount(rail: RailsFacts): string | null {
  const id = rail.resolvedRailsUserId ?? null;
  return id !== null &&
    rail.railsUserCount === 1 &&
    rail.coverage === "complete" &&
    rail.authorityConflict !== true &&
    rail.custodyUnresolvedUpperBound !== true &&
    rail.newerRailsAccounts === undefined &&
    rail.preAxiomUnresolvedBindings === 0 &&
    rail.preAxiomBindings?.every((binding) => binding.railsUserId === id) === true
    ? id
    : null;
}

/** Whose deletion or account this evidence is about. Once a newer account has the
 * address, the exporter resolves nobody and names the deleted one apart. */
export const railsIdOfFacts = (rail: RailsFacts | undefined): string | null =>
  rail?.ownRailsUserId ?? rail?.resolvedRailsUserId ?? null;

/** What one account's facts say about its deletion and its plans. */
const deletionAndPlans = (facts: RailsFacts) =>
  JSON.stringify([
    facts.erasureAt,
    facts.subscriptions.map(({ createdAt, live }) => `${createdAt} ${live}`).toSorted(),
    (facts.subscriptionIds ?? []).toSorted(),
    facts.customerIds.toSorted(),
  ]);

const loginIsHere = (facts: RailsFacts) => facts.loginAtAddress === true;

/** One account's facts from more than one address: Rails can have the login at one
 * and a contact at another. The login's count, if both say the same. */
function oneSetOf(found: readonly RailsFacts[]): RailsFacts | undefined {
  if (found.length < 2) return found[0];
  return found.filter(loginIsHere).length === 1 && new Set(found.map(deletionAndPlans)).size === 1
    ? found.find(loginIsHere)
    : undefined;
}

/** If Rails deleted them itself, that deletion is the authority, not a request. */
const notDeleted = (facts: RailsFacts | undefined) =>
  facts?.erasureAt === null ? facts : undefined;

/**
 * The Rails facts that are this person's, or undefined if that isn't certain.
 *
 * Evidence comes by address, and Rails never hears of a change an operator made
 * here. So a moved member's facts stand under an address they left, and whoever
 * has that address now would get them: the wrong plan would hold them, and the
 * wrong Rails id would be deleted with them.
 */
function railsFactsOf(
  request: Pick<NativeRequest, "hmac" | "oldMember">,
  input: {
    readonly rails: ReadonlyMap<string, RailsFacts>;
    readonly moved: readonly MovedMember[];
    readonly deleted: ReadonlySet<string>;
    readonly listed: ReadonlyMap<string, string>;
  },
): RailsFacts | undefined {
  const { rails, moved } = input;
  const rail = rails.get(request.hmac);
  if (!rail) return undefined;
  const id = onlyRailsAccount(rail);
  // Rails has nobody here, or somebody else whose rows are settled apart from this
  // person: they left this address and it was released, they are deleted already and
  // the record of their move went with them, or the index has them right here, and then
  // erasure-cb-shared-address.ts says what becomes of them.
  const nothingHere =
    railsNeverKnew(rail) ||
    (id !== null &&
      (input.deleted.has(id) ||
        input.listed.get(request.hmac) === id ||
        moved.some(
          (member) =>
            member.released && member.former === request.hmac && member.railsUserId === id,
        )));
  if (!request.oldMember) {
    if (railsNeverKnew(rail)) return rail;
    return nothingHere ? UNKNOWN_TO_RAILS : undefined;
  }
  const theirs = moved.filter((member) => member.now === request.hmac);
  const [own, ...others] = new Set(theirs.map((member) => member.railsUserId));
  if (own === undefined) return id === null ? undefined : notDeleted(rail);
  // They moved here, so the facts at this address can be somebody else's. Their own
  // are the ones with their own Rails id, wherever Rails still has them.
  if (others.length || (id !== own && !nothingHere)) return undefined;
  const facts = [
    ...new Set([request.hmac, ...theirs.map((member) => member.former)].map((at) => rails.get(at))),
  ].flatMap((found) => (found && onlyRailsAccount(found) === own ? [found] : []));
  return notDeleted(oneSetOf(facts));
}

/**
 * Refuses the file if an address can't carry what its request says. Only the scrambled
 * address of their own Rails account proves that Rails deleted them. The other way round,
 * nobody can write to us from a scrambled one, or answer a mail there.
 */
function refuseUnproven(
  { provenBy }: Pick<NativeRequest, "provenBy">,
  facts: RailsFacts | undefined,
  addresses: readonly string[],
): void {
  const railsUserId = facts?.resolvedRailsUserId;
  const wrong =
    provenBy === DELETED_IN_RAILS
      ? !addresses.length ||
        // Whose it is stays open if Rails doesn't say. Then they hold.
        addresses.some((address) =>
          railsUserId
            ? !isRailsScrubbedEmailOf(address, railsUserId)
            : !isRailsScrubbedEmail(address),
        )
      : addresses.some(isRailsScrubbedEmail);
  if (wrong) refuse("NATIVE_REQUEST_PROOF_WRONG_FOR_ADDRESS");
}

/**
 * For somebody Rails had deleted before they came here, whether a plan is over that Rails
 * still calls running. Rails often never heard of the end, and nobody can tell it any more.
 * So the kept file's rule counts: a plan with an id at Stripe is Stripe's to answer, and any
 * other runs until the time it was paid for, or without one for good.
 */
export function isOverWithoutRails(
  plan: RailsFacts["subscriptions"][number],
  input: {
    readonly asOf: number;
    /** Stripe answered for every id it was asked about, and no plan runs. */
    readonly noneRunsAtStripe: boolean;
    readonly askedAtStripe: readonly string[];
  },
): boolean {
  if (plan.stripeId === undefined) return false;
  if (plan.stripeId !== null)
    return input.noneRunsAtStripe && input.askedAtStripe.includes(plan.stripeId);
  return (date(plan.paidUntil) ?? Infinity) <= input.asOf;
}

/**
 * Lets each eligible request supply its subject's erasure time: the request
 * moment becomes `erasureAt`, so Stripe evidence and activity checks use it as
 * the boundary, and the authority source is `cb-native-request`.
 *
 * Refuses the run when a request names no selected candidate or carries an
 * impossible date, since the reviewed file and the run disagree. An ineligible
 * subject only holds, with `NATIVE_REQUEST_INELIGIBLE`, and others continue.
 */
export function applyNativeRequests(input: {
  requests: readonly NativeRequest[];
  rails: ReadonlyMap<string, RailsFacts>;
  candidates: ReadonlySet<string>;
  moved?: readonly MovedMember[];
  /** Rails ids with a deletion mark. */
  deleted?: ReadonlySet<string>;
  /** By request: the Rails id its facts name, if the sign-up index has it there too. */
  listed?: ReadonlyMap<string, string>;
  /** The addresses found here under this hash, as they are written. */
  addressesAt: (hmac: string) => readonly string[];
  asOf: number;
}): { rails: Map<string, RailsFacts>; findings: Map<string, string[]> } {
  const rails = new Map(input.rails);
  const findings = new Map<string, string[]>();
  for (const request of input.requests) {
    if (!input.candidates.has(request.hmac)) refuse("NATIVE_REQUEST_SUBJECT_NOT_DISCOVERED");
    const at = requestedAtMs(request);
    if (!Number.isFinite(at) || at > input.asOf) refuse("NATIVE_REQUEST_DATE_INVALID");
    const addresses = input.addressesAt(request.hmac);
    refuseUnproven(request, input.rails.get(request.hmac), addresses);
    const rail = railsFactsOf(request, {
      rails: input.rails,
      moved: input.moved ?? [],
      deleted: input.deleted ?? new Set(),
      listed: input.listed ?? new Map(),
    });
    // The facts can be others than the ones at this address: a member an operator moved here
    // has their own under the address they left. So Rails has to have that same account at
    // this address, and the address has to be the one it left behind for it.
    const railsUserId = rail?.resolvedRailsUserId;
    const theirs =
      request.provenBy !== DELETED_IN_RAILS ||
      (typeof railsUserId === "string" &&
        input.rails.get(request.hmac)?.resolvedRailsUserId === railsUserId &&
        addresses.every((address) => isRailsScrubbedEmailOf(address, railsUserId)));
    if (!rail || !theirs) {
      findings.set(request.hmac, [NATIVE_REQUEST_INELIGIBLE]);
      continue;
    }
    rails.set(request.hmac, {
      ...rail,
      // The exporter's `partial` here only means "not exactly one user"; with a
      // count of zero, Rails holds no user and so no Rails money to miss. An old
      // member's facts are complete already.
      coverage: "complete",
      erasureAt: new Date(at).toISOString(),
      authoritySource: NATIVE_REQUEST_AUTHORITY,
    });
  }
  return { rails, findings };
}

const recordedMoves = z.array(
  z.object({
    userId: z.string(),
    oldHmac: hmacSchema,
    newHmac: hmacSchema,
    state: z.string(),
    // DATETIME holds UTC.
    movedAt: z.string().transform((text) => Date.parse(`${text.replace(" ", "T")}Z`)),
  }),
);
type RecordedMove = z.infer<typeof recordedMoves>[number];

const UNDONE: ReadonlySet<string> = new Set(["undo_pending", "undone"]);

const marks = (values: readonly string[]) => values.map(() => "?").join(", ");

/** At the same moment, or at an unreadable one, counts as since. */
const movedSince = (move: RecordedMove, requestedAt: string) =>
  !(move.movedAt < Date.parse(requestedAt));

const touches = (move: RecordedMove, hmac: string) =>
  move.oldHmac === hmac || move.newHmac === hmac;

/** The undo of this change is on record: the same member, the other way, later.
 * Someone can make one change twice and undo both, so each undone change needs
 * a move back of its own: from this one on, there must be as many as undos. */
function cameBack(undone: RecordedMove, moves: readonly RecordedMove[]) {
  const own = moves.filter((move) => move.userId === undone.userId);
  const back = own.filter(
    (move) =>
      move.state === "moved_back" &&
      move.oldHmac === undone.newHmac &&
      move.newHmac === undone.oldHmac &&
      move.movedAt >= undone.movedAt,
  );
  const undos = own.filter(
    (move) =>
      UNDONE.has(move.state) &&
      move.oldHmac === undone.oldHmac &&
      move.newHmac === undone.newHmac &&
      !(move.movedAt < undone.movedAt),
  );
  return back.length >= undos.length;
}

/**
 * Refuses a request that could mean someone other than who has its address now
 * (egghead_MemberEmailChange). The pass finds people by the address they have
 * now, and addresses are reassigned, so it must not guess:
 * - nobody has the address now: the request could be from its former owner;
 * - the address was opened to someone new (`released`), and the request names no
 *   account: the one who left can still ask from it, or about it. Support says
 *   which of the two it is, so the new owner's request needs their account id;
 * - another member left it after the request was made: the request is that
 *   member's, and the pass would erase the new owner;
 * - anyone was moved onto it after the request was made: whoever has it now
 *   got it then or later, so they can't be who asked. The one moved need not
 *   have it still, because emails also change in ways nobody records;
 * - an undone change to or from it, or to or from the address first asked
 *   about, has no `moved_back` row: the record is incomplete, and nothing says
 *   when the member came back.
 * A change at the moment of the request counts as after it. A request made
 * after those changes is the new owner's, and carries on. The desk
 * reviews a refusal and files again under the member's current address with
 * their account id (docs/runbooks/erasure-cb-pass.md).
 *
 * That account must exist and be the only one with the address, and it must
 * have had the address first asked about when the request was made. Its first
 * move since then says so: that move must be off that address. Without one, the
 * account must be asking about the address it has now, and that address must have
 * been opened again; the pass holds an account made after the request. No other
 * member may have moved off or onto that address since the request either,
 * because then it was theirs for part of that time. Naming the account answers for its
 * own changes only: another member's move to or from the address it has now,
 * after the request, still refuses. Without an id, two accounts on one address are
 * never erased together: resolveHolds holds both (SHARED_TOMBSTONE_HMAC).
 *
 * It knows only the changes operators recorded, so it doesn't replace Support's
 * check. They also confirm, some other way, that the account is the person's who
 * asked.
 *
 * `lock` reads the newest committed rows, and holds back new ones until the
 * caller's transaction ends.
 */
export async function refuseWrongAccount(
  db: Pick<Connection, "execute">,
  columns: readonly Pick<Column, "table">[],
  requests: readonly Pick<NativeRequest, "hmac" | "requestedAt" | "userId" | "askedHmac">[],
  accounts: ReadonlyMap<string, { readonly hmac: string }>,
  lock: "" | " FOR SHARE" = "",
): Promise<void> {
  const holders = (hmac: string) =>
    [...accounts].filter(([, account]) => account.hmac === hmac).map(([id]) => id);
  for (const { userId, hmac } of requests) {
    if (userId === undefined) continue;
    const [only, ...others] = holders(hmac);
    if (only !== userId || others.length) refuse("NATIVE_REQUEST_ACCOUNT_MISMATCH");
  }
  const table = "egghead_MemberEmailChange";
  const named = requests.flatMap((request) => request.userId ?? []);
  if (!requests.length) return;
  // Before the reviewed DDL there are no recorded moves, so nothing to prove one.
  if (!columns.some((column) => column.table === table)) {
    if (named.length) refuse("NATIVE_REQUEST_ACCOUNT_UNPROVEN");
    return;
  }
  const hashes = requests.flatMap(({ hmac, askedHmac }) =>
    askedHmac ? [hmac, askedHmac] : [hmac],
  );
  // `newHmac` has no index. Only an operator adds rows, so a scan is cheap.
  const [raw] = await db.execute<RowDataPacket[]>(
    `SELECT userId, oldHmac, newHmac, state, CAST(createdAt AS CHAR) AS movedAt FROM ${table} WHERE oldHmac IN (${marks(hashes)}) OR newHmac IN (${marks(hashes)})${named.length ? ` OR userId IN (${marks(named)})` : ""}${lock}`,
    [...hashes, ...hashes, ...named],
  );
  const moves = recordedMoves.parse(raw);
  const undone = moves.filter((move) => UNDONE.has(move.state));
  const incomplete = undone.filter((move) => !cameBack(move, moves));
  const unclear = requests.some(({ hmac, requestedAt, userId, askedHmac }) => {
    if (incomplete.some((move) => touches(move, hmac) || touches(move, askedHmac ?? hmac)))
      return true;
    const nobody = holders(hmac).length === 0;
    return moves.some((move) => {
      if (userId === undefined && move.state === "released" && move.oldHmac === hmac) return true;
      // An undone change says nothing by itself: its `moved_back` row has the time.
      if (move.userId === userId || UNDONE.has(move.state)) return false;
      const since = movedSince(move, requestedAt);
      return (move.oldHmac === hmac && (since || nobody)) || (move.newHmac === hmac && since);
    });
  });
  if (unclear) refuse("NATIVE_REQUEST_FORMER_ADDRESS");
  for (const { hmac, requestedAt, userId, askedHmac } of requests) {
    if (userId === undefined) continue;
    // Whoever else had the address asked about since then may be who asked.
    // Undone changes count here too: that member did have it for a while.
    if (
      moves.some(
        (move) =>
          move.userId !== userId &&
          askedHmac !== undefined &&
          touches(move, askedHmac) &&
          movedSince(move, requestedAt),
      )
    )
      refuse("NATIVE_REQUEST_ACCOUNT_UNPROVEN");
    // Undone changes count here: the member really was away until the undo.
    const own = moves.filter((move) => move.userId === userId && movedSince(move, requestedAt));
    // Asked from the address they still have, which was opened to them.
    const opened = moves.some((move) => move.state === "released" && move.oldHmac === askedHmac);
    if (opened && askedHmac === hmac && !own.length) continue;
    const first = Math.min(...own.map((move) => move.movedAt));
    // Nothing since, a tie or an unreadable date proves nothing.
    const had = own.filter((move) => move.movedAt === first).map((move) => move.oldHmac);
    if (!(first > Date.parse(requestedAt)) || had.length !== 1 || had[0] !== askedHmac)
      refuse("NATIVE_REQUEST_ACCOUNT_UNPROVEN");
  }
}

const suppressionRows = z.array(
  z.strictObject({
    hmac: hmacSchema,
    source: z.string(),
    liftedAt: z.union([z.date(), z.string()]).nullable(),
  }),
);

/**
 * The accounts the preflight's answer still rests on. It found exactly one
 * account at each request's address, within the hour. An account a request
 * names is read again, because its own later move doesn't count against it in
 * refuseWrongAccount. For the rest, a recorded move since then does. That it's
 * the only one there is left to the preflight and the pass.
 */
async function accountsNow(
  db: Pick<Connection, "execute">,
  requests: readonly Pick<NativeRequest, "hmac" | "userId">[],
  key: string,
) {
  const accounts = new Map(
    requests.flatMap(({ hmac, userId }) =>
      userId === undefined ? [[`preflight:${hmac}`, { hmac }] as const] : [],
    ),
  );
  const named = requests.flatMap((request) => request.userId ?? []);
  if (!named.length) return accounts;
  const [raw] = await db.execute<RowDataPacket[]>(
    `SELECT id, email FROM egghead_User WHERE id IN (${marks(named)}) FOR SHARE`,
    named,
  );
  const users = z.array(z.object({ id: z.string(), email: z.string() })).parse(raw);
  const hashed = await Promise.all(
    users.map(async ({ id, email }) => [id, { hmac: await suppressionHmac(email, key) }] as const),
  );
  return new Map([...accounts, ...hashed]);
}

/**
 * Adds one suppression row per request, in the caller's transaction.
 *
 * Then it checks the recorded email changes again, because one can land after
 * the preflight. Rows first: a change to or from an address suppressed here
 * holds its hash until it commits, so the check sees it, and one that starts
 * later sees the rows and refuses. `askedHmac` gets no row, so a change that
 * touches only the address first asked about can still land just after this:
 * the pass checks again. A refusal here must roll the rows back.
 *
 * Any existing row for a request's HMAC refuses the whole batch, lifted or
 * not: an existing row means Rails, or an earlier request, already owns the
 * subject, and a lifted one needs the shared re-arm operation, never an upsert
 * (docs/runbooks/erasure-cb-pass.md). Reads back every new row.
 */
export async function appendNativeSuppressions(
  db: Pick<Connection, "execute">,
  requests: readonly Pick<NativeRequest, "hmac" | "requestedAt" | "userId" | "askedHmac">[],
  key: string,
): Promise<{ written: number }> {
  const hmacs = requests.map((request) => request.hmac);
  z.array(hmacSchema).min(1).max(100).parse(hmacs);
  if (new Set(hmacs).size !== hmacs.length) refuse("NATIVE_REQUEST_FILE_INVALID");
  const placeholders = hmacs.map(() => "?").join(", ");
  const [existing] = await db.execute<RowDataPacket[]>(
    `SELECT hmac FROM egghead_ErasureSuppression WHERE hmac IN (${placeholders}) FOR UPDATE`,
    [...hmacs],
  );
  if (existing.length) refuse("NATIVE_REQUEST_ALREADY_SUPPRESSED");
  await db.execute(
    `INSERT INTO egghead_ErasureSuppression (hmac, source) VALUES ${hmacs.map(() => `(?, '${NATIVE_REQUEST_SOURCE}')`).join(", ")}`,
    [...hmacs],
  );
  const [columns] = await db.execute<RowDataPacket[]>(
    "SELECT TABLE_NAME AS `table` FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'egghead_MemberEmailChange'",
  );
  await refuseWrongAccount(
    db,
    z.array(z.object({ table: z.string() })).parse(columns),
    requests,
    await accountsNow(db, requests, key),
    " FOR SHARE",
  );
  const [raw] = await db.execute<RowDataPacket[]>(
    `SELECT hmac, source, liftedAt FROM egghead_ErasureSuppression WHERE hmac IN (${placeholders})`,
    [...hmacs],
  );
  const rows = suppressionRows.parse(raw);
  if (
    rows.length !== hmacs.length ||
    rows.some(
      (row) =>
        !hmacs.includes(row.hmac) || row.source !== NATIVE_REQUEST_SOURCE || row.liftedAt !== null,
    )
  )
    refuse("NATIVE_REQUEST_READBACK_FAILED");
  return { written: rows.length };
}

async function main() {
  const { values } = parseArgs({
    options: {
      requests: { type: "string" },
      "requests-sha": { type: "string" },
      apply: { type: "boolean", default: false },
      "confirm-database": { type: "string" },
      "confirm-branch": { type: "string" },
      preflight: { type: "string" },
      "preflight-sha": { type: "string" },
    },
  });
  // Macroscope M3: any read-only mode (`session`, `guard`, or a value the app
  // would reject) means this process must not write. Checked before anything else.
  if (values.apply && (process.env["EGGHEAD_DB_READ_ONLY"] ?? "").trim() !== "")
    refuse("NATIVE_REQUEST_READ_ONLY");
  const { file, sha256 } = readPassRequests(values.requests, values["requests-sha"]);
  const hmacs = file.requests.map((request) => request.hmac);
  // Sol r1: eligibility first, read-only. Without a passing preflight, write nothing.
  const preflightBytes = values.preflight ? readFileSync(values.preflight) : null;
  if (values.apply || preflightBytes) {
    if (!preflightBytes) refuse("NATIVE_PREFLIGHT_PIN_REQUIRED");
    const holds = checkNativePreflight({
      receiptBytes: preflightBytes,
      receiptSha: values["preflight-sha"],
      requests: file.requests,
      requestSha: sha256,
      now: Date.now(),
    });
    if (holds.length) {
      console.error(JSON.stringify({ event: "native_request_would_hold", holds }));
      refuse("NATIVE_REQUEST_WOULD_HOLD");
    }
  }
  if (!values.apply) {
    console.info(JSON.stringify({ mode: "dry-run", requests: hmacs.length, sha256, writes: 0 }));
    return;
  }
  if (
    process.env["EGGHEAD_ERASURE_NATIVE_REQUEST_APPROVED"] !== "true" ||
    !values["confirm-database"]
  )
    refuse("NATIVE_REQUEST_APPROVAL_REQUIRED");
  const confirmDatabase = values["confirm-database"];
  const confirmBranch = values["confirm-branch"];
  if (!confirmBranch) refuse("NATIVE_REQUEST_BRANCH_REQUIRED");
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  if (!key) refuse("NATIVE_REQUEST_KEY_REQUIRED");
  if (!preflightBytes) refuse("NATIVE_PREFLIGHT_PIN_REQUIRED");
  const databaseUrl = getDatabaseUrl();
  // The same operator-only maintenance capability as the Rails suppression load.
  assertDatabaseUrlForRuntime(databaseUrl);
  checkPreflightSource({
    receiptBytes: preflightBytes,
    databaseUrl,
    key,
    confirmDatabase,
    confirmBranch,
  });
  const db = await mysql.createConnection(mysqlConnectionOptionsFromUrl(databaseUrl));
  try {
    const [identity] = await db.query<RowDataPacket[]>("SELECT DATABASE() AS databaseName");
    if (identity[0]?.["databaseName"] !== confirmDatabase) refuse("NATIVE_REQUEST_WRONG_DATABASE");
    await db.beginTransaction();
    const result = await appendNativeSuppressions(db, file.requests, key);
    await db.commit();
    console.info(JSON.stringify({ mode: "apply", ...result, sha256 }));
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    // Codes only: never SQL, parameters, rows or credentials.
    console.error(JSON.stringify({ event: "native_request_refused", code: errorCode(error) }));
    process.exitCode = 1;
  });
}
