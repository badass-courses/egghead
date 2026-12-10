import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);
const sdkRequire = createRequire(require.resolve("@coursebuilder/commerce/stripe-provider"));

export default defineConfig({
  resolve: { alias: { stripe: sdkRequire.resolve("stripe") } },
  test: {
    include: ["test/auth/login-only-canary.mysql.ts"],
    server: { deps: { inline: ["next-auth", "@coursebuilder/commerce"] } },
  },
});
