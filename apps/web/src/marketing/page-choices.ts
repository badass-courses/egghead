import { deliveryEnabled, requestDelivery } from "./delivery-request";
import { randomUUID } from "node:crypto";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { checkMarker } from "./marker";
import {
  erased,
  eventDigest,
  lockMember,
  marketingEnabled,
  marketingError,
  marketingKey,
  matches,
  prepareRefusal,
  writeRefusal,
} from "./opt-out";
import { issueProof, readProof } from "./page-proof";
import { mailRestartEnabled } from "./page-enabled";

type Tx = Pick<MySql2Database, "select" | "update" | "insert" | "execute">;
type Database = { transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> };
type Row = typeof stops.$inferSelect;
type Owner = { id: string; email: string; address: string; blocked: boolean };
type SavedChoice = { view: "saved"; signedIn: boolean; proof?: string };
export type Choice = SavedChoice | { view: "ask" | "support"; proof?: string };
const support: Choice = { view: "support" };
export const source = "mail-page";

async function withList<T>(
  db: Database,
  userId: string | null,
  operation: "unsubscribe" | "confirm",
  work: (tx: Tx, owner: Owner | null) => Promise<T>,
  retries = 3,
): Promise<T> {
  if (!marketingEnabled()) throw new Error("List unavailable");
  try {
    return await db.transaction(async (tx) => {
      await checkMarker(tx, marketingKey(), true);
      if (!userId) return work(tx, null);
      const member = await lockMember(tx, userId);
      if (!member?.email?.trim()) {
        if (operation === "unsubscribe") return work(tx, null);
        throw new Error("Account unavailable");
      }
      return work(tx, {
        id: member.id,
        email: member.email,
        address: await suppressionHmac(member.email, marketingKey()),
        blocked: await erased(tx, member.email),
      });
    });
  } catch (error) {
    const safe = marketingError(error);
    if (safe.errno === 1213 && retries > 0)
      return withList(db, userId, operation, work, retries - 1);
    throw safe;
  }
}

function current(tx: Tx, owner: Owner | null, contact: string | null, endingKey?: string) {
  const targets: Pick<Row, "kind" | "identifier">[] = [];
  if (owner)
    targets.push(
      { kind: "user", identifier: owner.id },
      { kind: "address", identifier: owner.address },
    );
  if (contact) targets.push({ kind: "contact", identifier: contact });
  if (!targets.length) throw new Error("Identity required");
  return tx
    .select()
    .from(stops)
    .where(
      and(
        matches(targets),
        or(isNull(stops.endedAt), endingKey ? eq(stops.endingKey, endingKey) : undefined),
      ),
    )
    .orderBy(stops.id)
    .for("update");
}

function snapshot(owner: Owner | null, rows: Row[]) {
  return eventDigest(
    "mail-page-choices",
    owner?.id ?? "",
    owner?.address ?? "",
    JSON.stringify(rows.map((r) => [r.id, r.eventKey, r.kind, r.identifier, r.originalId])),
  );
}

// A copy, another owner or an unresolved profile in the same event needs
// review. The account alone cannot speak for them.
async function complete(tx: Tx, rows: Row[]) {
  if (!rows.length) return true;
  const linked = await tx
    .select({ id: stops.id })
    .from(stops)
    .where(
      inArray(
        stops.eventKey,
        rows.map((r) => r.eventKey),
      ),
    )
    .for("update");
  return linked.length === rows.length;
}

async function accountChoice(tx: Tx, owner: Owner | null): Promise<Choice> {
  if (!owner || owner.blocked) return support;
  const rows = await current(tx, owner, null);
  if (!(await complete(tx, rows))) return support;
  return { view: "ask", proof: issueProof(snapshot(owner, rows), null) };
}

export const offerConfirmation = (db: Database, userId: string) =>
  withList(db, userId, "confirm", accountChoice);

// A single page refusal may still have a valid undo in a different tab.
// A second event invalidates that receipt. Further reloads need no more rows.
function singlePageRefusal(rows: Row[], kind: "contact" | "user") {
  const matching = rows.filter((row) => row.kind === kind);
  return matching.length === 1 && matching[0]?.source === source ? matching[0] : null;
}

export async function unsubscribe(
  db: Database,
  contact: string,
  userId: string | null,
  afterCommit?: (work: Promise<void>) => void,
) {
  const delivery = deliveryEnabled();
  const committed = await withList(db, userId, "unsubscribe", async (tx, owner) => {
    const before = await current(tx, owner, contact);
    const saved: string[] = [];
    const refusedAt = new Date();
    const saveContact = async (eventId: string) => {
      const action = await prepareRefusal(tx, {
        source,
        eventId,
        refusedAt,
        contactGuids: [contact],
      });
      saved.push(...(await writeRefusal(tx, action)));
    };
    // The link may have been forwarded. Never join these people in an event.
    const covers = (row: Pick<Row, "source" | "originalId">) =>
      !delivery || (row.source === source && !row.originalId);
    if (!before.some((r) => r.kind === "contact" && covers(r))) {
      // Competing first visits must also agree on one event at READ COMMITTED.
      const history = await tx
        .select({
          id: stops.id,
          endedAt: stops.endedAt,
          source: stops.source,
          originalId: stops.originalId,
        })
        .from(stops)
        .where(and(eq(stops.kind, "contact"), eq(stops.identifier, contact)))
        .orderBy(stops.id)
        .for("update");
      if (history.every((row) => row.endedAt || !covers(row))) {
        const eventId = eventDigest(
          "page-contact",
          contact,
          JSON.stringify(history.map((row) => row.id)),
        );
        await saveContact(eventId);
      }
    }
    // The member lock serializes account choices, even across different links.
    const coveredMember = before.some(
      (r) =>
        r.kind === "user" &&
        covers(r) &&
        (!delivery ||
          before.some(
            (a) =>
              a.kind === "address" &&
              a.identifier === owner?.address &&
              a.eventKey === r.eventKey &&
              covers(a),
          )),
    );
    if (owner && (!coveredMember || singlePageRefusal(before, "user"))) {
      const action = await prepareRefusal(tx, {
        source,
        eventId: randomUUID(),
        refusedAt,
        userId: owner.id,
        email: owner.email,
      });
      saved.push(...(await writeRefusal(tx, action)));
    }
    let rows = await current(tx, owner, contact);
    // A competing first insert can win the unique key. Check actual row ids.
    const earlier = singlePageRefusal(rows, "contact");
    if (earlier && !saved.includes(earlier.id)) {
      await saveContact(randomUUID());
      rows = await current(tx, owner, contact);
      if (!rows.some((r) => r.kind === "contact" && saved.includes(r.id)))
        throw new Error("Incomplete refusal");
    }
    const recipient = rows.find((r) => r.kind === "contact");
    if (!recipient || (owner && !rows.some((r) => r.kind === "user")))
      throw new Error("Incomplete refusal");
    const result: SavedChoice = { view: "saved", signedIn: !!owner };
    // A repeat press asks us to check again even after a confirmed stop.
    const ids = rows
      .filter(
        (row) =>
          row.source === source &&
          !row.originalId &&
          (row.kind === "contact" || row.kind === "user"),
      )
      .map((row) => row.id);
    if ((userId && !owner) || owner?.blocked || rows.some((r) => r.source !== source))
      return { result, ids };
    // Recording the provider profile changes the event. The current undo
    // cannot cover those rows. Leave Support as the way back.
    if (delivery && mailRestartEnabled()) return { result, ids };
    // Only the visitor who inserted every row may take the refusal back.
    if (rows.every((r) => saved.includes(r.id)) && (await complete(tx, rows)))
      result.proof = issueProof(snapshot(owner, rows), recipient.id);
    return { result, ids };
  });
  if (delivery && committed.ids.length) {
    const send = Promise.all(committed.ids.map((id) => requestDelivery(id))).then(() => undefined);
    if (afterCommit) afterCommit(send);
    else await send;
  }
  return committed.result;
}

export async function confirm(
  db: Database,
  proof: string,
  userId: string | null,
  now = Date.now(),
) {
  const ticket = readProof(proof, now);
  if (!ticket || (!ticket.contactRow && !userId)) return false;
  return withList(db, userId, "confirm", async (tx, owner) => {
    if (owner?.blocked) return false;
    const endingKey = eventDigest("page-click", ticket.nonce);
    let contact = null;
    if (ticket.contactRow) {
      const [row] = await tx
        .select()
        .from(stops)
        .where(eq(stops.id, ticket.contactRow))
        .for("update");
      if (row?.kind !== "contact" || row.source !== source) return false;
      contact = row.identifier;
    }
    const rows = await current(tx, owner, contact, endingKey);
    if (
      snapshot(owner, rows) !== ticket.snapshot ||
      !(await complete(tx, rows)) ||
      ticket.expires <= Date.now()
    )
      return false;
    if (!rows.length || rows.every((r) => r.endReason === "click" && r.endingKey === endingKey))
      return true;
    if (rows.some((r) => r.endedAt)) return false;
    const [result] = await tx
      .update(stops)
      .set({ endedAt: sql`UTC_TIMESTAMP(3)`, endReason: "click", endingKey })
      .where(
        and(
          inArray(
            stops.id,
            rows.map((r) => r.id),
          ),
          isNull(stops.endedAt),
        ),
      );
    if (result.affectedRows !== rows.length) throw new Error("Choice changed");
    return true;
  });
}
