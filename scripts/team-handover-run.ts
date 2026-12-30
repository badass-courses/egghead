// Team seats S5 runner entry: `pnpm team:handover -- --canary 0 --teams <path> ...`
// (s5-runner-scoping.svx). Wires the real Stripe, Rails, database and alert
// path into `team-handover-runner.ts`. The only importer of the handover store
// (scripts/subscription-boundaries.ts pins that).
//
// Environment, leased by the operator (never printed):
//   HANDOVER_STRIPE_KEY        restricted key: the reads in team-handover-stripe.ts
//                              plus customer write (metadata only is sent)
//   HANDOVER_RAILS_READER_URL  Rails read-only Postgres URL (the export's reader)
//   HANDOVER_RAILS_CA          its CA certificate path
//   DATABASE_URL, EGGHEAD_RUNTIME and the membership writer's settings, as for
//   the web app's handover writer.
//   HANDOVER_READER_USER_SHA256  sha256 of the reader account's CURRENT_USER(),
//                              leased with DATABASE_URL (item 16); the read-backs
//                              refuse to run on any other account
import { mkdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { hostSha256 } from "../apps/web/src/access/rails-access-delta-plan";
import { closeEggheadDatabase, getEggheadDatabase } from "../apps/web/src/db/adapter";
import { closeSubscriptionPools } from "../apps/web/src/subscriptions/database";
import { assertDatabaseUrlForRuntime } from "../apps/web/src/db/local-docker";
import { reportSubscriptionAlert } from "../apps/web/src/subscriptions/alerts";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import {
  countMapRows,
  countWithoutAccount,
  readAdoptedPeriodEnd,
  readConnectionUser,
  readPeopleSinceMove,
  readRoster,
  readBackHandover,
  readBackRelease,
  readRestorationSet,
} from "../apps/web/src/subscriptions/handover-readback";
import { getHandoverStore } from "../apps/web/src/subscriptions/handover-store";
import { sweepOverCapacity } from "../apps/web/src/subscriptions/over-capacity-sweep";
import { strictPaidThroughRule } from "../apps/web/src/subscriptions/ownership/access-rule";
import { suggestedOwnershipPolicy } from "../apps/web/src/subscriptions/ownership/machine";
import { PRO_PRODUCT } from "../apps/web/src/subscriptions/public-offer";
import {
  membershipWritesAllowed,
  teamWritesAllowed,
} from "../apps/web/src/subscriptions/write-policy";
import type { Candidate } from "./team-handover-facts";
import {
  acquireRunLock,
  acquireRunnerLock,
  fileRunStore,
  listRunRecords,
} from "./team-handover-loop";
import { runnerPreconditions } from "./team-handover-preconditions";
import { readRailsFacts } from "./team-handover-rails";
import { closingAfter, EXIT, parseRunnerArgs, runRunner } from "./team-handover-runner";
import { createRunnerStripe } from "./team-handover-stripe";

const mapRows = z.tuple([
  z.array(
    z.object({
      stripeSubscriptionId: z.string().regex(/^sub_[A-Za-z0-9_]+$/),
      sourceId: z.string().regex(/^[1-9]\d*$/),
    }),
  ),
  z.unknown(),
]);
const customerOf = z.object({
  customer: z.union([z.string(), z.object({ id: z.string() }).passthrough()]),
});

/** CourseBuilder's clock, epoch seconds. */
const now = () => Math.floor(Date.now() / 1000);

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

async function main() {
  const args = parseRunnerArgs(process.argv.slice(2), process.env["HANDOVER_RUNNER_ROOT"]);
  if ("error" in args) {
    console.error(args.error);
    return EXIT.usage;
  }
  const stripe = createRunnerStripe(required("HANDOVER_STRIPE_KEY"));
  const railsUrl = required("HANDOVER_RAILS_READER_URL");
  const railsCa = required("HANDOVER_RAILS_CA");
  const safety = assertDatabaseUrlForRuntime();
  const db = getEggheadDatabase();
  const store = getHandoverStore();
  if (!args.listOnly) await mkdir(args.state, { recursive: true, mode: 0o700 });
  return runRunner(args, {
    now,
    sleepUntil: async (at) => {
      const wait = at * 1000 - Date.now();
      if (wait > 0) await sleep(wait);
    },
    policy: (accessReadSide) =>
      suggestedOwnershipPolicy({
        cbAccessRule: strictPaidThroughRule,
        accessReadSide,
        cbMembershipWritesAllowed: membershipWritesAllowed(),
      }),
    writesAllowed: () => ({ membership: membershipWritesAllowed(), team: teamWritesAllowed() }),
    preconditions: runnerPreconditions({
      target: { hostSha256: hostSha256(safety.host), database: safety.database },
      read: (file) => readFile(file, "utf8"),
    }),
    sweep: () => sweepOverCapacity(db),
    teamList: (file) => readFile(file, "utf8"),
    candidates: async (stripeSubscriptionIds) => {
      // The map also has one-person plans, so only the named ones are read.
      const wanted = new Set(stripeSubscriptionIds);
      const [every] = mapRows.parse(
        await db.execute(
          sql`SELECT stripeSubscriptionId, sourceId FROM GrantSubscriptionMap ORDER BY stripeSubscriptionId`,
        ),
      );
      const rows = every.filter((row) => wanted.has(row.stripeSubscriptionId));
      const mapped = new Set(rows.map((row) => row.stripeSubscriptionId));
      // One at a time: Stripe's rate limit is shared.
      const found = await mapInOrder(rows, async (row): Promise<Candidate | null> => {
        try {
          const parsed = customerOf.parse(await stripe.subscription(row.stripeSubscriptionId));
          const customerId =
            typeof parsed.customer === "string" ? parsed.customer : parsed.customer.id;
          if (!/^cus_[A-Za-z0-9_]+$/.test(customerId)) return null;
          return {
            customerId,
            stripeSubscriptionId: row.stripeSubscriptionId,
            railsSourceId: row.sourceId,
            productId: PRO_PRODUCT,
          };
        } catch {
          return null;
        }
      });
      const candidates = found.filter((entry): entry is Candidate => entry !== null);
      return {
        candidates,
        unreadable: found.length - candidates.length,
        unmapped: stripeSubscriptionIds.filter((id) => !mapped.has(id)),
      };
    },
    facts: {
      stripe,
      rails: (stripeSubscriptionIds) =>
        readRailsFacts({ url: railsUrl, certificate: railsCa, stripeSubscriptionIds }),
      roster: (railsSourceId) => readRoster(railsSourceId),
      withoutAccount: (railsUserIds) => countWithoutAccount(railsUserIds),
      now,
    },
    writeMarker: (effect) => stripe.writeMarker(effect),
    store,
    readBack: (stripeSubscriptionId) => readBackHandover(stripeSubscriptionId),
    readBackRelease: (stripeSubscriptionId, expected) =>
      readBackRelease(stripeSubscriptionId, expected),
    peopleSinceMove: (stripeSubscriptionId) => readPeopleSinceMove(stripeSubscriptionId),
    restorationSet: (stripeSubscriptionId) => readRestorationSet(stripeSubscriptionId),
    mapRowsFor: (stripeSubscriptionIds) => countMapRows(stripeSubscriptionIds),
    renewal: {
      paidInvoicesSince: (stripeSubscriptionId, since) =>
        stripe.paidInvoicesSince(stripeSubscriptionId, since),
      rowPeriodEnd: (stripeSubscriptionId) => readAdoptedPeriodEnd(stripeSubscriptionId),
    },
    runStore: (customerId) => fileRunStore(args.state, customerId),
    lock: (customerId) => acquireRunLock(args.state, customerId),
    runnerLock: () => acquireRunnerLock(args.state),
    runRecords: () => listRunRecords(args.state),
    // Lockjaw leases the pin with DATABASE_URL; a local Docker rehearsal has one account.
    readerCheck:
      safety.runtime === "local" ? "local" : { pin: process.env["HANDOVER_READER_USER_SHA256"] },
    connectionUsers: async () => {
      const [reader, writer] = await Promise.all([readConnectionUser(), store.currentUser()]);
      return { reader, writer };
    },
    alert: reportSubscriptionAlert,
    print: (line) => console.log(line),
  });
}

// Both pools close on every path, the reader's and the handover writer's (PR 189 M9).
process.exitCode = await closingAfter(main, async () => {
  await Promise.allSettled([closeEggheadDatabase(), closeSubscriptionPools()]);
});
