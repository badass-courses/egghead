import { createHmac } from "node:crypto";
import { z } from "zod";
import type { AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { requireAuthSecret } from "./auth-secret";

/** One email per address and purpose in this window. */
export const SEND_WINDOW_MS = 5 * 60 * 1000;
const SEND_TOKEN = "sent";
const duplicateKey = z.object({ code: z.literal("ER_DUP_ENTRY") });

/** The marker couldn't be saved. Value-free: never carries the driver's cause. */
export class SendWindowError extends Error {
  constructor() {
    super("Send window: store failed");
    this.name = "SendWindowError";
  }
}
const markRows = z.array(
  z.object({
    // UTC, as the token reader decodes it (server/login-only-token.ts).
    expires: z
      .string()
      .transform((value) => new Date(`${value.replace(" ", "T")}Z`))
      .pipe(z.date()),
  }),
);

/**
 * A per-address limit for one kind of mail. Login-only has no per-address
 * bucket (only the global admission slots, queue and response floor), so a
 * repeated request could otherwise mail one inbox without limit. A marker row
 * in the token table, keyed by an HMAC of the address under the auth secret
 * (no address or reversible hash), holds the window. Returns false when a
 * live marker exists or a concurrent request took it first, and throws when the
 * marker can't be saved, because nothing was sent. Uses only the reviewed token
 * statements.
 *
 * Renewal is atomic per address: an expired marker is removed only by a
 * delete conditioned on `expires <= now`, so a concurrent request can never
 * delete the fresh marker another request just wrote, and the (identifier,
 * token) key lets exactly one insert win. An address's expired marker is
 * cleared on its next request; markers name no address, and the erasure pass
 * can delete `<purpose>:` rows by recomputing this HMAC.
 */
export async function reserveSend(
  client: Pick<AuthSqlPool, "execute">,
  purpose: "team-invite-send" | "signup-held-send",
  email: string,
  now: Date,
): Promise<boolean> {
  const identifier = `${purpose}:${createHmac("sha256", requireAuthSecret())
    .update(`${purpose}\0${email}`)
    .digest("hex")}`;
  const [rows] = await client.execute(
    { sql: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, dateStrings: true },
    [identifier],
  );
  // A marker that cannot be parsed goes to the conditional delete like an
  // expired one. The database compares its expiry: an expired row goes and
  // the send proceeds; an unexpired one stays, the insert below loses on the
  // key, and this request refuses. That's safe: the address waits out at
  // most one window, and no second mail goes out.
  const marks = markRows.safeParse(rows);
  if (marks.success && marks.data.some((mark) => mark.expires.getTime() > now.getTime()))
    return false;
  if (!marks.success || marks.data.length > 0)
    await client.execute(AUTH_QUERY_FINGERPRINTS.deleteExpiredToken, [identifier, SEND_TOKEN, now]);
  try {
    await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
      identifier,
      SEND_TOKEN,
      new Date(now.getTime() + SEND_WINDOW_MS),
    ]);
  } catch (error) {
    // The key is (identifier, token): a concurrent request holds the window.
    if (duplicateKey.safeParse(error).success) return false;
    throw new SendWindowError();
  }
  return true;
}
