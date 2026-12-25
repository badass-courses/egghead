import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";

// Stripe is the published commerce SDK's dependency, not a new app dependency.
const sdkRequire = createRequire(import.meta.resolve("@coursebuilder/commerce/stripe-provider"));

// NextAuth's published ESM imports extensionless Next subpaths. Next resolves
// those in production; the test runner must transform that package too so it
// uses Next's real modules and our external request-context boundary.
export default defineConfig({
  resolve: { alias: { stripe: sdkRequire.resolve("stripe") } },
  test: {
    testTimeout: 15_000,
    include: [
      "test/auth/erasure-production-wiring.test.ts",
      "test/auth/login-only-canary.test.ts",
      "test/auth/login-only-email-context.test.ts",
      "test/auth/github-callback.test.ts",
      "test/auth/github-sign-in.test.ts",
    ],
    server: { deps: { inline: ["next-auth", "@coursebuilder/commerce"] } },
  },
});
