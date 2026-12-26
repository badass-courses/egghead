import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import mysql from "mysql2/promise";
import { z } from "zod";
import { shadowEventSchema } from "../shadow/projection";
import { createShadowStripeReader, type ShadowStripeReader } from "../shadow/stripe-reader";
import { readImportedGrants, readRailsGrantMapping, snapshotMysqlOptions } from "./read-snapshot";
import { createTeamPeriodReader } from "./team-period";
import { createConfirmationReader } from "./confirmation";
import { planGrantMapping } from "./mapping";
import { replayGrantCopy } from "./replay";
import { ReplayLineageFacts } from "./replay-lineage";
import { replayGetFetch } from "./replay-fetch";
import { requireApprovedPauseWaivers, type PauseWaiverPolicy } from "./pause-waivers";
import type { TenantCatalogue } from "@egghead/core/egghead-tenant";
import type { GrantConnection } from "./mysql-store";

const FROM = Date.parse("2026-11-30T18:16:00Z");
const TO = Date.parse("2026-12-01T20:56:00Z");
const eventId = z.string().regex(/^evt_[A-Za-z0-9_]+$/);
class ReplayHttpError extends Error {
  constructor(readonly status: number) {
    super("Recorded Stripe event read failed");
    this.name = "ReplayHttpError";
  }
}

/** Exact GET-only event refetch, separate from runtime projection scope. */
export async function readRecordedStripeEvent(
  id: string,
  key: string,
  request: typeof fetch = fetch,
) {
  eventId.parse(id);
  const response = await request(`https://api.stripe.com/v1/events/${id}`, {
    method: "GET",
    redirect: "error",
    headers: { Authorization: `Bearer ${key}`, "Stripe-Version": "2024-06-20" },
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
  });
  if (!response.ok) throw new ReplayHttpError(response.status);
  const event = shadowEventSchema.parse(await response.json());
  if (event.id !== id) throw new Error("Recorded event identity mismatch");
  return event;
}

async function concurrentMap<T, R>(values: T[], work: (value: T) => Promise<R>): Promise<R[]> {
  let cursor = 0;
  const results = new Map<number, R>();
  async function worker(): Promise<void> {
    const index = cursor++;
    if (index >= values.length) return;
    const value = values[index];
    if (value === undefined) throw new Error("Replay cursor missing");
    results.set(index, await work(value));
    return worker();
  }
  await Promise.all(Array.from({ length: Math.min(4, values.length) }, worker));
  return [...results].toSorted(([a], [b]) => a - b).map(([, value]) => value);
}

/** Snapshot GET results once for deterministic chronological/reverse comparison.
 * This cache is offline proof-only, never passed to the runtime configuration.
 * All raw source data lives only in this process and disappears on exit.
 */
function snapshotStripe(reader: ShadowStripeReader) {
  const reads = new Map<string, Promise<unknown>>();
  const lists = new Map<string, Promise<unknown[]>>();
  return {
    retrieve: (resource, id) => {
      const key = `${resource}:${id}`;
      const prior = reads.get(key);
      if (prior) return prior;
      const read = reader.retrieve(resource, id);
      reads.set(key, read);
      return read;
    },
    subscriptions: (customer) => {
      const key = customer ?? "all";
      const prior = lists.get(key);
      if (prior) return prior;
      const read = reader.subscriptions(customer);
      lists.set(key, read);
      return read;
    },
    events: reader.events.bind(reader),
  } satisfies ShadowStripeReader;
}

/** Explicit local harness ports; never accepted from HTTP or environment flags.
 * Normal CLI keeps its custody, TLS URL and approved-manifest requirements. */
export type ReplayCollectionTestPorts = {
  connect(
    options: ReturnType<typeof snapshotMysqlOptions>,
  ): Promise<Pick<GrantConnection, "execute" | "end">>;
  readRails: typeof readRailsGrantMapping;
  request: typeof fetch;
  pauseWaivers: PauseWaiverPolicy;
  catalogue: TenantCatalogue;
};
export async function collectGrantReplay(
  env: Record<string, string | undefined>,
  testPorts?: ReplayCollectionTestPorts,
) {
  const shadow = env["GRANT_REPLAY_SHADOW_READER_URL"];
  const main = env["GRANT_REPLAY_CB_READER_URL"];
  const railsUrl = env["GRANT_REPLAY_RAILS_READER_URL"];
  const certificate = env["GRANT_REPLAY_RAILS_CA"];
  const key = env["GRANT_REPLAY_STRIPE_KEY"];
  const erasureSupportKey = env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  const output = env["GRANT_REPLAY_OUTPUT_PATH"];
  if (!shadow || !main || !railsUrl || !certificate || !key || !output || !erasureSupportKey)
    throw new Error("Replay read-only configuration missing");
  const waiverFile = env["GRANT_REPLAY_PAUSE_WAIVERS_FILE"];
  const pauseWaivers =
    testPorts?.pauseWaivers ??
    requireApprovedPauseWaivers(
      env["GRANT_WRITER_PAUSE_WAIVERS"] ??
        (waiverFile ? await readFile(waiverFile, "utf8") : undefined),
    );
  const startedAt = Date.now();
  const shadowOptions = snapshotMysqlOptions(shadow);
  snapshotMysqlOptions(main);
  const db = testPorts
    ? await testPorts.connect(shadowOptions)
    : await mysql.createConnection(shadowOptions);
  let ids: string[];
  try {
    const [raw] = z
      .tuple([z.unknown(), z.unknown()])
      .parse(
        await db.execute(
          "SELECT stripeEventId FROM ShadowRecord WHERE observedAt >= ? AND observedAt < ? ORDER BY observedAt, stripeEventId",
          [FROM, TO],
        ),
      );
    ids = z
      .array(z.object({ stripeEventId: eventId }))
      .parse(raw)
      .map((row) => row.stripeEventId);
  } finally {
    await db.end();
  }
  if (!ids.length || new Set(ids).size !== ids.length)
    throw new Error("Recorded window empty or duplicated");
  console.info(JSON.stringify({ phase: "recorded_window", records: ids.length }));
  const read = replayGetFetch(testPorts?.request);
  const events = await concurrentMap(ids, (id) => readRecordedStripeEvent(id, key, read));
  console.info(JSON.stringify({ phase: "events_refetched", events: events.length }));
  const grants = await readImportedGrants(
    main,
    testPorts ? () => testPorts.connect(snapshotMysqlOptions(main)) : undefined,
  );
  const rails = (testPorts?.readRails ?? readRailsGrantMapping)(
    railsUrl,
    certificate,
    grants.map((grant) => grant.sourceId),
  );
  console.info(
    JSON.stringify({ phase: "sources_copied", grants: grants.length, rails: rails.length }),
  );
  const plan = planGrantMapping(
    grants.map((grant) => grant.sourceId),
    rails,
  );
  const stripe = snapshotStripe(
    createShadowStripeReader(key, (input, init) =>
      read(input, { ...init, signal: AbortSignal.timeout(10_000) }),
    ),
  );
  const lineageFacts = new ReplayLineageFacts();
  const proof = await replayGrantCopy({
    erasureSupportKey,
    ...(testPorts ? { catalogue: testPorts.catalogue } : {}),
    events,
    stripe,
    mapping: plan.mapping,
    pauseWaivers,
    lineageFacts,
    readConfirmation: createConfirmationReader(key, (input, init) =>
      read(input, { ...init, signal: AbortSignal.timeout(10_000) }),
    ),
    readTeamPeriod: createTeamPeriodReader(key, async (input, init) => {
      const response = await read(input, { ...init, signal: AbortSignal.timeout(10_000) });
      if (response.ok)
        lineageFacts.record(
          new URL(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          ),
          await response.clone().json(),
        );
      return response;
    }),
    grants,
    rails,
    now: Date.now(),
  });
  const report = {
    mode: "read-only-memory-copy",
    from: FROM,
    to: TO,
    startedAt,
    completedAt: Date.now(),
    sourceRecords: ids.length,
    mapping: plan.counts,
    ...proof,
  };
  // IDs in proof are suffix-only. No raw source file, payload, row or credential
  // is written. wx refuses to replace existing operator work.
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return {
    sourceRecords: report.sourceRecords,
    events: report.events,
    agreements: report.agreements,
    explainedDifferences: report.explainedDifferences,
    unexplained: report.unexplained,
    reverseOrderConverged: report.reverseOrderConverged,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "--read-only-copy")
      throw new Error("Expected explicit read-only copy mode");
    const result = await collectGrantReplay(process.env);
    console.info(JSON.stringify(result));
    if (result.unexplained) process.exitCode = 1;
  } catch (error) {
    console.error(
      JSON.stringify({
        name: "subscription.grants.replay.failed",
        reason: "source_or_replay_validation_failed",
        httpStatus: error instanceof ReplayHttpError ? error.status : null,
        errorType:
          error instanceof z.ZodError
            ? "schema"
            : error instanceof ReplayHttpError
              ? "stripe_event_http"
              : "transport_or_processing",
        schemaCodes: error instanceof z.ZodError ? error.issues.map((issue) => issue.code) : [],
      }),
    );
    process.exitCode = 1;
  }
}
