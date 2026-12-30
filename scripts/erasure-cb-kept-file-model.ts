// The kept file: what a deletion still has to know about old members once Rails is
// off. It is made once from Rails' own database, right after Rails stopped writing,
// and answers the same questions scripts/rails-erasure-cb-evidence.rb did.
//
// It has no address: only hashes under the suppression key. Rails ids, Stripe ids and
// times are in it as they are, so it is encrypted and private, and it says itself how
// long it may be used. Pure part only: no files and no database.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { date } from "./erasure-cb-date";
import { assertEverythingAsked, railsEvidenceSchema, refuse } from "./erasure-cb-evidence";
import type { RailsFacts } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";

export const KEPT_FILE_FORMAT = "egghead-rails-kept/v1";
const MAGIC = Buffer.from("EGGKEPT1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;

const hmacSchema = z.string().regex(/^[a-f0-9]{64}$/);
const railsIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
const customerSchema = z.string().regex(/^cus_[A-Za-z0-9]+$/);
const time = z.iso.datetime().nullable();
const count = z.number().int().nonnegative();

const planSchema = z.strictObject({
  createdAt: time,
  /** Stripe says whether this one runs, every time somebody asks. */
  stripeId: z
    .string()
    .regex(/^sub_[A-Za-z0-9]+$/)
    .nullable(),
  /** What Rails said when it closed. */
  running: z.boolean(),
  paidUntil: time,
});
const purchaseSchema = z.strictObject({
  createdAt: time,
  unrefunded: z.boolean(),
  /** A claimed gift isn't: Rails doesn't say who paid for it. */
  own: z.boolean(),
  chargeId: z
    .string()
    .regex(/^(?:ch|py)_[A-Za-z0-9]+$/)
    .nullable(),
});
const factsShape = {
  id: railsIdSchema,
  createdAt: time,
  lastSignInAt: time,
  customerIds: z.array(customerSchema),
  plans: z.array(planSchema),
  purchases: z.array(purchaseSchema),
};
const exportedPerson = z.strictObject({
  kind: z.literal("person"),
  email: z.string(),
  contacts: z.array(z.string()),
  ...factsShape,
});
/** Rails deleted them: only their id is left there. */
const exportedDeletion = z.strictObject({ kind: z.literal("deleted"), id: railsIdSchema });
const exportMeta = z.strictObject({
  kind: z.literal("meta"),
  format: z.literal("egghead-rails-kept-export/v1"),
  takenAt: z.iso.datetime(),
});
const exportCounts = z.strictObject({
  kind: z.literal("counts"),
  people: count,
  scrambled: count,
  withoutAddress: count,
  users: count,
  plans: count,
  purchases: count,
});
const keptPersonSchema = z.strictObject({
  /** The login's address, and the other addresses Rails had for them. */
  login: hmacSchema,
  contacts: z.array(hmacSchema),
  ...factsShape,
});
export type KeptPerson = z.infer<typeof keptPersonSchema>;

const newest = (times: readonly (string | null)[]) => {
  const last = times.reduce((most, at) => Math.max(most, date(at) ?? -Infinity), -Infinity);
  return Number.isFinite(last) ? new Date(last).toISOString() : null;
};
/** When the newest account in the export was made, and the newest purchase. */
export function newestIn(people: readonly Pick<KeptPerson, "createdAt" | "purchases">[]) {
  return {
    newestAccountAt: newest(people.map((person) => person.createdAt)),
    newestPurchaseAt: newest(
      people.flatMap((person) => person.purchases.map((purchase) => purchase.createdAt)),
    ),
  };
}
type Deletion = z.infer<typeof railsEvidenceSchema>["facts"][number];
const headerSchema = z.strictObject({
  format: z.literal(KEPT_FILE_FORMAT),
  /** Who approved it, like the approval of a date authority. */
  approval: z.string().trim().min(1).max(200),
  /** Rails wrote nothing after this. */
  closedAt: z.iso.datetime(),
  takenAt: z.iso.datetime(),
  keepUntil: z.iso.datetime(),
  people: count,
  deletions: count,
});
export type KeptFile = {
  readonly header: Omit<z.infer<typeof headerSchema>, "people" | "deletions">;
  readonly people: readonly KeptPerson[];
  /** Whom Rails deleted and our own pass hadn't finished: their last evidence, as it was. */
  readonly deletions: readonly Deletion[];
};

const NEWLINE = 0x0a;
/**
 * Line by line, because the whole text can be longer than one string may be. In another
 * encoding an address would have another hash, and its owner would be nobody.
 */
function* lines(bytes: Buffer, invalid: string): Generator<string, undefined> {
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text = (start: number, end: number) => {
    try {
      return strict.decode(bytes.subarray(start, end));
    } catch {
      return refuse(invalid);
    }
  };
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(NEWLINE, start);
    if (end === -1) return refuse("KEPT_FILE_CUT_SHORT");
    yield text(start, end);
    start = end + 1;
  }
  return undefined;
}
function parsed<T>(line: string | undefined, schema: z.ZodType<T>, code: string): T {
  try {
    return schema.parse(JSON.parse(line ?? ""));
  } catch {
    // Never quote the line: it can hold an address.
    return refuse(code);
  }
}

/** Rails deleted them, or the evidence couldn't say who it was. */
const isDeletion = ({ evidence }: Deletion) =>
  evidence.erasureAt !== null ||
  evidence.newerRailsAccounts !== undefined ||
  evidence.authorityConflict === true ||
  evidence.custodyUnresolvedUpperBound === true ||
  (evidence.preAxiomUnresolvedBindings ?? 0) > 0 ||
  evidence.preAxiomBindings?.some((binding) => binding.scrambled) === true;

const BATCH = 2000;
/** One line of the export, with hashes where the addresses were. */
async function withoutAddresses(
  { id, email, contacts, ...facts }: z.infer<typeof exportedPerson>,
  key: string,
): Promise<KeptPerson> {
  const login = await suppressionHmac(email, key);
  const others = await Promise.all(
    contacts
      .filter((contact) => normalizeSuppressionEmail(contact))
      .map((contact) => suppressionHmac(contact, key)),
  );
  return {
    id,
    login,
    contacts: [...new Set(others)].filter((hmac) => hmac !== login).toSorted(),
    createdAt: facts.createdAt,
    lastSignInAt: facts.lastSignInAt,
    customerIds: facts.customerIds.toSorted(),
    plans: facts.plans,
    purchases: facts.purchases,
  };
}

const exportRow = z.discriminatedUnion("kind", [exportedPerson, exportedDeletion, exportCounts]);
/** One export, checked against its own counts. */
export async function readKeptExport(bytes: Buffer, key: string) {
  const invalid = "KEPT_EXPORT_INVALID";
  const people: KeptPerson[] = [];
  const deleted: string[] = [];
  let meta: z.infer<typeof exportMeta> | undefined;
  let counts: z.infer<typeof exportCounts> | undefined;
  const batches: z.infer<typeof exportedPerson>[][] = [];
  for (const line of lines(bytes, invalid)) {
    if (counts) refuse(invalid);
    if (!meta) meta = parsed(line, exportMeta, invalid);
    else {
      const row = parsed(line, exportRow, invalid);
      if (row.kind === "counts") counts = row;
      else if (row.kind === "deleted") deleted.push(row.id);
      else {
        // The addresses are hashed a batch at a time.
        const batch = batches.at(-1);
        if (batch && batch.length < BATCH) batch.push(row);
        else batches.push([row]);
      }
    }
  }
  await sequence(batches, async (batch) => {
    people.push(...(await Promise.all(batch.map((row) => withoutAddresses(row, key)))));
  });
  if (!meta || !counts) return refuse(invalid);
  const sum = (of: (person: KeptPerson) => number) =>
    people.reduce((total, person) => total + of(person), 0);
  if (
    counts.people !== people.length ||
    counts.scrambled !== deleted.length ||
    counts.people + counts.scrambled + counts.withoutAddress !== counts.users ||
    counts.plans !== sum((person) => person.plans.length) ||
    counts.purchases !== sum((person) => person.purchases.length) ||
    new Set([...people.map((person) => person.id), ...deleted]).size !==
      people.length + deleted.length
  )
    refuse("KEPT_EXPORT_COUNTS_DIFFER");
  return { takenAt: meta.takenAt, people, deleted, counts };
}

/** Puts the export and the last evidence of the open deletions into one file. */
export function buildKeptFile(input: {
  readonly takenAt: string;
  readonly people: readonly KeptPerson[];
  readonly evidence: z.infer<typeof railsEvidenceSchema>;
  readonly closedAt: string;
  readonly keepUntil: string;
  readonly approval: string;
}): KeptFile {
  const { takenAt, people, evidence, closedAt } = input;
  // Before that, somebody could still sign in there, buy, or be deleted.
  if (Date.parse(takenAt) < Date.parse(closedAt)) refuse("KEPT_EXPORT_BEFORE_CLOSING");
  if (Date.parse(evidence.capturedAt) < Date.parse(closedAt))
    refuse("KEPT_DELETIONS_BEFORE_CLOSING");
  if (!(Date.parse(input.keepUntil) > Date.parse(takenAt))) refuse("KEPT_FILE_EXPIRED");
  // The time is typed in. An account, a sign-in, a plan or a purchase from after it says
  // that it is wrong, or that Rails still wrote. A copy that lags behind has nothing too
  // new in it: the export itself refuses to run on one.
  const later = people.filter((person) =>
    [
      person.createdAt,
      person.lastSignInAt,
      ...person.plans.map((plan) => plan.createdAt),
      ...person.purchases.map((purchase) => purchase.createdAt),
    ].some((at) => (date(at) ?? -Infinity) > Date.parse(closedAt)),
  );
  if (later.length) refuse(`KEPT_WRITES_AFTER_CLOSING:${later.length}`);
  const deletions = evidence.facts.filter(isDeletion);
  // After this nobody can ask Rails again.
  if (deletions.some((row) => row.evidence.preAxiomReadComplete !== true))
    refuse("KEPT_DELETIONS_INCOMPLETE");
  assertEverythingAsked(deletions);
  // A login at a deleted person's address is a newer account, and the evidence has to
  // name it. Otherwise it would be taken for the one that was deleted.
  const logins = byLogin(people);
  for (const { hmac, evidence: facts } of deletions) {
    const known = new Set([
      facts.resolvedRailsUserId ?? "",
      ...(facts.newerRailsAccounts ?? []).map((account) => account.railsUserId),
    ]);
    if (facts.erasureAt !== null && logins.get(hmac)?.some((person) => !known.has(person.id)))
      refuse("KEPT_DELETIONS_OUTDATED");
  }
  return {
    header: {
      format: KEPT_FILE_FORMAT,
      approval: input.approval,
      closedAt,
      takenAt,
      keepUntil: input.keepUntil,
    },
    people,
    deletions,
  };
}

const cipherKey = (key: string) =>
  new Uint8Array(hkdfSync("sha256", key, "egghead-erasure-cb-v1", "rails-kept-file-v1", 32));

export function sealKeptFile(file: KeptFile, key: string): Buffer {
  const header = headerSchema.parse({
    ...file.header,
    people: file.people.length,
    deletions: file.deletions.length,
  });
  const text = Buffer.concat(
    [header, ...file.people, ...file.deletions].map((row) =>
      Buffer.from(`${JSON.stringify(row)}\n`, "utf8"),
    ),
  );
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", cipherKey(key), iv);
  cipher.setAAD(MAGIC);
  const sealed = [cipher.update(gzipSync(text)), cipher.final()];
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ...sealed]);
}

export function openKeptFile(bytes: Buffer, key: string): KeptFile {
  const invalid = "KEPT_FILE_INVALID";
  const start = MAGIC.length + IV_BYTES + TAG_BYTES;
  if (bytes.length <= start || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) refuse(invalid);
  let text: Buffer;
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      cipherKey(key),
      bytes.subarray(MAGIC.length, MAGIC.length + IV_BYTES),
    );
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(bytes.subarray(MAGIC.length + IV_BYTES, start));
    text = gunzipSync(Buffer.concat([decipher.update(bytes.subarray(start)), decipher.final()]));
  } catch {
    // The wrong key, or a file that was changed.
    return refuse(invalid);
  }
  const rows = lines(text, invalid);
  const {
    people: size,
    deletions: open,
    ...header
  } = parsed(rows.next().value, headerSchema, invalid);
  const people: KeptPerson[] = [];
  const deletions: Deletion[] = [];
  const deletionSchema = railsEvidenceSchema.shape.facts.element;
  for (const line of rows)
    if (people.length < size) people.push(parsed(line, keptPersonSchema, invalid));
    else deletions.push(parsed(line, deletionSchema, invalid));
  if (people.length !== size || deletions.length !== open) refuse(invalid);
  return { header, people, deletions };
}

/** Past its date, nobody may use it any more. */
export function assertKept(file: KeptFile, now: number) {
  if (!(now <= Date.parse(file.header.keepUntil))) refuse("KEPT_FILE_EXPIRED");
}

export function byLogin(people: readonly KeptPerson[]): ReadonlyMap<string, readonly KeptPerson[]> {
  const logins = new Map<string, KeptPerson[]>();
  for (const person of people) {
    const others = logins.get(person.login);
    if (others) others.push(person);
    else logins.set(person.login, [person]);
  }
  return logins;
}

/** Whom an open deletion is about, if the evidence knows. */
export const deletedId = ({ evidence }: Deletion) =>
  evidence.ownRailsUserId ?? evidence.resolvedRailsUserId ?? null;

/** Every Rails id the file still says something about. */
export const keptRailsIds = (file: KeptFile): string[] => [
  ...new Set([
    ...file.people.map((person) => person.id),
    ...file.deletions.flatMap((row) => deletedId(row) ?? []),
    ...file.deletions.flatMap((row) =>
      (row.evidence.newerRailsAccounts ?? []).map((account) => account.railsUserId),
    ),
  ]),
];

/**
 * An open deletion without the newer accounts that are deleted by now. The rest of what it
 * says is about the deleted person alone, so it reads as if those had never been there.
 */
function withoutNewer(row: Deletion, deleted: ReadonlySet<string>): Deletion {
  const { newerRailsAccounts, ownRailsUserId, ...evidence } = row.evidence;
  const left = newerRailsAccounts?.filter((account) => !deleted.has(account.railsUserId)) ?? [];
  const gone = (newerRailsAccounts?.length ?? 0) - left.length;
  if (!gone) return row;
  const [first, ...others] = left;
  const facts = {
    ...evidence,
    railsUserCount: Math.max(0, (evidence.railsUserCount ?? 0) - gone),
    preAxiomBindings: evidence.preAxiomBindings?.map((binding) =>
      Object.assign({}, binding, { otherLiveUsers: Math.max(0, binding.otherLiveUsers - gone) }),
    ),
  };
  return {
    hmac: row.hmac,
    evidence: first
      ? { ...facts, ownRailsUserId, newerRailsAccounts: [first, ...others] }
      : { ...facts, resolvedRailsUserId: ownRailsUserId ?? null },
  };
}

/** The file without the lines of these people. */
export function withoutPeople(file: KeptFile, deleted: ReadonlySet<string>): KeptFile {
  return {
    header: file.header,
    people: file.people.filter((person) => !deleted.has(person.id)),
    deletions: file.deletions
      .filter((row) => !deleted.has(deletedId(row) ?? ""))
      .map((row) => withoutNewer(row, deleted)),
  };
}

const NOBODY: RailsFacts = {
  preAxiomBindings: [],
  preAxiomReadComplete: true,
  preAxiomUnresolvedBindings: 0,
  preAxiomLiveSubscriptions: 0,
  authorityConflict: false,
  custodyUnresolvedUpperBound: false,
  railsUserCount: 0,
  resolvedRailsUserId: null,
  loginAtAddress: false,
  importedAt: null,
  erasureAt: null,
  userCreatedAt: null,
  lastSignInAt: null,
  subscriptionIds: [],
  customerIds: [],
  subscriptions: [],
  purchases: [],
  coverage: "partial",
};

/**
 * Whether a plan counts as running, by the file alone. Rails can't say any more that
 * one ended, so its last word would hold a member for good:
 * - one with a Stripe subscription is Stripe's to answer. The pass asks for it by its
 *   id, and a plan Stripe doesn't have holds the person, as an answer that never came.
 * - any other runs until the date it was paid for. Without that date it runs, and
 *   somebody has to look.
 */
const runs = (plan: KeptPerson["plans"][number], now: number) =>
  plan.running && plan.stripeId === null && !((date(plan.paidUntil) ?? Infinity) <= now);

/** What Rails would have said about this one account. */
export function personFacts(person: KeptPerson, now: number): RailsFacts {
  const subscriptions = person.plans.flatMap((plan) =>
    plan.createdAt === null
      ? []
      : [
          {
            createdAt: plan.createdAt,
            live: runs(plan, now),
            stripeId: plan.stripeId,
            paidUntil: plan.paidUntil,
          },
        ],
  );
  return {
    ...NOBODY,
    railsUserCount: 1,
    resolvedRailsUserId: person.id,
    loginAtAddress: true,
    preAxiomLiveSubscriptions: person.plans.filter((plan) => runs(plan, now)).length,
    userCreatedAt: person.createdAt,
    lastSignInAt: person.lastSignInAt,
    subscriptionIds: [...new Set(person.plans.flatMap((plan) => plan.stripeId ?? []))],
    customerIds: person.customerIds,
    subscriptions,
    purchases: person.purchases.flatMap(({ createdAt, unrefunded, own, chargeId }) =>
      createdAt === null ? [] : [{ createdAt, unrefunded, selfInitiated: own, chargeId }],
    ),
    // As Rails did: a plan or purchase without a time can't be judged.
    coverage: [...person.plans, ...person.purchases].some((row) => row.createdAt === null)
      ? "partial"
      : "complete",
  };
}

/** Of these addresses, the ones that are nobody's login and some account's contact. */
export function contactOnly(file: KeptFile, hmacs: readonly string[]): string[] {
  const known = new Set([
    ...file.people.map((person) => person.login),
    ...file.deletions.map((row) => row.hmac),
  ]);
  const contacts = new Set(file.people.flatMap((person) => person.contacts));
  return hmacs.filter((hmac) => contacts.has(hmac) && !known.has(hmac));
}

/** The facts for each of these addresses, as Rails would have given them. */
export function keptFacts(
  file: KeptFile,
  hmacs: readonly string[],
  now: number,
): { hmac: string; evidence: RailsFacts }[] {
  const logins = byLogin(file.people);
  const deletions = new Map(file.deletions.map((row) => [row.hmac, row.evidence]));
  return hmacs.map((hmac) => {
    const deletion = deletions.get(hmac);
    if (deletion) return { hmac, evidence: deletion };
    const [person, ...others] = logins.get(hmac) ?? [];
    if (!person) return { hmac, evidence: NOBODY };
    return {
      hmac,
      // Two logins that differ only in how the address is written: nobody can say
      // which of them asked.
      evidence: others.length
        ? { ...NOBODY, railsUserCount: 1 + others.length }
        : personFacts(person, now),
    };
  });
}
