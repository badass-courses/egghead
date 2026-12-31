import {
  deliveryEnabled,
  endsDelivery,
  releasedAddress,
  requestDelivery,
} from "./delivery-request";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { eq, inArray, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { openAgain } from "../access/erasure-suppression";
import { reportSources, type ProfileChoice } from "../coursebuilder/customer-io";
import { erasureSuppression } from "../db/erasure-suppression";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { users } from "../db/schema";
import { mapInOrder } from "../subscriptions/grants/in-order";
import { checkMarker } from "./marker";
import {
  blockKey,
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
type SaveOptions = {
  afterCommit?: (work: Promise<void>) => void;
  retries?: number;
  confirmedRestartKey?: string;
};
type Refusal = Report & { contacts?: string[]; profiles?: string[]; checks?: ProfileChoice[] };
type Row = typeof stops.$inferSelect;
type Target = Pick<Row, "kind" | "identifier">;
type Result =
  | "replay"
  | "superseded"
  | "blocked"
  | "covered"
  | "conflict-recheck"
  | "recheck"
  | "saved"
  | "conflict";

const replay = (found: { source: string }[]) =>
  found.some((row) => row.source === reportSources.conflict) ? "conflict" : "replay";

// A late copy can arrive after the profile changed again. Even an ended
// refusal proves that we already processed this exact event.
export async function recordedReport(db: Pick<MySql2Database, "select">, key: string) {
  const found = await db
    .select({ source: stops.source })
    .from(stops)
    .where(eq(stops.eventKey, key));
  return found.length ? replay(found) : undefined;
}

async function linkedElsewhere(tx: Tx, targets: Target[], rows: Row[]) {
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

function sameTarget(a: Target, b: Target) {
  return a.kind === b.kind && a.identifier === b.identifier;
}

function pendingRestart(rows: Row[], scope: Target[], confirmedKey?: string) {
  const clicks = rows.filter(
    (row) =>
      row.endReason === "click" &&
      row.endingKey?.trim() &&
      row.endedAt &&
      scope.some((target) => sameTarget(row, target)),
  );
  const latest = clicks.reduce((time, row) => Math.max(time, row.endedAt?.getTime() ?? 0), 0);
  return clicks.some((row) => row.endedAt?.getTime() === latest && row.endingKey !== confirmedKey);
}

// Match only the identifiers returned together on this profile. A report can
// name a contact and a profile that belong to different people.
function profileTargets(check: ProfileChoice, mailboxes: Map<string, Target[]>) {
  const own = check.addresses.flatMap(
    (email) => mailboxes.get(normalizeSuppressionEmail(email)) ?? [],
  );
  if (check.contact) own.push({ kind: "contact", identifier: check.contact.toLowerCase() });
  if (check.profile) own.push({ kind: "cio", identifier: check.profile });
  return own;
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
  const ids: Target[] = [];
  for (const identifier of storedContacts) ids.push({ kind: "contact", identifier });
  for (const identifier of profiles) ids.push({ kind: "cio", identifier });
  const mailboxes = new Map<string, Target[]>();
  const emails = [...new Set(report.addresses.map(normalizeSuppressionEmail))].toSorted();
  // Erasure also locks members before touching the suppression list.
  await mapInOrder(emails, async (email) => {
    const [member] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.email, email))
      .for("update");
    const owners: Target[] = [];
    if (member && normalizeSuppressionEmail(member.email) === email)
      owners.push({ kind: "user", identifier: member.id });
    mailboxes.set(email, owners);
  });
  // A report can arrive while erasure holds the member lock. Check the
  // whole report before saving any identifier or dispatching a replay.
  const blocks = await mapInOrder(emails, async (email) => {
    const hash = await suppressionHmac(email, blockKey());
    const [block] = await tx
      .select({ lifted: sql`${openAgain}`.mapWith(Number) })
      .from(erasureSuppression)
      .where(eq(erasureSuppression.hmac, hash))
      .for("share");
    const owners = mailboxes.get(email);
    // A returning member can refuse by contact or profile. A lift never
    // puts this address back in the marketing list.
    if (block) return block.lifted !== 1 || !owners?.length;
    const address: Target = { kind: "address", identifier: await suppressionHmac(email, key) };
    owners?.push(address);
    return false;
  });
  if (blocks.some(Boolean)) return "blocked";
  const scope = [...ids, ...[...mailboxes.values()].flat()];
  // Account rows only help find clicks. A report cannot establish ownership.
  const targets = scope.filter((target) => target.kind !== "user");
  if (!targets.length) return "blocked";
  // A partial save leaves the original key available for the next check.
  const previous = (keys: string[]) =>
    tx
      .select({ id: stops.id, source: stops.source })
      .from(stops)
      .where(inArray(stops.eventKey, keys))
      .for("update");
  const prior = await previous([report.key]);
  if (prior.length) return replay(prior);
  const rows = await tx.select().from(stops).where(matches(scope)).orderBy(stops.id).for("update");
  const conflictKey = (target: Target) =>
    eventDigest("cio-conflict", report.key, target.kind, target.identifier);
  const recorded = new Set(
    rows.filter((row) => row.source === reportSources.conflict).map((row) => row.eventKey),
  );
  const remaining = targets.filter((target) => !recorded.has(conflictKey(target)));
  const partial = remaining.length < targets.length;
  const conflict =
    partial ||
    contacts.size > 1 ||
    profiles.size > 1 ||
    emails.length > 1 ||
    (await linkedElsewhere(tx, targets, rows));
  let pending = false;
  let ready = remaining;
  if (report.kind === "refusal" && report.direct && report.time !== null) {
    const at = report.time * 1000;
    const later = rows.filter((r) => r.endedAt && r.endedAt.getTime() > at);
    // One person's click cannot override a different person's refusal.
    // A release applies only to the mailbox, even on a consistent report.
    if (!conflict && later.some((r) => !releasedAddress(r))) return "superseded";
    ready = remaining.filter((target) => !later.some((r) => sameTarget(r, target)));
    if (!conflict && !ready.length) return "superseded";
  }
  if (report.kind === "preferences") {
    if (
      !conflict &&
      targets.every((target) => rows.some((row) => !row.endedAt && sameTarget(row, target)))
    )
      return "covered";
    pending = pendingRestart(rows, scope, confirmedRestartKey);
    if (!conflict && pending) return "recheck";
    if (conflict) {
      // Never copy a pending profile's old flag to another profile. If only
      // some refusals are settled, keep their keys stable through the retry.
      const decisions = (report.checks ?? []).map((check) => {
        const own = profileTargets(check, mailboxes);
        return {
          own,
          off: check.choice === "off",
          waiting: pendingRestart(rows, own, confirmedRestartKey),
        };
      });
      pending ||= decisions.some((profile) => profile.waiting);
      if (pending || partial) {
        const refused = decisions
          .filter((profile) => profile.off && !profile.waiting)
          .flatMap((profile) => profile.own);
        ready = remaining.filter((target) =>
          refused.some((identity) => sameTarget(identity, target)),
        );
      }
    }
  }
  if (!ready.length) return pending ? "conflict-recheck" : "conflict";

  signal?.throwIfAborted();
  const refusedAt = report.time === null ? new Date() : new Date(report.time * 1000);
  const writes = conflict
    ? ready.map((target, index) => ({
        eventKey: index === 0 && !pending ? report.key : conflictKey(target),
        pending: [target],
      }))
    : [{ eventKey: report.key, pending: ready }];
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
  if (!actual.some((row) => saved.includes(row.id)))
    return pending ? "conflict-recheck" : replay(actual);
  if (!saved.every((id) => actual.some((row) => row.id === id)))
    throw new Error("Incomplete report");
  if (pending) return "conflict-recheck";
  return conflict ? "conflict" : "saved";
}

// With only an address the first job is the only way to find a profile.
// A retry must match the saved hash and cannot reopen an ended choice.
async function reportDelivery(tx: Tx, result: Result, report: Refusal) {
  if (!deliveryEnabled() || (result !== "saved" && result !== "replay")) return undefined;
  const rows = await tx
    .select({
      id: stops.id,
      kind: stops.kind,
      identifier: stops.identifier,
      source: stops.source,
      originalId: stops.originalId,
      endedAt: stops.endedAt,
      endReason: stops.endReason,
      delivered: sql<number>`deliveredAt IS NOT NULL`,
    })
    .from(stops)
    .where(eq(stops.eventKey, report.key))
    .orderBy(stops.id)
    .for("update");
  const originals = rows.filter((r) => !r.originalId);
  const work = originals.find((r) => r.source === reportSources.refusal && !r.endedAt);
  if (!work || work.delivered || originals.some(endsDelivery)) return undefined;
  const required = originals.every((r) => r.kind === "address");
  if (result === "replay" && !required) return undefined;
  const address = report.addresses[0];
  const hash = address && (await suppressionHmac(address, marketingKey()));
  const saved = originals.some((r) => !r.endedAt && r.kind === "address" && r.identifier === hash);
  if (required && (!saved || !address || (await erased(tx, address)))) return undefined;
  return { id: work.id, required, address: saved ? address : undefined };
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
    const { result: outcome, delivery: work } = await db.transaction(
      async (tx) => {
        const result = await save(tx, report, options, signal);
        const delivery = await reportDelivery(tx, result, report);
        signal?.throwIfAborted();
        return { result, delivery };
      },
      { isolationLevel: "read committed" },
    );
    if (outcome === "superseded") console.info("marketing_report count=1 superseded");
    if (work) {
      const { id, address, required } = work;
      const send = requestDelivery(id, { key: report.key, address, required });
      if (options.afterCommit && !required) options.afterCommit(send);
      else await send;
    }
    return outcome;
  } catch (error) {
    const retries = options.retries ?? 2;
    const safe = marketingError(error);
    if (safe.errno === 1213 && retries > 0)
      return saveReport(db, report, signal, { ...options, retries: retries - 1 });
    throw safe;
  }
}
