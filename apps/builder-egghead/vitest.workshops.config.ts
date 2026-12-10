import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    // Keep the real PlanetScale driver in Vitest's module graph so its external
    // Client wire can be replaced without mocking the application DB facade.
    server: { deps: { inline: ["drizzle-orm/planetscale-serverless"] } },
    include: [
      "test/workshops/**/*.test.ts",
      "test/auth/**/*.test.ts",
      "test/schema/**/*.test.ts",
      "test/content/**/*.test.ts",
      "../web/test/workshops/**/*.test.ts",
    ],
  },
});
