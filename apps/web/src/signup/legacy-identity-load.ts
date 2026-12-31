import { createHash } from "node:crypto";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { mapInOrder } from "../subscriptions/grants/in-order";
import {
  legacyIdentityHmac,
  legacyIdentityKeyFingerprint,
  legacyRailsIdMarker,
  suppressionKeyFingerprint,
  normalizeLegacyIdentityEmail,
  type LegacyIdentityKey,
} from "./legacy-identity-hmac";
import {
  LegacyIdentityStoreFailed,
  NO_BLOCKED_ROWS,
  addBlockedCounts,
  asErrorNumber,
  isLegacyIdentityStoreCode,
  legacyIdentityIndexWriter,
  legacyIdentityRunId,
  parseRailsUserId,
  previewBlockedRows,
  withErrorNumber,
  type LegacyIdentityRow,
  type LegacyIdentityStoreCode,
  type SqlQueryClient,
  type StartedDeletion,
} from "./legacy-identity-index";

/** Refusal reasons are fixed codes. None may carry input text, digests or ids. */
export class LegacyIdentityLoadRefused extends Error {
  constructor(readonly code: string) {
    super(`legacy_identity_load_refused: ${code}`);
    this.name = "LegacyIdentityLoadRefused";
  }
}

const exportLine = z.strictObject({
  railsUserId: z.union([z.number().int().positive(), z.string().regex(/^[1-9][0-9]*$/)]),
  email: z.string().nullable(),
  hasLiveRailsSubscription: z.boolean(),
  // Both only matter at a blocked address (startedDeletion). Without them such a row stays out.
  /** `users.can_contact`. A deletion on the old site turns it off before it replaces the
   * address, so somebody whose deletion stopped halfway has it off. */
  canContact: z.boolean().optional(),
  /** The account has an active mail opt-out of its own. A deletion there starts with one. */
  ownOptOut: z.boolean().optional(),
});

/** Whether somebody may have started to delete this account on the old site, and not
 * finished: it then still has its own address. */
function startedDeletion(record: LegacyIdentityExportRecord): StartedDeletion {
  if (record.canContact === undefined || record.ownOptOut === undefined) return "notStated";
  if (!record.canContact) return "contactOff";
  return record.ownOptOut ? "ownOptOut" : "no";
}

export type LegacyIdentityExportRecord = z.infer<typeof exportLine>;

export function exportFileSha256(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** JSON lines of {railsUserId, email, hasLiveRailsSubscription}. A bad line is
 * refused by line number only; its content is never echoed.
 */
export function parseLegacyIdentityExport(text: string): LegacyIdentityExportRecord[] {
  const records: LegacyIdentityExportRecord[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new LegacyIdentityLoadRefused(`input_invalid line=${index + 1}`);
    }
    const parsed = exportLine.safeParse(value);
    if (!parsed.success) throw new LegacyIdentityLoadRefused(`input_invalid line=${index + 1}`);
    records.push(parsed.data);
  }
  if (!records.length) throw new LegacyIdentityLoadRefused("input_empty");
  return records;
}

export type LegacyIdentityLoadCounts = {
  readonly rows: number;
  readonly skippedEmptyEmail: number;
  readonly indexRows: number;
  readonly distinctHmacs: number;
  readonly ambiguousHmacs: number;
  readonly liveSubscriptionRows: number;
};

export type LegacyIdentityLoadPlan = {
  readonly counts: LegacyIdentityLoadCounts;
  readonly rows: readonly LegacyIdentityRow[];
  /** Fingerprint of the key that hashed `rows`; stored on the run. */
  readonly keyFingerprint: string;
  /** Fingerprint of the suppression key behind every row's suppressionHmac. */
  readonly suppressionKeyFingerprint: string;
};

const HASH_CHUNK = 1000;

function chunks<T>(values: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );
}

/** A doubt about one row counts for every row that has the same `by`. */
function spreadDoubt(
  rows: readonly LegacyIdentityRow[],
  by: (row: LegacyIdentityRow) => string,
): LegacyIdentityRow[] {
  const doubts = new Map<string, StartedDeletion>();
  for (const row of rows)
    if (row.startedDeletion !== "no" && !doubts.has(by(row)))
      doubts.set(by(row), row.startedDeletion);
  return rows.map((row) =>
    row.startedDeletion === "no"
      ? Object.assign({}, row, { startedDeletion: doubts.get(by(row)) ?? "no" })
      : row,
  );
}

/** Hash in process. Duplicate (email, Rails id) pairs fold into one row whose
 * live flag is true if any input line was live. Distinct Rails ids under one
 * HMAC stay separate rows: ambiguity is kept, never collapsed.
 */
export async function planLegacyIdentityLoad(
  records: readonly LegacyIdentityExportRecord[],
  key: LegacyIdentityKey,
  /** The erasure suppression key, used only to fence erased addresses at write time. */
  suppressionKey: string,
): Promise<LegacyIdentityLoadPlan> {
  if (!suppressionKey) throw new LegacyIdentityLoadRefused("suppression_key_missing");
  const byPair = new Map<string, LegacyIdentityRow>();
  // Every row carries the fingerprint of the key that hashed it.
  const keyFingerprint = await legacyIdentityKeyFingerprint(key);
  const suppressionFingerprint = await suppressionKeyFingerprint(suppressionKey);
  let skippedEmptyEmail = 0;
  // Bounded fan-out: one chunk of digests at a time, never 500k promises.
  const hashedChunks = await mapInOrder(chunks(records, HASH_CHUNK), (chunk) =>
    Promise.all(
      chunk.map(async (record) => {
        if (record.email === null || !normalizeLegacyIdentityEmail(record.email)) return null;
        // The marker digests the parsed, canonical id: the erasure pass digests the same text.
        const railsUserId = parseRailsUserId(record.railsUserId);
        return {
          emailHmac: await legacyIdentityHmac(record.email, key),
          railsUserId,
          railsIdMarker: await legacyRailsIdMarker(railsUserId, key),
          hasLiveRailsSubscription: record.hasLiveRailsSubscription,
          startedDeletion: startedDeletion(record),
          keyFingerprint,
          suppressionKeyFingerprint: suppressionFingerprint,
          suppressionHmac: await suppressionHmac(
            normalizeLegacyIdentityEmail(record.email),
            suppressionKey,
          ),
        };
      }),
    ),
  );
  for (const row of hashedChunks.flat()) {
    if (row === null) {
      skippedEmptyEmail++;
      continue;
    }
    const pair = `${row.emailHmac}:${row.railsUserId}`;
    const existing = byPair.get(pair);
    const kept = existing?.hasLiveRailsSubscription ? existing : row;
    // One line that says so is enough.
    const started =
      row.startedDeletion === "no" ? (existing?.startedDeletion ?? "no") : row.startedDeletion;
    byPair.set(pair, { ...kept, startedDeletion: started });
  }
  // First for the same account, then for the same address. Else the account that stays out
  // would be hidden: the index would show a single, clean one there.
  const byAccount = spreadDoubt([...byPair.values()], (row) => row.railsUserId);
  const rows = spreadDoubt(byAccount, (row) => row.emailHmac).toSorted((a, b) => {
    if (a.emailHmac !== b.emailHmac) return a.emailHmac < b.emailHmac ? -1 : 1;
    const delta = BigInt(a.railsUserId) - BigInt(b.railsUserId);
    return delta === 0n ? 0 : delta < 0n ? -1 : 1;
  });
  const idsPerHmac = new Map<string, number>();
  for (const row of rows) idsPerHmac.set(row.emailHmac, (idsPerHmac.get(row.emailHmac) ?? 0) + 1);
  return {
    rows,
    keyFingerprint,
    suppressionKeyFingerprint: suppressionFingerprint,
    counts: {
      rows: records.length,
      skippedEmptyEmail,
      indexRows: rows.length,
      distinctHmacs: idsPerHmac.size,
      ambiguousHmacs: [...idsPerHmac.values()].filter((count) => count > 1).length,
      liveSubscriptionRows: rows.filter((row) => row.hasLiveRailsSubscription).length,
    },
  };
}

/**
 * The Lockjaw export manifest, version 1, canonical JSON with exactly these
 * fields: the export file's SHA-256, its capture time, and who captured it.
 * capturedAt is the Rails database clock when the export's read began (UTC,
 * millisecond ISO-8601, `Z`): the earliest moment the export can reflect, so
 * an erasure at or after it may be missing from the export.
 */
const exportManifestSchema = z
  .object({
    version: z.literal(1),
    exportSha256: z.string().regex(/^[0-9a-f]{64}$/),
    capturedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    capturedBy: z.literal("Lockjaw"),
  })
  .strict();

/** Parses the manifest for one export; returns its capture time in ms. */
export function parseExportManifest(bytes: Uint8Array, exportSha256: string): number {
  let manifest: z.infer<typeof exportManifestSchema>;
  try {
    manifest = exportManifestSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  } catch {
    throw new LegacyIdentityLoadRefused("manifest_invalid");
  }
  if (manifest.exportSha256 !== exportSha256)
    throw new LegacyIdentityLoadRefused("manifest_export_mismatch");
  const capturedAt = Date.parse(manifest.capturedAt);
  if (
    !Number.isSafeInteger(capturedAt) ||
    new Date(capturedAt).toISOString() !== manifest.capturedAt
  )
    throw new LegacyIdentityLoadRefused("manifest_invalid");
  return capturedAt;
}

/** Largest Rails id a marker rotation will enumerate: a typo cannot run for hours. */
export const MAX_ROTATION_RAILS_USER_ID = 50_000_000;
const ROTATION_CHUNK = 10_000;

/**
 * Re-digests erased-Rails-id markers for a key rotation. Markers are one-way, so
 * the previous generation is recovered by digesting every Rails id from 1 to
 * maxRailsUserId under the previous key; each match is digested under the next
 * key. Refuses unless every stored marker was matched (raise the bound), so a
 * rotation can never silently drop a fence. Ids stay in memory; only digest
 * pairs leave this function.
 */
export async function planMarkerRotation(input: {
  readonly previous: LegacyIdentityKey;
  readonly next: LegacyIdentityKey;
  readonly maxRailsUserId: number;
  readonly stored: readonly string[];
}): Promise<{
  readonly previousFingerprint: string;
  readonly nextFingerprint: string;
  readonly pairs: readonly (readonly [string, string])[];
}> {
  const { maxRailsUserId } = input;
  if (
    !Number.isSafeInteger(maxRailsUserId) ||
    maxRailsUserId < 1 ||
    maxRailsUserId > MAX_ROTATION_RAILS_USER_ID
  )
    throw new LegacyIdentityLoadRefused("max_rails_user_id_invalid");
  const stored = new Set(input.stored);
  const starts = Array.from(
    { length: Math.ceil(maxRailsUserId / ROTATION_CHUNK) },
    (_, index) => index * ROTATION_CHUNK + 1,
  );
  const found = await mapInOrder(starts, async (first) => {
    const last = Math.min(first + ROTATION_CHUNK - 1, maxRailsUserId);
    const ids = Array.from({ length: last - first + 1 }, (_, offset) => String(first + offset));
    const digests = await Promise.all(ids.map((id) => legacyRailsIdMarker(id, input.previous)));
    return ids.filter((_, index) => stored.has(digests[index] ?? ""));
  });
  const ids = found.flat();
  if (ids.length !== stored.size) throw new LegacyIdentityLoadRefused("marker_rotation_incomplete");
  const pairs = await Promise.all(
    ids.map(
      async (id) =>
        [
          await legacyRailsIdMarker(id, input.previous),
          await legacyRailsIdMarker(id, input.next),
        ] as const,
    ),
  );
  return {
    previousFingerprint: await legacyIdentityKeyFingerprint(input.previous),
    nextFingerprint: await legacyIdentityKeyFingerprint(input.next),
    pairs,
  };
}

/** Order: run marker (incomplete) -> batches -> count readback -> completion.
 * Each batch commits on its own. A run that stops part-way stays incomplete,
 * so routing never treats it as freshness; rerun the pinned file to finish.
 */
/** A writer failure during apply, as a fixed code. Whatever the writer threw
 * (a driver error, a test double, an error quoting an address) is dropped: no
 * message text, no cause. Only a genuine store failure with a known code keeps
 * that code and the database's error number; anything else is `writer_failed`.
 */
export class LegacyIdentityLoadFailed extends Error {
  constructor(
    readonly code: LegacyIdentityStoreCode | "writer_failed",
    readonly databaseError: number | null = null,
  ) {
    super(`legacy_identity_load_failed: ${withErrorNumber(code, databaseError)}`);
    this.name = "LegacyIdentityLoadFailed";
  }
}

async function writerStep<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof LegacyIdentityStoreFailed))
      throw new LegacyIdentityLoadFailed("writer_failed");
    // Read once: the checked value is the value used.
    const code: unknown = error.code;
    if (!isLegacyIdentityStoreCode(code)) throw new LegacyIdentityLoadFailed("writer_failed");
    throw new LegacyIdentityLoadFailed(code, asErrorNumber(error.databaseError));
  }
}

/** One account can have several rows. */
const accountsWithPlan = (rows: readonly LegacyIdentityRow[]) =>
  new Set(rows.filter((row) => row.hasLiveRailsSubscription).map((row) => row.railsUserId)).size;

/** What a load of this plan would do at blocked addresses, in numbers only. It reads and
 * writes nothing. The numbers aren't from one single moment: the load decides every row
 * again, under its lock.
 *
 * `sharedAddresses` are those where more than one account would come in. `comeInWithPlan`
 * counts the accounts that would come in marked with a running old plan, and
 * `stayOutWithPlan` those that wouldn't: then the index can't tell a checkout about the
 * plan, and only Stripe can, if it has the same address. */
export async function previewLegacyIdentityLoad(
  client: SqlQueryClient,
  plan: LegacyIdentityLoadPlan,
  exportCapturedAt: number,
) {
  const batches = await mapInOrder(chunks(plan.rows, HASH_CHUNK), (batch) =>
    writerStep(() => previewBlockedRows(client, batch, exportCapturedAt)),
  );
  const comeIn = batches.flatMap((batch) => batch.comeIn);
  const accounts = new Map<string, number>();
  for (const { suppressionHmac: address } of comeIn)
    accounts.set(address, (accounts.get(address) ?? 0) + 1);
  const blocked = batches.reduce(
    (sum, batch) => addBlockedCounts(sum, batch.counts),
    NO_BLOCKED_ROWS,
  );
  return {
    blocked,
    sharedAddresses: [...accounts.values()].filter((count) => count > 1).length,
    comeInWithPlan: accountsWithPlan(comeIn),
    stayOutWithPlan: accountsWithPlan(batches.flatMap((batch) => batch.stayOut)),
  };
}

export async function applyLegacyIdentityLoad(
  writer: ReturnType<typeof legacyIdentityIndexWriter>,
  plan: LegacyIdentityLoadPlan,
  run: {
    readonly inputSha256: string;
    readonly startedAt: number;
    readonly batchSize: number;
    /** The export's capture time from its verified manifest (parseExportManifest). */
    readonly exportCapturedAt: number;
    readonly now?: () => number;
  },
) {
  if (!Number.isSafeInteger(run.batchSize) || run.batchSize < 1 || run.batchSize > 5000)
    throw new LegacyIdentityLoadRefused("batch_size_invalid");
  const runId = legacyIdentityRunId(run.inputSha256, run.startedAt);
  const started = await writerStep(() =>
    writer.startRun({
      runId,
      inputSha256: run.inputSha256,
      rowCount: plan.rows.length,
      startedAt: run.startedAt,
      keyFingerprint: plan.keyFingerprint,
      suppressionKeyFingerprint: plan.suppressionKeyFingerprint,
      exportCapturedAt: run.exportCapturedAt,
    }),
  );
  const counts = await mapInOrder(chunks(plan.rows, run.batchSize), (batch) =>
    writerStep(() => writer.upsert(batch, started)),
  );
  const batches = counts.length;
  // Rows withheld for a deletion mark or an unlifted erasure tombstone, and why.
  const erasedWithheld = counts.reduce((sum, batch) => sum + batch.erased, 0);
  const blocked = counts.reduce(
    (sum, batch) => addBlockedCounts(sum, batch.blocked),
    NO_BLOCKED_ROWS,
  );
  const written = counts.reduce((sum, batch) => sum + batch.written, 0);
  if (written + erasedWithheld !== plan.rows.length)
    throw new LegacyIdentityLoadRefused("readback_mismatch");
  const stamped = await writerStep(() => writer.countRun(started));
  if (stamped !== written) throw new LegacyIdentityLoadRefused("readback_mismatch");
  // The injected clock runs inside the guard too.
  await writerStep(() => writer.completeRun(started, plan.keyFingerprint, (run.now ?? Date.now)()));
  return { runId, seq: started.seq, batches, upserted: written, erasedWithheld, blocked, stamped };
}
