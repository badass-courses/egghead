import {
  normalizeSuppressionEmail as normalize,
  suppressionHmac,
} from "@egghead/core/erasure-suppression";
import { and, desc, eq, gt, gte, inArray, or, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import {
  deliveryProfile,
  deliveryProfilesByEmail,
  markStopped,
  reportSources,
  searchFinds,
  type DeliveryProfile,
} from "../coursebuilder/customer-io";
import {
  marketingOptOut as stops,
  marketingSavedChoice as snapshots,
} from "../db/marketing-opt-out";
import { memberEmailChanges as changes } from "../db/member-email-changes";
import { users } from "../db/schema";
import { mapInOrder } from "../subscriptions/grants/in-order";
import {
  deliveryAlert,
  deliveryEnabled,
  endsDelivery,
  releasedAddress,
  type Delivery,
} from "./delivery-request";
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
  const [requested] = await db.select().from(stops).where(eq(stops.id, refusalId));
  if (!requested || !original(requested)) return "ended";
  const rows = await db
    .select()
    .from(stops)
    .where(eq(stops.eventKey, requested.eventKey))
    .orderBy(stops.id);
  if (rows.some(endsDelivery)) return null;
  const active = rows.filter((r) => !r.originalId);
  // A job queued before a release can name the old address row. Recovery
  // and a queued job must agree on the first remaining work row.
  const row = releasedAddress(requested)
    ? active.find((r) => r.source === requested.source && !r.endedAt)
    : requested;
  if (!row) return "ended";
  const released = active.some(releasedAddress);
  const user = value(active, "user");
  const address = value(active, "address");
  const contact = value(active, "contact");
  const profile = value(active.filter(original), "cio");
  const pinned = active
    .filter((r) => r.kind === "cio" && r.source === reportSources.link)
    .map((r) => r.identifier);
  let email = "";
  let previousBlock: string | undefined;
  // Never search by a released address. For a known member its hash can
  // still prove the recorded move, before using the member's current email.
  if (lookup && (!released || user)) {
    try {
      email = openLookup("marketing-address-" + refusalId + row.eventKey, lookup);
    } catch {
      return "missing-address";
    }
    if ((await suppressionHmac(email, marketingKey())) !== address || (await erased(db, email)))
      return "identity";
    previousBlock = await suppressionHmac(email, blockKey());
  }
  if (user) {
    const [member] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, user));
    if (member?.id !== user || !member.email) return "identity";
    email = member.email;
  }
  const moved = !!(
    user &&
    email &&
    address &&
    (await suppressionHmac(email, marketingKey())) !== address
  );
  if (
    user &&
    (!address ||
      (released && !moved) ||
      (await erased(db, email)) ||
      (moved && row.source !== page && !previousBlock))
  )
    return "identity";
  return { row, contact, profile, email, pinned, address, user, moved, previousBlock, released };
}

type Event = Exclude<Awaited<ReturnType<typeof readEvent>>, string | null>;
class SnapshotFailure extends Error {}

// A page press asks for a global stop. Reports can instead confirm the
// channel or topics the person already switched off at the provider.
const needsMark = (event: Event, person: DeliveryProfile) =>
  event.row.source === page ? !person.marked : !person.stopped;

// Keep this delivery-only column out of normal reads and inserts. Those
// must also work before the operator applies the delivery migration.
async function complete(tx: Tx, row: Row) {
  await tx.execute(sql`UPDATE ${stops} SET deliveredAt=UTC_TIMESTAMP(3)
    WHERE id=${row.id} AND eventKey=${row.eventKey} AND endedAt IS NULL`);
}

type Check =
  | { phase: "prepare" | "loss"; person: DeliveryProfile }
  | { phase: "confirm"; person: DeliveryProfile; completed: ReadonlySet<string> | null }
  | { phase: "absent"; person: null };

// These hashes use the erasure key. A page records its own user and
// address together under the account lock. A provider report also needs
// its original lookup to prove which address the member left.
async function validMoves(tx: Tx, event: Event, block: string, ownerId: string | undefined) {
  const moves = await tx
    .select()
    .from(changes)
    .where(
      and(
        or(eq(changes.oldHmac, block), ownerId ? eq(changes.userId, ownerId) : undefined),
        gte(changes.createdAt, event.row.refusedAt),
      ),
    )
    .orderBy(desc(changes.createdAt))
    .for("update");
  const latest = moves[0];
  if (!latest) return !event.moved;
  if (!event.user || event.user !== ownerId || moves.some((m) => m.userId !== ownerId))
    return false;
  if (!event.moved) {
    // An undo records its own move back. A tied, contradictory move is
    // not proof that the mailbox belongs to this member again.
    return (
      latest.createdAt > event.row.refusedAt &&
      moves.every((m) => m.createdAt < latest.createdAt || m.newHmac === block)
    );
  }
  return moves.some(
    (m) =>
      m.createdAt > event.row.refusedAt &&
      m.newHmac === block &&
      (event.row.source === page || m.oldHmac === event.previousBlock),
  );
}

// The same checks bracket each provider update. Erasure locks the member,
// then the refusal, then saved choices. Never hold a lock over a network call.
async function guard(db: Database, event: Event, check: Check) {
  const { row } = event;
  const { person, phase } = check;
  const email = person?.email ?? event.email;
  const address = await suppressionHmac(email, marketingKey());
  const block = await suppressionHmac(email, blockKey());
  if (event.user && normalize(email) !== normalize(event.email)) return "identity";
  if (event.address && !event.moved && !event.released && event.address !== address)
    return "identity";
  return db.transaction(
    async (tx) => {
      if (!deliveryEnabled()) return "inactive";
      await checkMarker(tx, marketingKey(), true);
      const members = await tx
        .select({ id: users.id, email: users.email, createdAt: users.createdAt })
        .from(users)
        .where(event.user ? eq(users.id, event.user) : eq(users.email, normalize(email)))
        .limit(2)
        .for("update");
      const [owner] = members;
      const newer = owner?.createdAt && owner.createdAt > row.refusedAt;
      const exact =
        person &&
        ((event.contact && event.contact === person.contact.toLowerCase()) ||
          event.profile === person.cioId);
      if (
        members.length > 1 ||
        (owner &&
          (normalize(owner.email) !== normalize(email) ||
            !owner.createdAt ||
            (newer && (event.user || !exact)))) ||
        (event.user && owner?.id !== event.user)
      )
        return "identity";
      if (await erased(tx, email)) return "blocked";
      const contactOnly =
        row.source === page &&
        !event.user &&
        !event.address &&
        event.contact &&
        event.contact === person?.contact.toLowerCase();
      if (!contactOnly && !(await validMoves(tx, event, block, owner?.id))) return "identity";
      const [current] = await tx.select().from(stops).where(eq(stops.id, row.id)).for("update");
      if (current && releasedAddress(current)) return "changed";
      if (!current || current.endedAt) return "ended";
      if (current.eventKey !== row.eventKey) return "changed";
      if (await erased(tx, email)) return "blocked";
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
        locked.some(endsDelivery)
      )
        return "ended";
      if (locked.some((r) => !r.originalId && releasedAddress(r)) !== event.released)
        return "changed";
      if (event.moved) {
        const own = locked.filter(
          (r) => !r.originalId && (row.source !== page || r.source === page),
        );
        if (value(own, "user") !== event.user || value(own, "address") !== event.address)
          return "identity";
      }
      if (
        locked.some(
          (r) =>
            !r.originalId &&
            ((r.kind === "user" && r.identifier !== owner?.id) ||
              (r.kind === "address" &&
                !releasedAddress(r) &&
                r.identifier !== (event.moved ? event.address : address)) ||
              (r.kind === "cio" &&
                (!person || ((original(r) || event.contact) && r.identifier !== person.cioId))) ||
              (r.kind === "contact" && r.identifier !== person?.contact.toLowerCase())),
        )
      )
        return "identity";
      if (phase === "absent") {
        if (event.moved) return "missing-profile";
        if (row.kind !== "user" || !owner || row.source !== page) return "identity";
        await complete(tx, row);
        return "current";
      }
      const ids: Target[] = [{ kind: "cio", identifier: person.cioId }];
      if (person.contact) ids.push({ kind: "contact", identifier: person.contact.toLowerCase() });
      const prior = await tx
        .select({ eventKey: stops.eventKey })
        .from(stops)
        .where(matches(ids))
        .for("update");
      // An exact link contact adds only its own profile, never an account
      // or address. An earlier owner may have moved since that mail.
      if (prior.length && !contactOnly) {
        const links = await tx
          .select()
          .from(stops)
          .where(
            and(
              inArray(
                stops.eventKey,
                prior.map((r) => r.eventKey),
              ),
              // A page event keeps the original member beside the verified profile.
              inArray(stops.source, ["operator-link", reportSources.link, page]),
            ),
          )
          .for("update");
        const sameOwner = new Set(
          links
            .filter((r) => !r.originalId && r.kind === "user" && r.identifier === owner?.id)
            .map((r) => r.eventKey),
        );
        if (
          links.some(
            (r) =>
              !r.originalId &&
              ((r.kind === "user" && r.identifier !== owner?.id) ||
                (r.kind === "address" && r.identifier !== address && !sameOwner.has(r.eventKey))),
          )
        )
          return "identity";
      }
      // Erasure must find the profile from either event when a previous
      // refusal already owns the snapshot. Keep that original pointer.
      const pending: Target[] = [{ kind: "cio", identifier: person.cioId }];
      // A page link can be forwarded. Only an independent provider report
      // can add an account or a mailbox to that report's own event.
      if (
        phase === "confirm" &&
        row.source === reportSources.refusal &&
        owner &&
        !newer &&
        !event.moved &&
        !event.released
      ) {
        // A late report can retain the contact but omit an address that
        // Support has since released. Never link it back on readback.
        const [released] = await tx
          .select({ id: stops.id })
          .from(stops)
          .where(
            and(
              eq(stops.kind, "address"),
              eq(stops.identifier, address),
              eq(stops.endReason, "release"),
              gt(stops.endedAt, row.refusedAt),
            ),
          )
          .limit(1)
          .for("update");
        if (!released)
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
      if (check.phase === "confirm" && check.completed) {
        const confirmed = check.completed;
        if (locked.some((r) => !r.originalId && r.kind === "cio" && !confirmed.has(r.identifier)))
          return "changed";
        await complete(tx, row);
      }
      if (phase === "prepare" && needsMark(event, person) && person.choices) {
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

async function deliverOne(
  db: Database,
  event: Event,
  id: string,
  match: DeliveryProfile | null,
  completed: ReadonlySet<string> | null,
  last: boolean,
) {
  const person = await deliveryProfile(id, "cio");
  if (!person) return "missing-profile";
  if (
    match &&
    (match.cioId !== id || match.contact !== person.contact || match.email !== person.email)
  )
    return "identity";
  const check = await guard(db, event, { person, phase: "prepare" }).catch(
    async (error: unknown) => {
      if (!last || !(error instanceof SnapshotFailure)) throw error;
      // The failed transaction may have lost its locks. Check again from scratch.
      const current = await guard(db, event, { person, phase: "loss" });
      if (current === "current") deliveryAlert("choices", event.row.id);
      return current;
    },
  );
  if (check !== "current") return check;
  const sent = needsMark(event, person);
  const readback = async () => {
    if (sent) await markStopped(person);
    return deliveryProfile(person.cioId, "cio");
  };
  const after = await readback().catch(() => null);
  if (
    !after ||
    after.contact !== person.contact ||
    after.email !== person.email ||
    (sent || event.row.source === page ? !after.marked : !after.stopped)
  ) {
    // Even a lost response can mean the provider applied our mark.
    // Check for a concurrent end before a retry can hide it.
    if (sent) {
      const rows = await db.select().from(stops).where(eq(stops.eventKey, event.row.eventKey));
      if (!rows.some((r) => r.id === event.row.id) || rows.some(endsDelivery))
        return "ended-after-mark";
    }
    return "unconfirmed";
  }
  const final = await guard(db, event, { person: after, phase: "confirm", completed });
  if (sent && final === "ended") return "ended-after-mark";
  return final === "current" ? "delivered" : final;
}

// The report itself may already name the profile, so preparation won't
// add another row. Either source can precede an unconfirmed mark.
async function ended(db: Database, id: string) {
  const [row] = await db
    .select({ eventKey: stops.eventKey, delivered: sql<number>`deliveredAt IS NOT NULL` })
    .from(stops)
    .where(eq(stops.id, id));
  if (!row || row.delivered) return "ended";
  const [profile] = await db
    .select({ id: stops.id })
    .from(stops)
    .where(and(eq(stops.eventKey, row.eventKey), eq(stops.kind, "cio")))
    .limit(1);
  if (!profile) return "ended";
  deliveryAlert("ended-after-mark", id);
  return "ended-after-mark";
}

export async function deliverRefusal(db: Database, request: Delivery, last = false) {
  try {
    if (!deliveryEnabled()) return "inactive";
    const event = await readEvent(db, request);
    if (!event) return await ended(db, request.refusalId);
    if (typeof event === "string") return event;
    const { contact, profile, email, pinned } = event;
    const match = contact ? await deliveryProfile(contact, "contact") : null;
    if (match && profile && match.cioId !== profile) return "identity";
    const ids = new Set(pinned);
    if (profile) ids.add(profile);
    if (match) ids.add(match.cioId);
    if (!match && email && (!profile || contact)) {
      // Support can release the mailbox while the contact lookup is in flight.
      if (event.address && !event.moved) {
        const [mailbox] = await db
          .select({ ended: stops.endedAt })
          .from(stops)
          .where(
            and(
              eq(stops.eventKey, event.row.eventKey),
              eq(stops.kind, "address"),
              eq(stops.identifier, event.address),
            ),
          );
        if (!mailbox || mailbox.ended) return "changed";
      }
      for (const id of await deliveryProfilesByEmail(email)) ids.add(id);
    }
    // Only an empty search for the signed-in reader can settle this way.
    // A known profile that disappeared after a write still needs review.
    if (!ids.size && last && email && event.row.kind === "user") {
      if (!(await searchFinds())) return "unconfirmed";
      const result = await guard(db, event, { person: null, phase: "absent" });
      if (result === "ended") return await ended(db, event.row.id);
      if (result !== "current") return result;
      console.info("marketing_delivery missing_member_profile=1 row=" + event.row.id);
      return "delivered";
    }
    if (!ids.size)
      return email ? "missing-profile" : contact ? "missing-contact" : "missing-address";
    // Only the last successful readback can complete the work row. Still
    // try the other profiles if one failed.
    let confirmed = 0;
    const results = await mapInOrder([...ids], async (id) => {
      const completed = confirmed + 1 === ids.size ? ids : null;
      const result = await deliverOne(db, event, id, match, completed, last).catch(
        () => "unconfirmed" as const,
      );
      if (result === "delivered") confirmed++;
      return result;
    });
    if (results.includes("ended-after-mark")) {
      deliveryAlert("ended-after-mark", event.row.id);
      return "ended-after-mark";
    }
    if (results.includes("ended")) return await ended(db, event.row.id);
    if (results.includes("changed")) return "changed";
    return results.find((result) => result !== "delivered") ?? "delivered";
  } catch {
    // Neither provider payloads nor database errors may enter job history.
    return "unconfirmed";
  }
}
