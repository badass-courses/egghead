import { createHash } from "node:crypto";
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
/** A browser resends a request by itself after ten seconds without an answer, at most
 * twice. The first request holds its press for less than that, counted from its start,
 * so if its server died before the email went, the next one sends it. */
const PRESS_HOLD_MS = 8 * 1000;
/** From just before the email goes, no request with that name sends another in this
 * window. */
const PRESS_SENT_MS = 2 * 60 * 1000;
/** The email waits for that marker this long at most, then it goes anyway. */
const PRESS_SENT_WAIT_MS = 2 * 1000;
/** Postmark is asked at most this often to lift its hold on one address. An address that
 * is really gone then bounces once a day, however often somebody types it. */
const LIFT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The email waits for this mark this long at most. */
const LIFT_MARK_WAIT_MS = 2 * 1000;
/** After a lift Postmark goes on refusing for a while, and people press again. A request
 * within this time waits for that lift too. */
const LIFT_JUST_ASKED_MS = 2 * 60 * 1000;
/** Every press has names of its own, two if its email went, so its markers pile up until
 * the daily sweep. From this many on, no new press is marked, and only the limit on
 * emails counts. */
const PRESS_MARKS = 40;
/** Links that bring an old free account back: three for one address in this window. Anyone
 * can type an address that has no account here, so it's much longer than the others. */
export const OLD_ACCOUNT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** And this many in it for the whole site, so that nobody can mail a list of strangers and
 * spoil the sender of our sign-in links. */
export const OLD_ACCOUNT_SITE_LIMIT = 60;
const OLD_ACCOUNT_SITE_SLOTS = Array.from(
  { length: OLD_ACCOUNT_SITE_LIMIT },
  (_, index) => `sent-${index + 1}`,
);
/** Counted under this instead of an address. No address looks like it. */
const EVERYONE = "everyone";
/** Mail for `ann+anything@…` usually reaches Ann, so she would get three for each. Only for
 * counting: the address is looked up and written to as it was typed. */
const withoutTag = (email: string) => email.replace(/^([^+@]+)\+[^@]*@/, "$1@");
export type OldAccountSend = "reserved" | "limit" | "site_limit";
const duplicateKey = z.object({ code: z.literal("ER_DUP_ENTRY") });
const deadlock = z.object({ code: z.literal("ER_LOCK_DEADLOCK") });
/** Someone is waiting for the answer, so the pauses are short and no try starts
 * later than this. */
const DEADLOCK_TRIES = 4;
const DEADLOCK_PAUSE_MS = 25;
const LAST_TRY_AFTER_MS = 500;

/** Takes today's one lift for an address, and answers how to give it back, for when
 * Postmark never answered. When it was taken before: "just-asked" within two minutes of
 * that, and null later. */
export type HoldLift = (email: string) => Promise<(() => Promise<void>) | "just-asked" | null>;

/** One saved marker: the slot it holds and until when. */
type SendMarker = { readonly identifier: string; readonly slot: string; readonly expires: Date };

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
 * Returns the marker it wrote, or null when every slot has a live marker or
 * concurrent requests took the rest first. Throws a SendWindowError when any
 * statement fails. The marker may be there anyway, and then it holds its slot until
 * it expires. Uses only the reviewed token statements.
 *
 * Requests at the same moment can hit a database deadlock. MySQL undid it, so that
 * statement wrote nothing, and the claim starts again from the read after a short
 * random pause. No other failure is tried again.
 *
 * Renewal is atomic per slot: an expired marker is removed only by a delete
 * conditioned on `expires <= now`, so a concurrent request can never delete the
 * fresh marker another request just wrote, and the (identifier, token) key lets
 * exactly one insert win. An address's expired marker is cleared when its slot
 * is next used, when the person is erased, or by the daily retention run
 * (sweepSendMarkers). A press's name is never used again, so only the last two
 * clear its markers.
 */
async function takeSlot(...request: Parameters<typeof claimSlot>): Promise<SendMarker | null> {
  const started = performance.now();
  const attempt = async (left: number): Promise<SendMarker | null> => {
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
/** An address's markers for one kind of mail. */
async function readMarks(
  client: Pick<AuthSqlPool, "execute">,
  purpose: SendWindowPurpose,
  email: string,
) {
  const key = process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"];
  // Delivery refuses without the key too, so nothing could be sent.
  if (!key) throw new SendWindowError();
  const identifier = sendWindowIdentifier(purpose, await suppressionHmac(email, key));
  const [rows] = await client.execute(
    { sql: AUTH_QUERY_FINGERPRINTS.tokenByIdentifier, dateStrings: true },
    [identifier],
  );
  return { identifier, marks: markRows.safeParse(rows) };
}
async function claimSlot(
  client: Pick<AuthSqlPool, "execute">,
  purpose: SendWindowPurpose,
  email: string,
  now: Date,
  /** Nothing is taken while `unless` has a live marker, or saved past `most` of them. */
  window: {
    readonly slots: readonly string[];
    readonly ms: number;
    readonly unless?: string;
    readonly most?: number;
  },
): Promise<SendMarker | null> {
  const { identifier, marks } = await readMarks(client, purpose, email);
  // A marker that cannot be parsed goes to the conditional delete like an
  // expired one. The database compares its expiry: an expired row goes and
  // the send proceeds; an unexpired one stays, the insert below loses on the
  // key, and that slot is taken. That's safe: the address waits out at most
  // one window, and never gets more mail than the slots allow.
  const marked = (slot: string, live: boolean) =>
    marks.success &&
    marks.data.some(
      (mark) => mark.token === slot && (!live || mark.expires.getTime() > now.getTime()),
    );
  if (window.unless !== undefined && marked(window.unless, true)) return null;
  const free = window.slots.filter((slot) => !marked(slot, true));
  if (free.length && window.most !== undefined && marks.success && marks.data.length >= window.most)
    throw new SendWindowError();
  // The column holds whole seconds, and a marker is given back by its exact expiry.
  const expires = new Date(Math.ceil((now.getTime() + window.ms) / 1000) * 1000);
  const take = async ([slot, ...rest]: readonly string[]): Promise<SendMarker | null> => {
    if (slot === undefined) return null;
    if (!marks.success || marked(slot, false))
      await client.execute(AUTH_QUERY_FINGERPRINTS.deleteExpiredToken, [identifier, slot, now]);
    try {
      await client.execute(AUTH_QUERY_FINGERPRINTS.createToken, [identifier, slot, expires]);
    } catch (error) {
      // The key is (identifier, token): a concurrent request holds this slot.
      if (duplicateKey.safeParse(error).success) return take(rest);
      throw error;
    }
    return { identifier, slot, expires };
  };
  return take(free);
}

/** One email per address and purpose in five minutes. Throws when the marker
 * can't be read or saved, so nothing is sent. */
export async function reserveSend(
  client: Pick<AuthSqlPool, "execute">,
  purpose: "team-invite-send" | "signup-held-send",
  email: string,
  now: Date,
): Promise<boolean> {
  const window = { slots: [SEND_TOKEN], ms: SEND_WINDOW_MS };
  return (await takeSlot(client, purpose, email, now, window)) !== null;
}

/**
 * May this address have one more checkout link, sign-in link or note that we have
 * their payment now? Each kind is counted on its own. Ask before making
 * the link: a new checkout link ends the one before it, so after a refusal the
 * last one emailed still works. When the markers can't be read or saved the
 * answer is yes, because someone who can't sign in or pay is worse than one
 * email too many. Both outcomes are logged with the kind of email and nothing
 * about the person.
 *
 * Make one for each request. `giveBack` is for when its email certainly didn't go:
 * making the link failed, the mail service was never asked, or it refused. Every slot this
 * request took is then free again, so three failures don't leave someone without an
 * email. If it may have gone, leave them taken.
 *
 * `first` is for a form that names each press of its button. A browser resends a
 * request by itself when the connection drops before the answer, and a second email
 * would end the link in the first. Only the first request with that name goes on. It
 * holds the name for a few seconds, and `sent`, called just before the email goes, keeps
 * it for two minutes. So if its server dies before that, the browser's next request
 * sends the email. When the markers can't be read or saved, all of them go on.
 * `giveBack` frees the name too, unless `sent` ran out of time: its marker may then be
 * saved late and hold this one press for up to two minutes. If its email was refused as
 * well, a request the browser resends in that time sends none. Pressing again does.
 *
 * `liftHold` is a limit of its own, and `giveBack` leaves it alone: an email that didn't go
 * doesn't earn the address another lift. When its mark can't be saved, the lift goes ahead.
 * The mark says when the lift was taken, because it always lasts a day.
 *
 * `sent` has a time limit, because the email waits for it. The counting before it has none:
 * a slow database would then let through more emails than the limit allows.
 */
export function emailLimit(client: Pick<AuthSqlPool, "execute" | "within">) {
  let taken: readonly SendMarker[] = [];
  let press: {
    readonly marks: readonly SendMarker[];
    readonly sent: string;
    readonly email: string;
  } | null = null;
  const release = async ({ identifier, slot, expires }: SendMarker) => {
    try {
      await client.execute(AUTH_QUERY_FINGERPRINTS.deleteTokenExpiring, [
        identifier,
        slot,
        expires,
      ]);
    } catch {
      // The slot then frees itself when its marker expires.
    }
  };
  /** Was the day's lift taken a moment ago? No when that can't be read. */
  const liftJustAsked = async (email: string, now: Date) => {
    const until = now.getTime() + LIFT_WINDOW_MS - LIFT_JUST_ASKED_MS;
    try {
      const { marks } = await client.within(LIFT_MARK_WAIT_MS, (own) =>
        readMarks(own, "hold-lift-send", email),
      );
      return marks.success && marks.data.some(({ expires }) => expires.getTime() > until);
    } catch {
      return false;
    }
  };
  return {
    first: async (name: string, email: string, now: Date): Promise<boolean> => {
      const slot = (state: "held" | "sent") =>
        createHash("sha256").update(`${state}:${name}`).digest("hex");
      const sent = slot("sent");
      try {
        const held = await takeSlot(client, "signup-form-send", email, now, {
          slots: [slot("held")],
          ms: PRESS_HOLD_MS,
          unless: sent,
          most: PRESS_MARKS,
        });
        press = held && { marks: [held], sent, email };
        return press !== null;
      } catch {
        return true;
      }
    },
    /** The held note's own limit, reserveSend, counted with this start's other slots. */
    reserve: async (email: string, now: Date): Promise<boolean> => {
      const window = { slots: [SEND_TOKEN], ms: SEND_WINDOW_MS };
      const marker = await takeSlot(client, "signup-held-send", email, now, window);
      if (marker) taken = [...taken, marker];
      return marker !== null;
    },
    /** One link that brings an old account back. Throws like `reserve`, so nothing is sent
     * when the markers can't be read or saved: nobody was told that an email comes. Its
     * marker is under the address without a `+tag`, so erasing only the tagged one leaves
     * it to expire within the day. Without `everyone` it doesn't count for the site: that is
     * for an address whose member would get their sign-in link anyway. */
    oldAccount: async (email: string, now: Date, everyone = true): Promise<OldAccountSend> => {
      const window = { slots: LINK_TOKENS, ms: OLD_ACCOUNT_WINDOW_MS };
      const own = await takeSlot(client, "old-account-send", withoutTag(email), now, window);
      if (!own) return "limit";
      taken = [...taken, own];
      if (!everyone) return "reserved";
      const site = await takeSlot(client, "old-account-site", EVERYONE, now, {
        slots: OLD_ACCOUNT_SITE_SLOTS,
        ms: OLD_ACCOUNT_WINDOW_MS,
      });
      if (site) {
        taken = [...taken, site];
        return "reserved";
      }
      // None went to this address, so it gets one as soon as the site may send again.
      taken = taken.filter((marker) => marker !== own);
      await release(own);
      return "site_limit";
    },
    /** This request's email goes now. Never throws, and answers in time for the email. */
    sent: async (now: Date): Promise<void> => {
      if (!press) return;
      const { sent, email } = press;
      const window = { slots: [sent], ms: PRESS_SENT_MS };
      try {
        const marker = await client.within(PRESS_SENT_WAIT_MS, (own) =>
          takeSlot(own, "signup-form-send", email, now, window),
        );
        if (marker) press = { ...press, marks: [...press.marks, marker] };
      } catch {
        // The press is then free again after its few seconds. If time ran out, the marker
        // may still be saved, and giveBack doesn't know it. It names only this press, so
        // another press isn't held up.
      }
    },
    allow: async (kind: LimitedEmail, email: string, now: Date): Promise<boolean> => {
      const window = { slots: LINK_TOKENS, ms: LINK_WINDOW_MS };
      const answer = await takeSlot(client, LIMITED[kind], email, now, window).then(
        (marker) => ({ marker }),
        () => null,
      );
      if (answer?.marker) {
        taken = [...taken, answer.marker];
        return true;
      }
      try {
        reportSubscriptionWarning(answer ? "email-limit-reached" : "email-limit-unavailable", {
          kind,
        });
      } catch {
        // A logging failure must not decide whether the email goes.
      }
      return !answer;
    },
    liftHold: async (email: string, now = new Date()): ReturnType<HoldLift> => {
      const window = { slots: [SEND_TOKEN], ms: LIFT_WINDOW_MS };
      let marker: SendMarker | null;
      try {
        marker = await client.within(LIFT_MARK_WAIT_MS, (own) =>
          takeSlot(own, "hold-lift-send", email, now, window),
        );
      } catch {
        return async () => {};
      }
      if (marker) {
        const own = marker;
        return () => release(own);
      }
      return (await liftJustAsked(email, now)) ? "just-asked" : null;
    },
    giveBack: async (): Promise<void> => {
      const [slots, name] = [taken, press?.marks ?? []];
      taken = [];
      press = null;
      await Promise.all(slots.map(release));
      await Promise.all(name.map(release));
    },
  };
}
