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
// Team handover (S5 review r1 R6, r2 F-b): its writer is reachable only through
// the handover store, and its allowlist only through that writer. Every import
// relative specifier is resolved (the repo has no path aliases; any extension), so
// `../subscriptions/handover-statements` counts the same as `./handover-statements`.
{
  const { readdir } = await import("node:fs/promises");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const self = "scripts/subscription-boundaries.ts";
  const listed = await Promise.all(
    ["apps/web/src", "scripts"].map(async (root) =>
      (await readdir(path.join(repo, root), { recursive: true })).map((file) =>
        path.join(root, file),
      ),
    ),
  );
  const files = listed
    .flat()
    .filter(
      (file) =>
        /\.[cm]?tsx?$/.test(file) &&
        !/\.test\.tsx?$|\.integration\.ts$/.test(file) &&
        !file.split(path.sep).some((part) => part.startsWith(".") || part === "node_modules") &&
        file !== self,
    );
  const sources = await Promise.all(
    files.map(async (file) => ({
      file,
      // Comments may name the writer; only code counts.
      code: (await readFile(path.join(repo, file), "utf8"))
        .replaceAll(/\/\*[\s\S]*?\*\//g, "")
        .replaceAll(/^\s*\/\/.*$/gm, ""),
    })),
  );
  const resolve = (file: string, specifier: string) => {
    const target = specifier.startsWith(".") ? path.join(path.dirname(file), specifier) : specifier;
    return target.replace(/\.[cm]?[jt]sx?$/, "");
  };
  const importersOf = (target: string) =>
    sources
      .filter(({ file, code }) =>
        [...code.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].some(
          (match) => match[1] !== undefined && resolve(file, match[1]) === target,
        ),
      )
      .map(({ file }) => file)
      .toSorted((a, b) => a.localeCompare(b));
  const naming = (identifier: RegExp) =>
    sources
      .filter(({ code }) => identifier.test(code))
      .map(({ file }) => file)
      .toSorted((a, b) => a.localeCompare(b));
  assert.deepEqual(
    importersOf("apps/web/src/subscriptions/handover-statements"),
    ["apps/web/src/subscriptions/database.ts"],
    "Only the handover writer may load the handover allowlist",
  );
  assert.deepEqual(
    naming(/\bgetHandoverDatabase\b/),
    ["apps/web/src/subscriptions/database.ts", "apps/web/src/subscriptions/handover-store.ts"],
    "Only the handover store may open the handover writer",
  );
  // The S5 runner's entry is the one importer (chunk 3); its composition, loop
  // and facts take the store as a dependency and never import it.
  assert.deepEqual(
    importersOf("apps/web/src/subscriptions/handover-store"),
    ["scripts/team-handover-run.ts"],
    "Only the S5 runner's entry reaches the handover store",
  );
  // Nothing in the web app imports the runner's read-back: it is the runner's.
  assert.deepEqual(
    importersOf("apps/web/src/subscriptions/handover-readback"),
    ["scripts/team-handover-run.ts"],
    "Only the S5 runner's entry reads a handover back",
  );
}

console.log("Subscription boundary checks passed.");
