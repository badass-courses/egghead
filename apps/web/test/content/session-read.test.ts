import { afterEach, expect, it, vi } from "vitest";
import {
  keepUnreadSession,
  noteSessionReadFailed,
  sessionReadFailed,
  watchSessionRead,
} from "../../src/coursebuilder/session-read";

afterEach(() => vi.restoreAllMocks());

/** Two watched reads that are open together. Both have begun before either fails or ends. */
async function together(first: "fails" | "nobody") {
  const waiting: (() => void)[] = [];
  const pause = () => new Promise<void>((resolve) => waiting.push(resolve));
  const goOn = async () => {
    for (const resume of waiting.splice(0)) resume();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const read = (kind: "fails" | "nobody") =>
    watchSessionRead(async () => {
      await pause();
      if (kind === "fails") noteSessionReadFailed();
      await pause();
      return null;
    });
  const both = Promise.all([read(first), read(first === "fails" ? "nobody" : "fails")]);
  await goOn();
  await goOn();
  return (await both).map((answer) => answer.failed);
}

it("keeps two reads apart that run at the same time, whichever began first", async () => {
  expect(await together("fails")).toEqual([true, false]);
  expect(await together("nobody")).toEqual([false, true]);
});

it("a failure outside the watched call isn't its own", async () => {
  noteSessionReadFailed();
  expect(await watchSessionRead(async () => null)).toEqual({ value: null, failed: false });
});

it.each([400, 429, 500])("a refusal keeps its status after a failed read: %s", async (status) => {
  const ask = keepUnreadSession(async (_request: string) => {
    noteSessionReadFailed();
    return Response.json(null, { status });
  });
  expect((await ask("session")).status).toBe(status);
});

it("a console that can't write stops nothing, and the failure is still noted", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {
    throw new Error("closed");
  });
  const read = watchSessionRead(async () => sessionReadFailed("database"));
  expect(await read).toEqual({ value: undefined, failed: true });
});
