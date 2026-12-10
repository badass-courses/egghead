import { parseArgs } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { sha } from "./erasure-cb-model";
import { sequence } from "./erasure-cb-sequence";
import { mergeCustodyAuthority } from "./erasure-cb-custody-authority";
import { errorCode, refuse } from "./erasure-cb-evidence";
import { candidateHandoffSchema, suppressionKey } from "./erasure-cb-transport";

import {
  AUTHORITY_START,
  AUTHORITY_POLICY,
  authorityQueries,
  authorityReceiptSchema,
  axiomAuthorityReceiptSchema,
  axiomAuthoritySchemaAt,
  authorityValidationInstant,
  canonicalAuthorityBytes,
  parseAuthorityReceipt,
} from "./erasure-cb-authority-contract";
export { AUTHORITY_START, authorityQueries } from "./erasure-cb-authority-contract";
const iso = z.iso.datetime({ offset: true });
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
type AuthorityInput = {
  candidateBytes: string;
  candidateSha: string;
  endTime: string;
  key: string;
  token: string;
  apiHost?: string;
  http?: typeof fetch;
  validationNowMs?: number;
};
type CustodyInput = AuthorityInput & { custody?: { bytes: string; sha256: string } | undefined };
export function collectAuthority(
  input: AuthorityInput & { custody?: undefined },
): Promise<Awaited<ReturnType<typeof collectAxiomAuthority>>>;
export function collectAuthority(
  input: CustodyInput,
): Promise<
  Awaited<ReturnType<typeof collectAxiomAuthority>> | ReturnType<typeof mergeCustodyAuthority>
>;
export async function collectAuthority(
  input: CustodyInput,
): Promise<
  Awaited<ReturnType<typeof collectAxiomAuthority>> | ReturnType<typeof mergeCustodyAuthority>
> {
  const validationNowMs = authorityValidationInstant(input.validationNowMs);
  const result = await collectAxiomAuthority({ ...input, validationNowMs });
  if (!input.custody) return result;
  return mergeCustodyAuthority({
    axiom: axiomAuthoritySchemaAt(validationNowMs).parse(JSON.parse(result.authorityBytes)),
    validationNowMs,
    candidateBytes: input.candidateBytes,
    custodyBytes: input.custody.bytes,
    custodySha256: input.custody.sha256,
  });
}
async function collectAxiomAuthority(input: AuthorityInput & { validationNowMs: number }) {
  const validationNowMs = input.validationNowMs;
  if (sha(input.candidateBytes) !== input.candidateSha) refuse("AUTHORITY_CANDIDATE_PIN_MISMATCH");
  const candidates = candidateHandoffSchema.parse(JSON.parse(input.candidateBytes));
  if (new Set(candidates.hmacs).size !== candidates.hmacs.length)
    refuse("AUTHORITY_CANDIDATE_DUPLICATE");
  const endTime = new Date(iso.parse(input.endTime)).toISOString();
  const queries = authorityQueries(endTime, validationNowMs);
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
  const startsByUser = new Map<string, Map<string, { time: string; hmac: string | null }>>();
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
    const email = z.string().nullable().parse(row["email"]);
    const hmac =
      email !== null && normalizeSuppressionEmail(email)
        ? await suppressionHmac(email, input.key)
        : null;
    if (userId !== null) {
      const events =
        startsByUser.get(userId) ?? new Map<string, { time: string; hmac: string | null }>();
      events.set(JSON.stringify([eventTime, hmac]), { time: eventTime, hmac });
      startsByUser.set(userId, events);
    }
    if (email === null || !normalizeSuppressionEmail(email)) {
      noEmail++;
      return;
    }
    if (hmac === null || !candidates.hmacs.includes(hmac)) return;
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
  const records: {
    hmac: string;
    erasedAt: string;
    completedAt: string;
    source: "axiom-completed-deletion-start";
  }[] = [];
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
    const times = userId
      ? [...(startsByUser.get(userId)?.values() ?? [])].toSorted((a, b) =>
          a.time.localeCompare(b.time),
        )
      : [];
    const finished = userId ? [...(completions.get(userId) ?? [])].toSorted() : [];
    // A completion can close only the immediately preceding episode. Two
    // different starts before it are ambiguous, not a license to choose the later one.
    let pending: { time: string; hmac: string | null }[] = [];
    let chosen: { time: string; hmac: string | null; completedAt: string } | undefined;
    let ambiguous = false;
    let cursor = 0;
    for (const completedAt of finished) {
      while (cursor < times.length && (times[cursor]?.time ?? "") < completedAt) {
        const time = times[cursor++];
        if (time !== undefined) pending.push(time);
      }
      if (pending.length > 1) ambiguous = true;
      const start = pending[0];
      if (pending.length === 1 && start) chosen = { ...start, completedAt };
      pending = [];
    }
    if (ambiguous) held.ambiguousStarts++;
    else if (chosen === undefined) held.noCompletedDeletion++;
    // No CB activity is supplied here. An uncompleted later retry must hold,
    // never advance authority past a possible return. CB grouping separately
    // checks all activity/sign-in after the chosen *start*, not completion time.
    else if (cursor < times.length) held.uncompletedLatestStart++;
    else if (chosen.hmac !== hmac) held.ambiguousStarts++;
    else
      records.push({
        hmac,
        erasedAt: chosen.time,
        completedAt: chosen.completedAt,
        source: "axiom-completed-deletion-start",
      });
  }
  const completionReceipt = {
    version: 2,
    policy: AUTHORITY_POLICY,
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
  };
  const authority = axiomAuthoritySchemaAt(validationNowMs).parse({
    version: 2,
    approval: `axiom-query:${querySha256}`,
    receipt: completionReceipt,
    records,
  });
  const authorityBytes = canonicalAuthorityBytes(authority);
  const receipt = axiomAuthorityReceiptSchema.parse({
    ...completionReceipt,
    authoritySha256: sha(authorityBytes),
  });
  return { authorityBytes, receipt };
}
export function verifyAuthorityRequery(previous: unknown, current: unknown) {
  const before = authorityReceiptSchema.parse(previous),
    after = authorityReceiptSchema.parse(current);
  if (
    before.version !== after.version ||
    (before.version === 3 && canonicalAuthorityBytes(before) !== canonicalAuthorityBytes(after))
  )
    refuse("AUTHORITY_REQUERY_MISMATCH");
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
      "custody-file": { type: "string" },
      "custody-sha": { type: "string" },
    },
  }).values;
  if (Boolean(args["custody-file"]) !== Boolean(args["custody-sha"]))
    refuse("CUSTODY_RECEIPT_PIN_REQUIRED");
  const custody = args["custody-file"]
    ? {
        bytes: await readFile(args["custody-file"], "utf8"),
        sha256: z.string().parse(args["custody-sha"]),
      }
    : undefined;
  const result = await collectAuthority({
    candidateBytes: await readFile(z.string().parse(args["candidate-file"]), "utf8"),
    candidateSha: z.string().parse(args["candidate-sha"]),
    endTime: z.string().parse(args.end),
    key: suppressionKey(process.env),
    token: z.string().min(1).parse(process.env["AXIOM_QUERY_TOKEN"]),
    apiHost: process.env["AXIOM_API_HOST"] ?? "api.axiom.co",
    ...(custody ? { custody } : {}),
  });
  if (args["verify-receipt"]) {
    verifyAuthorityRequery(
      parseAuthorityReceipt(await readFile(args["verify-receipt"], "utf8")),
      result.receipt,
    );
  }
  await writeFile(z.string().parse(args.out), result.authorityBytes, { flag: "wx", mode: 0o600 });
  await writeFile(z.string().parse(args["receipt-out"]), canonicalAuthorityBytes(result.receipt), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      event: "erasure_authority_written",
      sha256: result.receipt.authoritySha256,
      rowCount: result.receipt.rowCount,
      no_email: result.receipt.no_email,
      authorityRecords: result.receipt.authorityRecords,
      held: result.receipt.held,
      ...(result.receipt.version === 3
        ? {
            authoritySources: result.receipt.authoritySources,
            custodyTimeBases: result.receipt.custodyTimeBases,
          }
        : {}),
      requeryVerified: Boolean(args["verify-receipt"]),
    }),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(JSON.stringify({ event: "erasure_authority_failed", code: errorCode(error) }));
    process.exitCode = 1;
  });
