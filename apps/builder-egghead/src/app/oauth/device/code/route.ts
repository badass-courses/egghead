import { NextResponse } from "next/server";
import { db } from "@/db";
import { deviceVerifications } from "@/db/schema";
import { eq } from "drizzle-orm";
import { hri } from "human-readable-ids";
import { v4 } from "uuid";
import { DEVICE_GRANT_TTL_SECONDS } from "@/server/device-token-policy";
import {
  DEVICE_CODE_GLOBAL_CAP,
  DEVICE_CODE_PER_CLIENT_CAP,
  clientAddress,
  clientBucket,
  clientOpenDeviceGrantCount,
  deviceCodeFor,
  globalOpenDeviceGrantLoad,
  purgeExpiredDeviceGrants,
  withdrawDeviceGrant,
} from "@/server/device-code-issuance";

const tooMany = () =>
  NextResponse.json(
    { error: "too_many_requests" },
    { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } },
  );

const logError = (event: string, error: unknown) =>
  console.error(
    JSON.stringify({ event, message: error instanceof Error ? error.message : String(error) }),
  );

/** Removes this call's own grant; if that fails, it is logged and expires. */
async function withdraw(deviceCode: string) {
  try {
    await withdrawDeviceGrant(deviceCode);
  } catch (error) {
    logError("device-code.withdraw-failed", error);
  }
}

/**
 * The caps, checked with this call's own grant already inserted. Returns the
 * refusal, or null when the grant may stand.
 */
async function overCap(now: Date, bucket: string) {
  // The main control: one client can hold only a few open grants, so a flood
  // from one place refuses itself instead of crowding out other editors.
  const mine = await clientOpenDeviceGrantCount(now, bucket);
  if (mine > DEVICE_CODE_PER_CLIENT_CAP) {
    console.warn(
      JSON.stringify({ event: "device-code.cap.client-hit", bucket, open: mine, cap: DEVICE_CODE_PER_CLIENT_CAP }),
    );
    return true;
  }

  // Backstop: a ceiling across all clients, each counted at most up to its
  // own cap, with its own alarm line.
  const load = await globalOpenDeviceGrantLoad(now);
  if (load > DEVICE_CODE_GLOBAL_CAP) {
    console.error(
      JSON.stringify({ event: "device-code.cap.global-hit", open: load, cap: DEVICE_CODE_GLOBAL_CAP }),
    );
    return true;
  }
  return false;
}

export async function POST(request: Request) {
  const now = new Date();

  const bucket = clientBucket(clientAddress(request.headers));
  if (!bucket) {
    console.error(JSON.stringify({ event: "device-code.bucket-key-missing" }));
    return NextResponse.json(
      { error: "server_error" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }

  // Clear dead grants first. It's housekeeping: if it fails, expired rows stay
  // until a later call clears them, while the caps below still bound open
  // grants. So carry on and say so.
  try {
    await purgeExpiredDeviceGrants(now);
  } catch (error) {
    logError("device-code.purge-failed", error);
  }

  const expires = new Date(now.getTime() + DEVICE_GRANT_TTL_SECONDS * 1000);
  const userCode = hri.random();
  const deviceCode = deviceCodeFor(bucket, v4());

  // Insert first, then count with this grant included, and withdraw it if it
  // is over a cap. Counting first let a concurrent burst all see room.
  await db.insert(deviceVerifications).values({
    userCode,
    deviceCode,
    createdAt: now,
    expires,
  });

  // If a count fails, the grant must not outlive the call that couldn't vouch
  // for it: withdraw it (best effort) and let the error through.
  let refused: boolean;
  try {
    refused = await overCap(now, bucket);
  } catch (error) {
    await withdraw(deviceCode);
    throw error;
  }
  if (refused) {
    await withdraw(deviceCode);
    return tooMany();
  }

  const deviceVerification = await db.query.deviceVerifications.findFirst({
    where: eq(deviceVerifications.deviceCode, deviceCode),
  });

  if (!deviceVerification) {
    return NextResponse.json({ error: "Device verification not found" }, { status: 404 });
  }

  return NextResponse.json(
    {
      device_code: deviceVerification.deviceCode,
      user_code: deviceVerification.userCode,
      verification_uri: `${process.env.NEXT_PUBLIC_URL}/activate`,
      verification_uri_complete: `${process.env.NEXT_PUBLIC_URL}/activate?user_code=${deviceVerification.userCode}`,
      expires_in: DEVICE_GRANT_TTL_SECONDS,
      interval: 5,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
