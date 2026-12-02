import { expect, it, vi } from "vitest";
const io = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../inngest/client", () => ({ inngest: { createFunction: io.create } }));
import {
  GRANT_RECOVERY_CRON,
  GRANT_RECOVERY_FUNCTION_ID,
} from "../../inngest/grant-configuration-recovery";
it("registers hourly recovery on the existing client with one worker and retries", async () => {
  vi.resetModules();
  await import("../../inngest/grant-configuration-recovery");
  expect(GRANT_RECOVERY_CRON).toBe("0 * * * *");
  expect(io.create).toHaveBeenCalledWith(
    expect.objectContaining({
      id: GRANT_RECOVERY_FUNCTION_ID,
      retries: 3,
      concurrency: { limit: 1 },
      onFailure: expect.any(Function),
    }),
    { cron: GRANT_RECOVERY_CRON },
    expect.any(Function),
  );
});
