import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const lifecycle = await readFile(
  new URL("../apps/web/src/inngest/stripe-subscription.ts", import.meta.url),
  "utf8",
);
const teamActions = await readFile(
  new URL("../apps/web/src/app/team/actions.ts", import.meta.url),
  "utf8",
);
assert.equal(
  /syncStripeSubscriptionEntitlement|teamSeat\s*:/.test(lifecycle),
  false,
  "Webhook callers must submit billing snapshots, not choose grant identity",
);
assert.equal(
  /getTeamStripeState|currentPeriodEnd\s*:/.test(teamActions),
  false,
  "Seat commands must use stored billing state, not caller-supplied access facts",
);

const checkoutAction = await readFile(
  new URL("../apps/web/src/app/pricing/actions.ts", import.meta.url),
  "utf8",
);
assert.equal(
  /drizzle-orm|StripePaymentAdapter|stripe\.checkout|reserveSubscriptionCheckout/.test(
    checkoutAction,
  ),
  false,
  "The pricing action must delegate checkout to the subscription capability",
);

// Individual sales never enable team mutations. Each team command requires the narrower gate.
const teamPage =
  (await readFile(new URL("../apps/web/src/app/team/page.tsx", import.meta.url), "utf8")) +
  (await readFile(
    new URL("../apps/web/src/app/team/invite/[token]/page.tsx", import.meta.url),
    "utf8",
  ));
const exportedActions =
  teamActions.match(/export async function \w+\([^)]*\)[^{]*\{\n\s*\S+/g) ?? [];
assert.ok(exportedActions.length >= 5, "found the /team server actions");
for (const action of exportedActions)
  assert.match(
    action,
    /assertTeamWritesAllowed\(\);$/,
    `Every /team action must open with the membership write gate: ${action.split("(")[0]}`,
  );
assert.equal(
  /assertLocalDockerDatabaseUrl|commerceWritesAreAllowed/.test(teamActions + teamPage),
  false,
);
assert.match(teamPage, /teamWritesAllowed\(\)/, "/team forms follow the membership gate");
console.log("Subscription boundary checks passed.");

// Team handover (S5 review r1 R6): its writer is reachable only through the
// handover store, and its allowlist only through that writer.
{
  const { readdir } = await import("node:fs/promises");
  const source = new URL("../apps/web/src/", import.meta.url);
  const files = (await readdir(source, { recursive: true })).filter(
    (file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file),
  );
  const users = async (pattern: RegExp) =>
    (
      await Promise.all(
        files.map(async (file) =>
          pattern.test(await readFile(new URL(file, source), "utf8")) ? [file] : [],
        ),
      )
    )
      .flat()
      .toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(
    await users(/getHandoverDatabase\(/),
    ["subscriptions/database.ts", "subscriptions/handover-store.ts"],
    "Only the handover store may open the handover writer",
  );
  assert.deepEqual(
    await users(/from "\.\/handover-statements"/),
    ["subscriptions/database.ts"],
    "Only the handover writer may load the handover allowlist",
  );
}
