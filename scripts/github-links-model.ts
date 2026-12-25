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
const samePerson = (name: string) => name.trim().replaceAll(/\s+/g, " ").toLowerCase();
export const isSecondPerson = (maker: string, approver: string) =>
  samePerson(maker) !== samePerson(approver);

export const emailSha256 = (email: string) =>
  createHash("sha256").update(normalizeSuppressionEmail(email)).digest("hex");

// --- What each side says ----------------------------------------------------

const railsRowSchema = z.strictObject({
  id,
  github: id,
  emailSha256: hmacSchema,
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
  /** Read only for a GitHub account that several Rails accounts have. */
  readonly signedIn: boolean;
  readonly pro: boolean;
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

const removal = z.strictObject({
  github: id,
  userId: id,
  why: z.enum([
    /** The member turned GitHub off here. */
    "disconnected",
    /** Their Rails account has no GitHub. */
    "goneFromRails",
    /** Their Rails account has a different GitHub. */
    "changedOnRails",
    /** A person gave this GitHub account to another member. */
    "decided",
  ]),
  supportReference: reference.nullable(),
});
const addition = z.strictObject({
  github: id,
  userId: id,
  railsId: id,
  /** Their address here when this was planned; a later change stops the copy. */
  emailSha256: hmacSchema,
  why: z.enum(["missing", "decided"]),
  supportReference: reference.nullable(),
});
export type Removal = z.infer<typeof removal>;
export type Addition = z.infer<typeof addition>;

const personReason = z.enum([
  /** The row stores a token, so the import didn't write it. */
  "hasToken",
  /** Linked to nobody, or to an erased, suppressed or new-site-only member. */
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
      pro: z.boolean(),
      recentOnRails: z.boolean(),
      signedInHere: z.boolean(),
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
  removals: z.array(removal),
  additions: z.array(addition),
  /** Nothing here is changed. Each waits for a line in the decisions file. */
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
type Judged =
  | { readonly kind: "keep"; readonly as: string }
  | { readonly kind: "remove"; readonly why: Removal["why"]; readonly decision?: Decision }
  | { readonly kind: "person"; readonly why: PersonReason };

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

  function judgeLink(link: Link): Judged {
    const holder = memberById.get(link.userId);
    const decision = decisionOf.get(link.github);
    const allowed = decision !== undefined && isAllowed(decision);
    if (allowed && decision.userId === link.userId) return { kind: "keep", as: "decided" };
    // Nothing moves or removes a row the import didn't write.
    if (link.token) return { kind: "person", why: "hasToken" };
    if (decision)
      return allowed
        ? { kind: "remove", why: "decided", decision }
        : { kind: "person", why: "decisionRefused" };
    if (!holder || holder.erased || holder.suppressed || holder.railsId === null)
      return { kind: "person", why: "unexplained" };
    if (holder.disconnected) return { kind: "remove", why: "disconnected" };
    const has = railsById.get(holder.railsId);
    if (!has) return { kind: "remove", why: "goneFromRails" };
    if (has.github !== link.github) {
      const answer = decisionOf.get(has.github);
      const confirmed = answer?.userId === holder.userId && isAllowed(answer);
      return confirmed || has.emailSha256 === holder.emailSha256
        ? { kind: "remove", why: "changedOnRails" }
        : { kind: "person", why: "emailDiffers" };
    }
    const others = (owners.get(link.github) ?? []).filter((row) => row.id !== has.id);
    if (others.length === 0) return { kind: "keep", as: "matches" };
    if (!hasPro(has)) {
      if (others.some(hasPro)) return { kind: "person", why: "sharedProElsewhere" };
      if (!holder.signedIn && !has.recent && others.some((row) => row.recent))
        return { kind: "person", why: "sharedLinkedUnused" };
    }
    return { kind: "keep", as: "matchesShared" };
  }

  /** A person's answer never overrules a Disconnect or an erasure, never gives
   * a member a GitHub account that isn't on their own Rails account, and never
   * gives them a second one beside a row nothing here may remove. */
  function isAllowed(decision: Decision) {
    const member = memberById.get(decision.userId);
    if (!member || member.railsId === null || blockedFrom(member) !== null) return false;
    const row = railsById.get(member.railsId);
    return (
      row?.github === decision.github &&
      !row.banned &&
      !(linksOfMember.get(member.userId) ?? []).some(
        (link) => link.token && link.github !== decision.github,
      )
    );
  }

  const judged = new Map(facts.links.map((link) => [link.github, judgeLink(link)]));
  const removals: Removal[] = [];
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
      pro: row ? hasPro(row) : member?.pro === true,
      recentOnRails: row?.recent === true,
      signedInHere: member?.signedIn === true,
    });
    const accounts = rows.map((row) => describe(row, memberByRails.get(row.id)));
    if (link && !accounts.some((account) => account.linked))
      accounts.push(describe(null, holder, link.userId));
    people.push({ github, why, accounts });
    count(`person.${why}`);
  };
  const add = (github: string, member: Member, railsId: string, decision?: Decision) => {
    // Any link they keep under another GitHub account would make two.
    const keepsAnother = (linksOfMember.get(member.userId) ?? []).some(
      (link) => link.github !== github && judged.get(link.github)?.kind !== "remove",
    );
    if (keepsAnother) return askPerson(github, "anotherGithub");
    const why = decision ? "decided" : "missing";
    additions.push({
      github,
      userId: member.userId,
      railsId,
      emailSha256: member.emailSha256,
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
    if (link && verdict) {
      removals.push({
        github,
        userId: link.userId,
        why: verdict.why,
        supportReference: verdict.decision?.supportReference ?? null,
      });
      count(`remove.${verdict.why}`);
    }
    const decision = decisionOf.get(github);
    if (decision) {
      const member = memberById.get(decision.userId);
      if (member?.railsId && isAllowed(decision)) add(github, member, member.railsId, decision);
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
    if (blocked !== null || !member) count(`skip.${blocked ?? "notHere"}`);
    else if (member.emailSha256 !== row.emailSha256) askPerson(github, "emailDiffers");
    else add(github, member, row.id);
  }
  return { removals, additions, people, counts };
}
