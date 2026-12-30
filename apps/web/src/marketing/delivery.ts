import {
  normalizeSuppressionEmail as normalize,
  suppressionHmac,
} from "@egghead/core/erasure-suppression";
import { and, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import {
  deliveryProfile,
  deliveryProfilesByEmail,
  markStopped,
  reportSources,
  type DeliveryProfile,
} from "../coursebuilder/customer-io";
import {
  marketingOptOut as stops,
  marketingSavedChoice as snapshots,
} from "../db/marketing-opt-out";
import { memberEmailChanges as changes } from "../db/member-email-changes";
import { users } from "../db/schema";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { deliveryAlert, deliveryEnabled, type Delivery } from "./delivery-request";
import { openLookup } from "./job-lookup";
import { checkMarker } from "./marker";
import { blockKey, erased, marketingKey, matches, writeRefusal } from "./opt-out";
import { source as page } from "./page-choices";

type Row = typeof stops.$inferSelect;
type Tx = Pick<MySql2Database, "select" | "execute" | "update" | "insert">;
type Database = Tx & {
  transaction<T>(
    work: (tx: Tx) => Promise<T>,
    config: { isolationLevel: "read committed" },
  ): Promise<T>;
};
type Target = Pick<Row, "kind" | "identifier">;
export const deliverySources = [page, reportSources.refusal];
const original = (r: Row) => !r.originalId && deliverySources.includes(r.source);
const value = (rows: Row[], kind: Row["kind"]) => rows.find((r) => r.kind === kind)?.identifier;

async function readEvent(db: Database, { refusalId, lookup }: Delivery) {
  await checkMarker(db, marketingKey());
  blockKey();
  const [row] = await db.select().from(stops).where(eq(stops.id, refusalId));
  if (!row || row.endedAt || !original(row)) return null;
  const rows = await db.select().from(stops).where(eq(stops.eventKey, row.eventKey));
  if (rows.some((r) => r.endedAt && !r.originalId)) return null;
  const active = rows.filter((r) => !r.originalId);
  const user = value(active, "user");
  const address = value(active, "address");
  const contact = value(active, "contact");
  const profile = value(active.filter(original), "cio");
  const pinned = active
    .filter((r) => r.kind === "cio" && r.source === reportSources.link)
    .map((r) => r.identifier);
  let email = "";
  if (lookup) {
    try {
      email = openLookup("marketing-address-" + refusalId + row.eventKey, lookup);
    } catch {
      return "missing-address";
    }
  }
  if (user) {
    const [member] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, user));
    if (member?.id !== user || !member.email) return "identity";
    email = member.email;
  }
  if (
    email &&
    (!address ||
      (await suppressionHmac(email, marketingKey())) !== address ||
      (await erased(db, email)))
  )
    return "identity";
  return { row, contact, profile, email, pinned, address, user };
}

type Event = Exclude<Awaited<ReturnType<typeof readEvent>>, string | null>;
class SnapshotFailure extends Error {}

// The same checks bracket each provider update. Erasure locks the member,
// then the refusal, then saved choices. Never hold a lock over a network call.
async function guard(
  db: Database,
  event: Event,
  person: DeliveryProfile,
  phase: "prepare" | "loss" | "confirm",
) {
  const { row } = event;
  const address = await suppressionHmac(person.email, marketingKey());
  const block = await suppressionHmac(person.email, blockKey());
  if (event.address && event.address !== address) return "identity";
  return db.transaction(
    async (tx) => {
      if (!deliveryEnabled()) return "inactive";
      await checkMarker(tx, marketingKey(), true);
      const members = await tx
        .select({ id: users.id, email: users.email, createdAt: users.createdAt })
        .from(users)
        .where(eq(users.email, normalize(person.email)))
        .limit(2)
        .for("update");
      const [owner] = members;
      if (
        members.length > 1 ||
        (owner &&
          (normalize(owner.email) !== normalize(person.email) ||
            !owner.createdAt ||
            owner.createdAt > row.refusedAt)) ||
        (event.user && owner?.id !== event.user)
      )
        return "identity";
      if (await erased(tx, person.email)) return "blocked";
      const [moved] = await tx
        .select({ id: changes.id })
        .from(changes)
        .where(
          and(
            or(eq(changes.oldHmac, block), owner ? eq(changes.userId, owner.id) : undefined),
            gte(changes.createdAt, row.refusedAt),
          ),
        )
        .limit(1)
        .for("update");
      if (moved) return "identity";
      const [current] = await tx.select().from(stops).where(eq(stops.id, row.id)).for("update");
      if (!current || current.endedAt) return "ended";
      if (current.eventKey !== row.eventKey) return "changed";
      const locked = await tx
        .select()
        .from(stops)
        .where(eq(stops.eventKey, row.eventKey))
        .orderBy(stops.id)
        .for("update");
      if (
        !locked.some(
          (r) =>
            r.id === row.id &&
            original(r) &&
            r.kind === row.kind &&
            r.identifier === row.identifier &&
            r.source === row.source &&
            r.refusedAt.getTime() === row.refusedAt.getTime(),
        ) ||
        locked.some((r) => !r.originalId && r.endedAt)
      )
        return "ended";
      if (
        locked.some(
          (r) =>
            !r.originalId &&
            ((r.kind === "user" && r.identifier !== owner?.id) ||
              (r.kind === "address" && r.identifier !== address) ||
              (r.kind === "cio" &&
                (original(r) || event.contact) &&
                r.identifier !== person.cioId) ||
              (r.kind === "contact" && r.identifier !== person.contact.toLowerCase())),
        )
      )
        return "identity";
      const ids: Target[] = [{ kind: "cio", identifier: person.cioId }];
      if (person.contact) ids.push({ kind: "contact", identifier: person.contact.toLowerCase() });
      const prior = await tx
        .select({ eventKey: stops.eventKey })
        .from(stops)
        .where(matches(ids))
        .for("update");
      if (prior.length) {
        const links = await tx
          .select()
          .from(stops)
          .where(
            and(
              inArray(
                stops.eventKey,
                prior.map((r) => r.eventKey),
              ),
              inArray(stops.source, ["operator-link", reportSources.link]),
            ),
          )
          .for("update");
        if (
          links.some(
            (r) =>
              !r.originalId &&
              ((r.kind === "user" && r.identifier !== owner?.id) ||
                (r.kind === "address" && r.identifier !== address)),
          )
        )
          return "identity";
      }
      // Erasure must find the profile from either event when a previous
      // refusal already owns the snapshot. Keep that original pointer.
      const pending: Target[] = [{ kind: "cio", identifier: person.cioId }];
      // A page link can be forwarded. Only an independent provider report
      // can add an account or a mailbox to that report's own event.
      if (phase === "confirm" && row.source === reportSources.refusal && owner) {
        pending.push(
          { kind: "address", identifier: address },
          { kind: "user", identifier: owner.id },
        );
      }
      await writeRefusal(tx, {
        eventKey: row.eventKey,
        source: reportSources.link,
        refusedAt: row.refusedAt,
        pending,
      });
      if (phase === "prepare" && !person.stopped && person.choices) {
        try {
          await tx
            .insert(snapshots)
            .values({
              cioId: person.cioId,
              choices: person.choices,
              readAt: person.readAt,
              refusalId: row.id,
            })
            .onDuplicateKeyUpdate({ set: { refusalId: sql`refusalId` } });
        } catch {
          throw new SnapshotFailure();
        }
      }
      return "current";
    },
    { isolationLevel: "read committed" },
  );
}

async function deliverOne(db: Database, event: Event, id: string, match: DeliveryProfile | null) {
  const person = await deliveryProfile(id, "cio");
  if (!person) return "missing-profile";
  if (
    match &&
    (match.cioId !== id || match.contact !== person.contact || match.email !== person.email)
  )
    return "identity";
  const check = await guard(db, event, person, "prepare").catch(async (error: unknown) => {
    if (!(error instanceof SnapshotFailure)) throw error;
    // The failed transaction may have lost its locks. Check again from scratch.
    const current = await guard(db, event, person, "loss");
    if (current === "current") deliveryAlert("choices", event.row.id);
    return current;
  });
  if (check !== "current") return check;
  if (!person.stopped) await markStopped(person);
  const after = await deliveryProfile(person.cioId, "cio");
  if (
    !after ||
    after.contact !== person.contact ||
    after.email !== person.email ||
    !(person.stopped ? after.stopped : after.marked)
  )
    return "unconfirmed";
  const final = await guard(db, event, after, "confirm");
  return final === "current" ? "delivered" : final;
}

export async function deliverRefusal(db: Database, request: Delivery) {
  try {
    if (!deliveryEnabled()) return "inactive";
    const event = await readEvent(db, request);
    if (!event) return "ended";
    if (typeof event === "string") return event;
    const { contact, profile, email, pinned } = event;
    const match = contact ? await deliveryProfile(contact, "contact") : null;
    if (match && profile && match.cioId !== profile) return "identity";
    const ids = new Set(pinned);
    if (profile) ids.add(profile);
    if (match) ids.add(match.cioId);
    if (!match && email && (!profile || contact))
      for (const id of await deliveryProfilesByEmail(email)) ids.add(id);
    if (!ids.size)
      return email ? "missing-profile" : contact ? "missing-contact" : "missing-address";
    const results = await mapInOrder([...ids], (id) =>
      deliverOne(db, event, id, match).catch(() => "unconfirmed" as const),
    );
    if (results.includes("changed")) return "changed";
    return results.find((result) => result !== "delivered") ?? "delivered";
  } catch {
    // Neither provider payloads nor database errors may enter job history.
    return "unconfirmed";
  }
}
