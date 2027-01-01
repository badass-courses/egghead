import { sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { z } from "zod";
import { parseBetaAuthEmail } from "../apps/web/src/coursebuilder/beta-auth-email-identity";
import { customerIoSources } from "../apps/web/src/coursebuilder/customer-io";
import { marketingOptOut } from "../apps/web/src/db/marketing-opt-out";
import { checkMarker, markerRow, markerMatches, markerSql } from "../apps/web/src/marketing/marker";
import {
  eventDigest,
  marketingKey,
  marketingError,
  planImportedRefusal,
  UnknownMarketingIdentity,
  writeRefusal,
} from "../apps/web/src/marketing/opt-out";
import { paidPrivatePath, readPaidPrivate, writeBridgePrivate } from "./access-bridge-private";
import { sha } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";
import { databaseTarget } from "./legacy-identity-index";

export const sources = [
  "rails-opt-out",
  "rails-setting",
  ...customerIoSources.export,
  "kit",
  "support",
] as const;
const id = z.string().regex(/^\S(?:.*\S)?$/);
export const utc = z
  .string()
  .datetime()
  .transform((value) => new Date(value));
const schema = z
  .object({
    eventId: id,
    source: z.enum(sources),
    refusedAt: utc,
    railsUserId: z
      .union([
        z.number().int().positive().safe().transform(String),
        z.string().regex(/^[1-9][0-9]{0,254}$/),
      ])
      .optional(),
    email: z
      .string()
      .refine((value) => value.indexOf("@") === value.lastIndexOf("@"))
      .transform((value) => {
        const parsed = parseBetaAuthEmail(value);
        // Keep an invalid address distinct from a field the export never supplied.
        return parsed.success && parsed.data.length <= 254 ? parsed.data : null;
      })
      .optional(),
    contactId: id.optional(),
    cioId: id.optional(),
    topicOnly: z.boolean().optional(),
    timeUnknown: z.boolean().optional(),
    laterYesAt: utc.optional(),
    laterYesId: id.optional(),
  })
  .strict()
  .refine((row) => !row.timeUnknown || !row.laterYesAt)
  .refine((row) => row.railsUserId || row.email !== undefined || row.contactId || row.cioId);
export type Entry = z.infer<typeof schema>;
export type Report = Record<string, unknown>;

export function readInput(bytes: string, report: Report) {
  const seen = new Map<string, string>();
  const counts: Record<string, number> = {};
  let omittedAddresses = 0;
  const lines = bytes
    .replace(/\n$/, "")
    .split("\n")
    .map((text, index) => {
      report["line"] = index + 1;
      if (text.includes("\uFFFD")) throw new Error();
      const entry = schema.parse(JSON.parse(text));
      if (entry.email === null) omittedAddresses++;
      const { source, eventId } = entry;
      counts[source] = (counts[source] ?? 0) + 1;
      const event = JSON.stringify([source, eventId]);
      const duplicate = seen.has(event);
      if (duplicate && seen.get(event) !== text) throw new Error();
      seen.set(event, text);
      return { entry, line: index + 1, duplicate };
    });
  delete report["line"];
  report["sources"] = counts;
  report["omittedAddresses"] = omittedAddresses;
  return lines;
}

export const choice = (row: Entry) =>
  row.topicOnly
    ? "topicOnly"
    : row.laterYesId && row.laterYesAt && row.laterYesAt > row.refusedAt
      ? "laterYes"
      : undefined;
export const reviewReason = (reasons: string[]) =>
  reasons.find((r) => r === "released" || r === "reserved" || r === "mismatch");
export function refusal(row: Entry) {
  const { source, eventId, refusedAt, email, contactId, cioId, timeUnknown = false } = row;
  return {
    source,
    eventId,
    refusedAt,
    timeUnknown,
    ...(email && { email }),
    contactGuids: contactId ? [contactId] : [],
    cioIds: cioId ? [cioId] : [],
  };
}

async function empty(db: Pick<MySql2Database, "execute">, lock = false) {
  const [rows] = await db.execute(sql.raw(markerSql + (lock ? " FOR SHARE" : "")));
  if (markerMatches(rows, marketingKey())) return false;
  const [anyRow] = await db.execute(
    sql.raw("SELECT id FROM egghead_MarketingOptOut LIMIT 1" + (lock ? " FOR UPDATE" : "")),
  );
  if (!Array.isArray(anyRow) || anyRow.length) throw new Error();
  return true;
}

const receipt = z.object({ at: z.number(), scope: z.string(), actions: z.array(z.string()) });
function fresh(at: number) {
  const age = Date.now() - at;
  if (age < 0 || age > 86400000) throw new Error();
}

export async function loadFile(
  db: MySql2Database,
  url: string,
  file: string,
  bytes: string,
  report: Report,
  approval?: string,
) {
  const lines = readInput(bytes, report);
  let bootstrap = await empty(db);
  // Advance the version when an operator would be approving different rules.
  const scope = eventDigest(
    "import-v5",
    sha(bytes),
    databaseTarget(url),
    markerRow(marketingKey()).identifier,
    String(bootstrap),
  );
  const actions: string[] = [];
  const review: { line: number; reason: string }[] = [];
  const path = (hash: string) => file + "." + hash + ".plan";
  let plan: z.infer<typeof receipt> | undefined;
  if (approval) {
    if (!/^[a-f0-9]{64}$/.test(approval)) throw new Error();
    const saved = await readPaidPrivate(path(approval));
    if (sha(saved) !== approval) throw new Error();
    plan = receipt.parse(JSON.parse(saved));
    if (plan.scope !== scope || plan.actions.length !== lines.length) throw new Error();
    fresh(plan.at);
  }
  const remaining = lines.length;
  const counts = {
    done: 0,
    remaining,
    existing: 0,
    pending: 0,
    written: 0,
    changed: 0,
    incomplete: 0,
  };
  const totals: Record<string, number> = {};
  report["reasons"] = totals;
  await sequence(lines, async ({ entry, line, duplicate }) => {
    Object.assign(report, counts, { line });
    const skip = duplicate ? "duplicate" : choice(entry);
    const processLine = async (
      tx: Pick<MySql2Database, "execute" | "insert" | "update" | "select">,
    ) => {
      if (plan) {
        fresh(plan.at);
        if (bootstrap) {
          if (!(await empty(tx, true))) throw new Error();
        } else await checkMarker(tx, marketingKey(), true);
      }
      const { action, reasons, digest } = await planImportedRefusal(
        tx,
        refusal(entry),
        entry.railsUserId,
        !!plan,
      );
      if (!plan) actions.push(digest);
      else if (plan.actions[line - 1] !== digest) return { status: "changed", reasons };
      // A member's current mailbox can change between imports of the same event.
      const owner =
        action.entries.find(({ kind }) => kind === "user") ??
        action.entries.find(({ kind }) => kind === "address");
      if (
        action.prior.length &&
        owner &&
        !action.prior.some((row) => row.kind === owner.kind && row.identifier === owner.identifier)
      )
        return { status: "incomplete", reasons };
      if (plan && action.pending.length) {
        if (bootstrap) await tx.insert(marketingOptOut).values(markerRow(marketingKey()));
        await writeRefusal(tx, action);
      }
      if (action.pending.length) return { status: plan ? "written" : "pending", reasons };
      if (action.ended) return { status: "ended", reasons };
      return { status: action.prior.length ? "existing" : "skipped", reasons };
    };
    const apply = async (left: number): Promise<Awaited<ReturnType<typeof processLine>>> => {
      try {
        return await db.transaction(processLine);
      } catch (error) {
        if (error instanceof UnknownMarketingIdentity) return { status: "changed", reasons: [] };
        if (left && marketingError(error).errno === 1213) return apply(left - 1);
        throw error;
      }
    };
    if (skip && !plan) actions.push(skip);
    const result = skip
      ? { status: skip, reasons: [] }
      : plan
        ? await apply(3)
        : await processLine(db);
    const reasonForReview =
      result.status === "incomplete"
        ? "incomplete"
        : result.reasons.includes("noIdentity")
          ? "noIdentity"
          : reviewReason(result.reasons);
    if (reasonForReview) review.push({ line, reason: reasonForReview });
    if (result.status === "incomplete") counts.incomplete++;
    if (result.status === "changed") counts.changed++;
    if (result.status === "pending") counts.pending++;
    if (result.status === "written") {
      counts.written++;
      bootstrap = false;
    }
    if (["ended", "existing"].includes(result.status)) counts.existing++;
    for (const reason of [result.status, ...result.reasons])
      totals[reason] = (totals[reason] ?? 0) + 1;
    counts.done++;
    counts.remaining--;
  });
  delete report["line"];
  Object.assign(report, counts);
  if (!plan) {
    const sorted = sha(actions.toSorted());
    const saved = JSON.stringify({ scope, at: Date.now(), actions, review, sorted });
    const hash = sha(saved);
    await writeBridgePrivate(await paidPrivatePath(path(hash)), saved);
    report["plan"] = hash;
  }
  return counts.changed || (plan && counts.incomplete) ? 3 : 0;
}
