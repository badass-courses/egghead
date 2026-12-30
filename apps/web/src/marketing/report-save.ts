import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { eq, inArray, and } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { reportSources } from "../coursebuilder/customer-io";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { users } from "../db/schema";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { checkMarker } from "./marker";
import {
  erased,
  eventDigest,
  marketingEnabled,
  marketingError,
  marketingKey,
  matches,
  writeRefusal,
} from "./opt-out";
import { reportsEnabled, type Report } from "./report";

type Tx = Pick<MySql2Database, "select" | "insert" | "update" | "execute">;
type Database = { transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> };
type Target = Pick<typeof stops.$inferSelect, "kind" | "identifier">;
type Result = "replay" | "blocked" | "covered" | "older" | "recent" | "saved" | "conflict";

async function save(tx: Tx, report: Report, signal?: AbortSignal): Promise<Result> {
  const key = marketingKey();
  await checkMarker(tx, key, true);
  const ids: Target[] = [];
  if (report.contact) ids.push({ kind: "contact", identifier: report.contact });
  if (report.profile) ids.push({ kind: "cio", identifier: report.profile });
  const addresses: Target[] = [];
  const accounts: Target[] = [];
  const emails = [...new Set(report.addresses.map(normalizeSuppressionEmail))].toSorted();
  let direct = false;
  let recipientHash = "";
  await mapInOrder(emails, async (email) => {
    const [member] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.email, email))
      .for("update");
    if (member && normalizeSuppressionEmail(member.email) === email) {
      accounts.push({ kind: "user", identifier: member.id });
      if (email === report.recipient) direct = true;
    }
    if (await erased(tx, email)) return;
    const identifier = await suppressionHmac(email, key);
    addresses.push({ kind: "address", identifier });
    if (email === report.recipient) recipientHash = identifier;
  });
  const targets = [...ids, ...addresses];
  if (!targets.length) return "blocked";
  // Conflicting identities must remain separate through later confirmation and erasure.
  const groups = [ids, ...addresses.map((address) => [address])]
    .filter((pending) => pending.length)
    .map((pending, index) => ({
      eventKey: index === 0 ? report.key : eventDigest("cio-address", report.key, String(index)),
      pending,
    }));
  const keys = groups.map((group) => group.eventKey);
  const previous = () =>
    tx.select({ id: stops.id }).from(stops).where(inArray(stops.eventKey, keys)).for("update");
  if ((await previous()).length) return "replay";
  const rows = await tx
    .select()
    .from(stops)
    .where(matches([...targets, ...accounts]))
    .orderBy(stops.id)
    .for("update");
  const idEvents = rows
    .filter((row) => row.kind === "contact" || row.kind === "cio")
    .map((row) => row.eventKey);
  let conflict = emails.length > 1;
  if (!conflict && idEvents.length && addresses.length) {
    const linked = await tx
      .select({ identifier: stops.identifier })
      .from(stops)
      .where(
        and(
          inArray(stops.eventKey, idEvents),
          eq(stops.source, reportSources.link),
          eq(stops.kind, "address"),
        ),
      )
      .for("update");
    conflict = linked.some((link) => link.identifier !== addresses[0]?.identifier);
  }
  direct ||= rows.some((row) => row.kind === "address" && row.identifier === recipientHash);
  const latestClick = rows.reduce(
    (latest, row) =>
      row.endReason === "click" && row.endingKey?.trim() && row.endedAt
        ? Math.max(latest, row.endedAt.getTime())
        : latest,
    0,
  );
  if (report.kind === "preferences" && latestClick > Date.now() - 600000) return "recent";
  if (!conflict && (!direct || report.kind === "preferences")) {
    if (rows.some((row) => !row.endedAt)) return "covered";
    if (
      report.kind === "refusal" &&
      report.time !== null &&
      report.time < Math.floor(latestClick / 1000)
    )
      return "older";
  }

  signal?.throwIfAborted();
  const refusedAt = report.time === null ? new Date() : new Date(report.time * 1000);
  const writes = conflict ? groups : [{ eventKey: report.key, pending: targets }];
  const saved: string[] = (
    await mapInOrder(writes, (group) =>
      writeRefusal(tx, {
        ...group,
        source: conflict ? reportSources.conflict : reportSources.refusal,
        refusedAt,
      }),
    )
  ).flat();
  // A concurrent delivery can win the unique key under READ COMMITTED.
  const actual = await previous();
  if (!actual.length) throw new Error("Missing report");
  if (!actual.some((row) => saved.includes(row.id))) return "replay";
  if (!saved.every((id) => actual.some((row) => row.id === id)))
    throw new Error("Incomplete report");
  return conflict ? "conflict" : "saved";
}

export async function saveReport(
  db: Database,
  report: Report,
  signal?: AbortSignal,
  retries = 2,
): Promise<Result> {
  if (!reportsEnabled() || !marketingEnabled() || report.kind === "other")
    throw new Error("Reports unavailable");
  signal?.throwIfAborted();
  try {
    return await db.transaction(async (tx) => {
      const result = await save(tx, report, signal);
      signal?.throwIfAborted();
      return result;
    });
  } catch (error) {
    const safe = marketingError(error);
    if (safe.errno === 1213 && retries > 0) return saveReport(db, report, signal, retries - 1);
    throw safe;
  }
}
