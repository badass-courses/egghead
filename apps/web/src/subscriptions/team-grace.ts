import { Clock, Context, Data, DateTime, Effect, Match } from "effect";
import {
  subscriptionGrantsAccess,
  subscriptionNeedsCapacityReview,
  type SubscriptionState,
} from "./lifecycle";

export const DAY = 86_400_000;
const pacific = "America/Los_Angeles";
const cutoffDate = new Intl.DateTimeFormat("en-US", {
  timeZone: pacific,
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const cutoffTime = new Intl.DateTimeFormat("en-US", {
  timeZone: pacific,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

export function graceDeadline(start: number) {
  return DateTime.makeZonedUnsafe(start, { timeZone: pacific }).pipe(
    DateTime.setParts({ hour: 23, minute: 59, second: 0, millisecond: 0 }),
    DateTime.add({ days: 7 }),
    DateTime.toEpochMillis,
  );
}

export function finalReminderOpening(deadline: number, now: number) {
  const today = DateTime.makeZonedUnsafe(now, { timeZone: pacific });
  const tomorrow = DateTime.toEpochMillis(DateTime.add(today, { days: 1 }));
  const date = cutoffDate.format(deadline);
  if (date === cutoffDate.format(now)) return "Today is the last day to choose who keeps access.";
  if (date === cutoffDate.format(tomorrow))
    return "You have until tomorrow to choose who keeps access.";
  return "This is your final reminder to choose who keeps access.";
}

export function formatGraceDeadline(deadline: number) {
  return cutoffDate.format(deadline) + " at " + cutoffTime.format(deadline) + " PT";
}

export function trackGrace(state: SubscriptionState, now: number): SubscriptionState {
  if (!subscriptionNeedsCapacityReview(state)) {
    const { grace: _grace, ...clear } = state;
    return clear;
  }
  if (state.grace || !subscriptionGrantsAccess(state, now)) return state;
  return { ...state, grace: { startedAt: now, notified: -1 } };
}

type Phase = Data.TaggedEnum<{
  Waiting: {};
  Remind: { day: 0 | 3 | 6; deadline: number };
  Enforce: {};
}>;
const Phase = Data.taggedEnum<Phase>();
export const isGracePhase = Phase.$is;

export function gracePhase(state: SubscriptionState, now: number): Phase {
  if (
    state.kind !== "team" ||
    !state.grace ||
    !subscriptionNeedsCapacityReview(state) ||
    !subscriptionGrantsAccess(state, now)
  )
    return Phase.Waiting();
  const { startedAt, notified } = state.grace;
  const deadline = graceDeadline(startedAt);
  if (now >= deadline) return Phase.Enforce();
  const day = now >= startedAt + 6 * DAY ? 6 : now >= startedAt + 3 * DAY ? 3 : 0;
  return notified < day ? Phase.Remind({ day, deadline }) : Phase.Waiting();
}

export function retainedByActivity(
  state: SubscriptionState,
  completed: ReadonlyMap<string, number>,
) {
  const activity = (id: string) => (id === state.ownerId ? Infinity : (completed.get(id) ?? -1));
  return state.assignments
    .toSorted(
      (a, b) =>
        activity(b.userId) - activity(a.userId) ||
        a.assignedAt - b.assignedAt ||
        (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0),
    )
    .slice(0, state.seats)
    .map(({ userId }) => userId);
}

export class BillingUnavailable extends Data.TaggedError("BillingUnavailable")<{}> {}
export class GraceReadFailed extends Data.TaggedError("GraceReadFailed")<{}> {}
export class GraceWriteFailed extends Data.TaggedError("GraceWriteFailed")<{}> {}
export class ReminderFailed extends Data.TaggedError("ReminderFailed")<{}> {}

export class TeamGrace extends Context.Service<
  TeamGrace,
  {
    verify: Effect.Effect<string, BillingUnavailable>;
    remind: (
      revision: string,
      day: 0 | 3 | 6,
      deadline: number,
    ) => Effect.Effect<void, ReminderFailed>;
    enforce: (revision: string) => Effect.Effect<void, GraceWriteFailed>;
  }
>()("@egghead/subscriptions/TeamGrace") {}

export const reviewTeam = Effect.fn("TeamGrace.review")(function* (state: SubscriptionState) {
  const now = yield* Clock.currentTimeMillis;
  const effects = yield* TeamGrace;
  yield* Match.value(gracePhase(state, now)).pipe(
    Match.tagsExhaustive({
      Waiting: () => Effect.void,
      Remind: ({ day, deadline }) =>
        Effect.gen(function* () {
          const revision = yield* effects.verify;
          yield* effects.remind(revision, day, deadline);
        }),
      Enforce: () =>
        Effect.gen(function* () {
          const revision = yield* effects.verify;
          yield* effects.enforce(revision);
        }),
    }),
  );
});
