import { and, eq, gt, gte, inArray, isNull, lt, lte, notExists, or } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { deliverySources } from "./delivery";
import { deliveryEnabled } from "./delivery-request";
import { checkMarker } from "./marker";
import { marketingKey } from "./opt-out";
import { source as page } from "./page-choices";
import { reportSources } from "../coursebuilder/customer-io";

type Cursor = { time: number; id: string };
const batch = 100;

// A page has a separate member and contact event. A report can have several
// rows, so choose the same first original as the immediate notification.
export async function recoveryPage(
  db: Pick<MySql2Database, "execute" | "select" | "selectDistinct">,
  now: number,
  full: boolean,
  cursor?: Cursor,
) {
  if (!deliveryEnabled()) return { ids: [], next: null };
  try {
    await checkMarker(db, marketingKey());
    const prior = alias(stops, "prior");
    const from = new Date(now - 6 * 60 * 60 * 1000);
    const through = new Date(now);
    const earlier = db
      .select({ id: prior.id })
      .from(prior)
      .where(
        and(
          eq(prior.eventKey, stops.eventKey),
          eq(prior.source, stops.source),
          isNull(prior.originalId),
          lt(prior.id, stops.id),
        ),
      );
    const eligible = and(
      inArray(stops.source, deliverySources),
      isNull(stops.originalId),
      isNull(stops.endedAt),
      lte(stops.refusedAt, through),
      cursor
        ? or(
            gt(stops.refusedAt, new Date(cursor.time)),
            and(eq(stops.refusedAt, new Date(cursor.time)), gt(stops.id, cursor.id)),
          )
        : undefined,
      or(
        and(eq(stops.source, page), inArray(stops.kind, ["user", "contact"])),
        and(eq(stops.source, reportSources.refusal), notExists(earlier)),
      ),
    );
    const fields = { id: stops.id, time: stops.refusedAt };
    const starts = await db
      .select(fields)
      .from(stops)
      .where(and(eligible, full ? undefined : gte(stops.refusedAt, from)))
      .orderBy(stops.refusedAt, stops.id)
      .limit(batch);
    // An ended choice never authorizes mail here. Recheck any older stop
    // still open on the same identity. Use the two time indexes separately.
    const ended = alias(stops, "ended");
    const ends = full
      ? []
      : await db
          .selectDistinct(fields)
          .from(ended)
          .innerJoin(stops, and(eq(ended.kind, stops.kind), eq(ended.identifier, stops.identifier)))
          .where(
            and(
              eligible,
              lt(stops.refusedAt, from),
              gte(ended.endedAt, from),
              lte(ended.endedAt, through),
            ),
          )
          .orderBy(stops.refusedAt, stops.id)
          .limit(batch);
    const rows = [...ends, ...starts].slice(0, batch);
    const last = rows.at(-1);
    return {
      ids: rows.map((row) => row.id),
      next: rows.length === batch && last ? { time: last.time.getTime(), id: last.id } : null,
    };
  } catch {
    throw new Error("Refusal scan unavailable");
  }
}
