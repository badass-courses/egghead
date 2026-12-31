import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { eq, inArray, and } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { erasureSuppression } from "../db/erasure-suppression";
import { memberEmailChanges, MOVED_OFF_STATES } from "../db/member-email-changes";
import { deliveryLinks } from "../db/old-mail";
import { users } from "../db/schema";
import { openLookup, sealLookup } from "../marketing/job-lookup";
import { blockKey, eventDigest, marketingKey } from "../marketing/opt-out";
import { contactHash, contactId, expiresAt } from "./identity";
import { deliveryId } from "./links";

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

async function agrees(tx: Reader, contact: string, row: Row) {
  if (!row.sameAddress) return false;
  const owners = await tx
    .select({ email: users.email })
    .from(users)
    .where(eq(users.legacyContactId, contact))
    .limit(2)
    .for("share");
  if (owners.length > 1) return false;
  if (owners[0])
    return (
      !!owners[0].email && (await suppressionHmac(owners[0].email, blockKey())) === row.blockHash
    );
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
  return !move;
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
  const match = !contact || (await agrees(tx, contact, row));
  const [block] = await tx
    .select({ hash: erasureSuppression.hmac })
    .from(erasureSuppression)
    .where(eq(erasureSuppression.hmac, row.blockHash))
    .for("share");
  if (block) return "blocked" as const;
  const [current] = await find().for("share");
  if (!current || Date.now() >= expiresAt) return null;
  if (purpose(current) !== purpose(row) || current.sealedContact !== row.sealedContact)
    throw new Error("Mapping changed");
  return { contact, address: match ? row.addressHash : null };
}
