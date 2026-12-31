import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { eq, gt, inArray, and, isNull, or, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { alias } from "drizzle-orm/mysql-core";
import { openAgain } from "../access/erasure-suppression";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { erasureSuppression } from "../db/erasure-suppression";
import { memberEmailChanges, MOVED_OFF_STATES } from "../db/member-email-changes";
import { deliveryLinks } from "../db/old-mail";
import { users } from "../db/schema";
import { openLookup, sealLookup } from "../marketing/job-lookup";
import { blockKey, eventDigest, marketingKey } from "../marketing/opt-out";
import { contactHash, contactId, expiresAt } from "./identity";
import { deliveryId, deliveryTime } from "./links";

type Reader = Pick<MySql2Database, "select">;
type Row = typeof deliveryLinks.$inferSelect;
function purpose(row: Omit<Row, "sealedContact">) {
  return [
    "old-mail-map",
    row.deliveryHash,
    row.blockHash,
    row.addressHash,
    row.contactHash,
    row.sameAddress,
  ].join(":");
}

export function deliveryRow(
  id: string,
  contact: string | null,
  blockHash: string,
  addressHash: string,
  same: boolean,
): Row {
  if (deliveryId(id) !== id || (contact !== null && !contactId.test(contact)))
    throw new Error("Invalid mail mapping");
  const row = {
    deliveryHash: eventDigest("old-mail-delivery-v1", id),
    blockHash,
    addressHash,
    contactHash: contact ? contactHash(marketingKey(), contact) : null,
    sameAddress: same ? 1 : 0,
  };
  return { ...row, sealedContact: contact ? sealLookup(purpose(row), contact) : null };
}

export function mappingContact(row: Row) {
  if (row.sealedContact === null && row.contactHash === null) return null;
  const contact = openLookup(purpose(row), row.sealedContact ?? "");
  if (!contactId.test(contact) || contactHash(marketingKey(), contact) !== row.contactHash)
    throw new Error("Unreadable delivery");
  return contact;
}

// A signup copy never establishes ownership. Conflicting direct claims
// cannot establish an exception to a block, even if only one is still here.
async function directOwners(tx: Reader, contact: string, lock: boolean) {
  const member = alias(stops, "member");
  const query = tx
    .select({ id: member.identifier })
    .from(stops)
    .innerJoin(
      member,
      and(eq(member.eventKey, stops.eventKey), eq(member.kind, "user"), isNull(member.originalId)),
    )
    .where(and(eq(stops.kind, "contact"), eq(stops.identifier, contact)));
  return new Set((await (lock ? query.for("share") : query)).map((row) => row.id));
}

async function contactOwner(tx: Reader, contact: string) {
  const links = await directOwners(tx, contact, false);
  if (links.size > 1) return undefined;
  const found = await tx
    .select({ id: users.id, email: users.email, legacy: users.legacyContactId })
    .from(users)
    .where(
      or(
        eq(users.legacyContactId, contact),
        links.size ? inArray(users.id, [...links]) : undefined,
      ),
    )
    .limit(2)
    .for("share");
  // A newsletter reader can unsubscribe before creating an account.
  // A direct claim on a missing member is still a claim.
  if (!found.length && !links.size) return "unclaimed" as const;
  const owner = found[0];
  if (found.length !== 1 || !owner?.email || (links.size && !links.has(owner.id))) return undefined;
  const direct = owner.legacy?.toLowerCase() === contact;
  if (!direct && !links.has(owner.id)) return undefined;
  return { id: owner.id, direct, hash: await suppressionHmac(owner.email, blockKey()) };
}

async function moved(tx: Reader, row: Row, id: string) {
  const [move] = await tx
    .select({ id: memberEmailChanges.id })
    .from(memberEmailChanges)
    .where(
      and(
        eq(memberEmailChanges.oldHmac, row.blockHash),
        inArray(memberEmailChanges.state, [...MOVED_OFF_STATES]),
      ),
    )
    .limit(1)
    .for("share");
  if (move) return true;
  // Only operators record moves. Avoid locking a scan of the unindexed
  // destination column while checking whether somebody moved here.
  const sentAt = deliveryTime(id);
  const [arrival] = await tx
    .select({ id: memberEmailChanges.id })
    .from(memberEmailChanges)
    .where(
      and(
        eq(memberEmailChanges.newHmac, row.blockHash),
        inArray(memberEmailChanges.state, [...MOVED_OFF_STATES, "moved_back"]),
        sentAt ? gt(memberEmailChanges.createdAt, sentAt) : undefined,
      ),
    )
    .limit(1);
  return !!arrival;
}

// A preliminary read finds the locks. A second read after the block check
// decides the result. Never save from a GET or a stale, detached mapping.
export async function lookupDelivery(tx: Reader, id: string) {
  if (Date.now() >= expiresAt || deliveryId(id) !== id) return null;
  const hash = eventDigest("old-mail-delivery-v1", id);
  const find = () => tx.select().from(deliveryLinks).where(eq(deliveryLinks.deliveryHash, hash));
  const [row] = await find();
  if (!row) return null;
  const contact = mappingContact(row);
  // The first block read only locates the locks. For a known mismatch
  // with no block, there is no account or address to claim.
  const wasBlocked =
    contact &&
    !row.sameAddress &&
    (
      await tx
        .select({ hash: erasureSuppression.hmac })
        .from(erasureSuppression)
        .where(eq(erasureSuppression.hmac, row.blockHash))
    )[0];
  const claim =
    contact && (row.sameAddress || wasBlocked) ? await contactOwner(tx, contact) : undefined;
  const owner = claim === "unclaimed" ? undefined : claim;
  const blocks = await tx
    .select({ hash: erasureSuppression.hmac, lifted: sql`${openAgain}`.mapWith(Number) })
    .from(erasureSuppression)
    .where(inArray(erasureSuppression.hmac, owner ? [row.blockHash, owner.hash] : [row.blockHash]))
    .orderBy(erasureSuppression.hmac)
    .for("share");
  const blocked = blocks.some((b) => b.hash === row.blockHash);
  if (blocked && (!owner || blocks.some((b) => b.hash === owner.hash && b.lifted !== 1)))
    return "blocked" as const;
  const unclaimed = claim === "unclaimed" && row.sameAddress === 1;
  const hasMoved = (!contact || unclaimed) && (await moved(tx, row, id));
  const [current] = await find().for("share");
  if (!current || Date.now() >= expiresAt) return null;
  if (purpose(current) !== purpose(row) || current.sealedContact !== row.sealedContact)
    throw new Error("Mapping changed");
  if (!contact) return hasMoved ? ("moved" as const) : { contact: null, address: row.addressHash };
  if (unclaimed && !hasMoved && !(await directOwners(tx, contact, true)).size)
    return { contact, address: row.addressHash };
  if (owner) {
    const links = await directOwners(tx, contact, true);
    if (
      links.size > 1 ||
      (links.size > 0 && !links.has(owner.id)) ||
      (!owner.direct && !links.size)
    )
      return blocked ? ("blocked" as const) : { contact, address: null };
  }
  return {
    contact,
    address: !blocked && row.sameAddress && owner?.hash === row.blockHash ? row.addressHash : null,
  };
}
