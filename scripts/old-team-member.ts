#!/usr/bin/env node
// Add one person to a team the old site bills, or take one out, or undo that.
// Dry run unless `--apply`. Steps and refusals: docs/runbooks/old-team-member.md.
//
// It reads Stripe and writes only our database, in one transaction:
//   - Adding gives the person's membership row of the team its seat flag. The team's own
//     grant then opens everything, and the grant writer keeps that one's dates.
//   - Taking out clears the flag and closes their own grants from this team, both or
//     neither. A plan of their own, or a course they bought, stays.
// The row keeps a mark, so a later import leaves this person alone (old-team-mark.ts).
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isEggheadSubscription } from "@egghead/core/egghead-tenant";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { finalOwner, ownerAt, readOwnerMarker } from "@egghead/core/owner-timeline";
import { drizzle } from "drizzle-orm/mysql2";
import type { Connection } from "mysql2/promise";
import { z } from "zod";
import { canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import {
  changedByHand,
  OLD_TEAM_MARK,
  OLD_TEAM_MEMBER_SOURCE,
  oldTeamMarkSchema,
  type OldTeamMark,
} from "../apps/web/src/access/old-team-mark";
import { parseBetaAuthEmail } from "../apps/web/src/coursebuilder/beta-auth-email-identity";
import * as schema from "../apps/web/src/db/schema";
import {
  mysqlSignupRouteReaders,
  readIndex,
  resolvePaidSignupRoute,
  SignupRouteReadFailed,
  type SignupRoute,
} from "../apps/web/src/signup/signup-route";
import { isAsciiEmail } from "../apps/web/src/signup/stored-email";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
} from "../apps/web/src/subscriptions/access";
import { IMPORTED_GRANT_SOURCE } from "../apps/web/src/subscriptions/grants/policy";
import { renewalRecipient } from "../apps/web/src/subscriptions/renewal/recipient";
import { isLockConflict, type Transaction } from "../apps/web/src/subscriptions/store";
import { handoverState } from "../apps/web/src/subscriptions/team-contracts";
import { claimTeamInviteSeat } from "../apps/web/src/subscriptions/team-invite-claim";
import { readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { connectFromEnvironment, type ChangeDeps } from "./member-email-change";
import { checkMarketingList } from "./member-email-change-marketing";
import { EmailChangeRefused } from "./member-email-change-model";
import {
  draftPlan,
  givesSeat,
  isDone,
  judge,
  OLD_SITE_NOTE,
  oldTeamReceiptSchema,
  oldTeamRequestSchema,
  OldTeamRefused,
  parsePlanText,
  PLAN_MAX_AGE_MS,
  planSha256,
  planText,
  RECEIPT_FORMAT,
  refuse,
  requestSha256,
  sameAddress,
  whyFull,
  type OldTeamPlan,
  type OldTeamReceipt,
  type OldTeamRequest,
  type PersonFacts,
  type SeatFacts,
  type StripeFacts,
  type TeamFacts,
} from "./old-team-member-model";

const HELP =
  "usage: old-team:member (--request <file> | --undo <receipt>) --plan <file> --database <name> --branch <name> [--apply --expect-plan <sha256> --receipt <file>]";
export const APPROVAL = "EGGHEAD_OLD_TEAM_MEMBER_APPROVED";
/** What a closed grant says about who closed it, where the import names itself. */
const CLOSED_BY = "old_team_member";

export async function select<Row>(
  db: Connection,
  row: z.ZodType<Row>,
  sql: string,
  values: readonly string[],
) {
  const [rows] = await db.query(sql, [...values]);
  return z.array(row).parse(rows);
}
export const json = z.preprocess(
  (value) => (typeof value === "string" ? JSON.parse(value) : (value ?? {})),
  z.record(z.string(), z.unknown()),
);
const flagged = (value: unknown) => value === true || value === "true";
const text = (value: unknown) => (typeof value === "string" ? value : null);
const places = (values: readonly unknown[]) => values.map(() => "?").join(", ");

// --- Stripe -----------------------------------------------------------------

type StripeAnswer = StripeFacts & { readonly customerId: string; readonly movedOver: boolean };

/** The team's plan, how many people it pays for, and who owns its customer. */
async function readStripe(deps: ChangeDeps, request: OldTeamRequest): Promise<StripeAnswer> {
  const { stripe, live } = deps;
  const plan = await stripe.subscriptions
    .retrieve(request.stripeSubscriptionId)
    .catch((error: unknown) =>
      z.object({ code: z.literal("resource_missing") }).safeParse(error).success
        ? refuse("TEAM_NOT_FOUND")
        : refuse("STRIPE_FAILED"),
    );
  const customerId = typeof plan.customer === "string" ? plan.customer : plan.customer.id;
  const customer = await stripe.customers.retrieve(customerId).catch(() => refuse("STRIPE_FAILED"));
  const [item, ...more] = plan.items.data;
  const paid = item?.quantity;
  if (
    plan.id !== request.stripeSubscriptionId ||
    plan.livemode !== live ||
    customer.deleted ||
    plan.items.has_more ||
    !item ||
    more.length > 0 ||
    !paid ||
    !isEggheadSubscription({ items: { data: [item] } }, plan.metadata)
  )
    return refuse("STRIPE_UNCLEAR");
  const marker = readOwnerMarker(customer.metadata);
  if (marker.source === "unrecognized" || marker.mirrorMismatch) return refuse("STRIPE_UNCLEAR");
  return {
    customerId,
    paid,
    running: CURRENT_SUBSCRIPTION_STATUSES.includes(plan.status),
    // A move that's planned counts too: its list of people is made before it happens.
    movedOver:
      ownerAt(marker.timeline, Math.floor(Date.now() / 1000)) === "cb" ||
      finalOwner(marker.timeline) === "cb",
  };
}

// --- The database -----------------------------------------------------------

const memberRow = z.object({ id: z.string(), userId: z.string(), fields: json });
type MemberRow = z.infer<typeof memberRow>;

function seatOf(row: MemberRow): SeatFacts {
  const mark = row.fields[OLD_TEAM_MARK] ?? null;
  const parsed = oldTeamMarkSchema.nullable().safeParse(mark);
  return {
    membershipId: row.id,
    onTeam: flagged(row.fields["hasAccountMemberRole"]),
    isOwner: flagged(row.fields["hasAccountOwnerRole"]),
    mark: parsed.success ? parsed.data : refuse("TEAM_RECORDS_DISAGREE"),
  };
}

type TeamRows = Omit<TeamFacts, "owner"> & {
  readonly members: readonly MemberRow[];
  readonly teamGrantId: string;
  readonly railsAccountId: string;
};

/** The team as the import made it. With `lock`, two changes for one team wait for each
 * other, and the second one counts the first one's seat. The import and a move wait too. */
async function readTeam(
  db: Connection,
  request: OldTeamRequest,
  stripe: StripeAnswer,
  lock: boolean,
): Promise<TeamRows> {
  const forUpdate = lock ? " FOR UPDATE" : "";
  const plan = request.stripeSubscriptionId;
  const [mapped] = await select(
    db,
    z.object({ sourceId: z.string() }),
    `SELECT sourceId FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ?${forUpdate}`,
    [plan],
  );
  if (!mapped) return refuse("TEAM_NOT_FOUND");
  // A row of our own billing for this plan: bought here, or moved over.
  const own = await select(
    db,
    z.object({ fields: json }),
    `SELECT s.fields FROM egghead_MerchantSubscription ms
     JOIN egghead_Subscription s ON s.merchantSubscriptionId = ms.id
     WHERE ms.identifier = ?${forUpdate}`,
    [plan],
  );
  const states = own.map(({ fields }) => ({
    handover: handoverState(fields),
    native: fields["ownerId"] !== undefined && fields["source"] !== IMPORTED_GRANT_SOURCE,
  }));
  if (states.some(({ handover }) => handover === "malformed")) refuse("TEAM_RECORDS_DISAGREE");
  if (
    stripe.movedOver ||
    states.some(({ handover, native }) => handover === "adopted" || (native && handover === "none"))
  )
    refuse("TEAM_MOVED_OVER");
  const grants = await select(
    db,
    z.object({
      id: z.string(),
      userId: z.string().nullable(),
      organizationId: z.string().nullable(),
      organizationMembershipId: z.string().nullable(),
      open: z.number(),
    }),
    // The clock the access rule itself uses.
    `SELECT id, userId, organizationId, organizationMembershipId,
       (expiresAt IS NULL OR expiresAt > CURRENT_TIMESTAMP(3)) AS open
     FROM egghead_Entitlement
     WHERE sourceType = ? AND sourceId = ? AND entitlementType = ? AND deletedAt IS NULL
     ORDER BY id${forUpdate}`,
    [IMPORTED_GRANT_SOURCE, mapped.sourceId, EGGHEAD_SUBSCRIPTION_ENTITLEMENT],
  );
  if (grants.length === 0) return refuse("NOT_A_RUNNING_TEAM");
  // The team's own grant, which everybody with the seat flag shares.
  const shared = grants.find((grant) => grant.organizationMembershipId === null);
  if (
    !shared ||
    grants.some((grant) => grant !== shared && grant.organizationMembershipId === null) ||
    shared.userId !== null ||
    shared.organizationId === null
  )
    return refuse("TEAM_RECORDS_DISAGREE");
  const { organizationId } = shared;
  const [organization] = await select(
    db,
    z.object({ id: z.string(), fields: json }),
    `SELECT id, fields FROM egghead_Organization WHERE id = ?${forUpdate}`,
    [organizationId],
  );
  const railsAccountId = text(organization?.fields["legacyRailsAccountId"]);
  if (organization?.fields["source"] !== IMPORTED_GRANT_SOURCE || !railsAccountId)
    return refuse("TEAM_RECORDS_DISAGREE");
  const members = await select(
    db,
    memberRow,
    `SELECT id, userId, fields FROM egghead_OrganizationMembership
     WHERE organizationId = ? ORDER BY id${forUpdate}`,
    [organizationId],
  );
  return {
    organizationId,
    railsAccountId,
    railsPlanId: mapped.sourceId,
    teamGrantId: shared.id,
    grantOpen: shared.open === 1,
    taken: members.filter((row) => flagged(row.fields["hasAccountMemberRole"])).length,
    members,
  };
}

const userRow = z.object({
  id: z.string(),
  email: z.string(),
  role: z.string(),
  fields: json,
  legacyRailsUserId: z.string().nullable(),
});
type User = z.infer<typeof userRow>;
export const usersBy = (db: Connection, column: "id" | "email", value: string, lock: boolean) =>
  select(
    db,
    userRow,
    // The column folds case and accents. Whoever asks compares the address itself.
    `SELECT id, email, role, fields, legacyRailsUserId FROM egghead_User WHERE ${column} = ?${lock ? " FOR UPDATE" : ""}`,
    [value],
  );

/** Erased, or with an address nobody can sign in with. */
export function hasNoSignIn(user: User) {
  const canonical = parseBetaAuthEmail(user.email);
  return isErasureSentinelUser(user) || !canonical.success || canonical.data !== user.email;
}
/** The same, or banned by the old site. */
export const cannotSignIn = (user: User) =>
  user.role === "banned" ||
  [true, "true", 1, "1"].some((flag) => flag === user.fields["isBanned"]) ||
  hasNoSignIn(user);
/** They asked us to delete them or never to write, and nobody has lifted that. */
export async function isBlocked(db: Connection, address: string) {
  const readers = mysqlSignupRouteReaders(db);
  const email = normalizeSuppressionEmail(address);
  return (await readers.isSuppressed(email)) && !(await readers.isLifted(email));
}

const routed = async <T>(work: () => Promise<T>) =>
  work().catch((error: unknown) => {
    if (error instanceof SignupRouteReadFailed) return refuse("TRY_AGAIN");
    throw error;
  });

/** Nobody has this address here. The same question as for a paid order: may it get an
 * account, and is it certain whose it is? */
async function routeForNew(db: Connection, email: string): Promise<SignupRoute> {
  if (!isAsciiEmail(email)) return refuse("PERSON_UNAVAILABLE");
  const { seal, ...readers } = mysqlSignupRouteReaders(db);
  const route = await routed(() =>
    resolvePaidSignupRoute(
      { emailNormalized: email, now: Date.now() },
      // Once the list is sealed, the site asks Stripe whether an old plan of their own
      // still runs. Nobody waits here, so the list's word is enough for a person to look.
      seal ? { ...readers, seal: { ...seal, hasRunningOldPlan: async () => true } } : readers,
    ),
  );
  if (route.kind === "cb_new" || route.kind === "cb_link") return route;
  if (route.kind === "existing_cb_account") return refuse("TRY_AGAIN");
  return refuse(
    route.reason === "suppressed"
      ? "PERSON_BLOCKED"
      : route.reason === "index_unavailable"
        ? "INDEX_UNAVAILABLE"
        : "PERSON_UNCLEAR",
  );
}

/** The old site's list of people has this address for somebody else than this account. */
async function belongsToAnother(db: Connection, user: User) {
  const index = await routed(() =>
    readIndex(mysqlSignupRouteReaders(db), normalizeSuppressionEmail(user.email), Date.now()),
  );
  if (index.kind === "unavailable") return refuse("INDEX_UNAVAILABLE");
  return index.hits.some((hit) => hit.railsUserId !== user.legacyRailsUserId);
}

/** Their own grants in this team: the open ones, and those the change being undone closed. */
async function readOwnGrants(
  db: Connection,
  user: User,
  { organizationId }: TeamRows,
  receipt: OldTeamReceipt | null,
  lock: boolean,
) {
  const forUpdate = lock ? " FOR UPDATE" : "";
  const grant = z.object({ id: z.string(), sourceType: z.string() });
  const open = await select(
    db,
    grant.extend({ live: z.coerce.number() }),
    `SELECT id, sourceType, (expiresAt IS NULL OR expiresAt > CURRENT_TIMESTAMP(3)) AS live
     FROM egghead_Entitlement
     WHERE organizationId = ? AND userId = ? AND deletedAt IS NULL ORDER BY id${forUpdate}`,
    [organizationId, user.id],
  );
  const closed = receipt
    ? await select(
        db,
        grant,
        `SELECT id, sourceType FROM egghead_Entitlement
         WHERE organizationId = ? AND userId = ? AND deletedAt IS NOT NULL
           AND JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.revokedPlan')) = ? ORDER BY id${forUpdate}`,
        [organizationId, user.id, receipt.planSha256],
      )
    : [];
  return { open, closed };
}

const imported = (grant: { readonly sourceType: string }) =>
  grant.sourceType === IMPORTED_GRANT_SOURCE;

type Person = PersonFacts & { readonly email: string };

/** By the address in the request, or by the account once a plan has named it. */
type Who = { readonly userId: string } | { readonly email: string; readonly newUserId: string };

async function readPerson(
  db: Connection,
  who: Who,
  { gives, receipt }: { readonly gives: boolean; readonly receipt: OldTeamReceipt | null },
  user: User | null,
  { open, closed }: Awaited<ReturnType<typeof readOwnGrants>>,
  team: TeamRows,
): Promise<Person> {
  if (user === null) {
    // They were on the team by this account, and it's gone.
    if ("userId" in who) return refuse(gives ? "PERSON_UNAVAILABLE" : "NOT_ON_TEAM");
    if (!gives) return refuse("NOT_ON_TEAM");
    const email = normalizeSuppressionEmail(who.email);
    if (!parseBetaAuthEmail(email).success) return refuse("PERSON_UNAVAILABLE");
    const route = await routeForNew(db, email);
    return {
      userId: who.newUserId,
      email,
      railsUserId: route.kind === "cb_link" ? route.railsUserId : null,
      createsAccount: true,
      unavailable: false,
      blocked: false,
      seat: null,
      grants: [],
      alsoHas: [],
      reached: false,
    };
  }
  const rows = team.members.filter((row) => row.userId === user.id);
  if (rows.length > 1) return refuse("TEAM_RECORDS_DISAGREE");
  const [row] = rows;
  // One whose date is over gives nobody anything. An add leaves it, and so does its undo.
  const live = open.filter((found) => found.live === 1);
  const closes = receipt ? live : open;
  // Something else than the import gave them this. It isn't ours to close, and with a new date
  // it would bring them back.
  if (!gives && !closes.every(imported)) return refuse("TEAM_RECORDS_DISAGREE");
  // At the apply too: the old site's list can have changed since. An undo goes by the account.
  if (gives && receipt === null && (await belongsToAnother(db, user)))
    return refuse("PERSON_UNCLEAR");
  const seat = `m.userId = ? AND JSON_UNQUOTE(JSON_EXTRACT(m.fields, '$.hasAccountMemberRole')) = 'true'`;
  const others = await select(
    db,
    z.object({ sourceType: z.string() }),
    `SELECT DISTINCT g.sourceType FROM egghead_Entitlement g
     LEFT JOIN egghead_OrganizationMembership m ON m.organizationId = g.organizationId AND ${seat}
     WHERE g.deletedAt IS NULL AND (g.expiresAt IS NULL OR g.expiresAt > CURRENT_TIMESTAMP(3))
       AND (g.userId = ? OR m.id IS NOT NULL) AND NOT (g.organizationId <=> ?)
     ORDER BY g.sourceType`,
    [user.id, user.id, team.organizationId],
  );
  return {
    userId: user.id,
    email: user.email,
    railsUserId: user.legacyRailsUserId,
    createsAccount: false,
    unavailable: cannotSignIn(user),
    blocked: await routed(() => isBlocked(db, user.email)),
    seat: row ? seatOf(row) : null,
    grants: (gives ? closed : closes).map((found) => found.id),
    alsoHas: others.map((found) => found.sourceType),
    // The flag shares the team's grants, and a grant of their own needs none.
    reached: live.length > 0 || (row !== undefined && seatOf(row).onTeam),
  };
}

/** Everything a change is judged on, from one moment.
 *
 * With `lock`, every read that locks comes first, in the order a move takes them. A plain
 * read shows the database as it was at the transaction's first plain read, so none may come
 * before the last lock: it would miss what somebody saved while this waited. */
async function readFacts(
  deps: ChangeDeps,
  request: OldTeamRequest,
  receipt: OldTeamReceipt | null,
  stripe: StripeAnswer,
  who: Who,
  lock = false,
) {
  const { db } = deps;
  const rows = await readTeam(db, request, stripe, lock);
  const found =
    "userId" in who
      ? await usersBy(db, "id", who.userId, lock)
      : await usersBy(db, "email", who.email, lock);
  const exact = found.filter((user) =>
    "userId" in who ? user.id === who.userId : sameAddress(user.email, who.email),
  );
  const gives = givesSeat(request.action, receipt !== null);
  // Another account's address only looks like this one, and would stand in the way.
  if (gives && found.length > exact.length) refuse("PERSON_UNCLEAR");
  const user = exact[0] ?? null;
  const own = user ? await readOwnGrants(db, user, rows, receipt, lock) : { open: [], closed: [] };
  const owner = await renewalRecipient(db, request.stripeSubscriptionId, stripe.customerId);
  const team = { ...rows, owner: owner && { userId: owner.userId, email: owner.email } };
  const person = await readPerson(db, who, { gives, receipt }, user, own, rows);
  return { team, person };
}
type Facts = Awaited<ReturnType<typeof readFacts>>;

/** Without a doubled seat: one per team and person, however often this runs. */
const newMembershipId = (organizationId: string, userId: string) =>
  `old-team-member:${createHash("sha256").update(`${organizationId}:${userId}`).digest("hex")}`;

const draft = (
  deps: ChangeDeps,
  request: OldTeamRequest,
  receipt: OldTeamReceipt | null,
  { team, person }: Facts,
  stripe: StripeFacts,
  createdAt: string,
) =>
  draftPlan({ createdAt, target: deps.target, live: deps.live }, request, receipt, {
    team,
    person,
    stripe,
    newMembershipId: newMembershipId(team.organizationId, person.userId),
  });

const seatsOf = ({ team }: Facts, stripe: StripeFacts) => ({
  paid: stripe.paid,
  taken: team.taken,
});

/** Read everything and judge it. Writes nothing. */
async function assess(
  deps: ChangeDeps,
  request: OldTeamRequest,
  receipt: OldTeamReceipt | null,
  who: Who,
) {
  const { db } = deps;
  const stripe = await readStripe(deps, request);
  await db.query("SET TRANSACTION READ ONLY");
  await db.beginTransaction();
  try {
    const facts = await readFacts(deps, request, receipt, stripe, who);
    if (facts.person.createsAccount) await checkMarketingList(db);
    return {
      facts,
      stripe,
      seats: seatsOf(facts, stripe),
      refusals: judge({ request, receipt, stripe }, facts.team, facts.person),
    };
  } finally {
    await db.rollback();
  }
}

// --- Writes -----------------------------------------------------------------

/** Makes the account the way an accepted team invitation does. */
async function createAccount(deps: ChangeDeps, tx: Transaction, plan: OldTeamPlan) {
  const { db } = deps;
  const result = await claimTeamInviteSeat(
    { subscriptionId: plan.team.stripeSubscriptionId, email: plan.person.email, key: null },
    {
      route: (email) => routeForNew(db, email),
      claim: async ({ resolveUser }) => {
        const userId = await resolveUser(tx);
        return userId === null ? { status: "refused" } : { status: "assigned", userId };
      },
      isSuppressed: async (_tx, email) => mysqlSignupRouteReaders(db).isSuppressed(email),
      newUserId: () => plan.person.userId,
      now: () => new Date(),
    },
  );
  // Somebody else made the account in between: a new dry run finds it.
  if (!("userId" in result) || result.userId !== plan.person.userId) refuse("PLAN_MISMATCH");
}

const seatFields =
  "JSON_SET(JSON_INSERT(COALESCE(fields, JSON_OBJECT()), '$.hasAccountOwnerRole', CAST('false' AS JSON)), '$.hasAccountMemberRole', CAST(? AS JSON))";

async function writeSeat(
  deps: ChangeDeps,
  plan: OldTeamPlan,
  { team, person }: Facts,
  mark: OldTeamMark | null,
) {
  const { db } = deps;
  const onTeam = givesSeat(plan.action, plan.undo);
  if (plan.createsMembership)
    await db.query(
      `INSERT INTO egghead_OrganizationMembership (id, organizationId, role, invitedById, userId, fields)
       VALUES (?, ?, 'member', ?, ?, ?)`,
      [
        plan.membershipId,
        plan.team.organizationId,
        // Themselves, as the import does: then nobody else's erasure has to change this row.
        plan.person.userId,
        plan.person.userId,
        JSON.stringify({
          source: OLD_TEAM_MEMBER_SOURCE,
          legacyRailsAccountId: team.railsAccountId,
          ...(person.railsUserId === null ? {} : { legacyRailsUserId: person.railsUserId }),
          hasAccountMemberRole: onTeam,
          hasAccountOwnerRole: false,
          [OLD_TEAM_MARK]: mark,
        }),
      ],
    );
  else if (mark)
    await db.query(
      `UPDATE egghead_OrganizationMembership
       SET fields = JSON_SET(${seatFields}, '$.${OLD_TEAM_MARK}', CAST(? AS JSON)) WHERE id = ?`,
      [String(onTeam), JSON.stringify(mark), plan.membershipId],
    );
  else
    await db.query(
      `UPDATE egghead_OrganizationMembership
       SET fields = JSON_REMOVE(${seatFields}, '$.${OLD_TEAM_MARK}') WHERE id = ?`,
      [String(onTeam), plan.membershipId],
    );
  if (plan.grants.length === 0) return;
  if (onTeam)
    // Renewals went on without these, so they get the team's date, if that one is later.
    await db.query(
      `UPDATE egghead_Entitlement own JOIN egghead_Entitlement team ON team.id = ?
       SET own.deletedAt = NULL, own.updatedAt = CURRENT_TIMESTAMP(3),
         own.expiresAt = IF(own.sourceId <> team.sourceId OR own.expiresAt IS NULL, own.expiresAt,
           IF(team.expiresAt IS NULL, NULL, GREATEST(own.expiresAt, team.expiresAt))),
         own.metadata = JSON_REMOVE(own.metadata, '$.revokedBy', '$.revokedReason', '$.revokedPlan')
       WHERE own.id IN (${places(plan.grants)})`,
      [team.teamGrantId, ...plan.grants],
    );
  else
    await db.query(
      `UPDATE egghead_Entitlement
       SET deletedAt = CURRENT_TIMESTAMP(3), updatedAt = CURRENT_TIMESTAMP(3),
         metadata = JSON_SET(COALESCE(metadata, JSON_OBJECT()), '$.revokedBy', ?, '$.revokedReason', 'taken_off_team', '$.revokedPlan', ?)
       WHERE id IN (${places(plan.grants)})`,
      [CLOSED_BY, planSha256(plan), ...plan.grants],
    );
}

/** Everything, or none of it. */
async function change(
  deps: ChangeDeps,
  plan: OldTeamPlan,
  request: OldTeamRequest,
  receipt: OldTeamReceipt | null,
  stripe: StripeAnswer,
) {
  const mark: OldTeamMark | null = receipt
    ? receipt.plan.before.mark
    : {
        state: plan.action === "add" ? "added" : "removed",
        at: new Date().toISOString(),
        planSha256: planSha256(plan),
        supportReference: request.supportReference,
      };
  const who: Who = plan.person.createsAccount
    ? { email: request.email, newUserId: plan.person.userId }
    : { userId: plan.person.userId };
  let written = false;
  try {
    await drizzle(deps.db, { mode: "default", schema }).transaction(async (tx) => {
      const facts = await readFacts(deps, request, receipt, stripe, who, true);
      const refusals = judge({ request, receipt, stripe }, facts.team, facts.person);
      if (refusals.length > 0) throw new OldTeamRefused(refusals, seatsOf(facts, stripe));
      if (planText(draft(deps, request, receipt, facts, stripe, plan.createdAt)) !== planText(plan))
        refuse("PLAN_MISMATCH");
      if (plan.person.createsAccount) {
        await checkMarketingList(deps.db, true);
        await createAccount(deps, tx, plan);
      }
      await writeSeat(deps, plan, facts, mark);
      const after = await readFacts(
        deps,
        request,
        receipt,
        stripe,
        { userId: plan.person.userId },
        true,
      );
      if (
        !isDone(plan, receipt, after.person.seat) ||
        after.person.reached !== givesSeat(plan.action, plan.undo)
      )
        refuse("TEAM_RECORDS_DISAGREE");
      written = true;
    });
  } catch (error) {
    if (written) refuse("COMMIT_UNKNOWN");
    // A deadlock or a lock wait: nothing was written.
    if (isLockConflict(error)) refuse("TRY_AGAIN");
    throw error;
  }
}

/** The one row an apply writes, by its id. Null when there is none yet. */
async function seatNow(db: Connection, plan: OldTeamPlan) {
  const [row] = await select(
    db,
    memberRow,
    "SELECT id, userId, fields FROM egghead_OrganizationMembership WHERE id = ? AND userId = ?",
    [plan.membershipId, plan.person.userId],
  );
  return row ? seatOf(row) : null;
}

/** Whether the import still leaves this person alone: one mark on any team is enough for
 * that. Null when the database didn't say, which changes nothing about what was saved. */
const isStillMarked = (db: Connection, userId: string) =>
  select(
    db,
    z.object({ fields: json }),
    "SELECT fields FROM egghead_OrganizationMembership WHERE userId = ?",
    [userId],
  ).then(
    (rows) => rows.some((row) => changedByHand(row.fields)),
    () => null,
  );

/** Apply one approved plan. Run again after it finished, it changes nothing. */
async function applyChange(
  deps: ChangeDeps,
  input: {
    readonly plan: OldTeamPlan;
    readonly request: OldTeamRequest;
    readonly receipt: OldTeamReceipt | null;
    /** Saves the receipt, or marks it as undone. Called before the first write. */
    readonly saveRecord: () => Promise<void>;
  },
) {
  const { plan, request, receipt } = input;
  if (
    plan.undo !== (receipt !== null) ||
    plan.target !== deps.target ||
    plan.live !== deps.live ||
    plan.requestSha256 !== requestSha256(request)
  )
    refuse("PLAN_MISMATCH");
  const state = plan.undo ? "undone" : "done";
  if (isDone(plan, receipt, await seatNow(deps.db, plan))) {
    await input.saveRecord();
    return { state, already: true };
  }
  const { refusals, stripe, seats } = await assess(
    deps,
    request,
    receipt,
    plan.person.createsAccount
      ? { email: request.email, newUserId: plan.person.userId }
      : { userId: plan.person.userId },
  );
  if (refusals.length > 0) throw new OldTeamRefused(refusals, seats);
  if (!(Date.now() - Date.parse(plan.createdAt) <= PLAN_MAX_AGE_MS)) refuse("PLAN_EXPIRED");
  await input.saveRecord();
  await change(deps, plan, request, receipt, stripe);
  return { state, already: false };
}

// --- The command ------------------------------------------------------------

/** No address, name or Stripe id: the plan file has those. */
const report = (plan: OldTeamPlan) => ({
  mode: "dry-run",
  action: plan.action,
  undo: plan.undo,
  refusals: [],
  planSha256: planSha256(plan),
  createsAccount: plan.person.createsAccount,
  knownToOldSite: plan.person.railsUserId !== null,
  seats: plan.seats,
  ownGrants: plan.grants.length,
  alsoHas: plan.alsoHas,
});

const required = (value: string | undefined) => value || refuse("INPUT_INVALID");
/** A missing, open or malformed custody file: say so, never what it holds. */
const usable = <T>(work: Promise<T>) => work.catch(() => refuse("INPUT_INVALID"));
/** Beside the receipt, by the change's own hash: it is never run again after an undo, also
 * not with another receipt. */
const undoneMark = (receiptPath: string, changeSha256: string) =>
  join(dirname(receiptPath), `${changeSha256}.undone`);
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: unknown) => {
      if (z.object({ code: z.literal("ENOENT") }).safeParse(error).success) return false;
      return refuse("INPUT_INVALID");
    },
  );
const load = <T>(path: string, parser: z.ZodType<T>) =>
  usable(readPaidPrivate(path).then((content) => parser.parse(JSON.parse(content))));

export async function runOldTeamMember(
  argv: string[],
  connect: (options: { database: string; branch: string; apply: boolean }) => Promise<ChangeDeps>,
) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      request: { type: "string" },
      undo: { type: "string" },
      plan: { type: "string" },
      receipt: { type: "string" },
      "expect-plan": { type: "string" },
      database: { type: "string" },
      branch: { type: "string" },
      apply: { type: "boolean", default: false },
    },
  });
  if (Boolean(values.request) === Boolean(values.undo)) refuse("INPUT_INVALID");
  const planPath = required(values.plan);
  const receipt = values.undo ? await load(values.undo, oldTeamReceiptSchema) : null;
  const request = receipt?.request ?? (await load(required(values.request), oldTeamRequestSchema));
  const plan = values.apply
    ? parsePlanText(await usable(readPaidPrivate(planPath)), values["expect-plan"])
    : null;
  const receiptPath = plan && !receipt ? required(values.receipt) : null;
  // One folder for both, so that an undo's mark is always where this looks for it.
  if (receiptPath && dirname(resolve(receiptPath)) !== dirname(resolve(planPath)))
    refuse("INPUT_INVALID");
  if (plan && receiptPath && (await exists(undoneMark(receiptPath, planSha256(plan)))))
    refuse("ALREADY_UNDONE");
  const deps = await connect({
    database: required(values.database),
    branch: required(values.branch),
    apply: values.apply,
  });
  try {
    if (!plan) {
      const { facts, refusals, stripe, seats } = await assess(
        deps,
        request,
        receipt,
        receipt
          ? { userId: receipt.plan.person.userId }
          : { email: request.email, newUserId: randomUUID() },
      );
      if (refusals.length > 0)
        return { mode: "dry-run", refusals, planSha256: null, ...whyFull(refusals, seats) };
      const drafted = draft(deps, request, receipt, facts, stripe, new Date().toISOString());
      await usable(writeBridgePrivate(planPath, planText(drafted)));
      return report(drafted);
    }
    const saveRecord = async () => {
      if (receipt) {
        const mark = undoneMark(required(values.undo), receipt.planSha256);
        if (!(await exists(mark))) await usable(writeBridgePrivate(mark, `${planSha256(plan)}\n`));
        return;
      }
      const path = required(values.receipt);
      const content = `${canonicalBridge({
        format: RECEIPT_FORMAT,
        note: OLD_SITE_NOTE,
        planSha256: planSha256(plan),
        request,
        plan,
      } satisfies OldTeamReceipt)}\n`;
      // A rerun finds the receipt the stopped run already saved.
      const saved = await readPaidPrivate(path).catch(() => null);
      if (saved === null) await usable(writeBridgePrivate(path, content));
      else if (saved !== content) refuse("INPUT_INVALID");
    };
    const outcome = await applyChange(deps, { plan, request, receipt, saveRecord });
    return {
      mode: "apply",
      ...outcome,
      // After an undo the old site is right again, for this team.
      ...(receipt
        ? { stillLeftAlone: await isStillMarked(deps.db, plan.person.userId) }
        : { note: OLD_SITE_NOTE }),
    };
  } finally {
    // It fails when the connection is gone, and must not hide what happened.
    await deps.db.end().catch(() => undefined);
  }
}

/** Run it and print the outcome. Returns the exit code. */
export async function printOldTeamMember(
  ...input: Parameters<typeof runOldTeamMember>
): Promise<0 | 1> {
  try {
    const result = await runOldTeamMember(...input);
    console.log(JSON.stringify(result));
    return "refusals" in result && result.refusals.length > 0 ? 1 : 0;
  } catch (error) {
    // Codes only: a driver or Stripe message can quote an address.
    const known = error instanceof OldTeamRefused || error instanceof EmailChangeRefused;
    const codes: readonly string[] = known ? error.codes : ["UNEXPECTED_FAILURE"];
    const seats = error instanceof OldTeamRefused ? error.seats : null;
    console.error(
      JSON.stringify({ event: "old_team_member_refused", codes, ...whyFull(codes, seats) }),
    );
    if (codes.includes("INPUT_INVALID")) console.error(HELP);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await printOldTeamMember(process.argv.slice(2), (options) =>
    connectFromEnvironment({ ...options, approval: APPROVAL }),
  );
