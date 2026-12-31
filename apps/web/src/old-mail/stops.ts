import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { checkMarker } from "../marketing/marker";
import {
  blockKey,
  marketingError,
  erased,
  eventDigest,
  marketingEnabled,
  marketingKey,
  writeRefusal,
} from "../marketing/opt-out";
import { suppressionKeyFingerprint } from "../signup/legacy-identity-hmac";
import { checkVolume } from "./limits";
import { lookupDelivery } from "./lookup";

type Tx = Pick<MySql2Database, "select" | "insert" | "execute" | "update">;
type Database = {
  transaction<T>(
    work: (tx: Tx) => Promise<T>,
    config: { isolationLevel: "read committed" },
  ): Promise<T>;
};
export const oldMailSources = {
  address: "old-mail-address",
  contact: "old-mail-contact",
  typed: "old-mail-typed",
} as const;

async function save(tx: Tx, method: keyof typeof oldMailSources, identifier: string) {
  const source = oldMailSources[method];
  const kind = method === "contact" ? "contact" : "address";
  // Competing first requests agree on the unique event. After a reviewed
  // reversal, a new refusal on that same link must still take effect.
  const history = await tx
    .select({ id: stops.id, ended: stops.endedAt })
    .from(stops)
    .where(
      and(
        eq(stops.source, source),
        eq(stops.kind, kind),
        eq(stops.identifier, identifier),
        isNull(stops.originalId),
      ),
    )
    .orderBy(stops.id)
    .for("update");
  if (history.some((row) => !row.ended)) return;
  await writeRefusal(tx, {
    source,
    pending: [{ kind, identifier }],
    eventKey: eventDigest(source, identifier, ...history.map((row) => row.id)),
    refusedAt: new Date(),
  });
}

export type DeliveryResult = "matched" | "unknown" | "blocked" | "moved";

export function oldMailStops(database: () => Database) {
  async function withList<T>(work: (tx: Tx) => Promise<T>) {
    if (!marketingEnabled()) throw new Error("List unavailable");
    const attempt = async (left: number): Promise<T> => {
      try {
        return await database().transaction(
          async (tx) => {
            await checkMarker(tx, marketingKey(), true);
            return work(tx);
          },
          { isolationLevel: "read committed" },
        );
      } catch (error) {
        const safe = marketingError(error);
        if (safe.errno === 1213 && left > 0) return attempt(left - 1);
        throw safe;
      }
    };
    return attempt(3);
  }
  return {
    async delivery(id: string | null, submit: boolean): Promise<DeliveryResult> {
      if (!id) return "unknown";
      return withList<DeliveryResult>(async (tx) => {
        const match = await lookupDelivery(tx, id);
        if (!match) return "unknown";
        if (match === "moved") return "moved";
        // An existing mapping for a blocked person must not be forwarded.
        if (match === "blocked") {
          if (submit) console.info("old_mail_blocked count=1");
          return "blocked";
        }
        if (submit) {
          // Store independent events. A link never proves account ownership.
          if (match.contact) await save(tx, "contact", match.contact);
          if (match.address) await save(tx, "address", match.address);
          else console.info("old_mail_contact_only count=1");
        }
        return "matched";
      });
    },
    async address(email: string) {
      // No member lookup, move, confirmation message or delivery job.
      await withList(async (tx) => {
        const [proof] = await tx.execute(
          sql`SELECT suppressionKeyFingerprint FROM egghead_LegacyIdentityIndexLock WHERE id=1 FOR SHARE`,
        );
        if (
          !Array.isArray(proof) ||
          proof.length !== 1 ||
          proof[0]?.suppressionKeyFingerprint !== (await suppressionKeyFingerprint(blockKey()))
        )
          throw new Error("List unavailable");
        if (!(await erased(tx, email)))
          await save(tx, "typed", await suppressionHmac(email, marketingKey()));
      });
      try {
        await database().transaction(checkVolume, { isolationLevel: "read committed" });
      } catch {
        console.error("old_mail_failed count=1 alert=old-mail-count");
      }
    },
  };
}
