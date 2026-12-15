import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * /api/uploadthing gates on the credential uploadthing 7 actually reads,
 * UPLOADTHING_TOKEN, and then runs the real uploadthing route handler. The
 * v6 names (UPLOADTHING_SECRET, UPLOADTHING_APP_ID) neither open nor close it.
 *
 * The file router here is a real `createUploadthing()` router with one route,
 * so the real handler answers: GET returns the router config, and a POST for
 * a slug that doesn't exist gets uploadthing's own NOT_FOUND, with no network.
 */

vi.mock("server-only", () => ({}));
vi.mock("@/uploadthing/core", async () => {
  const { createUploadthing } = await import("uploadthing/next");
  const f = createUploadthing();
  return {
    ourFileRouter: {
      videoUploader: f({ video: { maxFileSize: "8GB", maxFileCount: 5 } })
        .middleware(async () => ({ userId: "editor_1" }))
        .onUploadComplete(async () => undefined),
    },
  };
});

import { GET, POST } from "../../src/app/api/uploadthing/route";
import { hasUploadThingToken, UPLOADTHING_NOT_CONFIGURED } from "../../src/server/uploadthing-env";

const token = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const VALID = token({ apiKey: "sk_live_test", appId: "app_test", regions: ["sea1"] });
const ENV_NAMES = ["UPLOADTHING_TOKEN", "UPLOADTHING_SECRET", "UPLOADTHING_APP_ID"] as const;

const get = () => GET(new NextRequest("https://builder.test/api/uploadthing"));
const postUnknownSlug = () =>
  POST(
    new NextRequest("https://builder.test/api/uploadthing?slug=noSuchRoute&actionType=upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ files: [], input: {} }),
    }),
  );

beforeEach(() => {
  for (const name of ENV_NAMES) vi.stubEnv(name, "");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("/api/uploadthing credential gate", () => {
  it("with UPLOADTHING_TOKEN set, GET runs the real handler and returns the router config", async () => {
    vi.stubEnv("UPLOADTHING_TOKEN", VALID);
    const res = await get();
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(JSON.stringify(body)).toContain("videoUploader");
  });

  it("with UPLOADTHING_TOKEN set, POST reaches the real handler (uploadthing's own NOT_FOUND for an unknown slug)", async () => {
    vi.stubEnv("UPLOADTHING_TOKEN", VALID);
    const res = await postUnknownSlug();
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("No file route found for slug noSuchRoute");
  });

  it.each([
    ["no credential at all", {}],
    ["only the v6 names", { UPLOADTHING_SECRET: "sk_live_test", UPLOADTHING_APP_ID: "app_test" }],
    ["a malformed token", { UPLOADTHING_TOKEN: "not-a-token" }],
  ])("refuses with %s, before the real handler runs", async (_label, env: Record<string, string>) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    for (const res of [await get(), await postUnknownSlug()]) {
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: UPLOADTHING_NOT_CONFIGURED });
    }
  });

  it("hasUploadThingToken accepts only uploadthing 7's token shape", () => {
    expect(hasUploadThingToken(VALID)).toBe(true);
    for (const bad of [
      undefined,
      "",
      "not-a-token",
      token(null),
      token([]),
      token({ apiKey: "sk", appId: "app" }),
      token({ apiKey: "", appId: "app", regions: [] }),
      token({ apiKey: "sk", appId: "", regions: [] }),
      token({ appId: "app", regions: [] }),
    ]) {
      expect(hasUploadThingToken(bad)).toBe(false);
    }
  });
});
