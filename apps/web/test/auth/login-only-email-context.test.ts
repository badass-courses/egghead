import { afterEach, expect, it, vi } from "vitest";
import {
  scheduleLoginOnlyEmail,
  LOGIN_ONLY_EMAIL_FAILURE,
} from "../../src/coursebuilder/login-only-email";
import {
  startLoginOnlyResponseFloor,
  LOGIN_ONLY_RESPONSE_FLOOR_MS,
  LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED,
} from "../../src/coursebuilder/login-only-response-floor";

afterEach(() => vi.restoreAllMocks());

it("real Next after without request context fails loudly and never sends inline", async () => {
  // No next/server mock: exercise the installed Next work-store requirement.
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const send = vi.fn(async () => {});
  scheduleLoginOnlyEmail(send);
  await Promise.resolve();
  expect(send).not.toHaveBeenCalled();
  expect(error.mock.calls).toEqual([[LOGIN_ONLY_EMAIL_FAILURE]]);
});

it("the response floor uses monotonic time, not the wall clock", async () => {
  vi.spyOn(Date, "now").mockReturnValue(-1);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const start = performance.now();
  await startLoginOnlyResponseFloor()();
  expect(performance.now() - start).toBeGreaterThanOrEqual(LOGIN_ONLY_RESPONSE_FLOOR_MS);
  expect(error).not.toHaveBeenCalled();
});

it("overrunning request work emits one fixed line without private details", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValue(1000);
  await startLoginOnlyResponseFloor()();
  expect(error.mock.calls).toEqual([[LOGIN_ONLY_RESPONSE_FLOOR_EXCEEDED]]);
});
