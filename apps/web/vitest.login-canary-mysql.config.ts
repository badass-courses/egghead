import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

const sdkRequire = createRequire(import.meta.resolve("@coursebuilder/commerce/stripe-provider"));

export default defineConfig({
  resolve: { alias: { stripe: sdkRequire.resolve("stripe") } },
  test: {
    testTimeout: 15_000,
    include: ["test/auth/login-only-canary.mysql.ts", "test/auth/old-account.mysql.ts"],
    // The first one changes the whole server's time zone while it runs.
    fileParallelism: false,
    server: { deps: { inline: ["next-auth", "@coursebuilder/commerce"] } },
  },
});
