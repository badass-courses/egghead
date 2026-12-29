import { createHmac, randomUUID } from "node:crypto";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { and, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { memberEmailChanges, MOVED_OFF_STATES } from "../db/member-email-changes";
import { erasureSuppression } from "../db/erasure-suppression";
import { users } from "../db/schema";

type Links = { contactGuids?: readonly string[]; cioIds?: readonly string[] };
export type MarketingPerson = Links & { userId: string; email: string };
type Identity = Partial<MarketingPerson>;
type Transaction = Pick<MySql2Database, "select" | "insert" | "update" | "execute">;
type Target = Pick<typeof stops.$inferInsert, "kind" | "identifier">;

export const marketingEnabled = () => process.env["EGGHEAD_MARKETING_OPT_OUT"] === "true";

export function marketingKey() {
  const key = process.env["EGGHEAD_MARKETING_HMAC_KEY"];
  if (!key?.trim() || key === process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"])
    throw new Error("Marketing key unavailable");
  return key;
}

export function blockKey() {
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  if (!key?.trim()) throw new Error("Suppression key unavailable");
  return key;
}

export function eventDigest(...parts: string[]) {
  return createHmac("sha256", marketingKey()).update(JSON.stringify(parts)).digest("hex");
}

function targets(input: Identity, address?: string) {
  const entries: Target[] = [];
  const add = (kind: Target["kind"], value?: string) => {
    if (!value?.trim()) return;
    if (!/^[!-?A-~]{1,255}$/.test(value)) throw new Error("Invalid marketing identifier");
    entries.push({ kind, identifier: value });
  };
  add("address", address);
  add("user", input.userId);
  for (const id of input.contactGuids ?? []) add("contact", id);
  for (const id of input.cioIds ?? []) add("cio", id);
  if (!entries.length) throw new Error("Marketing identity required");
  return entries;
}

const matches = (entries: Target[]) =>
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
  if (!marketingEnabled()) return !(await runtimeSuppressionCheck("send")(person.email));
  try {
    const email = normalizeSuppressionEmail(person.email);
    if (!person.userId?.trim() || !email) return refused("identity");
    if (process.env["EGGHEAD_MARKETING_LIST_VERIFIED"] !== "true") return refused("unverified");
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
        ready: sql<number>`exists(select 1 from ${stops}) and exists(select 1 from ${erasureSuppression})`,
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

async function lockMember(tx: Transaction, id: string) {
  const [member] = await tx
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, id))
    .for("update");
  return member?.id === id ? normalizeSuppressionEmail(member.email) : undefined;
}

async function erased(tx: Transaction, email: string) {
  const hash = await suppressionHmac(email, blockKey());
  const [row] = await tx
    .select({ hmac: erasureSuppression.hmac })
    .from(erasureSuppression)
    .where(eq(erasureSuppression.hmac, hash))
    .for("share");
  return !!row;
}

type Refusal = Identity & { eventId: string; source: string; refusedAt: Date };

/** Recheck the supplied account under lock. The message address takes priority. */
async function resolveRefusal(tx: Transaction, input: Refusal) {
  const email = normalizeSuppressionEmail(input.email ?? "");
  if (input.email !== undefined && !email) throw new Error("Marketing address required");
  const address = email ? await suppressionHmac(email, marketingKey()) : undefined;
  const current = input.userId ? await lockMember(tx, input.userId) : undefined;
  if (email && (await erased(tx, email))) return [];
  if (!input.userId) return targets(input, address);
  const recipientOnly = () => targets({ cioIds: input.cioIds ?? [] }, address);
  if (!current) {
    if (!email) throw new Error("Marketing member unavailable");
    return recipientOnly();
  }
  if (current === email) return targets(input, address);
  if (await erased(tx, current)) return email ? recipientOnly() : [];
  if (!email) return targets(input);
  const oldHash = await suppressionHmac(email, blockKey());
  const [prior] = await tx
    .select({
      state: memberEmailChanges.state,
      afterMove: lte(memberEmailChanges.createdAt, input.refusedAt).mapWith(Number),
    })
    .from(memberEmailChanges)
    .where(
      and(
        eq(memberEmailChanges.userId, input.userId),
        eq(memberEmailChanges.oldHmac, oldHash),
        inArray(memberEmailChanges.state, [...MOVED_OFF_STATES]),
      ),
    )
    .orderBy(desc(memberEmailChanges.createdAt))
    .limit(1)
    .for("update");
  if (!prior) return recipientOnly();
  const entries = targets(input, await suppressionHmac(current, marketingKey()));
  if (address && (prior.state !== "released" || prior.afterMove))
    entries.push({ kind: "address", identifier: address });
  return entries;
}

export async function saveMarketingOptOut(db: MySql2Database, input: Refusal) {
  if (!marketingEnabled()) return;
  if (!input.eventId.trim() || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.source))
    throw new Error("Invalid marketing event");
  const eventKey = eventDigest(input.source, input.eventId);
  await db.transaction(async (tx) => {
    const entries = await resolveRefusal(tx, input);
    if (!entries.length) return;
    const prior = await tx.select().from(stops).where(eq(stops.eventKey, eventKey));
    // A retry can finish profile discovery, but cannot bind a different address or owner.
    const pending = prior.length
      ? entries.filter((e) => e.kind === "cio" && prior.every((p) => !p.endedAt))
      : entries;
    if (!pending.length) return;
    await tx
      .insert(stops)
      .values(
        pending.map((entry) => ({
          kind: entry.kind,
          identifier: entry.identifier,
          id: randomUUID(),
          source: input.source,
          eventKey,
          refusedAt: input.refusedAt,
        })),
      )
      .onDuplicateKeyUpdate({ set: { id: sql`id` } });
  });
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
    const email = "email" in click ? click.email : await lockMember(tx, click.userId);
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
