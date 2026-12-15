import { createHmac } from "node:crypto";
import { db } from "@/db";
import { deviceVerifications } from "@/db/schema";
import { and, count, gt, isNull, like, lte } from "drizzle-orm";

/**
 * `POST /oauth/device/code` is anonymous, and every call stores a grant row.
 * Nothing removed abandoned grants, so anyone could grow the table without
 * bound. Each call now:
 *
 * 1. clears a bounded batch of dead grants (expired, never approved);
 * 2. refuses one client past a few open grants, so a flood from one place
 *    can't lock real editors out of CLI sign-in;
 * 3. refuses everyone past a high global ceiling, as a backstop with its own
 *    alarm line.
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

/**
 * A 16-hex-character bucket for the client: HMAC of its address with the
 * server's auth secret, so the stored prefix can't be reversed by hashing
 * every IPv4 address.
 */
export function clientBucket(address: string): string {
  const key = process.env["NEXTAUTH_SECRET"] || "device-code-bucket";
  return createHmac("sha256", key).update(`device-code-client:${address}`).digest("hex").slice(0, 16);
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

/** Counts open grants, across all clients or for one client's bucket. */
export async function openDeviceGrantCount(now: Date, bucket?: string): Promise<number> {
  const [row] = await db
    .select({ open: count() })
    .from(deviceVerifications)
    .where(
      bucket === undefined
        ? openGrant(now)
        : and(openGrant(now), like(deviceVerifications.deviceCode, `${bucket}.%`)),
    );
  return row?.open ?? 0;
}
