import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveAuthSecret } from "../apps/web/src/coursebuilder/auth-secret";
import { createAuthJsAdapter } from "../apps/web/src/server/auth-js-adapter";
import { formResolver } from "../apps/builder-egghead/src/utils/form-resolver";
import { z } from "zod";

assert.equal(resolveAuthSecret(undefined, "local"), "local-dev-only-egghead-phase-0");
assert.equal(resolveAuthSecret("configured-secret", "beta"), "configured-secret");
assert.equal(resolveAuthSecret(undefined, "beta"), undefined);
assert.equal(resolveAuthSecret(undefined, "production"), undefined);

const operations: string[] = [];
const adapter = createAuthJsAdapter({
  getAccount: () => ({
    userId: "synthetic-user",
    type: "oauth",
    provider: "synthetic",
    providerAccountId: "synthetic-account",
    token_type: "Bearer",
    expires_at: null,
  }),
  linkAccount: () => {
    operations.push("link");
  },
  unlinkAccount: () => {
    operations.push("unlink");
  },
  deleteSession: () => {
    operations.push("delete-session");
  },
});
assert.equal(typeof adapter.getAccount, "function");
assert.equal(typeof adapter.linkAccount, "function");
assert.equal(typeof adapter.unlinkAccount, "function");
assert.equal(typeof adapter.deleteSession, "function");
const account = await adapter.getAccount?.("synthetic-account", "synthetic");
assert.ok(account);
assert.equal(account.token_type, "bearer");
assert.equal(Object.hasOwn(account, "expires_at"), false);
await adapter.linkAccount?.(account);
await adapter.unlinkAccount?.(account);
await adapter.deleteSession?.("synthetic-session");
assert.deepEqual(operations, ["link", "unlink", "delete-session"]);
const resolver = formResolver(
  z.object({
    title: z.string().min(2),
    amount: z.coerce.number().positive(),
    enabled: z.boolean().default(true),
  }),
);
const resolverOptions = { fields: {}, shouldUseNativeValidation: false };
const valid = await resolver(
  { title: "Membership", amount: 25, enabled: true },
  undefined,
  resolverOptions,
);
assert.deepEqual(valid.errors, {});
const invalid = await resolver(
  { title: "", amount: -1, enabled: true },
  undefined,
  resolverOptions,
);
assert.ok(invalid.errors.title && invalid.errors.amount);
// One Next version everywhere. @coursebuilder/next peers on an exact version, so
// a stale override would install a second Next beside the apps' own.
const rootFile = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const nextPins = z.object({
  dependencies: z.object({ next: z.string(), "@next/mdx": z.string().optional() }),
});
const web = nextPins.parse(JSON.parse(rootFile("apps/web/package.json"))).dependencies;
const builder = nextPins.parse(
  JSON.parse(rootFile("apps/builder-egghead/package.json")),
).dependencies;
const override = /^ {2}"@coursebuilder\/next>next": "([^"]+)"$/m.exec(
  rootFile("pnpm-workspace.yaml"),
);
assert.match(web.next, /^\d+\.\d+\.\d+$/, "apps/web pins one exact next version");
assert.deepEqual(
  {
    "apps/builder-egghead next": builder.next,
    "apps/builder-egghead @next/mdx": builder["@next/mdx"],
    "pnpm-workspace.yaml @coursebuilder/next>next": override?.[1],
  },
  {
    "apps/builder-egghead next": web.next,
    "apps/builder-egghead @next/mdx": web.next,
    "pnpm-workspace.yaml @coursebuilder/next>next": web.next,
  },
  "every next pin must equal apps/web's; change them together",
);
console.log(`Next ${web.next} is pinned the same in both apps and the workspace override`);
// One Auth.js everywhere, for the same reason: these two packages ask for an
// exact older copy.
const authPins = z.object({
  dependencies: z.object({ "next-auth": z.string(), "@auth/core": z.string() }),
});
const authPinsOf = (file: string) => {
  const { dependencies } = authPins.parse(JSON.parse(rootFile(file)));
  return { nextAuth: dependencies["next-auth"], core: dependencies["@auth/core"] };
};
const workspaceOverride = (name: string) =>
  rootFile("pnpm-workspace.yaml")
    .split("\n")
    .find((line) => line.startsWith(`  "${name}": `))
    ?.split('"')[3];
const webAuth = authPinsOf("apps/web/package.json");
assert.deepEqual(
  {
    builder: authPinsOf("apps/builder-egghead/package.json"),
    override: {
      nextAuth: workspaceOverride("@coursebuilder/next>next-auth"),
      core: workspaceOverride("@coursebuilder/ui>@auth/core"),
    },
  },
  { builder: webAuth, override: webAuth },
  "every next-auth and @auth/core pin must equal apps/web's; change them together",
);
// The pins alone don't show it: any other package may ask for its own older
// version. This proves exactly one version, not one installed copy.
const lockedVersions = (name: string) => {
  const versions = rootFile("pnpm-lock.yaml")
    .split("\n")
    .map((line) => /^ {2}'?((?:@[^/]+\/)?[^@'/]+)@([^(':]+)['(:]/.exec(line))
    .flatMap((match) => (match?.[1] === name && match[2] ? [match[2]] : []));
  return [...new Set(versions)];
};
assert.deepEqual(
  { nextAuth: lockedVersions("next-auth"), core: lockedVersions("@auth/core") },
  { nextAuth: [webAuth.nextAuth], core: [webAuth.core] },
  "pnpm-lock.yaml must hold exactly one version of next-auth and one of @auth/core",
);
console.log(
  `Exactly one version of each: next-auth ${webAuth.nextAuth}, @auth/core ${webAuth.core}`,
);
console.log("CourseBuilder v3 auth and form boundaries passed (offline)");
