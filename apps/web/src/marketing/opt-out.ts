import { createHmac, randomUUID } from "node:crypto";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { memberEmailChanges, MOVED_OFF_STATES } from "../db/member-email-changes";
import { erasureSuppression } from "../db/erasure-suppression";
import { users } from "../db/schema";
import { checkMarker, markerRow, markerSql, MissingMarketingKey } from "./marker";

type Links = { contactGuids?: readonly string[]; cioIds?: readonly string[] };
export type MarketingPerson = Required<Links> & { userId: string; email: string };
type Identity = Partial<MarketingPerson>;
type Transaction = Pick<MySql2Database, "select" | "insert" | "update" | "execute">;
type Target = Pick<typeof stops.$inferInsert, "kind" | "identifier">;

export const marketingEnabled = () => process.env["EGGHEAD_MARKETING_OPT_OUT"] === "true";

export function marketingKey() {
  const key = process.env["EGGHEAD_MARKETING_HMAC_KEY"];
  if (!key || key.trim() !== key || key === process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"])
    throw new MissingMarketingKey("Marketing key unavailable");
  return key;
}

export function blockKey() {
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  if (!key || key.trim() !== key) throw new MissingMarketingKey("Suppression key unavailable");
  return key;
}

export function eventDigest(...parts: string[]) {
  return createHmac("sha256", marketingKey()).update(JSON.stringify(parts)).digest("hex");
}

export const validIdentifier = /^[!-?A-~]{1,255}$/;
export class UnknownMarketingIdentity extends Error {}

function targets(input: Identity, address?: string) {
  const entries: Target[] = [];
  const add = (kind: Target["kind"], value?: string) => {
    if (!value?.trim()) return;
    if (!validIdentifier.test(value)) throw new Error("Invalid marketing identifier");
    entries.push({ kind, identifier: value });
  };
  add("address", address);
  add("user", input.userId);
  for (const id of input.contactGuids ?? []) add("contact", id.toLowerCase());
  for (const id of input.cioIds ?? []) add("cio", id);
  if (!entries.length) throw new UnknownMarketingIdentity();
  return entries;
}

export const matches = (entries: Target[]) =>
  or(
    ...entries.map(({ kind, identifier }) =>
      and(eq(stops.kind, kind), eq(stops.identifier, identifier)),
    ),
  );
const refused = (reason: string) => {
  console.error(`marketing_refused count=1 alert=marketing-${reason}`);
  return false;
};

/** Supply all known contact GUIDs and profile IDs. Passing these checks grants no consent. */
export async function maySendMarketing(person: MarketingPerson) {
  const verified = process.env["EGGHEAD_MARKETING_LIST_VERIFIED"] === "true";
  if (!marketingEnabled()) {
    if (verified) return refused("configuration");
    try {
      return !(await runtimeSuppressionCheck("send")(person.email));
    } catch (error) {
      throw marketingError(error);
    }
  }
  try {
    const email = normalizeSuppressionEmail(person.email);
    if (!person.userId?.trim() || !email) return refused("identity");
    if (!verified) return refused("unverified");
    if (
      [person.contactGuids, person.cioIds].some(
        (ids) => !Array.isArray(ids) || ids.some((id) => !id.trim()),
      )
    )
      return refused("identity");
    const address = await suppressionHmac(email, marketingKey());
    const block = await suppressionHmac(email, blockKey());
    const ids = targets(person, address);
    const { getEggheadDatabase } = await import("../db/adapter");
    const db = getEggheadDatabase();
    // One snapshot for both lists and the member's current address. A lift never permits marketing.
    const [result] = await db
      .select({
        id: users.id,
        email: users.email,
        ready: sql<number>`exists(select 1 from ${stops} where kind in ('address','user','contact','cio'))
          and exists(select 1 from ${erasureSuppression}) and BINARY (${sql.raw(markerSql)})=${markerRow(marketingKey()).identifier}`,
        blocked: sql<number>`exists(select 1 from ${erasureSuppression} where ${erasureSuppression.hmac}=${block})
       or exists(select 1 from ${stops} where ${stops.endedAt} is null and ${matches(ids)})`,
      })
      .from(users)
      .where(eq(users.id, person.userId));
    if (!result || result.id !== person.userId || normalizeSuppressionEmail(result.email) !== email)
      return refused("identity");
    if (result.ready !== 1) return refused("empty");
    return result.blocked === 0;
  } catch {
    return refused("unavailable");
  }
}

const memberFields = { id: users.id, email: users.email, createdAt: users.createdAt };

export async function lockMember(tx: Transaction, id: string) {
  const [member] = await tx.select(memberFields).from(users).where(eq(users.id, id)).for("update");
  return member?.id === id ? member : undefined;
}

export async function erased(tx: Transaction, email: string, batch?: ImportContext) {
  const hash = await suppressionHmac(email, blockKey());
  if (batch?.snapshot) return batch.snapshot.blocks.has(hash);
  const query = tx
    .select({ hmac: erasureSuppression.hmac })
    .from(erasureSuppression)
    .where(eq(erasureSuppression.hmac, hash));
  const [row] = await (batch?.lock === false ? query : query.for("share"));
  return !!row;
}

/** A fresh eventId for each refusal, even on the same link. Reuse only on retry. */
type Refusal = Identity & {
  eventId: string;
  source: string;
  refusedAt: Date;
  timeUnknown?: boolean;
};

/** Only saving may omit unusable IDs. Never pass one to a query or an alarm. */
function usableIdentifiers(input: Refusal, batch?: ImportContext): Refusal {
  let omitted = false;
  const keep = (id: string) => {
    if (!id.trim()) return false;
    if (validIdentifier.test(id)) return true;
    omitted = true;
    return false;
  };
  const usable = {
    ...input,
    userId: input.userId && keep(input.userId) ? input.userId : "",
    contactGuids: input.contactGuids?.filter(keep) ?? [],
    cioIds: input.cioIds?.filter(keep) ?? [],
  };
  if (omitted && batch) batch.reasons.push("omitted");
  else if (omitted)
    console.error("marketing_identifier_omitted count=1 alert=marketing-identifier");
  return usable;
}

const mismatch = () =>
  console.error("marketing_identity_mismatch count=1 alert=marketing-identity");

class MarketingAddressChanged extends Error {}

async function resolveRefusal(tx: Transaction, input: Refusal, batch?: ImportContext) {
  const email = normalizeSuppressionEmail(input.email ?? "");
  let member = input.userId ? (batch?.member ?? (await lockMember(tx, input.userId))) : undefined;
  if (!email.includes("@") || email.length > 254) {
    if (input.email !== undefined) mismatch();
    if (batch && !member && !input.contactGuids?.length && !input.cioIds?.length) {
      batch.reasons.push("noIdentity");
      return [];
    }
    return targets({ ...input, userId: member ? (input.userId ?? "") : "" });
  }
  const address = (await erased(tx, email, batch))
    ? undefined
    : await suppressionHmac(email, marketingKey());
  if (!address) batch?.reasons.push("blocked");
  if (member && normalizeSuppressionEmail(member.email) === email) return targets(input, address);

  const changes = memberEmailChanges;
  const old = await suppressionHmac(email, blockKey());
  const departure = async (later: boolean, lock: boolean) => {
    const query = tx
      .select({
        id: changes.id,
        userId: changes.userId,
        state: changes.state,
        createdAt: changes.createdAt,
      })
      .from(changes)
      .where(
        and(
          eq(changes.oldHmac, old),
          inArray(changes.state, [...MOVED_OFF_STATES]),
          input.userId ? eq(changes.userId, input.userId) : undefined,
          later ? gt(changes.createdAt, input.refusedAt) : undefined,
        ),
      )
      .orderBy(later ? asc(changes.createdAt) : desc(changes.createdAt), changes.id)
      .limit(1);
    const [move] = await (lock ? query.for("update") : query);
    return move;
  };

  // An older account can still have arrived at this address after the refusal.
  const present = async (holder: typeof member, until?: Date) => {
    if (!holder?.createdAt || holder.createdAt > input.refusedAt) return false;
    const [arrival] = await tx
      .select({ id: changes.id })
      .from(changes)
      .where(
        and(
          eq(changes.userId, holder.id),
          eq(changes.newHmac, old),
          gt(changes.createdAt, input.refusedAt),
          until ? lte(changes.createdAt, until) : undefined,
        ),
      )
      .limit(1)
      .for("update");
    return !arrival;
  };

  let prior;
  if (input.userId || batch) {
    prior = batch?.snapshot
      ? batch.snapshot.moves.get(JSON.stringify([old, input.userId]))
      : await departure(false, batch?.lock ?? true);
    if (batch) batch.move = prior;
    if (batch && !member) {
      // A historical mailbox alone cannot identify the person who left.
      if (prior && (input.timeUnknown || prior.createdAt >= input.refusedAt)) {
        const released = prior.state === "released";
        batch.reasons.push(released ? "released" : "reserved");
        if (released) return [];
      }
      if (!address && !input.contactGuids?.length && !input.cioIds?.length) return [];
      return targets(input, address);
    }
    if (!prior || prior.userId !== input.userId) {
      if (batch) batch.reasons.push("mismatch");
      else mismatch();
      return address || (batch && input.cioIds?.length)
        ? targets({ cioIds: input.cioIds ?? [] }, address)
        : [];
    }
  } else {
    const [holder] = await tx
      .select(memberFields)
      .from(users)
      .where(eq(users.email, email))
      .limit(1)
      .for("update");
    // Take member locks before move locks. Discover the departing member
    // first, then make sure the same move still applies under lock.
    const next = await departure(true, false);
    const move = next ?? (await departure(false, false));
    if (!move || (!next && (holder || move.state === "released"))) {
      if (holder && normalizeSuppressionEmail(holder.email) === email && (await present(holder))) {
        if (!address) return targets({ ...input, userId: holder.id });
      } else if (move?.state === "released") mismatch();
      return address ? targets(input, address) : [];
    }
    member = await lockMember(tx, move.userId);
    prior = await departure(!!next, true);
    if (
      !prior ||
      prior.id !== move.id ||
      prior.userId !== move.userId ||
      prior.state !== move.state ||
      prior.createdAt.getTime() !== move.createdAt.getTime()
    )
      throw new MarketingAddressChanged();
    if (!(await present(member, prior.createdAt))) {
      mismatch();
      return address ? targets({}, address) : [];
    }
  }
  const current = member && normalizeSuppressionEmail(member.email);
  const mailbox = prior.state !== "released" ? address : undefined;
  if (!current) return mailbox ? targets({ cioIds: input.cioIds ?? [] }, mailbox) : [];
  const entries = targets({ ...input, userId: prior.userId }, mailbox);
  if (current !== email) {
    if (await erased(tx, current, batch)) batch?.reasons.push("blockedCurrent");
    else
      entries.push({ kind: "address", identifier: await suppressionHmac(current, marketingKey()) });
  }
  return entries;
}

/** Driver errors can contain the full query. Only the number may leave here. */
export function marketingError(error: unknown) {
  let errno = 0;
  for (let depth = 0; depth < 4 && typeof error === "object" && error !== null; depth++) {
    const value: unknown = Reflect.get(error, "errno");
    if (typeof value === "number" && Number.isSafeInteger(value)) {
      errno = value;
      break;
    }
    error = Reflect.get(error, "cause");
  }
  return Object.assign(new Error(String(errno)), { errno });
}

export async function saveMarketingOptOut(db: MySql2Database, input: Refusal) {
  if (!marketingEnabled()) return;
  const attempt = async (retries: number): Promise<void> => {
    try {
      await db.transaction((tx) => saveMarketingOptOutIn(tx, input));
    } catch (error) {
      const safe = marketingError(error);
      const retry = safe.errno === 1213 || error instanceof MarketingAddressChanged;
      if (retry && retries > 0) return attempt(retries - 1);
      if (retry || error instanceof MissingMarketingKey)
        console.error("marketing_save_failed count=1 alert=marketing-save");
      throw safe;
    }
  };
  await attempt(3);
}

export async function prepareRefusal(tx: Transaction, input: Refusal, batch?: ImportContext) {
  if (!input.eventId.trim() || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.source))
    throw new Error("Invalid marketing event");
  const eventKey = eventDigest(input.source, input.eventId);
  const entries = await resolveRefusal(tx, usableIdentifiers(input, batch), batch);
  const query = tx.select().from(stops).where(eq(stops.eventKey, eventKey)).orderBy(stops.id);
  const prior = await (batch?.lock === false ? query : query.for("update"));
  // A retry can finish profile discovery, but cannot bind a different address or owner.
  const ended = prior.some((row) => row.endedAt);
  const pending = ended
    ? []
    : prior.length
      ? entries.filter(
          (e) =>
            e.kind === "cio" &&
            !prior.some((row) => row.kind === e.kind && row.identifier === e.identifier),
        )
      : entries;
  const { source, refusedAt } = input;
  return { entries, prior, ended, pending, source, eventKey, refusedAt };
}

export async function writeRefusal(
  tx: Transaction,
  action: Pick<
    Awaited<ReturnType<typeof prepareRefusal>>,
    "pending" | "source" | "eventKey" | "refusedAt"
  >,
) {
  const { pending, source, eventKey, refusedAt } = action;
  if (!pending.length) return [];
  const rows = pending.map(({ kind, identifier }) => ({
    kind,
    identifier,
    id: randomUUID(),
    source,
    eventKey,
    refusedAt,
  }));
  await tx
    .insert(stops)
    .values(rows)
    .onDuplicateKeyUpdate({ set: { id: sql`id` } });
  return rows.map((row) => row.id);
}

/** One attempt. The caller owns the transaction and retries it as a whole. */
export async function saveMarketingOptOutIn(tx: Transaction, input: Refusal) {
  if (!marketingEnabled()) return;
  await checkMarker(tx, marketingKey(), true);
  const action = await prepareRefusal(tx, input);
  if (!action.entries.length) console.error("marketing_not_stored count=1 alert=marketing-blocked");
  else if (action.ended) console.error("marketing_not_stored count=1 alert=marketing-ended-replay");
  else await writeRefusal(tx, action);
}

export type ComparisonSnapshot = {
  blocks: Set<string>;
  moves: Map<
    string,
    Pick<typeof memberEmailChanges.$inferSelect, "id" | "userId" | "state" | "createdAt">
  >;
};
type ImportContext = {
  snapshot?: ComparisonSnapshot;
  lock: boolean;
  member: Awaited<ReturnType<typeof lockMember>>;
  reasons: string[];
  move?: unknown;
};

export async function comparisonTargets(
  tx: Transaction,
  input: Refusal,
  member: ImportContext["member"],
  snapshot: ComparisonSnapshot,
) {
  const batch: ImportContext = { lock: false, member, snapshot, reasons: [] };
  const usable = usableIdentifiers({ ...input, userId: member?.id ?? "" }, batch);
  return { targets: await resolveRefusal(tx, usable, batch), reasons: batch.reasons };
}

/** Resolve only an explicit legacy id. A mailbox alone cannot name the member in a historical export. */
export async function planImportedRefusal(
  tx: Transaction,
  input: Refusal,
  legacy: string | undefined,
  lock: boolean,
) {
  const batch: ImportContext = { lock, member: undefined, reasons: [] };
  if (legacy) {
    const query = tx.select(memberFields).from(users).where(eq(users.legacyRailsUserId, legacy));
    const [member] = await (lock ? query.for("update") : query);
    batch.member = member;
    if (!member) batch.reasons.push("missingMember");
  }
  const action = await prepareRefusal(tx, { ...input, userId: batch.member?.id ?? "" }, batch);
  const { member, move, reasons } = batch;
  const digest = eventDigest("import-action", JSON.stringify({ member, move, reasons, action }));
  return { action, digest, reasons };
}
type Click = { clickId: string; rowIds: readonly string[] } & (
  | { email: string }
  | ({ userId: string } & Links)
);
/** The caller verifies a signed mailbox click or a signed-in owner. Newer rows survive. */
export async function endMarketingOptOut(db: MySql2Database, click: Click) {
  if (!marketingEnabled() || !click.rowIds.length) return;
  if (!click.clickId.trim()) throw new Error("Marketing click required");
  const endingKey = eventDigest("click", click.clickId);
  await db.transaction(async (tx) => {
    await checkMarker(tx, marketingKey(), true);
    const email = "email" in click ? click.email : (await lockMember(tx, click.userId))?.email;
    if (!email) throw new Error("Marketing identity required");
    if (await erased(tx, email)) return;
    const entries =
      "email" in click ? targets({}, await suppressionHmac(email, marketingKey())) : targets(click);
    await tx
      .update(stops)
      .set({ endedAt: sql`UTC_TIMESTAMP(3)`, endReason: "click", endingKey })
      .where(and(isNull(stops.endedAt), inArray(stops.id, [...click.rowIds]), matches(entries)));
  });
}
