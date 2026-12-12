// Server-only. The two production apps share this request format, never a
// Stripe write key. The operator path uses a distinct, temporary signing key.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export const BUILDER_HOST = "https://builder.egghead.io";
export const MEMBER_PATH = "/api/egghead/membership";
export const SETUP_PATH = "/api/egghead/membership-setup";
export const MAX_REQUEST_BYTES = 4096;

export type MembershipRequest =
  | { action: "customer"; userId: string; email: string }
  | {
      action: "checkout";
      userId: string;
      customerId: string;
      organizationId: string;
      attempt: string;
      priceId: string;
      country: string;
      stripePriceId: string;
    }
  | {
      action: "expire";
      userId: string;
      organizationId: string;
      customerId: string;
      attempt: string;
      sessionId: string;
    }
  | { action: "portal"; userId: string; customerId: string; subscriptionId: string };

type Path = typeof MEMBER_PATH | typeof SETUP_PATH;

function digest(key: string, path: Path, at: string, requestId: string, body: string) {
  const hash = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", Buffer.from(key, "hex"))
    .update(["v1", "POST", path, at, requestId, hash].join("\n"))
    .digest();
}

export function isMembershipKey(key: string | undefined): key is string {
  return !!key && /^[a-f0-9]{64}$/.test(key);
}

export function signMembershipRequest(
  path: Path,
  body: string,
  key: string,
  now = Math.floor(Date.now() / 1000),
  requestId: string = randomUUID(),
) {
  if (!isMembershipKey(key) || Buffer.byteLength(body) > MAX_REQUEST_BYTES)
    throw new Error("Membership request unavailable");
  const at = String(now);
  return {
    "content-type": "application/json",
    "x-membership-id": requestId,
    "x-membership-time": at,
    "x-membership-signature": digest(key, path, at, requestId, body).toString("hex"),
  };
}

/** A replay inside the 30-second window receives the same Stripe operation.
 * The application derives a separate idempotency key for each operation.
 */
export async function verifyMembershipRequest(
  request: Request,
  path: Path,
  key: string,
  now = Math.floor(Date.now() / 1000),
) {
  const url = new URL(request.url);
  const requestId = request.headers.get("x-membership-id") ?? "";
  const at = request.headers.get("x-membership-time") ?? "";
  const signature = request.headers.get("x-membership-signature") ?? "";
  if (
    !isMembershipKey(key) ||
    request.method !== "POST" ||
    url.pathname !== path ||
    url.search ||
    !request.body ||
    request.headers.get("content-type") !== "application/json" ||
    request.headers.has("next-action") ||
    request.headers.has("content-encoding") ||
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(requestId) ||
    !/^\d{10}$/.test(at) ||
    Math.abs(now - Number(at)) > 30 ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    Number(request.headers.get("content-length") ?? "0") > MAX_REQUEST_BYTES
  )
    return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const withinLimit = await request.body
    .pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          size += chunk.byteLength;
          if (size > MAX_REQUEST_BYTES) throw new Error("Membership request too large");
          chunks.push(chunk);
        },
      }),
    )
    .then(
      () => true,
      () => false,
    );
  if (!withinLimit) return null;
  const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  if (!timingSafeEqual(Buffer.from(signature, "hex"), digest(key, path, at, requestId, body)))
    return null;
  const input: unknown = JSON.parse(body);
  return { requestId, input };
}
