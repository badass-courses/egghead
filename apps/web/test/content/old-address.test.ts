import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  open: vi.fn(),
  execute: vi.fn(),
  end: vi.fn(),
  cacheLife: vi.fn(),
}));
vi.mock("next/cache", () => ({ cacheLife: io.cacheLife, cacheTag: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({ createLocalMysqlConnection: io.open }));

import { GET } from "../../src/app/s/[code]/route";
import { oldAddressTarget } from "../../src/content/old-address";
import { isOldAddress, isOldAddressTarget, isStandIn } from "../../src/routing/old-address";

beforeEach(() => {
  io.open.mockResolvedValue({ execute: io.execute, end: io.end });
  io.execute.mockResolvedValue([[]]);
  io.end.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
});
const holds = (target: unknown) => io.execute.mockResolvedValue([[{ target }]]);

const elsewhere = [
  "//example",
  "//example/page",
  "//example.test",
  "//example.test/page",
  "/\\example.test",
  "/page\\..\\x",
  "https://example.test/page",
  "https:/example.test",
  "javascript:alert(1)",
  "example.test/page",
  "/@example.test//x",
  "/page?next=//example.test",
  "/page#part",
  "/%2F%2Fexample.test",
  "/../page",
  "/page/../other",
  "/page/./other",
  "/.page",
  "/page.",
  "/page..other",
  "/page//other",
  "/page/",
  "/Page",
  "/a page",
  "/page\n",
  "/page\r\nset-cookie: x",
  "/s/abc12",
  "/" + "a".repeat(191),
  "",
  null,
  undefined,
  7,
];
const here = [
  "/",
  "/q",
  "/q/react",
  "/q/node.js",
  "/a-course",
  "/a-lesson~abc12",
  "/about-next.js~abc12",
  "/a-course/a-lesson",
  "/blog/an-article",
  "/" + "a".repeat(190),
];

describe("the rules for a row", () => {
  it.each(elsewhere)("refuse %j as a target", (target) => {
    expect(isOldAddressTarget(target)).toBe(false);
  });
  it.each(here)("take %s as a target that stays on this site", (target) => {
    expect(isOldAddressTarget(target)).toBe(true);
    expect(new URL(target, "https://egghead.io").href).toBe(`https://egghead.io${target}`);
  });
  it.each([
    "/lessons/a-name",
    "/courses/a-name-1a2b",
    "/podcasts/a_name~1",
    "/s/1002j27",
    "/s/abc12",
  ])("take %s as an old address", (address) => {
    expect(isOldAddress(address)).toBe(true);
  });
  it.each([
    "/lessons/",
    "/lessons",
    "/s/",
    "/s/a/b",
    "/s/a-b12",
    "/s/abcd",
    "/s/abcd1234",
    "/lessons/a/b",
    "/Lessons/a",
  ])("refuse %s as an old address", (address) => {
    expect(isOldAddress(address)).toBe(false);
  });
  it("know what only stands in for a page", () => {
    expect(["/", "/q", "/q/react"].every(isStandIn)).toBe(true);
    expect(["/quick-start", "/a-course", "/blog/q"].some(isStandIn)).toBe(false);
  });
});

const missLives = { stale: 60, revalidate: 60, expire: 300 };

describe("the list", () => {
  it("answers with the path in the row and closes its connection", async () => {
    holds("/a-page");
    expect(await oldAddressTarget("/lessons/a-name")).toBe("/a-page");
    expect(io.execute).toHaveBeenCalledWith(expect.stringContaining("source = ?"), [
      "/lessons/a-name",
    ]);
    expect(io.cacheLife.mock.calls).toEqual([["hours"]]);
    expect(io.end).toHaveBeenCalledOnce();
  });

  it("keeps a miss for five minutes at the most", async () => {
    expect(await oldAddressTarget("/lessons/a-name")).toBeNull();
    expect(io.cacheLife.mock.calls).toEqual([[missLives]]);
  });

  it.each(elsewhere)("never answers with %j, even from a row", async (target) => {
    holds(target);
    expect(await oldAddressTarget("/lessons/a-name")).toBeNull();
    expect(io.cacheLife.mock.calls).toEqual([[missLives]]);
  });

  it("isn't asked for something that can't be in it", async () => {
    expect(await oldAddressTarget("/lessons/ein name")).toBeNull();
    expect(await oldAddressTarget("/s/" + "a".repeat(8))).toBeNull();
    expect(await oldAddressTarget("/lessons/" + "a".repeat(161))).toBeNull();
    expect(io.open).not.toHaveBeenCalled();
  });

  it.each(["open", "execute"] as const)(
    "gives no answer and no error when %s fails",
    async (step) => {
      const warn = vi.spyOn(console, "warn").mockReturnValue();
      holds("/a-page");
      io[step].mockRejectedValue(new Error("mysql://name:secret@db.example.test"));
      expect(await oldAddressTarget("/lessons/a-name")).toBeNull();
      expect(warn.mock.calls).toEqual([["[egghead-content] warning=old-address-unread"]]);
      expect(io.cacheLife.mock.calls).toEqual([[missLives]]);
    },
  );

  it("keeps what it found when closing fails", async () => {
    holds("/a-page");
    io.end.mockRejectedValue(new Error("closed already"));
    expect(await oldAddressTarget("/lessons/a-name")).toBe("/a-page");
    expect(io.cacheLife.mock.calls).toEqual([["hours"]]);
  });
});

async function open(code: string) {
  const response = await GET(new Request(`https://app.egghead.io/s/${code}?user_token=fake`), {
    params: Promise.resolve({ code }),
  });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.body).toBeNull();
  return [response.status, response.headers.get("location")];
}

describe("a short link", () => {
  it("leads to its page", async () => {
    holds("/a-course/a-lesson");
    expect(await open("abc12")).toEqual([301, "https://egghead.io/a-course/a-lesson"]);
  });
  it("leads to a search for now only", async () => {
    holds("/q/react");
    expect(await open("abc12")).toEqual([307, "https://egghead.io/q/react"]);
  });
  it.each(["abc12", "ABC", "%21", "ein code"])("leads home when nobody noted %s", async (code) => {
    expect(await open(code)).toEqual([307, "https://egghead.io/"]);
  });
  it("leads home when the row names another site or the list can't be read", async () => {
    holds("//example.test");
    expect(await open("abc12")).toEqual([307, "https://egghead.io/"]);
    vi.spyOn(console, "warn").mockReturnValue();
    io.open.mockRejectedValue(new Error("down"));
    expect(await open("abc12")).toEqual([307, "https://egghead.io/"]);
  });
});
