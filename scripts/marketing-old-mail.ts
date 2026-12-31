import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import { z } from "zod";
import { erasureSuppression } from "../apps/web/src/db/erasure-suppression";
import {
  assertCommerceWritesAllowed,
  assertDatabaseUrlForRuntime,
} from "../apps/web/src/db/local-docker";
import { deliveryLinks } from "../apps/web/src/db/old-mail";
import { checkMarker } from "../apps/web/src/marketing/marker";
import { marketingEnabled, marketingKey, blockKey } from "../apps/web/src/marketing/opt-out";
import { expiresAt, contactId } from "../apps/web/src/old-mail/identity";
import { deliveryId } from "../apps/web/src/old-mail/links";
import { deliveryRow, mappingContact } from "../apps/web/src/old-mail/lookup";
import { readPaidPrivate } from "./access-bridge-private";
import { connect } from "./erasure-cb-store";
import { sequence } from "./erasure-cb-sequence";
import { suppressionKeyFingerprint } from "../apps/web/src/signup/legacy-identity-hmac";
import { EXPORT_CAPTURE_SKEW_MS } from "../apps/web/src/signup/legacy-identity-index";

type Row = typeof deliveryLinks.$inferSelect;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const columns = z.tuple([
  z.string(),
  z.string(),
  z.string(),
  z.iso.date(),
  z.string().regex(/^(newsletter|campaign)\d+$/),
  hash.or(z.literal("")),
  hash.or(z.literal("")),
  z.enum(["1", "0", "-"]),
  z.enum(["1", "0"]),
]);

// Validate one complete mailing before opening any write transaction.
// The provider's numeric profile field is deliberately ignored.
function mailing(input: string, since: string) {
  const seen = new Set<string>();
  const rows: Row[] = [];
  const changedAddresses = new Set<string>();
  const stats = {
    unsent: 0,
    older: 0,
    neither: 0,
    noBlockHash: 0,
    addressOnly: 0,
    contactOnly: 0,
    both: 0,
  };
  let mailingId: string | undefined;
  if (!input.endsWith("\n") || input.includes("\ufffd")) throw new Error();
  for (const line of input.slice(0, -1).split("\n")) {
    const [id, raw, , date, mail, block, address, same, sent] = columns.parse(line.split("\t"));
    if (
      deliveryId(id) !== id ||
      seen.has(id) ||
      !!block !== !!address ||
      (mailingId && mail !== mailingId)
    )
      throw new Error();
    mailingId = mail;
    seen.add(id);
    if (date < since) {
      stats.older++;
      continue;
    }
    if (sent === "0") {
      stats.unsent++;
      continue;
    }
    const contact = contactId.test(raw.toLowerCase()) ? raw.toLowerCase() : null;
    if (!block) {
      if (contact) stats.noBlockHash++;
      else stats.neither++;
      continue;
    }
    if (!contact) stats.addressOnly++;
    else if (same !== "1") stats.contactOnly++;
    else stats.both++;
    const row = deliveryRow(id, contact, block, address, same === "1");
    rows.push(row);
    if (same === "0") changedAddresses.add(row.deliveryHash);
  }
  return { rows, changedAddresses, stats: { ...stats, input: seen.size } };
}

export async function loadDeliveries(
  db: MySql2Database,
  input: string,
  since: string,
  apply: boolean,
  { capturedAt, providerCheckStartedAt }: { capturedAt: number; providerCheckStartedAt: number },
) {
  if (
    !Number.isSafeInteger(capturedAt) ||
    capturedAt > Date.now() ||
    !Number.isSafeInteger(providerCheckStartedAt) ||
    providerCheckStartedAt > capturedAt
  )
    throw new Error();
  const fingerprint = await suppressionKeyFingerprint(blockKey());
  if (!marketingEnabled() || Date.now() >= expiresAt) throw new Error();
  const { rows, changedAddresses, stats } = mailing(input, z.iso.date().parse(since));
  const counts = { ...stats, blocked: 0, existing: 0, pending: 0, written: 0 };
  await checkMarker(db, marketingKey());
  await sequence(
    // Check the export times even when no delivery needs to be stored.
    Array.from({ length: Math.max(1, Math.ceil(rows.length / 250)) }, (_, i) =>
      rows.slice(i * 250, i * 250 + 250),
    ),
    async (batch) => {
      await db.transaction(async (tx) => {
        // The provider check starts before reading the deletion list.
        // The export follows it, so the same clock margin covers both.
        const [proof] = await tx.execute(sql`SELECT suppressionKeyFingerprint AS fingerprint,
          CAST(lastErasureAppliedAt AS CHAR) AS stamp FROM egghead_LegacyIdentityIndexLock
          WHERE id=1 ${apply ? sql`FOR SHARE` : sql``}`);
        const [stamp] = z
          .tuple([z.object({ fingerprint: z.string(), stamp: z.string().regex(/^\d+$/) })])
          .parse(proof);
        if (
          stamp.fingerprint !== fingerprint ||
          providerCheckStartedAt <= Number(stamp.stamp) + EXPORT_CAPTURE_SKEW_MS
        )
          throw new Error();
        if (!batch.length) return;
        await checkMarker(tx, marketingKey(), apply);
        const blocks = tx
          .select({ hash: erasureSuppression.hmac })
          .from(erasureSuppression)
          .where(
            inArray(
              erasureSuppression.hmac,
              batch.map((r) => r.blockHash),
            ),
          );
        const excluded = new Set((await (apply ? blocks.for("share") : blocks)).map((r) => r.hash));
        const existing = tx
          .select()
          .from(deliveryLinks)
          .where(
            inArray(
              deliveryLinks.deliveryHash,
              batch.map((r) => r.deliveryHash),
            ),
          );
        const prior = new Map(
          (await (apply ? existing.for("update") : existing)).map((r) => [r.deliveryHash, r]),
        );
        const inserts: Row[] = [];
        const changes: Row[] = [];
        for (const row of batch) {
          const previous = prior.get(row.deliveryHash);
          if (previous) {
            if (
              previous.blockHash !== row.blockHash ||
              previous.addressHash !== row.addressHash ||
              (previous.sameAddress !== row.sameAddress &&
                !(previous.sameAddress === 1 && changedAddresses.has(row.deliveryHash))) ||
              mappingContact(previous) !== mappingContact(row)
            )
              throw new Error();
            if (previous.sameAddress === row.sameAddress) counts.existing++;
            else if (excluded.has(row.blockHash)) counts.blocked++;
            else changes.push(row);
          } else if (excluded.has(row.blockHash)) counts.blocked++;
          else inserts.push(row);
        }
        if (Date.now() >= expiresAt) throw new Error();
        if (apply)
          await sequence(changes, async (row) => {
            await tx
              .update(deliveryLinks)
              .set({ sameAddress: 0, sealedContact: row.sealedContact })
              .where(eq(deliveryLinks.deliveryHash, row.deliveryHash));
            counts.written++;
          });
        else counts.pending += changes.length;
        if (apply && inserts.length) {
          await tx.insert(deliveryLinks).values(inserts);
          counts.written += inserts.length;
        } else counts.pending += inserts.length;
      });
    },
  );
  return counts;
}

export async function runOldMail(args: string[], emit: (line: string) => void = console.log) {
  try {
    const { values, tokens } = parseArgs({
      tokens: true,
      args,
      options: {
        file: { type: "string" },
        "captured-at": { type: "string" },
        "provider-check-started-at": { type: "string" },
        since: { type: "string", default: "2026-01-01" },
        apply: { type: "boolean", default: false },
        plan: { type: "string" },
      },
    });
    const flags = tokens.flatMap((t) => (t.kind === "option" ? [t.name] : []));
    if (new Set(flags).size !== flags.length) throw new Error();
    const url = z.string().min(1).parse(process.env["MARKETING_WRITER_DATABASE_URL"]);
    if (values.apply) {
      if (process.env["EGGHEAD_DB_READ_ONLY"]) throw new Error();
      assertCommerceWritesAllowed(url);
    } else assertDatabaseUrlForRuntime(url);
    const capturedAt = z.iso.datetime().parse(values["captured-at"]);
    const providerCheckStartedAt = z.iso.datetime().parse(values["provider-check-started-at"]);
    const path = z.string().parse(values.file);
    // The export contains raw delivery IDs. Require a private file on Linux tmpfs.
    if ((await statfs(path)).type !== 0x01021994) throw new Error();
    const input = await readPaidPrivate(path);
    const sha256 = createHash("sha256").update(input).digest("hex");
    const target = new URL(url);
    const plan = createHash("sha256")
      .update(
        JSON.stringify({
          host: target.host,
          database: target.pathname,
          since: values.since,
          capturedAt,
          providerCheckStartedAt,
          sha256,
        }),
      )
      .digest("hex");
    if (values.apply ? values.plan !== plan : values.plan !== undefined) throw new Error();
    const db = await connect(url, values.apply ? "read-write" : "read-only");
    try {
      const counts = await loadDeliveries(drizzle(db), input, values.since, values.apply, {
        capturedAt: Date.parse(capturedAt),
        providerCheckStartedAt: Date.parse(providerCheckStartedAt),
      });
      emit(
        JSON.stringify({
          sha256,
          plan,
          capturedAt,
          providerCheckStartedAt,
          since: values.since,
          ...counts,
        }),
      );
      return 0;
    } finally {
      await db.end();
    }
  } catch {
    emit(JSON.stringify({ code: "OLD_MAIL_LOAD_FAILED" }));
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await runOldMail(process.argv.slice(2));
