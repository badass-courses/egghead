import { createHash } from "node:crypto";
import { InngestExecution, ServerTiming, types } from "inngest/internals";
import { expect, it, vi } from "vitest";

import { inngest } from "../../src/inngest/client";
import { stripeCustomerSubscriptionUpdated } from "../../src/inngest/stripe-subscription";
import { membershipTopic } from "../../src/subscriptions/membership-events";
import { BILLING_SIGNAL_EVENT } from "../../src/subscriptions/webhook-contract";

vi.mock(import("../../src/subscriptions/write-policy"), async (original) => ({
  ...(await original()),
  membershipDeliveryAllowed: () => true,
}));

// Inngest's own rules, on the real job: which error ends a run for good, and which one
// has the whole run tried again first. The alarm only comes once a run is over.
// (@inngest/test can't play a failed step against this version of Inngest.)
const event = {
  name: membershipTopic(BILLING_SIGNAL_EVENT),
  data: {
    stripeEvent: {
      id: "evt_synthetic",
      created: 100,
      data: { object: { id: "sub_first", customer: "cus_synthetic" } },
    },
    routing: {
      stamp: {
        eventId: "evt_synthetic",
        owner: "cb",
        basis: "customer_timeline",
        markerGeneration: 1,
        decidedAt: 1,
      },
      eventCreated: 100,
      stripeCustomerId: "cus_synthetic",
    },
    signal: { type: "charge.dispute.funds_withdrawn", objectId: "dp_synthetic" },
  },
};

/** A finished step, under the key Inngest saves it by. */
function saved(name: string, outcome: object) {
  const id = createHash("sha1").update(name).digest("hex");
  return [id, { id, ...outcome }] as const;
}

/** Inngest calls the job again with what it has saved: the plans, and for each one that
 * its step is out of tries. */
async function lastCall(plans: readonly string[]) {
  const steps = [
    saved("plan dispute cancel", {
      data: {
        status: "planned",
        disputeId: "dp_synthetic",
        disputed: "egghead",
        subscriptionIds: plans,
      },
    }),
    ...plans.map((id) =>
      saved(`cancel disputed subscription ${id}`, {
        error: { name: "Error", message: `${id} wasn't ended` },
      }),
    ),
  ];
  const execution = stripeCustomerSubscriptionUpdated["createExecution"]({
    version: InngestExecution.ExecutionVersion.V1,
    partialOptions: {
      runId: "run_synthetic",
      client: inngest,
      data: { runId: "run_synthetic", attempt: 0, event, events: [event] },
      reqArgs: [],
      headers: {},
      stepCompletionOrder: steps.map(([id]) => id),
      stepState: Object.fromEntries(steps),
      stepMode: types.StepMode.Async,
      timer: new ServerTiming.ServerTiming(),
    },
  });
  return execution.start();
}

it.each([
  ["one plan", ["sub_first"]],
  ["two plans", ["sub_first", "sub_second"]],
  ["three plans", ["sub_first", "sub_second", "sub_third"]],
])("ends the run at once, so the alarm comes, when %s couldn't be ended", async (_, plans) => {
  expect(await lastCall(plans)).toMatchObject({
    type: "function-rejected",
    retriable: false,
    error: { message: expect.stringContaining("wasn't ended") },
  });
});
