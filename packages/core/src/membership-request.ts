// Server-only. The two production apps share this request format, never a
// Stripe write key. The operator path uses a distinct, temporary signing key.
import type { TeamQuoteV1 } from "./team-offer";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

export const BUILDER_HOST = "https://builder.egghead.io";
export const MEMBER_PATH = "/api/egghead/membership";
export const SETUP_PATH = "/api/egghead/membership-setup";
// Not a payment: signed the same way, with a key of its own (content-refresh.ts).
export const CONTENT_REFRESH_PATH = "/api/content-refresh";
export const MAX_REQUEST_BYTES = 4096;

type TeamTerms = {
  quote: TeamQuoteV1;
  quantity: number;
  orderKey: string;
};
type SignedBuyer = {
  userId: string;
  organizationId: string;
  customerId: string;
  attempt: string;
};
type TeamStart = TeamTerms & {
  // Frozen after web preflight. Stripe retries require identical params.
  expiresAt: number;
  // A known session can only be read, never replaced.
  sessionId?: string | undefined;
};
export type TeamCheckoutRequest = TeamStart &
  (
    | ({ action: "team-checkout" } & SignedBuyer)
    | { action: "team-signup-checkout"; signupIntentId: string; attempt: number; email: string }
  );
export type TeamExpiryRequest = TeamTerms & { sessionId: string } & (
    | ({ action: "expire-team-checkout" } & SignedBuyer)
    | { action: "expire-team-signup-checkout"; signupIntentId: string; customerId: string }
  );

export type MembershipRequest =
  | TeamCheckoutRequest
  | TeamExpiryRequest
  | { action: "customer"; userId: string; email: string }
  | {
      action: "checkout";
      returnTo?: string | undefined;
      userId: string;
      customerId: string;
      organizationId: string;
      attempt: string;
      priceId: string;
      country: string;
      stripePriceId: string;
      discount?: { selection: string; key: string; snapshot: string } | undefined;
      /** Stamp the session for routing at fulfilment (LAPSED_RETURNER_MARK). */
      lapsedReturner?: true | undefined;
      /** Pinned per attempt, so a replayed create sends the same parameters. */
      expiresAt?: number | undefined;
      /** Here and on `expire` and `portal`: the customer was made by a signed-out
       * purchase with this intent, and has no user id. Web proves from its own rows
       * that this user owns it; the builder checks that it carries exactly this
       * intent, and changes nothing on it. */
      signupIntentId?: string | undefined;
    }
  | {
      action: "expire";
      signupIntentId?: string | undefined;
      userId: string;
      organizationId: string;
      customerId: string;
      attempt: string;
      sessionId: string;
    }
  /** `flow: "cancel"` opens Stripe's cancel deep link, which ends a past_due plan at
   * once. Without it, builder picks the page from the plan it reads. */
  | {
      action: "portal";
      signupIntentId?: string | undefined;
      userId: string;
      customerId: string;
      subscriptionId: string;
      flow?: "cancel" | undefined;
    }
  /** The owner of a Rails team CourseBuilder adopted (team seats S5). Web proves the
   * adoption record and owner binding; the builder proves the Stripe facts and
   * writes no metadata. */
  | {
      action: "adopted-portal";
      userId: string;
      customerId: string;
      subscriptionId: string;
      flow?: "cancel" | undefined;
    }
  /** The owner of a plan bought on the old site, which Rails still bills. Web
   * proves the imported owner; the builder proves the Stripe facts and writes no
   * metadata. */
  | {
      action: "rails-portal";
      userId: string;
      customerId: string;
      subscriptionId: string;
      flow?: "cancel" | undefined;
    }
  /** Someone who bought while signed out: the customer and plan carry the signup
   * intent, not a user id. Web proves from its own records that this user owns
   * the intent, customer and plan; the builder proves the Stripe facts and
   * writes no metadata. */
  | {
      action: "guest-portal";
      userId: string;
      customerId: string;
      subscriptionId: string;
      signupIntentId: string;
      flow?: "cancel" | undefined;
    }
  /** Native signup (CB signup slice 2): a guest with no CB user. The intent
   * id is the only reference; the email names the guest customer only.
   */
  | {
      action: "signup-checkout";
      /** The builder drops one that isn't a lesson or course, and sells all the same. */
      returnTo?: string | undefined;
      expiresAt?: number | undefined;
      discount?: { selection: string; key: string; snapshot: string } | undefined;
      signupIntentId: string;
      attempt: number;
      email: string;
      priceId: string;
      country: string;
      stripePriceId: string;
    }
  /** Close one open, unpaid native signup session whose client reference is
   * this intent (Sol r2 pay p1, p3, p4). Never a pilot or paid session.
   */
  | { action: "signup-expire"; signupIntentId: string; sessionId: string }
  /** The bank took a payment back: end one of this customer's egghead plans at once.
   * Web finds the plans. The builder proves the dispute, its money, the customer and
   * the plan from Stripe, whoever asks. */
  | { action: "dispute-cancel"; disputeId: string; customerId: string; subscriptionId: string };

type Path = typeof MEMBER_PATH | typeof SETUP_PATH | typeof CONTENT_REFRESH_PATH;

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

// A copied signed request is not authorization to see its reply. Bind the
// reply to the original method, path, nonce and signature (including the
// exact request body and timestamp). Only the two payment servers can read
// it. A retry is still the same, idempotent Stripe operation.
function replyContext(key: string, headers: Headers) {
  const id = headers.get("x-membership-id");
  const signature = headers.get("x-membership-signature");
  if (!isMembershipKey(key) || !id || !signature || !/^[a-f0-9]{64}$/.test(signature))
    throw new Error("Membership reply unavailable");
  const aad = Buffer.from(["membership-reply-v1", "POST", MEMBER_PATH, id, signature].join("\n"));
  const derived = hkdfSync(
    "sha256",
    Buffer.from(key, "hex"),
    Buffer.from(signature, "hex"),
    aad,
    32,
  );
  return { aad, derived: Buffer.from(derived) };
}

export function sealMembershipReply(value: unknown, key: string, headers: Headers) {
  const { aad, derived } = replyContext(key, headers);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", derived, iv);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function openMembershipReply(value: unknown, key: string, headers: Headers): unknown {
  if (typeof value !== "string" || value.length > 16384 || !/^[a-zA-Z0-9_-]+$/.test(value))
    throw new Error("Membership reply unavailable");
  const sealed = Buffer.from(value, "base64url");
  if (sealed.length <= 28 || sealed.toString("base64url") !== value)
    throw new Error("Membership reply unavailable");
  const { aad, derived } = replyContext(key, headers);
  const decipher = createDecipheriv("aes-256-gcm", derived, sealed.subarray(0, 12));
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(12, 28));
  const data = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
  return JSON.parse(data.toString("utf8"));
}
