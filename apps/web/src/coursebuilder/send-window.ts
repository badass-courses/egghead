import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import type { AuthSqlPool } from "../db/auth-database";
import { AUTH_QUERY_FINGERPRINTS } from "../db/auth-query-fingerprints";
import { reportSubscriptionWarning } from "../subscriptions/alerts";
import { sendWindowIdentifier, type SendWindowPurpose } from "../signup/native-signup-identifiers";

/** One email per address and purpose in this window. */
export const SEND_WINDOW_MS = 5 * 60 * 1000;
const SEND_TOKEN = "sent";

/** Three of one kind of email per address in this window, so someone who changes
 * their plan or loses an email can ask again. */
export const LINK_WINDOW_MS = 15 * 60 * 1000;
const LINK_TOKENS = ["sent-1", "sent-2", "sent-3"] as const;
export type LimitedEmail = "checkout" | "signin" | "payment";
const LIMITED = {
  checkout: "checkout-link-send",
  signin: "signin-link-send",
  payment: "payment-note-send",
} as const satisfies Record<LimitedEmail, SendWindowPurpose>;
const duplicateKey = z.object({ code: z.literal("ER_DUP_ENTRY") });
const deadlock = z.object({ code: z.literal("ER_LOCK_DEADLOCK") });
/** Someone is waiting for the answer, so the pauses are short and no try starts
 * later than this. */
const DEADLOCK_TRIES = 4;
const DEADLOCK_PAUSE_MS = 25;
const LAST_TRY_AFTER_MS = 500;

/** The markers couldn't be read or saved. One may be there anyway: a lost reply can
 * hide a save. Value-free: never carries the driver's cause. */
export class SendWindowError extends Error {
  constructor() {
    super("Send window: store failed");
    this.name = "SendWindowError";
  }
}
const markRows = z.array(
  z.object({
    token: z.string(),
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
 * repeated request could otherwise mail one inbox without limit. Marker rows
 * in the token table, under the address's suppression HMAC (no address or
 * reversible hash), hold the window, one row for each email it allows. The
 * erasure pass finds them by the same HMAC.
 * Returns false when every slot has a live marker or concurrent requests took
 * the rest first, and throws a SendWindowError when any statement fails. The
 * marker may be there anyway, and then it holds its slot until it expires. Uses
 * only the reviewed token statements.
 *
 * Requests at the same moment can hit a database deadlock. MySQL undid that
 * statement, so nothing was written, and the claim starts again from the read
 * after a short random pause. No other failure is tried again.
 *
 * Renewal is atomic per slot: an expired marker is removed only by a delete
 * conditioned on `expires <= now`, so a concurrent request can never delete the
 * fresh marker another request just wrote, and the (identifier, token) key lets
 * exactly one insert win. An address's expired marker is cleared when its slot
 * is next used, or when the person is erased.
 */
async function takeSlot(...request: Parameters<typeof claimSlot>): Promise<boolean> {
  const started = performance.now();
  const attempt = async (left: number): Promise<boolean> => {
    try {
      return await claimSlot(...request);
    } catch (error) {
      if (left === 0 || !deadlock.safeParse(error).success) throw new SendWindowError();
      await new Promise((resolve) => setTimeout(resolve, Math.random() * DEADLOCK_PAUSE_MS));
      if (performance.now() - started > LAST_TRY_AFTER_MS) throw new SendWindowError();
      return attempt(left - 1);
    }
  };
  return attempt(DEADLOCK_TRIES - 1);
}
async function claimSlot(
  client: Pick<AuthSqlPool, "execute">,
  purpose: SendWindowPurpose,
  email: string,
  now: Date,
  window: { readonly slots: readonly string[]; readonly ms: number },
): Promise<boolean> {
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  // Delivery refuses without the key too, so nothing could be sent.
  if (!key) throw new SendWindowError();
  const identifier = sendWindowIdentifier(purpose, await suppressionHmac(email, key));
  const [rows] = await client.execute(
    { sql: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, dateStrings: true },
    [identifier],
  );
  // A marker that cannot be parsed goes to the conditional delete like an
  // expired one. The database compares its expiry: an expired row goes and
  // the send proceeds; an unexpired one stays, the insert below loses on the
  // key, and that slot is taken. That's safe: the address waits out at most
  // one window, and never gets more mail than the slots allow.
  const marks = markRows.safeParse(rows);
  const marked = (slot: string, live: boolean) =>
    marks.success &&
    marks.data.some(
      (mark) => mark.token === slot && (!live || mark.expires.getTime() > now.getTime()),
    );
  const take = async ([slot, ...rest]: readonly string[]): Promise<boolean> => {
    if (slot === undefined) return false;
    if (!marks.success || marked(slot, false))
      await client.execute(AUTH_QUERY_FINGERPRINTS.deleteExpiredToken, [identifier, slot, now]);
    try {
      await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [
        identifier,
        slot,
        new Date(now.getTime() + window.ms),
      ]);
    } catch (error) {
      // The key is (identifier, token): a concurrent request holds this slot.
      if (duplicateKey.safeParse(error).success) return take(rest);
      throw error;
    }
    return true;
  };
  return take(window.slots.filter((slot) => !marked(slot, true)));
}

/** One email per address and purpose in five minutes. Throws when the marker
 * can't be read or saved, so nothing is sent. */
export function reserveSend(
  client: Pick<AuthSqlPool, "execute">,
  purpose: "team-invite-send" | "signup-held-send",
  email: string,
  now: Date,
): Promise<boolean> {
  return takeSlot(client, purpose, email, now, { slots: [SEND_TOKEN], ms: SEND_WINDOW_MS });
}

/**
 * May this address have one more checkout link, sign-in link or note that we have
 * their payment now? Each kind is counted on its own. Ask before making
 * the link: a new checkout link ends the one before it, so after a refusal the
 * last one emailed still works. When the markers can't be read or saved the
 * answer is yes, because someone who can't sign in or pay is worse than one
 * email too many. Both outcomes are logged with the kind of email and nothing
 * about the person.
 */
export async function allowEmail(
  client: Pick<AuthSqlPool, "execute">,
  kind: LimitedEmail,
  email: string,
  now: Date,
): Promise<boolean> {
  const allowed = await takeSlot(client, LIMITED[kind], email, now, {
    slots: LINK_TOKENS,
    ms: LINK_WINDOW_MS,
  }).catch(() => null);
  if (allowed) return true;
  try {
    reportSubscriptionWarning(
      allowed === null ? "email-limit-unavailable" : "email-limit-reached",
      { kind },
    );
  } catch {
    // A logging failure must not decide whether the email goes.
  }
  return allowed === null;
}
