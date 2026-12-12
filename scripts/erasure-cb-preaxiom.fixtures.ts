import { suppressionHmac } from "@egghead/core/erasure-suppression";
import {
  buildPlan,
  type Snapshot,
  type Column,
  type RailsFacts,
  type StripeEvidence,
} from "./erasure-cb-model";

export const subscriptionStatusCases: readonly {
  name: string;
  top: string | null;
  fields: string | null;
  reason: "stripe_unknown" | "paid" | null;
}[] = [
  {
    name: "null top cannot inherit terminal JSON",
    top: null,
    fields: '{"status":"canceled"}',
    reason: "stripe_unknown",
  },
  {
    name: "terminal top cannot mask unknown JSON",
    top: "canceled",
    fields: '{"status":"unknown"}',
    reason: "stripe_unknown",
  },
  {
    name: "terminal top cannot mask numeric JSON",
    top: "canceled",
    fields: '{"status":0}',
    reason: "stripe_unknown",
  },
  {
    name: "terminal top cannot mask blank JSON",
    top: "canceled",
    fields: '{"status":""}',
    reason: "stripe_unknown",
  },
  {
    name: "terminal top cannot mask null JSON status",
    top: "canceled",
    fields: '{"status":null}',
    reason: "stripe_unknown",
  },
  {
    name: "different terminal statuses disagree",
    top: "canceled",
    fields: '{"status":"incomplete_expired"}',
    reason: "stripe_unknown",
  },
  {
    name: "equal canceled statuses clear",
    top: "canceled",
    fields: '{"status":"canceled"}',
    reason: null,
  },
  {
    name: "equal expired statuses clear",
    top: "incomplete_expired",
    fields: '{"status":"incomplete_expired"}',
    reason: null,
  },
  {
    name: "terminal top cannot mask live JSON",
    top: "canceled",
    fields: '{"status":"active"}',
    reason: "paid",
  },
  {
    name: "live top with terminal JSON is paid",
    top: "active",
    fields: '{"status":"canceled"}',
    reason: "paid",
  },
  { name: "absent JSON status clears terminal top", top: "canceled", fields: "{}", reason: null },
  { name: "SQL NULL fields has no JSON status", top: "canceled", fields: null, reason: null },
  {
    name: "invalid top cannot inherit terminal JSON",
    top: "unknown",
    fields: '{"status":"canceled"}',
    reason: "stripe_unknown",
  },
];

const key = "synthetic-pre-axiom-key";
export async function fixture() {
  const hmac = await suppressionHmac("preaxiom@example.invalid", key);
  const snapshot: Snapshot = {
    egghead_User: [
      {
        id: "synthetic",
        email: "preaxiom@example.invalid",
        name: null,
        emailVerified: null,
        createdAt: "2020-01-01T00:00:00Z",
        legacyRailsUserId: "17",
        fields: JSON.stringify({ legacyRailsUserId: "17" }),
      },
    ],
    egghead_ErasureSuppression: [{ hmac, liftedAt: null }],
  };
  const facts: RailsFacts = {
    erasureAt: null,
    userCreatedAt: null,
    lastSignInAt: null,
    customerIds: [],
    subscriptions: [],
    purchases: [],
    coverage: "complete",
    preAxiomReadComplete: true,
    preAxiomUnresolvedBindings: 0,
    preAxiomLiveSubscriptions: 0,
    resolvedRailsUserId: "17",
    preAxiomBindings: [
      {
        railsUserId: "17",
        optOutSource: "login",
        scrambled: true,
        namesClear: true,
        canContact: false,
        otherLiveUsers: 0,
      },
    ],
  };
  const stripe: StripeEvidence = new Map([
    ["synthetic", { live: 0, latest: 0, complete: true, openDisputes: 0 }],
  ]);
  return { hmac, snapshot, facts, stripe };
}
export async function planFixture(
  input: Awaited<ReturnType<typeof fixture>>,
  suppressionKey = key,
) {
  const columns: Column[] = Object.entries(input.snapshot).flatMap(([table, rows]) =>
    [...new Set(rows.flatMap((row) => Object.keys(row)))].map((column) => ({
      table,
      column,
      dataType: column === "fields" ? "json" : "varchar",
      primary:
        column ===
        (table === "egghead_ResourceProgress"
          ? "resourceId"
          : table === "egghead_ErasureSuppression"
            ? "hmac"
            : "id"),
    })),
  );
  return buildPlan({
    snapshot: input.snapshot,
    columns,
    key: suppressionKey,
    asOf: Date.parse("2026-12-10T18:00:00Z"),
    stripe: input.stripe,
    rails: new Map([[input.hmac, input.facts]]),
  });
}
