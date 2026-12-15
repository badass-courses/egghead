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
} from "@/server/device-code-issuance";

const tooMany = () =>
  NextResponse.json(
    { error: "too_many_requests" },
    { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } },
  );

export async function POST(request: Request) {
  const now = new Date();

  // Clear dead grants before counting. It's housekeeping: if it fails, the
  // counts below still bound the table, so carry on and say so.
  try {
    await purgeExpiredDeviceGrants(now);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "device-code.purge-failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  // Backstop: a ceiling across all clients, with its own alarm line.
  const open = await openDeviceGrantCount(now);
  if (open >= DEVICE_CODE_GLOBAL_CAP) {
    console.error(
      JSON.stringify({ event: "device-code.cap.global-hit", open, cap: DEVICE_CODE_GLOBAL_CAP }),
    );
    return tooMany();
  }

  // The main control: one client can hold only a few open grants, so a flood
  // from one place can't crowd out editors signing in from elsewhere.
  const bucket = clientBucket(clientAddress(request.headers));
  const mine = await openDeviceGrantCount(now, bucket);
  if (mine >= DEVICE_CODE_PER_CLIENT_CAP) {
    console.warn(
      JSON.stringify({ event: "device-code.cap.client-hit", bucket, open: mine, cap: DEVICE_CODE_PER_CLIENT_CAP }),
    );
    return tooMany();
  }

  const expires = new Date(now.getTime() + DEVICE_GRANT_TTL_SECONDS * 1000);

  const userCode = hri.random();
  const deviceCode = deviceCodeFor(bucket, v4());

  await db.insert(deviceVerifications).values({
    userCode,
    deviceCode,
    createdAt: now,
    expires,
  });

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
