// Other old accounts at a deleted person's address (the legacy identity index).
//
// The index can have more than one Rails account at an address. All of their rows
// used to go with the person. That deletes somebody else's only row, and once the
// index is sealed no load brings it back. So each other account at the address
// needs an answer, and without one the person holds. Pure part only (no database
// access), so the planner can import it.
import { z } from "zod";

/** Another old account is at the address, and no answer says whose it is. */
export const SHARED_ADDRESS_UNANSWERED = "SHARED_ADDRESS_UNANSWERED";
/** It is the same person's, it has an account here, and nobody asked to delete that. */
export const SHARED_ADDRESS_NEEDS_OWN_REQUEST = "SHARED_ADDRESS_NEEDS_OWN_REQUEST";
/** It is the same person's, and the index has it as paying on the old site. */
export const SHARED_ADDRESS_STILL_PAYS = "SHARED_ADDRESS_STILL_PAYS";

export const railsIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);

/** What Support found out about one other old account at the address. */
export const sharedAddressAnswerSchema = z.strictObject({
  /** The suppression HMAC of the shared address, never the address. */
  hmac: z.string().regex(/^[a-f0-9]{64}$/),
  /** The other account, from the dry run's private `.shared-addresses.json`. */
  railsUserId: railsIdSchema,
  is: z.enum(["same-person", "somebody-else"]),
  reviewer: z.string().trim().min(1).max(120),
  supportReference: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});
export type SharedAddressAnswer = z.infer<typeof sharedAddressAnswerSchema>;

/** One other old account at the person's address, and what becomes of its rows. */
export type Neighbour = {
  readonly railsUserId: string;
  /**
   * - `address`: its row at this address goes, and nothing else of it. It was
   *   deleted already.
   * - `account`: it is the same person's and has no account here. All its rows go,
   *   and it gets a mark of its own.
   * - `nothing`: its row stays.
   */
  readonly goes: "address" | "account" | "nothing";
  /** Why the person holds, if they do. */
  readonly hold?: string | undefined;
  /** Both only for the desk's private file. */
  readonly hasAccountHere: boolean;
  readonly paysOnOldSite: boolean;
};

export function judgeNeighbour(input: {
  readonly deleted: boolean;
  readonly released: boolean;
  readonly paysOnOldSite: boolean;
  /** Its accounts here, and whether somebody asked to delete each. */
  readonly accountsHere: readonly { readonly requested: boolean }[];
  readonly answer: SharedAddressAnswer["is"] | undefined;
}): Pick<Neighbour, "goes" | "hold"> {
  if (input.deleted) return { goes: "address" };
  // They moved away and an operator opened the address again. Their row says
  // nothing about whoever has it now.
  if (input.released || input.answer === "somebody-else") return { goes: "nothing" };
  if (input.answer === undefined) return { goes: "nothing", hold: SHARED_ADDRESS_UNANSWERED };
  // An account here is more than index rows and has checks of its own. Its own
  // deletion takes all of it, this row too.
  if (input.accountsHere.length)
    return input.accountsHere.every((account) => account.requested)
      ? { goes: "nothing" }
      : { goes: "nothing", hold: SHARED_ADDRESS_NEEDS_OWN_REQUEST };
  return input.paysOnOldSite
    ? { goes: "account", hold: SHARED_ADDRESS_STILL_PAYS }
    : { goes: "account" };
}
