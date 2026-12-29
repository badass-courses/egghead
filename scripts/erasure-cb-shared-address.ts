// Other old accounts at a deleted person's address (the legacy identity index).
//
// The index can have more than one Rails account at an address. All of their rows
// used to go with the person. That can delete somebody else's only row, and once the
// index is sealed no load brings it back. So the evidence decides about each one:
// whoever has the address asked us to delete what is under it, and only a login that
// Rails has there today is. Nobody has to be asked. Pure part only (no database
// access), so the planner can import it.
import { z } from "zod";

/** Nothing says for certain whether another old account is still at the address. */
export const SHARED_ADDRESS_UNCLEAR = "SHARED_ADDRESS_UNCLEAR";
/** It has an account here, under another address. That one has to be deleted first. */
export const SHARED_ADDRESS_NEEDS_OWN_REQUEST = "SHARED_ADDRESS_NEEDS_OWN_REQUEST";
/** It pays on the old site. */
export const SHARED_ADDRESS_STILL_PAYS = "SHARED_ADDRESS_STILL_PAYS";
/** Somebody signed in to it, or made it, after the request. */
export const SHARED_ADDRESS_USED_SINCE = "SHARED_ADDRESS_USED_SINCE";

export const railsIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);

/** One other old account at the person's address, and what becomes of its rows. */
export type Neighbour = {
  readonly railsUserId: string;
  /**
   * - `address`: its row at this address goes, and nothing else of it. It was
   *   deleted already.
   * - `account`: whoever has the address asked for it. All its rows go, and it
   *   gets a mark of its own.
   * - `nothing`: its row stays.
   */
  readonly goes: "address" | "account" | "nothing";
  /** Why the person holds, if they do. */
  readonly hold?: string | undefined;
  /** These three only for the desk's private file. */
  readonly hasAccountHere: boolean;
  /** Null if the evidence isn't surely this account's, or is older than the index. */
  readonly paysInRails: boolean | null;
  /** What the index says, on any of its rows. It can be from before a plan ended. */
  readonly paysInIndex: boolean;
  /** Its own at Stripe, if it goes: a running plan of its holds the person too. */
  readonly customerIds: readonly string[];
  readonly subscriptionIds: readonly string[];
};

export function judgeNeighbour(input: {
  readonly deleted: boolean;
  /** Whether an operator moved it off this address and released that. `unreadable`
   * if a move is on record, but no longer whose. */
  readonly released: "yes" | "no" | "unreadable";
  /**
   * Whether it is what the person asked us to delete: Rails has its login at this
   * address today, or did when Rails deleted it. `no` if its member has left the
   * address, or made it after the deletion.
   */
  readonly askedFor: "yes" | "no" | "unclear";
  readonly hasAccountHere: boolean;
  readonly paysInRails: boolean;
  readonly usedSince: boolean;
}): Pick<Neighbour, "goes" | "hold"> {
  if (input.deleted) return { goes: "address" };
  // They moved away, here or in Rails. Their row says nothing about whoever has
  // the address now.
  if (input.released === "yes" || input.askedFor === "no") return { goes: "nothing" };
  // An account here is more than index rows and has checks of its own. Its own
  // deletion takes all of it, this row too.
  if (input.hasAccountHere) return { goes: "nothing", hold: SHARED_ADDRESS_NEEDS_OWN_REQUEST };
  // Rails never hears of a move here, so its yes doesn't settle whose move it was.
  if (input.askedFor === "unclear" || input.released === "unreadable")
    return { goes: "nothing", hold: SHARED_ADDRESS_UNCLEAR };
  if (input.paysInRails) return { goes: "account", hold: SHARED_ADDRESS_STILL_PAYS };
  return input.usedSince
    ? { goes: "account", hold: SHARED_ADDRESS_USED_SINCE }
    : { goes: "account" };
}
