import { z } from "zod";
import { mappingContact } from "../apps/web/src/old-mail/lookup";
import { linkTable } from "../apps/web/src/old-mail/identity";
import { refuse } from "./erasure-cb-evidence";
import { queryRows, type Db } from "./erasure-cb-store";

const count = z.coerce.number().int().nonnegative();
const summary = z.object({ n: count, last: z.string().nullable(), bad: count });
const layout = [
  ["deliveryHash", "char(64)", "ascii_bin", "NO", "PRI"],
  ["blockHash", "char(64)", "ascii_bin", "NO", "MUL"],
  ["addressHash", "char(64)", "ascii_bin", "NO", ""],
  ["contactHash", "char(64)", "ascii_bin", "YES", "MUL"],
  ["sealedContact", "varchar(128)", "ascii_bin", "YES", ""],
  ["sameAddress", "tinyint unsigned", null, "NO", ""],
];

// Only these opaque columns have no free text to search. An added column
// or a changed type restores the ordinary payload scan. Individual erasures
// always read the matching rows by block and contact, including former ones.
export async function checkDeliveryLinks(db: Db) {
  const columns = await queryRows(
    db,
    `SELECT COLUMN_NAME AS col,COLUMN_TYPE AS typ,
    COLLATION_NAME AS collationName,IS_NULLABLE AS nullable,COLUMN_KEY AS keyType
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?
    ORDER BY ORDINAL_POSITION`,
    [linkTable],
  );
  if (
    columns.length !== layout.length ||
    columns.some(
      (r, i) =>
        JSON.stringify([r["col"], r["typ"], r["collationName"], r["nullable"], r["keyType"]]) !==
        JSON.stringify(layout[i]),
    )
  )
    return null;
  // Bound each server read. No identifiers or ciphertext come back except
  // the cursor. Only counts belong in a receipt. Fail on unexpected values.
  const page = async (after: string | null, total: number): Promise<number> => {
    const [result] = await queryRows(
      db,
      `SELECT COUNT(*) AS n,MAX(deliveryHash) AS last,
       COUNT(CASE WHEN NOT (
         deliveryHash REGEXP '^[a-f0-9]{64}$' AND blockHash REGEXP '^[a-f0-9]{64}$'
         AND addressHash REGEXP '^[a-f0-9]{64}$' AND sameAddress IN (0,1)
         AND ((contactHash IS NULL AND sealedContact IS NULL) OR
         (contactHash IS NOT NULL AND sealedContact IS NOT NULL
         AND contactHash REGEXP '^[a-f0-9]{64}$'
         AND LENGTH(sealedContact) IN (59,68) AND sealedContact NOT REGEXP '[^A-Za-z0-9_-]'))
       ) THEN 1 END) AS bad FROM (
       SELECT * FROM ${linkTable} FORCE INDEX (PRIMARY)
       ${after === null ? "" : "WHERE deliveryHash>?"} ORDER BY deliveryHash LIMIT 25000
       ) AS links`,
      after === null ? [] : [after],
    );
    const { bad, n, last } = summary.parse(result);
    if (bad) refuse("DELIVERY_LINK_FORMAT_INVALID");
    if (n < 25000) return total + n;
    if (!last || (after !== null && last <= after)) refuse("DELIVERY_LINK_SCAN_STALLED");
    return page(last, total + n);
  };
  return page(null, 0);
}

const shortcut = z.object({
  deliveryHash: z.string(),
  blockHash: z.string(),
  addressHash: z.string(),
  contactHash: z.string().nullable(),
  sealedContact: z.string().nullable(),
  sameAddress: z.number(),
});

// Check for a living owner at a shared address. An unreadable seal never
// prevents removal by either hash or establishes ownership of a refusal.
export function openedContacts(rows: readonly unknown[]) {
  const contacts = new Set<string>();
  for (const row of rows) {
    const link = shortcut.parse(row);
    try {
      const contact = mappingContact(link);
      if (contact) contacts.add(contact);
    } catch {
      continue;
    }
  }
  return [...contacts];
}
