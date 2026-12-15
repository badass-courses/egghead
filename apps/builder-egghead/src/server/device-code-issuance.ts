import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { db } from "@/db";
import { deviceVerifications } from "@/db/schema";
import { and, count, eq, gt, isNull, like, lte, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/mysql-core";

/**
 * `POST /oauth/device/code` is anonymous, and every call stores a grant row.
 * Nothing removed abandoned grants, so anyone could grow the table without
 * bound. Each call now:
 *
 * 1. clears a bounded batch of dead grants (expired, never approved);
 * 2. inserts its grant, then checks the caps with that row already counted,
 *    and deletes its own row if it is over either one. Checking before the
 *    insert let a concurrent burst all see "none open" and all insert, which
 *    tripped the global ceiling and locked editors out. Checking after means
 *    a burst refuses itself;
 * 3. caps one client at a few open grants, so a flood from one place can't
 *    crowd out editors signing in from elsewhere;
 * 4. caps everyone at a high global ceiling, as a backstop with an alarm.
 *    Each client counts toward it at most up to its own cap, so a burst from
 *    one place, even mid-flight, can't reach the ceiling and refuse others.
 *
 * No new infrastructure and no schema change: the client's bucket is a keyed
 * hash of its IP, carried as a prefix of the grant's opaque `deviceCode`
 * (primary key, varchar 191), so counting one client's grants is a primary
 * key range scan and no raw IP is stored.
 */

/** Expired grants removed per call, so one request never runs a large delete. */
export const DEVICE_CODE_PURGE_BATCH = 100;

/** Open (live, unapproved) grants one client may hold at once. */
export const DEVICE_CODE_PER_CLIENT_CAP = 5;

/** Open grants across all clients; a backstop well above real use. */
export const DEVICE_CODE_GLOBAL_CAP = 1000;

/** Never approved and past its expiry: no one can approve or exchange it now. */
export const expiredUnverifiedGrant = (now: Date) =>
  and(isNull(deviceVerifications.verifiedAt), lte(deviceVerifications.expires, now));

/** Not approved yet and still inside its approval window. */
export const openGrant = (now: Date) =>
  and(isNull(deviceVerifications.verifiedAt), gt(deviceVerifications.expires, now));

/**
 * The client's address as Vercel reports it: `x-real-ip`, else the first
 * `x-forwarded-for` hop (Vercel overwrites that header, so the first hop is
 * the client it saw). Without either, all such callers share one bucket.
 */
export function clientAddress(headers: Headers): string {
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  const first = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || "unknown";
}

/** The eight 16-bit groups of a valid IPv6 address, expanding `::` and an IPv4 tail. */
function ipv6Groups(address: string): number[] {
  const [head = "", tail] = address.split("::");
  const words = (part: string) =>
    part === ""
      ? []
      : part.split(":").flatMap((word) => {
          if (!word.includes(".")) return [Number.parseInt(word, 16)];
          // An embedded IPv4 tail (::ffff:192.0.2.1) is two groups.
          const [a = 0, b = 0, c = 0, d = 0] = word.split(".").map(Number);
          return [a * 256 + b, c * 256 + d];
        });
  const left = words(head);
  const right = tail === undefined ? [] : words(tail);
  return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => 0), ...right];
}

/**
 * The network a client is counted by. One IPv6 host usually holds a whole
 * /64, so per-address IPv6 buckets would let a single host spread across
 * hundreds of buckets and reach the global ceiling. So:
 * - IPv4 counts per address;
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) counts as that IPv4 address;
 * - other IPv6 counts by its /64 prefix, in one canonical form;
 * - anything that isn't an IP (or is missing) counts as the raw string, so it
 *   still gets one stable bucket.
 */
export function clientNetwork(address: string): string {
  const bare = address.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const version = isIP(bare);
  if (version === 4) return bare;
  if (version !== 6) return address;
  const groups = ipv6Groups(bare.toLowerCase());
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16).padStart(4, "0")).join(":")}::/64`;
}

/**
 * A 16-hex-character bucket for the client: HMAC of its network (see
 * `clientNetwork`) with the server's auth secret, so the stored prefix can't
 * be reversed by hashing every IPv4 address. Null without the secret: a
 * public fallback key would make every bucket reversible, so the caller
 * refuses instead.
 */
export function clientBucket(address: string): string | null {
  const key = process.env["NEXTAUTH_SECRET"];
  if (!key) return null;
  return createHmac("sha256", key)
    .update(`device-code-client:${clientNetwork(address)}`)
    .digest("hex")
    .slice(0, 16);
}

/** The grant's device code: the client's bucket, a dot, then a random UUID. */
export const deviceCodeFor = (bucket: string, uuid: string) => `${bucket}.${uuid}`;

/** Deletes at most one batch of expired, never-approved grants. */
export async function purgeExpiredDeviceGrants(now: Date): Promise<number> {
  const result = await db
    .delete(deviceVerifications)
    .where(expiredUnverifiedGrant(now))
    .limit(DEVICE_CODE_PURGE_BATCH);
  return result.rowsAffected;
}

/** Counts one client's open grants. */
export async function clientOpenDeviceGrantCount(now: Date, bucket: string): Promise<number> {
  const [row] = await db
    .select({ open: count() })
    .from(deviceVerifications)
    .where(and(openGrant(now), like(deviceVerifications.deviceCode, `${bucket}.%`)));
  return row?.open ?? 0;
}

/** The bucket of a stored code: the part before the first dot (all of an old UUID code). */
const codeBucket = sql<string>`SUBSTRING_INDEX(${deviceVerifications.deviceCode}, '.', 1)`;

/**
 * Open grants across all clients, with each client counted at most up to the
 * per-client cap. Grants a burst has inserted but not yet withdrawn would
 * otherwise count in full and could trip the ceiling for everyone. Old UUID
 * codes have no dot, so each is its own bucket of one.
 */
export async function globalOpenDeviceGrantLoad(now: Date): Promise<number> {
  const perBucket = new QueryBuilder()
    .select({ bucket: codeBucket.as("bucket"), open: count().as("open") })
    .from(deviceVerifications)
    .where(openGrant(now))
    .groupBy(codeBucket)
    .as("per_bucket");
  const [row] = await db
    .select({
      load: sql<number>`COALESCE(SUM(LEAST(${perBucket.open}, ${DEVICE_CODE_PER_CLIENT_CAP})), 0)`.mapWith(Number),
    })
    .from(perBucket);
  return row?.load ?? 0;
}

/** Withdraws a grant this call just inserted and is refusing. */
export async function withdrawDeviceGrant(deviceCode: string): Promise<void> {
  await db.delete(deviceVerifications).where(eq(deviceVerifications.deviceCode, deviceCode));
}
