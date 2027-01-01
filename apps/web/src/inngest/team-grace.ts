import { and, eq, sql } from "drizzle-orm";
import { Clock, Effect } from "effect";
import { sendEmail } from "../coursebuilder/email-delivery";
import { getSiteUrl } from "../coursebuilder/stripe-provider";
import { getEggheadDatabase } from "../db/adapter";
import { merchantSubscription, subscription, users } from "../db/schema";
import { subscriptionStateSchema, subscriptionGrantsAccess } from "../subscriptions/lifecycle";
import { getSubscriptionStore } from "../subscriptions/store";
import {
  TeamGrace,
  BillingUnavailable,
  GraceReadFailed,
  GraceWriteFailed,
  ReminderFailed,
  gracePhase,
  isGracePhase,
  reviewTeam,
} from "../subscriptions/team-grace";
import { teamGraceEmail } from "../subscriptions/team-grace-email";
import { graceTeam } from "../subscriptions/team-history";
import { verifyTeamRevision } from "../subscriptions/team-portal";
import { teamGraceEnabled } from "../subscriptions/write-policy";
import { getEnv } from "../env";
import { inngest } from "./client";

async function candidates() {
  return getEggheadDatabase()
    .select({
      id: subscription.id,
      fields: subscription.fields,
      stripeSubscriptionId: merchantSubscription.identifier,
    })
    .from(subscription)
    .innerJoin(
      merchantSubscription,
      eq(merchantSubscription.id, subscription.merchantSubscriptionId),
    )
    .where(
      sql`JSON_LENGTH(${subscription.fields}, '$.membershipState.assignments') > CAST(JSON_EXTRACT(${subscription.fields}, '$.membershipState.seats') AS UNSIGNED)`,
    );
}

async function remind(id: string, revision: string, day: 0 | 3 | 6, deadline: number) {
  const [row] = await getEggheadDatabase()
    .select({ fields: subscription.fields, email: users.email, name: users.name })
    .from(subscription)
    .innerJoin(
      users,
      sql`BINARY ${users.id} = JSON_UNQUOTE(JSON_EXTRACT(${subscription.fields}, '$.ownerId'))`,
    )
    .where(
      and(
        eq(subscription.id, id),
        sql`JSON_UNQUOTE(JSON_EXTRACT(${subscription.fields}, '$.membershipState.revision.id')) = ${revision}`,
      ),
    );
  if (!row || !graceTeam(row.fields)) return;
  const state = subscriptionStateSchema.parse(row.fields?.["membershipState"]);
  const now = Date.now();
  const phase = gracePhase(state, now);
  if (!isGracePhase("Remind")(phase) || phase.day !== day || phase.deadline !== deadline) return;
  await sendEmail(
    {
      from: getEnv("POSTMARK_FROM_EMAIL") ?? "egghead <no-reply@egghead.local>",
      to: row.email,
      ...teamGraceEmail(state, deadline, new URL("/team", getSiteUrl()), row.name, day, now),
    },
    {
      apiKey: getEnv("POSTMARK_API_KEY"),
      deliveryEnabled:
        process.env["EGGHEAD_TEAM_GRACE_MAIL"] === "1" && getEnv("SEND_EMAILS") === "true",
    },
  );
  await getSubscriptionStore().markReminder(id, revision, day);
}

export const sweepTeamGrace = Effect.fn("TeamGrace.sweep")(function* () {
  if (!teamGraceEnabled()) return;
  const now = yield* Clock.currentTimeMillis;
  const teams = yield* Effect.tryPromise({ try: candidates, catch: () => new GraceReadFailed() });
  yield* Effect.validate(
    teams,
    (row) =>
      Effect.gen(function* () {
        const { id, fields, stripeSubscriptionId } = row;
        if (!stripeSubscriptionId || !graceTeam(fields)) return;
        const parsed = subscriptionStateSchema.safeParse(fields?.["membershipState"]);
        if (
          !parsed.success ||
          parsed.data.ownerId !== fields?.["ownerId"] ||
          parsed.data.kind !== "team"
        )
          return;
        const state = parsed.data;
        if (!subscriptionGrantsAccess(state, now)) return;
        const verify = Effect.tryPromise({
          try: () =>
            verifyTeamRevision({
              id,
              ownerId: state.ownerId,
              stripeSubscriptionId,
              signedTestTeam: true,
            }),
          catch: () => new BillingUnavailable(),
        });
        if (!state.grace) {
          // Existing over-capacity rosters receive the full window on their first paid read.
          if (!(yield* verify)) yield* new BillingUnavailable();
          return;
        }
        yield* Effect.provideService(reviewTeam(state), TeamGrace, {
          verify: Effect.gen(function* () {
            const revision = yield* verify;
            if (!revision) return yield* new BillingUnavailable();
            return revision;
          }),
          remind: (revision, day, deadline) =>
            Effect.tryPromise({
              try: () => remind(id, revision, day, deadline),
              catch: () => new ReminderFailed(),
            }),
          enforce: (revision) =>
            Effect.tryPromise({
              try: async () => {
                await getSubscriptionStore().enforceGrace(id, revision);
              },
              catch: () => new GraceWriteFailed(),
            }),
        });
      }),
    { discard: true, concurrency: 2 },
  );
});

export const teamGraceSweep = inngest.createFunction(
  {
    id: "team-seat-grace",
    retries: 3,
    concurrency: { limit: 1 },
  },
  { cron: "0-55/5,59 * * * *" },
  async ({ step }) =>
    step.run("review-team-seats", async () => {
      await Effect.runPromise(sweepTeamGrace());
      return { completed: true };
    }),
);
