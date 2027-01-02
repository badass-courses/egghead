import { beforeEach, expect, it, vi } from "vitest";

const react = vi.hoisted(() => ({ effects: new Array<() => unknown>() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (run: () => unknown) => void react.effects.push(run),
}));

const setProperty = vi.fn();
const reload = vi.fn();
const events = ["pagehide", "pageshow"] as const;
/** What happened to the page, in order. */
const done: string[] = [];

beforeEach(() => {
  vi.resetModules();
  react.effects.length = 0;
  done.length = 0;
  setProperty.mockReset().mockImplementation((...to: string[]) => done.push(to.join(" ")));
  reload.mockReset().mockImplementation(() => done.push("reload"));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { reload } }));
  vi.stubGlobal("document", { body: { style: { setProperty } } });
});

/** A document in which the component is shown, as often as given. */
async function shown(times = 1) {
  const { NotKept } = await import("../../src/app/not-kept");
  const stops = Array.from({ length: times }, () => {
    expect(NotKept()).toBeNull();
    return react.effects.pop()?.();
  });
  return stops;
}
const browser = (type: (typeof events)[number], persisted: boolean) =>
  window.dispatchEvent(Object.assign(new Event(type), { persisted }));

it("the page is hidden before the browser keeps it, and loaded again when it comes back", async () => {
  await shown();
  browser("pagehide", true);
  expect(done).toEqual(["display none important"]);
  done.length = 0;
  browser("pageshow", true);
  expect(done).toEqual(["display none important", "reload"]);
});

it("a page that is loaded, or left for good, is left alone", async () => {
  await shown();
  browser("pageshow", false);
  browser("pagehide", false);
  expect(done).toEqual([]);
});

it("it holds for the rest of the document's life, and once is enough", async () => {
  // Shown, gone and shown again, on two pages.
  const stops = await shown(3);
  expect(stops).toEqual([undefined, undefined, undefined]);
  browser("pageshow", true);
  expect(reload).toHaveBeenCalledOnce();
});

it("after a sign-out it is hidden and loaded again at once", async () => {
  const { dropPersonalPages } = await import("../../src/app/not-kept");
  await shown();
  dropPersonalPages();
  expect(done).toEqual(["display none important", "reload"]);
});

it("a document without such a page is never touched", async () => {
  const { dropPersonalPages } = await import("../../src/app/not-kept");
  for (const type of events) browser(type, true);
  dropPersonalPages();
  expect(done).toEqual([]);
});
