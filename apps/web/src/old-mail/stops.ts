import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { and, eq, isNull } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { marketingOptOut as stops } from "../db/marketing-opt-out";
import { checkMarker } from "../marketing/marker";
import {
  erased,
  eventDigest,
  marketingEnabled,
  marketingKey,
  writeRefusal,
} from "../marketing/opt-out";
import { belowLimit } from "./limits";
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

export function oldMailStops(database: () => Database) {
  async function withList<T>(work: (tx: Tx) => Promise<T>) {
    if (!marketingEnabled()) throw new Error("List unavailable");
    return database().transaction(
      async (tx) => {
        await checkMarker(tx, marketingKey(), true);
        return work(tx);
      },
      { isolationLevel: "read committed" },
    );
  }
  return {
    async delivery(id: string | null, submit: boolean) {
      if (!id) return false;
      return withList(async (tx) => {
        const match = await lookupDelivery(tx, id);
        if (!match) return false;
        // An existing mapping for a blocked person must not be forwarded.
        if (match === "blocked") return null;
        if (submit) {
          // Store independent events. A link never proves account ownership.
          if (match.contact) await save(tx, "contact", match.contact);
          if (match.address) await save(tx, "address", match.address);
          else console.info("old_mail_contact_only count=1");
        }
        return true;
      });
    },
    async address(email: string) {
      // No member lookup, move, confirmation message or delivery job.
      return withList(async (tx) => {
        if (!(await belowLimit(tx))) return false;
        if (!(await erased(tx, email)))
          await save(tx, "typed", await suppressionHmac(email, marketingKey()));
        return true;
      });
    },
  };
}
