import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    // Keep the real PlanetScale driver in Vitest's module graph so its external
    // Client wire can be replaced without mocking the application DB facade.
    // NextAuth's extensionless Next imports need Vite transformation, as in the
    // web Auth wiring suite. This keeps its real secret selection in the test.
    server: { deps: { inline: ["drizzle-orm/planetscale-serverless", "next-auth"] } },
    include: [
      "test/workshops/**/*.test.ts",
      "test/auth/**/*.test.ts",
      "test/schema/**/*.test.ts",
      "test/content/**/*.test.ts",
      "../web/test/workshops/**/*.test.ts",
    ],
  },
});
