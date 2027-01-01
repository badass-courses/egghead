// Access given, ended or dated by hand, for one person, one company team or one plan that is
// over, and when that is refused. No I/O here: member-access.ts reads the rows and writes
// what a plan says.
import { z } from "zod";
import { bridgeHash, canonicalBridge } from "../apps/web/src/access/access-bridge-model";
import { managedAccessEnd } from "../apps/web/src/access/rails-access-delta";

/** Every reason this script stops. Codes only: safe to print and to log. */
export type AccessRefusal =
  /** The request, plan or receipt isn't the approved one, or isn't usable. */
  | "INPUT_INVALID"
  | "PLAN_MISMATCH"
  | "PLAN_EXPIRED"
  /** Somebody would lose access, and `--confirm` doesn't name them. */
  | "CONFIRMATION_MISSING"
  /** The person or the team. */
  | "PERSON_NOT_FOUND"
  | "PERSON_BLOCKED"
  | "PERSON_UNAVAILABLE"
  | "TEAM_NOT_FOUND"
  | "COURSE_NOT_FOUND"
  /** The access. */
  | "ALREADY_HAS_ACCESS"
  | "NOTHING_OPEN"
  | "NOTHING_TO_CHANGE"
  | "KEPT_BY_A_PLAN"
  | "OPENS_FOR_OTHERS"
  | "MOVE_THE_WHOLE_TEAM"
  | "RECORDS_DISAGREE"
  | "SEVERAL_PURCHASES"
  | "DATE_UNUSABLE"
  /** A plan from the old site, as Stripe has it now. */
  | "PLAN_STILL_RUNS"
  | "PAID_FOR_LONGER"
  | "ANOTHER_PLAN_RUNS"
  | "STRIPE_UNCLEAR"
  | "STRIPE_FAILED"
  /** Since the change an undo takes back. */
  | "CHANGED_SINCE"
  | "NOBODY_TO_RESTORE"
  /** The database didn't say whether it committed. The same command finds out. */
  | "COMMIT_UNKNOWN"
  | "TRY_AGAIN";

/** A plan's row, by our own names for it: the old site's number, or a hash. Never a Stripe id. */
export type KeptBy = { readonly source: string; readonly sourceId: string };
/** What a refusal says besides its code. Nothing personal. */
type Detail = { readonly keptBy?: KeptBy; readonly paidTo?: string };

export class AccessRefused extends Error {
  readonly code: AccessRefusal;
  readonly detail: Detail;
  constructor(code: AccessRefusal, detail: Detail = {}) {
    super(`member_access_refused: ${code}`);
    this.name = "AccessRefused";
    this.code = code;
    this.detail = detail;
  }
}
export function refuse(code: AccessRefusal, detail: Detail = {}): never {
  throw new AccessRefused(code, detail);
}

// --- The request --------------------------------------------------------------

/** What this script writes. Every other source is somebody else's. */
export const GIVEN = "given_by_hand";
const PURCHASE = "rails_sellable_purchase";
const SECOND_ROW = "course_copy_merge";
const ROLE = "rails_user_role";
const COMPANY = "rails_managed_subscription";
const LIFETIME_ROLE = "lifetime_subscriber:";
export const EVERYTHING_TYPE = "egghead_membership_access";
export const COURSE_TYPE = "egghead_playlist_access";
export const OLD_PLAN = "rails_account_subscription";
/** Stripe's messages keep these. Whatever this wrote, the next message would undo. Only an old
 * plan that is over at Stripe gets no more messages, and a closed row stays closed. */
const PLANS = [OLD_PLAN, "stripe_subscription"] as const;
const BY_HAND = [
  PURCHASE,
  ROLE,
  COMPANY,
  GIVEN,
  "rails_gift",
  "rails_bare_pro_active",
  "rails_legacy_basic_role",
  "rails_legacy_subscription",
] as const;

const id = z.string().min(1).max(191);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const number = z.string().regex(/^[1-9][0-9]{0,11}$/);
const day = z.iso.date();
const email = z.string().trim().pipe(z.email().max(255));
const asked = {
  version: z.literal(1),
  /** Goes into the row, for whoever looks at it in a year. So no address and no Stripe id. */
  reason: z
    .string()
    .trim()
    .min(5)
    .max(200)
    .refine((text) => !/@|\b[a-z]{2,6}_[A-Za-z0-9]{6,}/.test(text)),
  /** The desk's case reference; never an address, name or provider id. */
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  reviewer: z.string().trim().min(1).max(120),
};
/** One access of one person, by the two names it has in the list. */
const one = { email, source: z.enum([...PLANS, ...BY_HAND]), sourceId: id };
/** The last day they have it, in UTC. `none`: it never ends by itself. */
const lastDay = z.union([day, z.literal("none")]);

const changeRequest = z.union([
  z.strictObject({
    ...asked,
    action: z.literal("give"),
    email,
    opens: z.literal("everything"),
    lastDay,
  }),
  z.strictObject({
    ...asked,
    action: z.literal("give"),
    email,
    opens: z.literal("course"),
    /** The course's number on the old site. */
    course: number,
    lastDay,
  }),
  /** Like everybody else on that team, and it ends with them. */
  z.strictObject({
    ...asked,
    action: z.literal("give"),
    email,
    opens: z.literal("company_team"),
    companyTeam: number,
  }),
  z.strictObject({ ...asked, action: z.literal("end"), ...one }),
  z.strictObject({ ...asked, action: z.literal("end"), companyTeam: number }),
  /** Everybody on this plan from the old site, by its number there. Stripe has to say that
   * the plan is over. */
  z.strictObject({ ...asked, action: z.literal("end"), oldPlan: number }),
  z.strictObject({ ...asked, action: z.literal("move"), ...one, lastDay }),
  z.strictObject({ ...asked, action: z.literal("move"), companyTeam: number, lastDay: day }),
  /** The team has paid to this day. It gets the usual days of grace on top. */
  z.strictObject({ ...asked, action: z.literal("move"), companyTeam: number, paidTo: day }),
]);
export type ChangeRequest = z.infer<typeof changeRequest>;
export const accessRequestSchema = z.union([
  changeRequest,
  z.strictObject({ version: z.literal(1), action: z.literal("look"), email }),
  z.strictObject({ version: z.literal(1), action: z.literal("look"), companyTeam: number }),
  z.strictObject({ version: z.literal(1), action: z.literal("look"), oldPlan: number }),
]);
export type AccessRequest = z.infer<typeof accessRequestSchema>;
export const requestSha256 = (request: ChangeRequest) => bridgeHash(canonicalBridge(request));

// --- Rows ---------------------------------------------------------------------

const metadata = z.record(z.string(), z.unknown());
/** What a change can touch. Everything else about a row stays. */
const stateSchema = z.strictObject({
  expiresAt: z.iso.datetime().nullable(),
  closed: z.boolean(),
  metadata,
});
export type RowState = z.infer<typeof stateSchema>;
const rowSchema = z.strictObject({
  id,
  entitlementType: z.string(),
  userId: z.string().nullable(),
  sourceType: z.string(),
  sourceId: z.string(),
  state: stateSchema,
});
export type AccessRow = z.infer<typeof rowSchema>;

/** The key in a row's `metadata`: the last change by hand, whoever reads it. */
export const BY_HAND_KEY = "byHand";

const isLive = (state: Pick<RowState, "closed" | "expiresAt">, now: number) =>
  !state.closed && (state.expiresAt === null || Date.parse(state.expiresAt) > now);
const live = (row: AccessRow, now: number) => isLive(row.state, now);
/** Open until now, and its day is over: nobody has anything from it. */
export const ranOut = ({ createdAt }: Pick<AccessPlan, "createdAt">, change: RowChange) =>
  change.before !== null && !change.before.closed && !isLive(change.before, Date.parse(createdAt));
const isLifetimePurchase = (row: AccessRow) =>
  row.sourceType === PURCHASE && row.entitlementType === EVERYTHING_TYPE;
const isLifetimeRole = (row: AccessRow) =>
  row.sourceType === ROLE && row.sourceId.startsWith(LIFETIME_ROLE);

/**
 * All rows of one person that stand for the same thing: a purchase with the second rows it
 * got when courses were merged, and a lifetime membership with the role that came with it.
 * One of them left open would keep all of it open.
 */
export function belongTogether(
  rows: readonly AccessRow[],
  source: string,
  sourceId: string,
): AccessRow[] {
  const named = rows.filter((row) => row.sourceType === source && row.sourceId === sourceId);
  if (named.length === 0) return refuse("NOTHING_OPEN");
  if (named.some(isLifetimePurchase) || named.some(isLifetimeRole)) {
    const all = rows.filter(isLifetimePurchase);
    const purchases = all.filter((row) => !row.state.closed);
    // The role stands for all of them, and nothing says which one it should go with. A closed
    // one counts if it was named: the open one is another, and paid. If only the role was
    // named, any closed one counts, because it may be the one somebody has in mind.
    const meant = named.some(isLifetimeRole) ? all : [...purchases, ...named];
    if (purchases.length > 0 && new Set(meant.map((row) => row.sourceId)).size > 1)
      refuse("SEVERAL_PURCHASES");
    const ids = new Set([...named, ...purchases, ...rows.filter(isLifetimeRole)].map((r) => r.id));
    return rows.filter((row) => ids.has(row.id));
  }
  if (source !== PURCHASE) return named;
  const first = new Set(named.map((row) => row.id));
  const second = rows.filter(
    (row) =>
      row.sourceType === SECOND_ROW &&
      (first.has(String(row.state.metadata["fromEntitlementId"])) || row.sourceId === sourceId),
  );
  // Same purchase, but it names another first row: whose is it?
  if (second.some((row) => !first.has(String(row.state.metadata["fromEntitlementId"]))))
    refuse("RECORDS_DISAGREE");
  return [...named, ...second];
}

// --- Dates --------------------------------------------------------------------

/** The database can't store more. The import leaves out later dates for the same reason. */
const LAST_DATE = Date.UTC(2038, 0, 17);
const DAY = 24 * 60 * 60 * 1000;

/** The first moment without access: the day after, in UTC. */
function endOf(request: ChangeRequest, now: number): string | null {
  const ends =
    "paidTo" in request
      ? managedAccessEnd({ currentPeriodEnd: request.paidTo, heldReason: null })
      : "lastDay" in request && request.lastDay !== "none"
        ? new Date(Date.parse(request.lastDay) + DAY).toISOString()
        : null;
  if (ends === null) return "paidTo" in request ? refuse("DATE_UNUSABLE") : null;
  // To take access away there is `end`, which closes the row and says so.
  if (Date.parse(ends) <= now || Date.parse(ends) > LAST_DATE) return refuse("DATE_UNUSABLE");
  return ends;
}

// --- The plan -----------------------------------------------------------------

export const PLAN_FORMAT = "egghead-member-access/v1";
/** An approval is for the facts someone just read, so it doesn't keep. */
export const PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const changeSchema = z.strictObject({
  row: rowSchema.omit({ state: true }),
  /** Null: the apply makes this row. */
  before: stateSchema.nullable(),
  after: stateSchema,
});
export type RowChange = z.infer<typeof changeSchema>;
const personSchema = z.strictObject({ userId: id, email: z.string() });
/** Over for good: Stripe has no way back from either. */
const endedSchema = z.strictObject({
  status: z.enum(["canceled", "incomplete_expired"]),
  endedAt: z.iso.datetime().nullable(),
  /** The end of the last period somebody paid for. Null: nobody ever paid. */
  paidTo: z.iso.datetime().nullable(),
});
export type EndedPlan = z.infer<typeof endedSchema>;
const keptSchema = z.strictObject({
  source: z.string(),
  type: z.string(),
  expiresAt: z.iso.datetime().nullable(),
  /** It opens only there. */
  country: z.string().optional(),
});
const planShape = z.strictObject({
  format: z.literal(PLAN_FORMAT),
  createdAt: z.iso.datetime(),
  /** Every changed row carries it, so an undo finds out whether somebody changed it since. */
  changeId: z.uuid(),
  undoes: z.uuid().nullable(),
  /** The whole request, so its case, reason and reviewer are part of what is approved. */
  requestSha256: hash,
  target: hash,
  live: z.boolean(),
  action: z.enum(["give", "end", "move"]),
  companyTeam: number.nullable(),
  /** The old site's number of a plan, and what Stripe says about it. */
  oldPlan: number.optional(),
  stripe: endedSchema.optional(),
  /** Addresses in clear: this file is private, and someone has to read them. */
  people: z.array(personSchema),
  /** Somebody has less afterwards. */
  takesAway: z.boolean(),
  /** What `--confirm` has to say then: the team's or plan's number, or this person's hash. */
  confirm: z.string().min(1),
  changes: z.array(changeSchema).min(1),
  /** A row of their own stays closed when a team comes back: blocked, banned or gone since. */
  leftOut: z.array(personSchema),
  /** For a plan that comes back: everybody who was on it and gets nothing by that. They are
   * blocked or gone themselves, or only a row that stays closed would open for them. */
  noAccess: z.array(personSchema).optional(),
  /** What else gives these people access, by its source. It stays as it is. */
  alsoHas: z.array(z.string()),
  /** The same for a plan, by person: what it is and until when. Whoever isn't here has
   * nothing else. */
  keeps: z.array(z.strictObject({ userId: id, rows: z.array(keptSchema).min(1) })).optional(),
});
/** Only a plan can be without people: its rows change, and nobody's access does. */
const planSchema = planShape.refine((plan) => plan.people.length > 0 || plan.oldPlan !== undefined);
export type AccessPlan = z.infer<typeof planSchema>;
export const planText = (plan: AccessPlan) => `${canonicalBridge(plan)}\n`;
export const planSha256 = (plan: AccessPlan) => bridgeHash(planText(plan));
export function parsePlanText(text: string, expected: string | undefined): AccessPlan {
  if (!expected || bridgeHash(text) !== expected) return refuse("PLAN_MISMATCH");
  return planSchema.safeParse(JSON.parse(text)).data ?? refuse("PLAN_MISMATCH");
}

/** Written before anything changes. With it, an undo can put everything back. */
export const RECEIPT_FORMAT = "egghead-member-access-receipt/v1";
export const accessReceiptSchema = z
  .strictObject({
    format: z.literal(RECEIPT_FORMAT),
    planSha256: hash,
    request: changeRequest,
    plan: planSchema,
  })
  .refine(
    ({ plan, request, ...receipt }) =>
      receipt.planSha256 === planSha256(plan) &&
      plan.undoes === null &&
      plan.requestSha256 === requestSha256(request),
  );
export type AccessReceipt = z.infer<typeof accessReceiptSchema>;

export type Person = z.infer<typeof personSchema> & {
  /** Banned, erased, or with an address nobody can sign in with. */
  readonly unavailable: boolean;
  /** The same apart from a ban. This site doesn't ask about the old site's bans, so somebody
   * banned still gets access by a seat. */
  readonly noSignIn: boolean;
  readonly blocked: boolean;
};
export type Facts = {
  /** The one person, or everybody on the team or plan. */
  readonly people: readonly Person[];
  /** All rows of the person, or all of the company team or plan. */
  readonly rows: readonly AccessRow[];
  /** For a plan that is to end: Stripe's word that it's over. */
  readonly ended: EndedPlan | null;
  /** Whom these rows open for by a seat. */
  readonly seated: readonly { readonly rowId: string; readonly userId: string }[];
  /** For a plan: every open row that gives one of its people something. */
  readonly opened: readonly (z.infer<typeof keptSchema> & {
    readonly rowId: string;
    readonly userId: string;
  })[];
  /** For one person's seat on a company team: all rows of that team. */
  readonly team: readonly AccessRow[];
  /** What a seat on another team opens for them, by its source. */
  readonly seats: readonly { readonly source: string; readonly expiresAt: string | null }[];
  readonly courseExists: boolean;
};
export type Draft = Pick<AccessPlan, "createdAt" | "changeId" | "target" | "live">;

const personHash = (userId: string) => bridgeHash(userId).slice(0, 12);
const less = ({ before, after }: RowChange) =>
  before !== null &&
  !before.closed &&
  (after.closed ||
    (after.expiresAt !== null &&
      (before.expiresAt === null || Date.parse(after.expiresAt) < Date.parse(before.expiresAt))));
/** Somebody has access they didn't have, or for longer. */
const more = ({ before, after }: RowChange) =>
  !after.closed &&
  (before === null ||
    before.closed ||
    (before.expiresAt !== null &&
      (after.expiresAt === null || Date.parse(after.expiresAt) > Date.parse(before.expiresAt))));
/** A last day somebody asked for, and it's over. An undo only puts back what was there. */
export const isOver = (plan: AccessPlan, now: number) =>
  plan.undoes === null &&
  plan.changes.some(
    ({ after }) => !after.closed && after.expiresAt !== null && Date.parse(after.expiresAt) <= now,
  );
const same = (a: RowState | null, b: RowState | null) => canonicalBridge(a) === canonicalBridge(b);

/** The rows are where this plan found them, or where it puts them. */
export const rowsAre = (
  plan: AccessPlan,
  when: "before" | "after",
  rows: readonly AccessRow[],
): boolean =>
  plan.changes.every((change) =>
    same(change[when], rows.find((row) => row.id === change.row.id)?.state ?? null),
  );

/** A company team's rows all end on the same day. Otherwise one of them was changed alone. */
function teamEnd(open: readonly AccessRow[]) {
  const ends = new Set(open.map((row) => row.state.expiresAt));
  if (ends.size > 1) refuse("RECORDS_DISAGREE");
  return [...ends][0] ?? null;
}

/** The company team one person's seat is on. */
export function teamOfSeat(request: ChangeRequest): string | null {
  if (request.action === "give")
    return request.opens === "company_team" ? request.companyTeam : null;
  if (!("source" in request)) return null;
  if (request.source === COMPANY) return request.sourceId.split(":")[0] ?? null;
  return request.source === GIVEN && request.sourceId.startsWith("company_team:")
    ? (request.sourceId.split(":")[1] ?? null)
    : null;
}

const lasts = (end: string | null, until: string | null) =>
  end === null || (until !== null && Date.parse(end) >= Date.parse(until));

/** The rows as they should be, without the note about who changed them. */
function wanted(request: ChangeRequest, facts: Facts, draft: Draft): RowChange[] {
  const now = Date.parse(draft.createdAt);
  if (request.action === "give") {
    const [person] = facts.people;
    if (!person) return refuse("PERSON_NOT_FOUND");
    if (request.opens === "course" && !facts.courseExists) refuse("COURSE_NOT_FOUND");
    const team = facts.team.filter((row) => live(row, now));
    if (request.opens === "company_team" && team.length === 0) refuse("TEAM_NOT_FOUND");
    const ends = request.opens === "company_team" ? teamEnd(team) : endOf(request, now);
    // A team without an end has nobody who ends it. Give it one first.
    if (request.opens === "company_team" && ends === null) refuse("RECORDS_DISAGREE");
    const course = request.opens === "course" ? request.course : null;
    const has = facts.rows.filter(
      (row) =>
        live(row, now) &&
        lasts(row.state.expiresAt, ends) &&
        (course === null
          ? row.entitlementType !== COURSE_TYPE && row.entitlementType !== QUARANTINE_TYPE
          : row.entitlementType === COURSE_TYPE && row.state.metadata["sellableId"] === course),
    );
    if (has.length > 0 || (course === null && facts.seats.some((s) => lasts(s.expiresAt, ends))))
      refuse("ALREADY_HAS_ACCESS");
    const what =
      request.opens === "course"
        ? `course:${request.course}`
        : request.opens === "company_team"
          ? `company_team:${request.companyTeam}`
          : "everything";
    return [
      {
        row: {
          id: `${GIVEN}:${draft.changeId}`,
          entitlementType: course === null ? EVERYTHING_TYPE : COURSE_TYPE,
          userId: person.userId,
          sourceType: GIVEN,
          sourceId: `${what}:${draft.changeId}`,
        },
        before: null,
        after: {
          expiresAt: ends,
          closed: false,
          // The access rule opens a course by these two.
          metadata:
            course === null
              ? { source: GIVEN }
              : { source: GIVEN, sellableType: "Playlist", sellableId: course },
        },
      },
    ];
  }
  const whole = !("source" in request);
  if (!whole && (PLANS as readonly string[]).includes(request.source)) {
    const { source, sourceId } = request;
    const known = facts.rows.some((row) => row.sourceType === source && row.sourceId === sourceId);
    return known
      ? refuse("KEPT_BY_A_PLAN", { keptBy: { source, sourceId } })
      : refuse("NOTHING_OPEN");
  }
  const rows = whole ? facts.rows : belongTogether(facts.rows, request.source, request.sourceId);
  const open = rows.filter((row) => !row.state.closed);
  if ("oldPlan" in request && facts.ended === null) refuse("STRIPE_UNCLEAR");
  if ("companyTeam" in request && open.length === 0) refuse("TEAM_NOT_FOUND");
  const change = (state: (row: AccessRow) => Partial<RowState>): RowChange[] =>
    open.map(({ state: before, ...row }) => {
      const after = { ...before, ...state({ ...row, state: before }) };
      return { row, before, after };
    });
  if (request.action === "end") {
    if (!open.some((row) => live(row, now))) refuse("NOTHING_OPEN");
    return change(() => ({ closed: true }));
  }
  // One seat with a date of its own would stop the whole team's next renewal.
  if (teamOfSeat(request) !== null) refuse("MOVE_THE_WHOLE_TEAM");
  if (open.length === 0) refuse("NOTHING_OPEN");
  // Half of it was closed before. A new date would only help the other half.
  if (!whole && open.length < rows.length) refuse("RECORDS_DISAGREE");
  if (whole) teamEnd(open);
  const ends = endOf(request, now);
  if (open.every((row) => row.state.expiresAt === ends)) refuse("NOTHING_TO_CHANGE");
  return change(() => ({ expiresAt: ends }));
}
const QUARANTINE_TYPE = "egghead_legacy_pro_quarantine";
const names = (sources: readonly string[]) =>
  [...new Set(sources)].toSorted((a, b) => a.localeCompare(b));

const listed = (person: Person) => ({ userId: person.userId, email: person.email });
/** They can't sign in, so a seat gives them nothing. */
const shutOut = (person: Person) => person.blocked || person.noSignIn;
/** Each once: a team has a row for every seat, and they all say the same. */
const kept = (rows: Facts["opened"]) =>
  [
    ...new Map(
      rows.map(({ source, type, expiresAt, country }) => {
        const what = { source, type, expiresAt, ...(country ? { country } : {}) };
        return [canonicalBridge(what), what] as const;
      }),
    ),
  ]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([, what]) => what);

/** Judge the request on the facts, and say exactly which rows change to what. */
export function draftPlan(
  draft: Draft,
  request: ChangeRequest,
  receipt: AccessReceipt | null,
  facts: Facts,
): AccessPlan {
  const { createdAt, changeId } = draft;
  const note = {
    change: changeId,
    action: receipt ? "undo" : request.action,
    at: createdAt,
    reason: request.reason,
    supportReference: request.supportReference,
    ...(receipt ? { undoes: receipt.plan.changeId } : {}),
  };
  const companyTeam =
    "companyTeam" in request && request.action !== "give" ? request.companyTeam : null;
  const oldPlan = "oldPlan" in request ? request.oldPlan : null;
  /** The number of a whole team or plan, or null for one person. */
  const whole = companyTeam ?? oldPlan;
  if (receipt) {
    // Somebody who joined the team since would be left with another date than the rest.
    const open = facts.rows.filter((row) => !row.state.closed).map((row) => row.id);
    const ours = new Set(receipt.plan.changes.map((change) => change.row.id));
    if (
      !rowsAre(receipt.plan, "after", facts.rows) ||
      (whole !== null && open.some((row) => !ours.has(row)))
    )
      refuse("CHANGED_SINCE");
  }
  const others = facts.team.filter(
    (row) => !receipt?.plan.changes.some((change) => change.row.id === row.id),
  );
  const team = others.filter((row) => !row.state.closed);
  // Their team was ended after them. Only somebody who was the whole team gets the old day.
  if (
    others.length > 0 &&
    team.length === 0 &&
    receipt?.plan.changes.some(({ before }) => before !== null)
  )
    refuse("CHANGED_SINCE");
  const leftOut = new Map<string, Person>();
  const stayClosed: RowChange[] = [];
  const changes = (
    receipt
      ? receipt.plan.changes.map(
          ({ row, before, after }): RowChange => ({
            row,
            before: after,
            after:
              before === null
                ? { ...after, closed: true }
                : // The team may have paid since. A seat ends with its team.
                  { ...before, expiresAt: team.length > 0 ? teamEnd(team) : before.expiresAt },
          }),
        )
      : wanted(request, facts, draft)
  )
    .filter((change) => {
      const { row, before, after } = change;
      if (whole === null || !before?.closed || after.closed) return true;
      // Whose it is now. The receipt only knows whose it was.
      const today = facts.rows.find((found) => found.id === row.id)?.userId ?? null;
      const userId = today ?? row.userId;
      if (userId === null) return true;
      const person = facts.people.find((found) => found.userId === today);
      if (person && !person.blocked && !person.unavailable) return true;
      leftOut.set(
        userId,
        person ?? { userId, email: "", blocked: false, unavailable: true, noSignIn: true },
      );
      stayClosed.push(change);
      return false;
    })
    .map(({ row, before, after }) => ({
      row,
      before,
      after: { ...after, metadata: { ...after.metadata, [BY_HAND_KEY]: note } },
    }));
  if (changes.length === 0) refuse(oldPlan === null ? "PERSON_BLOCKED" : "NOBODY_TO_RESTORE");
  // The list would name only one person, or only the company's people. An undo puts back what
  // was there.
  const opensForOthers = ({ row }: RowChange) =>
    facts.seated.some((seat) => seat.rowId === row.id && seat.userId !== row.userId);
  if (oldPlan === null && !receipt && changes.some(opensForOthers)) refuse("OPENS_FOR_OTHERS");
  // A new day for a whole team is for everybody on it, blocked or not. The company pays for
  // them, somebody blocked can't sign in, and one row with another day would stop the team's
  // next renewal.
  if (whole === null && changes.some(more)) {
    if (facts.people.some((person) => person.blocked)) refuse("PERSON_BLOCKED");
    if (facts.people.some((person) => person.unavailable)) refuse("PERSON_UNAVAILABLE");
  }
  const now = Date.parse(createdAt);
  const changed = new Set(changes.map((change) => change.row.id));
  const [person] = facts.people;
  // On a plan, only whose access really changes: by a row of their own or by a seat, and not
  // by a row whose day is over.
  const whoseAccess = (some: readonly RowChange[]) => {
    const given = some.filter(({ before, after }) => {
      const state = receipt ? after : before;
      return state !== null && isLive(state, now);
    });
    return facts.people.filter(({ userId }) =>
      given.some(
        ({ row }) =>
          facts.rows.some((today) => today.id === row.id && today.userId === userId) ||
          facts.seated.some((seat) => seat.rowId === row.id && seat.userId === userId),
      ),
    );
  };
  const affected = oldPlan === null ? facts.people : whoseAccess(changes);
  const without = whoseAccess(stayClosed);
  const people =
    oldPlan === null
      ? affected.filter(({ userId }) => !leftOut.has(userId))
      : affected.filter((who) => !receipt || !shutOut(who));
  const keeps = people.flatMap(({ userId }) => {
    const rows = facts.opened.filter(
      (row) =>
        row.userId === userId &&
        !changed.has(row.rowId) &&
        isLive({ closed: false, expiresAt: row.expiresAt }, now),
    );
    return rows.length === 0 ? [] : [{ userId, rows: kept(rows) }];
  });
  return {
    format: PLAN_FORMAT,
    ...draft,
    undoes: receipt?.plan.changeId ?? null,
    requestSha256: requestSha256(request),
    action: request.action,
    companyTeam,
    ...(oldPlan === null ? {} : { oldPlan }),
    ...(oldPlan === null || receipt || !facts.ended ? {} : { stripe: facts.ended }),
    people: people.map(listed),
    leftOut: [...leftOut.values()].map(listed),
    ...(oldPlan === null || !receipt
      ? {}
      : {
          noAccess: facts.people
            .filter((who) => !people.includes(who))
            .filter(
              (who) => leftOut.has(who.userId) || affected.includes(who) || without.includes(who),
            )
            .map(listed),
        }),
    takesAway: changes.some(less),
    confirm: whole ?? personHash(person?.userId ?? refuse("PERSON_NOT_FOUND")),
    changes,
    alsoHas:
      whole === null
        ? names([
            ...facts.rows
              .filter((row) => live(row, now) && !changed.has(row.id))
              .map((row) => row.sourceType),
            ...facts.seats.map((seat) => seat.source),
          ])
        : names(keeps.flatMap(({ rows }) => rows.map(({ source }) => source))),
    ...(oldPlan === null ? {} : { keeps }),
  };
}
