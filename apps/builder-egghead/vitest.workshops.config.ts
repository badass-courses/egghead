import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    // One worker per core is too many on a shared machine.
    maxWorkers: 4,
    minWorkers: 1,
    // Keep the real PlanetScale driver in Vitest's module graph so its external
    // Client wire can be replaced without mocking the application DB facade.
    // NextAuth's extensionless Next imports need Vite transformation, as in the
    // web Auth wiring suite. This keeps its real secret selection in the test.
    // @coursebuilder/next reads next/headers.js; inlining it lets the
    // transcription-callback suite run the real route handler outside a Next
    // request scope.
    server: {
      deps: { inline: ["drizzle-orm/planetscale-serverless", "next-auth", "@coursebuilder/next"] },
    },
    include: [
      "test/workshops/**/*.test.ts",
      "test/auth/**/*.test.ts",
      "test/schema/**/*.test.ts",
      "test/content/**/*.test.ts",
      "src/**/*.test.ts",
      "../web/test/workshops/**/*.test.ts",
    ],
  },
});
