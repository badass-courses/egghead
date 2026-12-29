import { isDeepStrictEqual } from "node:util";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { count, gt, inArray } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { customerIoSources } from "../apps/web/src/coursebuilder/customer-io";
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
      .where(gt(changes.id, after))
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
    if (!MOVED_OFF_STATES.some((state) => move.state === state)) continue;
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
  const click = new Map<string, number>();
  const differences: object[] = [];
  const known = new Set<string>([...sources, "site", "operator-link", ...customerIoSources.live]);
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
      } else if (row.reason === "click" && row.ending?.trim())
        click.set(id, Math.max(click.get(id) ?? 0, row.ended.getTime()));
    }
    if (page.length === size) return readStops(page.at(-1)?.id);
  };
  await readStops();
  if (!total) throw new Error();
  const groups = ["unexplained", "open", "blocked", "laterYes", "topicOnly"];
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
    const mailbox = member ? member.email : entry.email;
    const ids = member ? ["user:" + member.id] : [];
    if (mailbox) ids.push("address:" + (await suppressionHmac(mailbox, marketingKey())));
    else if (!member) ids.push(...targets.map(identity));
    const blocked = mailbox && snapshot.blocks.has(await suppressionHmac(mailbox, blockKey()));
    const newer = (id: string) => (click.get(id) ?? 0) > entry.refusedAt.getTime();
    const hold = reviewReason(reasons);
    let reason = "unexplained";
    if (!hold) {
      if (ids.some((id) => open.has(id))) reason = "open";
      else if (blocked) reason = "blocked";
      else if (ids.some(newer)) reason = "laterYes";
    }
    reason = choice(entry) ?? reason;
    const group = entry.source + ":" + (ids[0] ?? entry.railsUserId ?? line);
    if (reason === "unexplained") {
      if (hold) heldLines++;
      const other = targets.map(identity);
      // A released mailbox is omitted by the writer. It can only explain a partial match.
      if (!hold && member && entry.email && entry.email !== mailbox)
        other.push("address:" + (await suppressionHmac(entry.email, marketingKey())));
      const partial = reasons.includes("blocked") || other.some((id) => open.has(id) || newer(id));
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
