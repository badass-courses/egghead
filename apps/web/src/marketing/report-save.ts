import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { eq, inArray } from "drizzle-orm";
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
type Database = {
  transaction<T>(
    work: (tx: Tx) => Promise<T>,
    config: { isolationLevel: "read committed" },
  ): Promise<T>;
};
type SaveOptions = { retries?: number; confirmedRestartKey?: string };
type Refusal = Report & { contacts?: string[]; profiles?: string[] };
type Target = Pick<typeof stops.$inferSelect, "kind" | "identifier">;
type Result = "replay" | "blocked" | "covered" | "older" | "recheck" | "saved" | "conflict";

const replay = (found: { source: string }[]) =>
  found.some((row) => row.source === reportSources.conflict) ? "conflict" : "replay";

async function linkedElsewhere(tx: Tx, targets: Target[], rows: (typeof stops.$inferSelect)[]) {
  // A link can be the address row on an event that started with a contact.
  // Check in both directions, including the original IDs on that event.
  const events = rows.filter((row) => row.kind !== "user").map((row) => row.eventKey);
  if (!events.length) return false;
  const related = await tx
    .select({
      eventKey: stops.eventKey,
      source: stops.source,
      kind: stops.kind,
      identifier: stops.identifier,
    })
    .from(stops)
    .where(inArray(stops.eventKey, events))
    .orderBy(stops.id)
    .for("update");
  const linked = new Set(
    related.filter((row) => row.source === reportSources.link).map((row) => row.eventKey),
  );
  return related.some(
    (row) =>
      linked.has(row.eventKey) &&
      targets.some((target) => target.kind === row.kind && target.identifier !== row.identifier),
  );
}

async function save(
  tx: Tx,
  report: Refusal,
  { confirmedRestartKey }: SaveOptions,
  signal?: AbortSignal,
): Promise<Result> {
  const key = marketingKey();
  await checkMarker(tx, key, true);
  const contacts = new Set([report.contact, ...(report.contacts ?? [])].filter(Boolean));
  const storedContacts = new Set([...contacts].map((id) => id.toLowerCase()));
  const profiles = new Set([report.profile, ...(report.profiles ?? [])].filter(Boolean));
  const targets: Target[] = [];
  for (const identifier of storedContacts) targets.push({ kind: "contact", identifier });
  for (const identifier of profiles) targets.push({ kind: "cio", identifier });
  const accounts: Target[] = [];
  const emails = [...new Set(report.addresses.map(normalizeSuppressionEmail))].toSorted();
  // Erasure also locks members before touching the suppression list.
  await mapInOrder(emails, async (email) => {
    const [member] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.email, email))
      .for("update");
    if (member && normalizeSuppressionEmail(member.email) === email)
      accounts.push({ kind: "user", identifier: member.id });
  });
  await mapInOrder(emails, async (email) => {
    if (!(await erased(tx, email)))
      targets.push({ kind: "address", identifier: await suppressionHmac(email, key) });
  });
  if (!targets.length) return "blocked";
  // The first target always carries the original key, even in a conflict.
  const previous = (keys: string[]) =>
    tx
      .select({ id: stops.id, source: stops.source })
      .from(stops)
      .where(inArray(stops.eventKey, keys))
      .for("update");
  const prior = await previous([report.key]);
  if (prior.length) return replay(prior);
  const rows = await tx
    .select()
    .from(stops)
    .where(matches([...targets, ...accounts]))
    .orderBy(stops.id)
    .for("update");
  const conflict =
    contacts.size > 1 ||
    profiles.size > 1 ||
    emails.length > 1 ||
    (await linkedElsewhere(tx, targets, rows));
  const clicks = rows.filter(
    (row) => row.endReason === "click" && row.endingKey?.trim() && row.endedAt,
  );
  const latestClick = clicks.reduce(
    (latest, row) => Math.max(latest, row.endedAt?.getTime() ?? 0),
    0,
  );
  if (report.kind === "preferences") {
    if (
      !conflict &&
      targets.every((target) =>
        rows.some(
          (row) => !row.endedAt && row.kind === target.kind && row.identifier === target.identifier,
        ),
      )
    )
      return "covered";
    // Only a verified restart can distinguish a new refusal from the old flag.
    // Until delivery supplies that evidence, even an old click needs review.
    if (
      clicks.some(
        (row) => row.endedAt?.getTime() === latestClick && row.endingKey !== confirmedRestartKey,
      )
    )
      return "recheck";
  } else if (!report.direct) {
    if (latestClick && report.time !== null) {
      const seconds = report.time - Math.floor(latestClick / 1000);
      if (seconds < 0 && !conflict) return "older";
      if (seconds >= 0 && seconds <= 600) return "recheck";
    }
    if (!conflict && rows.some((row) => !row.endedAt)) return "covered";
  }

  signal?.throwIfAborted();
  const refusedAt = report.time === null ? new Date() : new Date(report.time * 1000);
  const writes = conflict
    ? targets.map((target, index) => ({
        eventKey:
          index === 0
            ? report.key
            : eventDigest("cio-conflict", report.key, target.kind, target.identifier),
        pending: [target],
      }))
    : [{ eventKey: report.key, pending: targets }];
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
  const actual = await previous(writes.map((write) => write.eventKey));
  if (!actual.length) throw new Error("Missing report");
  if (!actual.some((row) => saved.includes(row.id))) return replay(actual);
  if (!saved.every((id) => actual.some((row) => row.id === id)))
    throw new Error("Incomplete report");
  return conflict ? "conflict" : "saved";
}

export async function saveReport(
  db: Database,
  report: Refusal,
  signal?: AbortSignal,
  options: SaveOptions = {},
): Promise<Result> {
  if (!reportsEnabled() || !marketingEnabled() || report.kind === "other")
    throw new Error("Reports unavailable");
  signal?.throwIfAborted();
  try {
    return await db.transaction(
      async (tx) => {
        const result = await save(tx, report, options, signal);
        signal?.throwIfAborted();
        return result;
      },
      { isolationLevel: "read committed" },
    );
  } catch (error) {
    const retries = options.retries ?? 2;
    const safe = marketingError(error);
    if (safe.errno === 1213 && retries > 0)
      return saveReport(db, report, signal, { ...options, retries: retries - 1 });
    throw safe;
  }
}
