// What Rails logged about one account's deletions, and which of it dates an address.
//
// Rails logs a start and a completion for every deletion, by Rails id. Until late
// November 2026 a start also carried the address. It doesn't any more, on purpose.
import { createHmac } from "node:crypto";

/** Two workers can start the same deletion. Real ones are never this close. */
export const SAME_DELETION_MS = 1000;
/** Nobody comes back and is deleted again this soon. It could be a slow second worker. */
const RETURN_MS = 60_000;
/** The start names the account's own scrambled address: it was already erased. */
const SCRAMBLED = "scrambled";
/** The start names no address at all. */
const NO_ADDRESS = "none";

/** Which address a start names: its HMAC, or one of the two words above. */
export type StartAddress = { hmac: string } | typeof SCRAMBLED | typeof NO_ADDRESS;
export type DeletionStart = { time: string; address: StartAddress };
export type HeldReason = "ambiguousStarts" | "noCompletedDeletion" | "uncompletedLatestStart";
type Episode = {
  startedAt: string;
  completedAt: string;
  address: string;
  /** The last completion before this one started. */
  previousCompletion: string | null;
};
export type DeletionHistory =
  | { held: HeldReason }
  | {
      held: null;
      episodes: Episode[];
      firstStartedAt: string;
      /** The end of the first deletion: whichever of its workers completed first. */
      firstCompletedAt: string;
      lastCompletedAt: string;
    };

/** `email` is what the log line has. `hmac` is its suppression hash, if it has an address. */
export function startAddress(
  userId: string,
  email: string | null,
  hmac: string | null,
): StartAddress {
  if (hmac === null) return NO_ADDRESS;
  const scrambled = /^user_([1-9]\d*)_[0-9a-f]{8}@example\.com$/.exec(email ?? "");
  // Someone else's scrambled address is just an address that doesn't match.
  return scrambled?.[1] === userId ? SCRAMBLED : { hmac };
}
const nameOf = (address: StartAddress) => (typeof address === "string" ? address : address.hmac);
// At the same instant, the start that still had the address comes first.
const order = (start: { address: string }) => (start.address === SCRAMBLED ? 1 : 0);

/**
 * Whether a new deletion could have been ended by a worker of an earlier one. Two
 * workers often log one completion between them, and then the other could still be
 * running. That only matters once a new deletion starts, never for a single one. A
 * new start under the scrambled address doesn't matter either: it gives no date.
 */
function anotherWorkerCouldEnd(
  deletions: readonly { time: string; address: string; workers: number }[],
  finished: readonly string[],
): boolean {
  const firstStart = deletions[0]?.time ?? "";
  let workersSoFar = 0;
  for (const [index, { time, address, workers }] of deletions.entries()) {
    const previous = deletions[index - 1];
    if (previous && address !== SCRAMBLED) {
      // One from before the first logged start ended a deletion the log doesn't have.
      const done = finished.filter((at) => at > firstStart && at <= time);
      if (
        done.length < workersSoFar ||
        done.filter((at) => at > previous.time).length < previous.workers
      )
        return true;
    }
    workersSoFar += workers;
  }
  return false;
}

/** Pairs each completion with the one deletion it can have ended. */
export function deletionHistory(
  starts: readonly DeletionStart[],
  completions: readonly string[],
): DeletionHistory {
  const sorted = starts
    .map(({ time, address }) => ({ time, address: nameOf(address) }))
    .toSorted(
      (a, b) =>
        a.time.localeCompare(b.time) || order(a) - order(b) || a.address.localeCompare(b.address),
    );
  const deletions: { time: string; address: string; workers: number }[] = [];
  for (const start of sorted) {
    const last = deletions.at(-1);
    const again =
      last !== undefined &&
      Date.parse(start.time) - Date.parse(last.time) < SAME_DELETION_MS &&
      (start.address === last.address || start.address === SCRAMBLED);
    if (again) last.workers++;
    else deletions.push({ ...start, workers: 1 });
  }
  const finished = [...new Set(completions)].toSorted();
  const episodes: Episode[] = [];
  let cursor = 0;
  for (const completedAt of finished) {
    const open: typeof deletions = [];
    for (let next = deletions[cursor]; next && next.time < completedAt; next = deletions[++cursor])
      open.push(next);
    // Which of two different starts it ended can't be told, so neither has a date.
    if (open.length > 1) return { held: "ambiguousStarts" };
    const [start] = open;
    if (start)
      episodes.push({
        startedAt: start.time,
        completedAt,
        address: start.address,
        previousCompletion: finished.findLast((time) => time <= start.time) ?? null,
      });
  }
  const [first] = episodes;
  const lastCompletedAt = finished.at(-1);
  if (!first || lastCompletedAt === undefined) return { held: "noCompletedDeletion" };
  // A later try that never finished could follow a return. It holds.
  if (cursor < deletions.length) return { held: "uncompletedLatestStart" };
  if (anotherWorkerCouldEnd(deletions, finished)) return { held: "ambiguousStarts" };
  return {
    held: null,
    episodes,
    firstStartedAt: first.startedAt,
    firstCompletedAt: first.completedAt,
    lastCompletedAt,
  };
}

/**
 * The deletion that erased this address: the last one that names it. Afterwards
 * the account may only have been deleted again under its own scrambled address.
 * That run found nothing left to erase, so it doesn't move the date.
 */
export function episodeForAddress(episodes: readonly Episode[], hmac: string): Episode | null {
  const last = episodes.findLastIndex((episode) => episode.address === hmac);
  if (last === -1 || episodes.slice(last + 1).some((later) => later.address !== SCRAMBLED))
    return null;
  const erased = episodes[last];
  if (!erased) return null;
  const { previousCompletion, startedAt } = erased;
  const tooSoon =
    previousCompletion !== null &&
    episodes.slice(0, last).some((earlier) => earlier.address === hmac) &&
    Date.parse(startedAt) - Date.parse(previousCompletion) < RETURN_MS;
  return tooSoon ? null : erased;
}
/** Only these can be found by Rails id. One start with any address rules it out. */
export const namesNoAddress = (starts: readonly DeletionStart[]) =>
  starts.every((start) => start.address === NO_ADDRESS);

/** Names a Rails account in the authority file without writing its id. */
export const railsAccountHmac = (userId: string, key: string) =>
  createHmac("sha256", key).update(`rails-user:${userId}`).digest("hex");
