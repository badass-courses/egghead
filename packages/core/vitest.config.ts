import { defineConfig } from "vitest/config";

// One worker per core is too many on a shared machine.
export default defineConfig({ test: { maxWorkers: 4, minWorkers: 1 } });
