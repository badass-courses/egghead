// Which GitHub links the new site should have, and why. No I/O here:
// github-links.ts reads the facts and applies an approved plan.
import { createHash } from "node:crypto";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import {
  bridgeHash,
  canonicalBridge,
  hmacSchema,
  indexBridgeRows,
} from "../apps/web/src/access/access-bridge-model";

/** Every reason a run stops. Codes only: safe to print and to log. */
export type RefusalCode =
  /** The command, its files or its credentials. */
  | "INPUT_INVALID"
  | "RAILS_EXPORT_INCOMPLETE"
  | "RAILS_EXPORT_EXPIRED"
  | "PLAN_MISMATCH"
  | "PLAN_EXPIRED"
  | "SECOND_PERSON_REQUIRED"
  | "WRONG_DATABASE"
  | "KEY_MISMATCH"
  | "APPROVAL_REQUIRED"
  /** The new site offers GitHub sign-in, so Rails no longer decides. */
  | "GITHUB_SIGN_IN_ON"
  | "WRONG_SITE"
  | "SITE_UNREADABLE"
  /** Clearing one member's note. */
  | "ACCOUNT_NOT_FOUND"
  | "ACCOUNT_ERASED"
  | "ACCOUNT_BANNED"
  | "ADDRESS_SUPPRESSED"
  | "NO_NOTE"
  | "CHANGED_SINCE"
  | "TRY_AGAIN";

export class GithubLinksRefused extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode) {
    super(`github_links_refused: ${code}`);
    this.name = "GithubLinksRefused";
    this.code = code;
  }
}
export function refuseLinks(code: RefusalCode): never {
  throw new GithubLinksRefused(code);
}

/** Facts go stale: an approval is for what someone just read. */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const isFresh = (takenAt: string, now: number) => {
  const age = now - Date.parse(takenAt);
  // A few minutes ahead is two clocks. More than that isn't a time to trust.
  return age <= MAX_AGE_MS && age >= -5 * 60 * 1000;
};

const id = z.string().min(1).max(255);
/** The desk's case reference; never an address, name or provider id. */
const reference = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const personSchema = z.string().trim().min(1).max(120);
/** The id of the message in which the second person posted the plan's hash. */
export const messageSchema = z.string().regex(/^[A-Za-z0-9._:/#-]{6,200}$/);
/** Where the production database's site answers, now and after it moves. */
export const PRODUCTION_SITES = ["https://egghead-web.vercel.app", "https://egghead.io"];
/** The new site's own address: an origin and nothing more. */
export const siteSchema = z.string().refine((value) => {
  const url = URL.parse(value);
  const local = url?.protocol === "http:" && url.hostname === "127.0.0.1";
  return url?.origin === value && (url.protocol === "https:" || local);
});
const samePerson = (name: string) => name.trim().replaceAll(/\s+/g, " ").toLowerCase();
export const isSecondPerson = (maker: string, approver: string) =>
  samePerson(maker) !== samePerson(approver);

export const emailSha256 = (email: string) =>
  createHash("sha256").update(normalizeSuppressionEmail(email)).digest("hex");

// --- What each side says ----------------------------------------------------

const railsRowSchema = z.strictObject({
  id,
  github: id,
  /** Null when Rails has no address, which then matches nobody's. */
  emailSha256: hmacSchema.nullable(),
  pro: z.boolean(),
  recent: z.boolean(),
  banned: z.boolean(),
});
export type RailsRow = z.infer<typeof railsRowSchema>;
const railsEndSchema = z.strictObject({
  rows: z.number().int().nonnegative(),
  takenAt: z.iso.datetime(),
});

/** scripts/sql/rails-github-links-export.sql's output. Its last line counts the
 * others. Without that check, a file cut short would remove good links. */
export function parseRailsExport(text: string) {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const json = z.array(z.unknown()).parse(lines.map((line): unknown => JSON.parse(line)));
  const end = railsEndSchema.safeParse(json.at(-1));
  if (!end.success) return refuseLinks("RAILS_EXPORT_INCOMPLETE");
  const rows = z.array(railsRowSchema).parse(json.slice(0, -1));
  if (
    rows.length === 0 ||
    rows.length !== end.data.rows ||
    new Set(rows.map((row) => row.id)).size !== rows.length
  )
    return refuseLinks("RAILS_EXPORT_INCOMPLETE");
  return { rows, takenAt: end.data.takenAt };
}

export type Member = {
  readonly userId: string;
  readonly railsId: string | null;
  readonly emailSha256: string;
  readonly erased: boolean;
  readonly suppressed: boolean;
  readonly banned: boolean;
  /** They turned GitHub off here. That beats whatever Rails says. */
  readonly disconnected: boolean;
  /** Null when not read: only a GitHub account that several Rails accounts have
   * needs these two. */
  readonly signedIn: boolean | null;
  readonly pro: boolean | null;
};
export type Link = {
  readonly github: string;
  readonly userId: string;
  /** The import stores no tokens. A row with one came from somewhere else. */
  readonly token: boolean;
};

/** A person's answer: this GitHub account belongs to this member. */
export const decisionsSchema = z
  .strictObject({
    version: z.literal(1),
    decisions: z.array(z.strictObject({ github: id, userId: id, supportReference: reference })),
  })
  .refine(({ decisions }) => new Set(decisions.map((row) => row.github)).size === decisions.length);
type Decision = z.infer<typeof decisionsSchema>["decisions"][number];

export const clearRequestSchema = z.strictObject({
  version: z.literal(1),
  userId: id,
  supportReference: reference,
});

// --- The plans --------------------------------------------------------------

/** A member as they were when this was planned. If either changed, it stops. */
const asPlanned = {
  userId: id,
  railsId: id,
  emailSha256: hmacSchema,
};
const removal = z.strictObject({
  github: id,
  ...asPlanned,
  why: z.enum([
    /** The member turned GitHub off here. */
    "disconnected",
    /** Their Rails account has no GitHub. */
    "goneFromRails",
    /** Their Rails account has a different GitHub. */
    "changedOnRails",
  ]),
});
/** A person gave a GitHub account to someone else than the member who has it.
 * Either it moves, or it stays: `from` never loses it for nothing. */
const move = z.strictObject({
  github: id,
  from: id,
  ...asPlanned,
  supportReference: reference,
});
const addition = z.strictObject({
  github: id,
  ...asPlanned,
  why: z.enum(["missing", "decided"]),
  supportReference: reference.nullable(),
});
export type Removal = z.infer<typeof removal>;
export type Move = z.infer<typeof move>;
export type Addition = z.infer<typeof addition>;

const personReason = z.enum([
  /** The row stores a token, so the import didn't write it. */
  "hasToken",
  /** Linked to a member whose address was erased once. They may have come back. */
  "suppressed",
  /** Linked to nobody, or to an erased or new-site-only member. */
  "unexplained",
  /** Their address isn't the same on both sites. */
  "emailDiffers",
  /** They would end up with two GitHub accounts. */
  "anotherGithub",
  /** Several Rails accounts have it; another one has Pro and the linked one doesn't. */
  "sharedProElsewhere",
  /** Several do; the linked one looks unused and another is active. */
  "sharedLinkedUnused",
  /** Several do, and it is linked to nobody here. */
  "sharedUnlinked",
  /** The decisions file asks for something that isn't allowed. */
  "decisionRefused",
]);
export type PersonReason = z.infer<typeof personReason>;
const personCase = z.strictObject({
  github: id,
  why: personReason,
  accounts: z.array(
    z.strictObject({
      railsId: id.nullable(),
      userId: id.nullable(),
      linked: z.boolean(),
      /** Null where it wasn't read. A person decides from these. */
      pro: z.boolean().nullable(),
      recentOnRails: z.boolean().nullable(),
      signedInHere: z.boolean().nullable(),
      /** Whether both sites have the same address for them. */
      sameEmail: z.boolean().nullable(),
    }),
  ),
});

const header = {
  createdAt: z.iso.datetime(),
  target: hmacSchema,
  madeBy: personSchema,
};
const linksPlanSchema = z.strictObject({
  format: z.literal("egghead-github-links/v1"),
  ...header,
  railsTakenAt: z.iso.datetime(),
  railsSha256: hmacSchema,
  /** Where the apply checks once more that GitHub sign-in is still off. */
  site: siteSchema,
  removals: z.array(removal),
  moves: z.array(move),
  additions: z.array(addition),
  /** Nobody gets these until a line in the decisions file says who. A link among
   * them stays too, unless its member turned GitHub off or Rails changed it. */
  people: z.array(personCase),
  counts: z.record(z.string(), z.number().int()),
});
const clearPlanSchema = z.strictObject({
  format: z.literal("egghead-github-note-clear/v1"),
  ...header,
  userId: id,
  supportReference: reference,
  /** The note as stored, so a newer Disconnect isn't cleared by an old plan. */
  note: z.string(),
});
export const planSchema = z.discriminatedUnion("format", [linksPlanSchema, clearPlanSchema]);
export type LinksPlan = z.infer<typeof linksPlanSchema>;
export type ClearPlan = z.infer<typeof clearPlanSchema>;
export const planText = (plan: LinksPlan | ClearPlan) => `${canonicalBridge(plan)}\n`;

export function parsePlanText(text: string, expected: string | undefined) {
  if (!expected || bridgeHash(text) !== expected) return refuseLinks("PLAN_MISMATCH");
  return planSchema.parse(JSON.parse(text));
}

// --- Deciding ---------------------------------------------------------------

/** Why this member can't be given a GitHub link, or null if they can. */
function blockedFrom(member: Member | undefined) {
  if (!member) return "notHere" as const;
  if (member.erased || member.suppressed) return "erased" as const;
  if (member.disconnected) return "disconnected" as const;
  return member.banned ? ("banned" as const) : null;
}

type Facts = {
  readonly rails: readonly RailsRow[];
  readonly members: readonly Member[];
  readonly links: readonly Link[];
  readonly decisions: readonly Decision[];
};
type Receiver = Member & { readonly railsId: string };
type Judged =
  | { readonly kind: "keep"; readonly as: string }
  | { readonly kind: "remove"; readonly why: Removal["why"]; readonly from: Receiver }
  | { readonly kind: "move"; readonly to: Receiver; readonly decision: Decision }
  | { readonly kind: "person"; readonly why: PersonReason };

/** The member, if they are still here and came from Rails. */
function onRails(member: Member | undefined): Receiver | undefined {
  if (!member || member.erased || member.suppressed || member.railsId === null) return undefined;
  return { ...member, railsId: member.railsId };
}

/** On either site, or null if one of the two wasn't read. */
const knownPro = (row: RailsRow | null, member: Member | undefined) => {
  if (row?.pro || member?.pro) return true;
  return row && member?.pro !== null ? false : null;
};

const sameEmail = (row: RailsRow | null, member: Member | undefined) =>
  row?.emailSha256 && member ? row.emailSha256 === member.emailSha256 : null;

const planned = ({ userId, railsId, emailSha256: address }: Receiver) => ({
  userId,
  railsId,
  emailSha256: address,
});

/**
 * Members are matched only by their Rails account number, never by address.
 * Rails is right about links until sign-in moves here, with one exception: a
 * member who turned GitHub off here stays off.
 */
export function planLinks(facts: Facts) {
  const owners = indexBridgeRows(facts.rails, (row) => row.github);
  const railsById = new Map(facts.rails.map((row) => [row.id, row]));
  const memberById = new Map(facts.members.map((member) => [member.userId, member]));
  const memberByRails = new Map(
    facts.members.flatMap((member) => (member.railsId === null ? [] : [[member.railsId, member]])),
  );
  const linkOf = new Map(facts.links.map((link) => [link.github, link]));
  const linksOfMember = indexBridgeRows(facts.links, (link) => link.userId);
  const decisionOf = new Map(facts.decisions.map((decision) => [decision.github, decision]));

  const hasPro = (row: RailsRow) => row.pro || memberByRails.get(row.id)?.pro === true;
  /** On either site. */
  const isUsed = (row: RailsRow) => row.recent || memberByRails.get(row.id)?.signedIn === true;

  function judgeLink(link: Link): Judged {
    const decision = decisionOf.get(link.github);
    const to = receiver(decision);
    if (to?.userId === link.userId) return { kind: "keep", as: "decided" };
    // Nothing moves or removes a row the import didn't write.
    if (link.token) return { kind: "person", why: "hasToken" };
    const member = memberById.get(link.userId);
    const holder = onRails(member);
    // A person's answer doesn't come before a member's own Disconnect.
    if (holder?.disconnected) return { kind: "remove", why: "disconnected", from: holder };
    if (decision && !to) return { kind: "person", why: "decisionRefused" };
    const alone: Judged = holder
      ? judgeAgainstRails(link, holder)
      : {
          kind: "person",
          why: member?.suppressed && !member.erased ? "suppressed" : "unexplained",
        };
    // What has to go anyway goes, whether or not the other member can have it.
    return decision && to && alone.kind !== "remove" ? { kind: "move", to, decision } : alone;
  }

  function judgeAgainstRails(link: Link, holder: Receiver): Judged {
    const has = railsById.get(holder.railsId);
    if (!has) return { kind: "remove", why: "goneFromRails", from: holder };
    if (has.github !== link.github) {
      // An answer can't bring them a link that has a token, so it doesn't count.
      const confirmed =
        receiver(decisionOf.get(has.github))?.userId === holder.userId &&
        linkOf.get(has.github)?.token !== true;
      return confirmed || has.emailSha256 === holder.emailSha256
        ? { kind: "remove", why: "changedOnRails", from: holder }
        : { kind: "person", why: "emailDiffers" };
    }
    const others = (owners.get(link.github) ?? []).filter((row) => row.id !== has.id);
    if (others.length === 0) return { kind: "keep", as: "matches" };
    // With Pro it stays, used or not.
    if (!hasPro(has)) {
      if (others.some(hasPro)) return { kind: "person", why: "sharedProElsewhere" };
      if (!isUsed(has) && others.some(isUsed)) return { kind: "person", why: "sharedLinkedUnused" };
    }
    return { kind: "keep", as: "matchesShared" };
  }

  /** Who a person's answer gives a GitHub account to, if it is allowed. It never
   * overrules a Disconnect or an erasure, never gives a member a GitHub account
   * that isn't on their own Rails account, and never gives them a second one
   * beside a row nothing here may remove. */
  function receiver(decision: Decision | undefined): Receiver | undefined {
    const member = onRails(decision && memberById.get(decision.userId));
    if (!decision || !member || blockedFrom(member) !== null) return undefined;
    const row = railsById.get(member.railsId);
    const allowed =
      row?.github === decision.github &&
      !row.banned &&
      !(linksOfMember.get(member.userId) ?? []).some(
        (link) => link.token && link.github !== decision.github,
      );
    return allowed ? member : undefined;
  }

  const judged = new Map(facts.links.map((link) => [link.github, judgeLink(link)]));
  const removals: Removal[] = [];
  const moves: Move[] = [];
  const additions: Addition[] = [];
  const people: z.infer<typeof personCase>[] = [];
  const counts: Record<string, number> = {};
  const count = (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1;
  };
  const askPerson = (github: string, why: PersonReason) => {
    const link = linkOf.get(github);
    const rows = owners.get(github) ?? [];
    const holder = link && memberById.get(link.userId);
    const describe = (row: RailsRow | null, member: Member | undefined, userId?: string) => ({
      railsId: row?.id ?? member?.railsId ?? null,
      userId: member?.userId ?? userId ?? null,
      linked: link !== undefined && (member?.userId ?? userId) === link.userId,
      pro: knownPro(row, member),
      recentOnRails: row?.recent ?? null,
      signedInHere: member?.signedIn ?? null,
      sameEmail: sameEmail(row, member),
    });
    const accounts = rows.map((row) => describe(row, memberByRails.get(row.id)));
    // Their own Rails account can have another GitHub account, or none.
    if (link && !accounts.some((account) => account.linked))
      accounts.push(describe(railsById.get(holder?.railsId ?? "") ?? null, holder, link.userId));
    people.push({ github, why, accounts });
    count(`person.${why}`);
  };
  /** Any link they keep under another GitHub account would make two. */
  const keepsAnother = (github: string, member: Member) =>
    (linksOfMember.get(member.userId) ?? []).some(
      (link) => link.github !== github && judged.get(link.github)?.kind !== "remove",
    );
  const add = (github: string, member: Receiver, decision?: Decision) => {
    if (keepsAnother(github, member)) return askPerson(github, "anotherGithub");
    const why = decision ? "decided" : "missing";
    additions.push({
      github,
      ...planned(member),
      why,
      supportReference: decision?.supportReference ?? null,
    });
    return count(`add.${why}`);
  };

  for (const github of new Set([...linkOf.keys(), ...owners.keys(), ...decisionOf.keys()])) {
    const link = linkOf.get(github);
    const verdict = judged.get(github);
    const rows = owners.get(github) ?? [];
    if (verdict?.kind === "person") {
      askPerson(github, verdict.why);
      continue;
    }
    if (verdict?.kind === "keep") {
      count(`keep.${verdict.as}`);
      // One GitHub account can be linked to one member, so these get nothing.
      for (const row of rows)
        if (memberByRails.has(row.id) && memberByRails.get(row.id)?.userId !== link?.userId)
          count("skip.linkedToAnother");
      continue;
    }
    if (link && verdict?.kind === "move") {
      const { to, decision } = verdict;
      if (keepsAnother(github, to)) {
        askPerson(github, "anotherGithub");
        continue;
      }
      const { supportReference } = decision;
      moves.push({ github, from: link.userId, ...planned(to), supportReference });
      count("move.decided");
      continue;
    }
    if (verdict?.kind === "remove") {
      removals.push({ github, ...planned(verdict.from), why: verdict.why });
      count(`remove.${verdict.why}`);
    }
    const decision = decisionOf.get(github);
    if (decision) {
      const to = receiver(decision);
      if (to) add(github, to, decision);
      else askPerson(github, "decisionRefused");
      continue;
    }
    const [row, ...others] = rows;
    if (!row) continue;
    if (others.length > 0) {
      if (rows.some((each) => blockedFrom(memberByRails.get(each.id)) === null))
        askPerson(github, "sharedUnlinked");
      else count("skip.shared");
      continue;
    }
    const member = memberByRails.get(row.id);
    const blocked = blockedFrom(member) ?? (row.banned ? "banned" : null);
    const to = onRails(member);
    if (blocked !== null || !to) count(`skip.${blocked ?? "notHere"}`);
    else if (to.emailSha256 !== row.emailSha256) askPerson(github, "emailDiffers");
    else add(github, to);
  }
  return { removals, moves, additions, people, counts };
}
