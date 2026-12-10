import { parseArgs } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { sha } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";
import { errorCode, refuse } from "./erasure-cb-evidence";
import { candidateHandoffSchema, suppressionKey } from "./erasure-cb-transport";

export const AUTHORITY_START = "2026-02-04T00:00:00.000Z";
const iso = z.iso.datetime({ offset: true });
export const authorityReceiptSchema = z.object({
  version: z.literal(1),
  dataset: z.literal("egghead-rails"),
  apiHost: z.literal("api.axiom.co"),
  apl: z.string(),
  countApl: z.string(),
  startTime: iso,
  endTime: iso,
  querySha256: z.string().regex(/^[a-f0-9]{64}$/),
  candidateSha256: z.string().regex(/^[a-f0-9]{64}$/),
  authoritySha256: z.string().regex(/^[a-f0-9]{64}$/),
  rowCount: z.number().int().nonnegative(),
  no_email: z.number().int().nonnegative(),
  matchedEvents: z.number().int().nonnegative(),
  authorityRecords: z.number().int().nonnegative(),
  held: z.object({
    noCompletedDeletion: z.number().int().nonnegative(),
    uncompletedLatestStart: z.number().int().nonnegative(),
    conflictingUserIds: z.number().int().nonnegative(),
    ambiguousStarts: z.number().int().nonnegative(),
    missingUserId: z.number().int().nonnegative(),
  }),
});
const resultSchema = z.object({
  format: z.literal("tabular"),
  status: z.object({ isPartial: z.boolean(), isEstimate: z.boolean().optional() }),
  tables: z.array(
    z.object({
      fields: z.array(z.object({ name: z.string() })),
      columns: z.array(z.array(z.unknown())),
    }),
  ),
});
export function authorityQueries(endTime: string) {
  const end = iso.parse(endTime);
  if (Date.parse(end) <= Date.parse(AUTHORITY_START) || Date.parse(end) > Date.now())
    refuse("AUTHORITY_RANGE_INVALID");
  const filter = `['egghead-rails']\n| where _time >= datetime(${AUTHORITY_START}) and _time < datetime(${end})\n| where ['unknown.event'] in ("user.deletion_started", "user.deletion_completed")`;
  return {
    apl: `${filter}\n| project _time, event_time = ['unknown.timestamp'], email = ['unknown.email'], event = ['unknown.event'], user_id = ['unknown.user_id']\n| order by _time asc`,
    countApl: `${filter}\n| summarize row_count = count()`,
  };
}
function queryRows(body: unknown): Record<string, unknown>[] {
  const result = resultSchema.parse(body);
  if (result.status.isPartial || result.status.isEstimate)
    refuse("AXIOM_RESULT_PARTIAL_OR_ESTIMATED");
  if (result.tables.length !== 1) refuse("AXIOM_RESULT_TABLES_INVALID");
  const table = result.tables[0];
  if (
    !table ||
    table.fields.length !== table.columns.length ||
    new Set(table.fields.map((f) => f.name)).size !== table.fields.length
  )
    refuse("AXIOM_RESULT_COLUMNS_INVALID");
  const size = table.columns[0]?.length ?? 0;
  if (table.columns.some((c) => c.length !== size)) refuse("AXIOM_RESULT_COLUMNS_INVALID");
  return Array.from({ length: size }, (_, i) =>
    Object.fromEntries(table.fields.map((f, j) => [f.name, table.columns[j]?.[i]])),
  );
}
export async function collectAuthority(input: {
  candidateBytes: string;
  candidateSha: string;
  endTime: string;
  key: string;
  token: string;
  apiHost?: string;
  http?: typeof fetch;
}) {
  if (sha(input.candidateBytes) !== input.candidateSha) refuse("AUTHORITY_CANDIDATE_PIN_MISMATCH");
  const candidates = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes));
  if (new Set(candidates.hmacs).size !== candidates.hmacs.length)
    refuse("AUTHORITY_CANDIDATE_DUPLICATE");
  const endTime = new Date(iso.parse(input.endTime)).toISOString();
  const queries = authorityQueries(endTime);
  const apiHost = "api.axiom.co";
  if (input.apiHost !== undefined && input.apiHost !== apiHost) refuse("AXIOM_API_HOST_REFUSED");
  const query = async (apl: string) => {
    const response = await (input.http ?? fetch)(
      "https://api.axiom.co/v1/datasets/_apl?format=tabular&nocache=true",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(60000),
        headers: { Authorization: `Bearer ${input.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ apl, startTime: AUTHORITY_START, endTime }),
      },
    );
    if (!response.ok) refuse(`AXIOM_QUERY_HTTP_${response.status}`);
    return queryRows(await response.json());
  };
  const counted = await query(queries.countApl);
  if (counted.length !== 1) refuse("AXIOM_COUNT_INVALID");
  const expected = z.number().int().nonnegative().parse(counted[0]?.["row_count"]);
  const rows = await query(queries.apl);
  if (rows.length !== expected) refuse("AXIOM_RESULT_COUNT_MISMATCH");
  const starts = new Map<string, { time: string; userId: string | null }[]>();
  const completions = new Map<string, Set<string>>();
  const startsByUser = new Map<string, Set<string>>();
  const held = {
    noCompletedDeletion: 0,
    uncompletedLatestStart: 0,
    conflictingUserIds: 0,
    ambiguousStarts: 0,
    missingUserId: 0,
  };
  let noEmail = 0,
    matchedEvents = 0;
  await sequence(rows, async (row) => {
    const eventTime = new Date(iso.parse(row["event_time"])).toISOString();
    const ingested = iso.parse(row["_time"]);
    if (
      [eventTime, ingested].some(
        (value) =>
          Date.parse(value) < Date.parse(AUTHORITY_START) ||
          Date.parse(value) >= Date.parse(endTime),
      )
    )
      refuse("AXIOM_EVENT_TIME_OUTSIDE_RANGE");
    const event = z.enum(["user.deletion_started", "user.deletion_completed"]).parse(row["event"]);
    const rawId = row["user_id"];
    const userId =
      typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
        ? String(rawId)
        : typeof rawId === "string" && /^[1-9]\d*$/.test(rawId)
          ? rawId
          : null;
    if (event === "user.deletion_completed") {
      if (userId !== null) {
        const times = completions.get(userId) ?? new Set<string>();
        times.add(eventTime);
        completions.set(userId, times);
      }
      return;
    }
    if (userId !== null) {
      const times = startsByUser.get(userId) ?? new Set<string>();
      times.add(eventTime);
      startsByUser.set(userId, times);
    }
    const email = z.string().nullable().parse(row["email"]);
    if (email === null || !normalizeSuppressionEmail(email)) {
      noEmail++;
      return;
    }
    const hmac = await suppressionHmac(email, input.key);
    if (!candidates.hmacs.includes(hmac)) return;
    matchedEvents++;
    const events = starts.get(hmac) ?? [];
    events.push({ time: eventTime, userId });
    starts.set(hmac, events);
  });
  const querySha256 = sha(
    JSON.stringify({
      dataset: "egghead-rails",
      apiHost,
      ...queries,
      startTime: AUTHORITY_START,
      endTime,
    }),
  );
  const records: { hmac: string; erasedAt: string; source: "axiom-deletion-started" }[] = [];
  for (const hmac of candidates.hmacs.toSorted()) {
    const events = starts.get(hmac) ?? [];
    if (events.some((event) => event.userId === null)) {
      held.missingUserId++;
      continue;
    }
    const userIds = new Set(events.map((event) => event.userId));
    if (userIds.size > 1) {
      held.conflictingUserIds++;
      continue;
    }
    const userId = events[0]?.userId;
    // Include starts under other/scrubbed addresses for this user: their
    // completions must not accidentally close this HMAC's earlier start.
    const times = userId ? [...(startsByUser.get(userId) ?? [])].toSorted() : [];
    const finished = userId ? [...(completions.get(userId) ?? [])].toSorted() : [];
    // A completion can close only the immediately preceding episode. Two
    // different starts before it are ambiguous, not a license to choose the later one.
    let pending: string[] = [];
    let erasedAt: string | undefined;
    let ambiguous = false;
    let cursor = 0;
    for (const completedAt of finished) {
      while (cursor < times.length && (times[cursor] ?? "") < completedAt) {
        const time = times[cursor++];
        if (time !== undefined) pending.push(time);
      }
      if (pending.length > 1) ambiguous = true;
      if (pending.length === 1) erasedAt = pending[0];
      pending = [];
    }
    if (ambiguous) held.ambiguousStarts++;
    else if (erasedAt === undefined) held.noCompletedDeletion++;
    // No CB activity is supplied here. An uncompleted later retry must hold,
    // never advance authority past a possible return. CB grouping separately
    // checks all activity/sign-in after the chosen *start*, not completion time.
    else if (cursor < times.length) held.uncompletedLatestStart++;
    else if (!events.some((event) => event.time === erasedAt)) held.ambiguousStarts++;
    else records.push({ hmac, erasedAt, source: "axiom-deletion-started" });
  }
  const authorityBytes =
    JSON.stringify({ version: 1, approval: `axiom-query:${querySha256}`, records }) + "\n";
  const receipt = {
    version: 1,
    dataset: "egghead-rails",
    apiHost,
    ...queries,
    startTime: AUTHORITY_START,
    endTime,
    querySha256,
    candidateSha256: input.candidateSha,
    rowCount: rows.length,
    no_email: noEmail,
    matchedEvents,
    authorityRecords: records.length,
    held,
    authoritySha256: sha(authorityBytes),
  };
  return { authorityBytes, receipt };
}
export function verifyAuthorityRequery(previous: unknown, current: unknown) {
  const before = authorityReceiptSchema.parse(previous),
    after = authorityReceiptSchema.parse(current);
  for (const field of [
    "apiHost",
    "apl",
    "countApl",
    "startTime",
    "endTime",
    "querySha256",
    "candidateSha256",
    "authoritySha256",
  ] as const)
    if (before[field] !== after[field]) refuse("AUTHORITY_REQUERY_MISMATCH");
}
async function main() {
  if (process.env["NODE_TLS_REJECT_UNAUTHORIZED"] === "0")
    refuse("AXIOM_TLS_VERIFICATION_REQUIRED");
  const args = parseArgs({
    options: {
      "candidate-file": { type: "string" },
      "candidate-sha": { type: "string" },
      end: { type: "string" },
      out: { type: "string" },
      "receipt-out": { type: "string" },
      "verify-receipt": { type: "string" },
    },
  }).values;
  const result = await collectAuthority({
    candidateBytes: await readFile(z.string().parse(args["candidate-file"]), "utf8"),
    candidateSha: z.string().parse(args["candidate-sha"]),
    endTime: z.string().parse(args.end),
    key: suppressionKey(process.env),
    token: z.string().min(1).parse(process.env["AXIOM_QUERY_TOKEN"]),
    apiHost: process.env["AXIOM_API_HOST"] ?? "api.axiom.co",
  });
  if (args["verify-receipt"]) {
    verifyAuthorityRequery(
      JSON.parse(await readFile(args["verify-receipt"], "utf8")),
      result.receipt,
    );
  }
  await writeFile(z.string().parse(args.out), result.authorityBytes, { flag: "wx", mode: 0o600 });
  await writeFile(
    z.string().parse(args["receipt-out"]),
    JSON.stringify(result.receipt, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      event: "erasure_authority_written",
      sha256: result.receipt.authoritySha256,
      rowCount: result.receipt.rowCount,
      no_email: result.receipt.no_email,
      authorityRecords: result.receipt.authorityRecords,
      held: result.receipt.held,
      requeryVerified: Boolean(args["verify-receipt"]),
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(JSON.stringify({ event: "erasure_authority_failed", code: errorCode(error) }));
    process.exitCode = 1;
  });
