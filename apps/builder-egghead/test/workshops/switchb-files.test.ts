import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

/**
 * vitest.switchb.config.ts names each file of the rehearsal without Rails. A new file that
 * isn't on the list, or one on it that was renamed, would stop running without a word.
 */
const app = fileURLToPath(new URL("../../", import.meta.url));

afterEach(() => vi.unstubAllEnvs());

it("the rehearsal's list has every test in its folder, and no file that isn't there", async () => {
  // In CI the config refuses to load without them. Nothing connects here.
  vi.stubEnv("STAFF_MYSQL_TEST_URL", "unused");
  vi.stubEnv("INVITE_MYSQL_TEST_URL", "unused");
  const { default: config } = await import("../../vitest.switchb.config");
  const listed = config.test?.include ?? [];
  const folder = readdirSync(`${app}test/switchb`, { encoding: "utf8", recursive: true })
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => `test/switchb/${file}`);
  expect(folder).not.toEqual([]);
  expect(folder.filter((file) => !listed.includes(file))).toEqual([]);
  expect(listed.filter((file) => !existsSync(app + file))).toEqual([]);
});
