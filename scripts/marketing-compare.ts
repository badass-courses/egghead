import { isDeepStrictEqual } from "node:util";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { and, count, gt, inArray } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { customerIoSources, reportSources } from "../apps/web/src/coursebuilder/customer-io";
import { marketingOptOut as stops } from "../apps/web/src/db/marketing-opt-out";
import { erasureSuppression as blocks } from "../apps/web/src/db/erasure-suppression";
import { users } from "../apps/web/src/db/schema";
import {
  memberEmailChanges as changes,
  MOVED_OFF_STATES,
} from "../apps/web/src/db/member-email-changes";
import { checkMarker } from "../apps/web/src/marketing/marker";
import {
  blockKey,
  comparisonTargets,
  marketingKey,
  UnknownMarketingIdentity,
  type ComparisonSnapshot,
} from "../apps/web/src/marketing/opt-out";
import { oldMailSources } from "../apps/web/src/old-mail/stops";
import { source as mailPage } from "../apps/web/src/marketing/page-choices";
import { paidPrivatePath, writeBridgePrivate } from "./access-bridge-private";
import { sequence } from "./erasure-cb-sequence";
import {
  choice,
  type readInput,
  refusal,
  reviewReason,
  sources,
  type Report,
} from "./marketing-import";

const size = 5000;
const identity = ({ kind, identifier }: { kind: string; identifier: string }) =>
  kind + ":" + identifier;

async function history(db: MySql2Database) {
  await checkMarker(db, marketingKey());
  const [blocksAtRead] = await db.select({ size: count() }).from(blocks);
  if (!blocksAtRead?.size) throw new Error();
  const moves: (typeof changes.$inferSelect)[] = [];
  const read = async (after = ""): Promise<void> => {
    const page = await db
      .select()
      .from(changes)
      .where(and(gt(changes.id, after), inArray(changes.state, [...MOVED_OFF_STATES])))
      .orderBy(changes.id)
      .limit(size);
    moves.push(...page);
    if (page.length === size) await read(page.at(-1)?.id);
  };
  await read();
  return { moves, blockCount: blocksAtRead.size };
}

export async function compareFile(
  db: MySql2Database,
  lines: ReturnType<typeof readInput>,
  path: string,
  report: Report,
) {
  const before = await history(db);
  const snapshot: ComparisonSnapshot = { blocks: new Set(), moves: new Map() };
  const members = new Map<string, Parameters<typeof comparisonTargets>[2]>();
  const legacy = [
    ...new Set(lines.flatMap(({ entry }) => (entry.railsUserId ? [entry.railsUserId] : []))),
  ];
  await sequence(
    Array.from({ length: Math.ceil(legacy.length / size) }, (_, i) => i * size),
    async (start) => {
      const found = await db
        .select({
          id: users.id,
          email: users.email,
          createdAt: users.createdAt,
          legacy: users.legacyRailsUserId,
        })
        .from(users)
        .where(inArray(users.legacyRailsUserId, legacy.slice(start, start + size)));
      for (const member of found) if (member.legacy) members.set(member.legacy, member);
    },
  );
  for (const move of before.moves) {
    // Pages are in id order. As in the writer, the smaller id wins a time tie.
    for (const user of [move.userId, ""]) {
      const key = JSON.stringify([move.oldHmac, user]);
      const prior = snapshot.moves.get(key);
      if (!prior || prior.createdAt < move.createdAt) snapshot.moves.set(key, move);
    }
  }
  const readBlocks = async (after = ""): Promise<void> => {
    const page = await db
      .select({ hash: blocks.hmac })
      .from(blocks)
      .where(gt(blocks.hmac, after))
      .orderBy(blocks.hmac)
      .limit(size);
    for (const row of page) snapshot.blocks.add(row.hash);
    if (page.length === size) return readBlocks(page.at(-1)?.hash);
  };
  await readBlocks();
  const open = new Set<string>();
  const ended = new Map<string, { time: number; reason: "laterYes" | "support" }>();
  const differences: object[] = [];
  const known = new Set<string>([
    ...sources,
    "site",
    "operator-link",
    mailPage,
    ...Object.values(oldMailSources),
    reportSources.link,
    ...customerIoSources.live,
  ]);
  let total = 0;
  const readStops = async (after = ""): Promise<void> => {
    const page = await db
      .select({
        id: stops.id,
        kind: stops.kind,
        identifier: stops.identifier,
        source: stops.source,
        ended: stops.endedAt,
        reason: stops.endReason,
        ending: stops.endingKey,
      })
      .from(stops)
      .where(gt(stops.id, after))
      .orderBy(stops.id)
      .limit(size);
    for (const row of page) {
      if (row.kind === "key") continue;
      total++;
      const id = identity(row);
      if (!row.ended) {
        if (!known.has(row.source)) differences.push({ row: row.id, reason: "source" });
        open.add(id);
      } else if ((row.reason === "click" || row.reason === "support") && row.ending?.trim()) {
        const time = row.ended.getTime();
        if (time > (ended.get(id)?.time ?? 0))
          ended.set(id, { time, reason: row.reason === "support" ? "support" : "laterYes" });
      }
    }
    if (page.length === size) return readStops(page.at(-1)?.id);
  };
  await readStops();
  if (!total) throw new Error();
  const groups = ["unexplained", "open", "blocked", "support", "laterYes", "topicOnly", "gone"];
  const people = new Map<string, number>();
  let heldLines = 0;
  await sequence(lines, async ({ entry, line }) => {
    const member = members.get(entry.railsUserId ?? "");
    const { targets, reasons } = await comparisonTargets(
      db,
      refusal(entry),
      member,
      snapshot,
    ).catch((error: unknown): Awaited<ReturnType<typeof comparisonTargets>> => {
      if (error instanceof UnknownMarketingIdentity) return { targets: [], reasons: [] };
      throw error;
    });
    const memberId = member && "user:" + member.id;
    const ids = targets.map(identity);
    const newer = (id: string) => {
      const end = ended.get(id);
      return end && end.time > entry.refusedAt.getTime() ? end.reason : undefined;
    };
    const covered = (id: string) => open.has(id) || !!newer(id);
    const hold = reviewReason(reasons);
    let reason = "unexplained";
    if (!hold) {
      if (memberId) {
        reason = open.has(memberId) ? "open" : (newer(memberId) ?? "unexplained");
      } else if (
        entry.railsUserId &&
        entry.email === undefined &&
        !entry.contactId &&
        !entry.cioId
      ) {
        reason = "gone";
      } else if (!reasons.includes("omitted") && ids.every(covered)) {
        // The writer omits a blocked mailbox but still stores the other identifiers.
        if (reasons.includes("blocked")) reason = "blocked";
        else if (ids.some((id) => open.has(id))) reason = "open";
        else if (ids.length)
          reason = ids.some((id) => newer(id) === "support") ? "support" : "laterYes";
      }
    }
    reason = choice(entry) ?? reason;
    const address =
      entry.email && "address:" + (await suppressionHmac(entry.email, marketingKey()));
    const fallback = entry.railsUserId ? "legacy:" + entry.railsUserId : "line:" + line;
    const group = entry.source + ":" + (memberId ?? address ?? ids[0] ?? fallback);
    if (reason === "unexplained") {
      if (hold) heldLines++;
      // Other identifiers can help the operator investigate but cannot stand in for the member.
      if (address) ids.push(address);
      if (member?.email)
        ids.push("address:" + (await suppressionHmac(member.email, marketingKey())));
      const blocked =
        reasons.includes("blocked") ||
        (member?.email && snapshot.blocks.has(await suppressionHmac(member.email, blockKey())));
      const partial = blocked || ids.some(covered);
      differences.push({ line, reason: hold ?? (partial ? "partial" : reason) });
    }
    people.set(group, Math.min(people.get(group) ?? groups.length, groups.indexOf(reason)));
  });
  if (snapshot.blocks.size !== before.blockCount || !isDeepStrictEqual(before, await history(db))) {
    report["code"] = "CHANGED_WHILE_READING";
    return 2;
  }
  const counts = groups.map(() => 0);
  for (const i of people.values()) counts[i] = (counts[i] ?? 0) + 1;
  report["people"] = Object.fromEntries(groups.map((name, index) => [name, counts[index]]));
  report["heldLines"] = heldLines;
  report["unexplained"] = differences.length;
  await writeBridgePrivate(
    await paidPrivatePath(path),
    differences.map((d) => JSON.stringify(d) + "\n").join(""),
  );
  return differences.length ? 1 : 0;
}
