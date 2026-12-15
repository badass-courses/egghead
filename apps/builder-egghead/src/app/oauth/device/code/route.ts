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
  deviceCodeFor,
  openDeviceGrantCount,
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

/** Removes this call's own grant before refusing; if that fails, it expires. */
async function refuse(deviceCode: string) {
  try {
    await withdrawDeviceGrant(deviceCode);
  } catch (error) {
    logError("device-code.withdraw-failed", error);
  }
  return tooMany();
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

  // The main control: one client can hold only a few open grants, so a flood
  // from one place refuses itself instead of crowding out other editors.
  const mine = await openDeviceGrantCount(now, bucket);
  if (mine > DEVICE_CODE_PER_CLIENT_CAP) {
    console.warn(
      JSON.stringify({ event: "device-code.cap.client-hit", bucket, open: mine, cap: DEVICE_CODE_PER_CLIENT_CAP }),
    );
    return refuse(deviceCode);
  }

  // Backstop: a ceiling across all clients, with its own alarm line.
  const open = await openDeviceGrantCount(now);
  if (open > DEVICE_CODE_GLOBAL_CAP) {
    console.error(
      JSON.stringify({ event: "device-code.cap.global-hit", open, cap: DEVICE_CODE_GLOBAL_CAP }),
    );
    return refuse(deviceCode);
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
