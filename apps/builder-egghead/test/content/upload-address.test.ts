import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Mux and the transcriber get a signed address for an upload. It opens the file
 * for whoever has it, so it may not stay anywhere: not in the database, a job's
 * output, an event, a log or an error. These run the jobs the builder registers,
 * with its own transcription provider and the real signing.
 */

const h = vi.hoisted(() => ({ context: {} as Record<string, unknown> }));

vi.mock("server-only", () => ({}));
vi.mock("@/db", () => ({ courseBuilderAdapter: {}, db: {} }));
vi.mock("@/server/auth", () => ({ getSdkAuthConfig: () => ({}) }));
vi.mock("@/coursebuilder/slack-provider", () => ({ slackProvider: {} }));
vi.mock("@/env.mjs", () => ({
  env: {
    NODE_ENV: "test",
    INNGEST_APP_NAME: "builder",
    NEXTAUTH_SECRET: "test",
    NEXT_PUBLIC_URL: "https://builder.test",
    DEEPGRAM_API_KEY: "test",
  },
}));
vi.mock("@coursebuilder/server/create-inngest-middleware", async (original) => {
  const actual =
    await original<typeof import("@coursebuilder/server/create-inngest-middleware")>();
  return {
    ...actual,
    createInngestMiddleware: (context: Parameters<typeof actual.createInngestMiddleware>[0]) => {
      Object.assign(h.context, context);
      return actual.createInngestMiddleware(context);
    },
  };
});

await import("@/inngest/inngest.server");
const { builderCoreFunctions } = await import("@/inngest/core-functions");
const UPLOAD_FUNCTION_ID = "video-uploaded";

const HOST = "synthetic-bucket.s3.us-east-1.amazonaws.com";
const UPLOAD = `https://${HOST}/synthetic-folder/11111111/intro%20one.mp4`;
const SIGNED = /X-Amz-(Signature|Credential|Algorithm)/i;
const MUX = "https://api.mux.com/video/v1/assets";

type Row = { id: string; type: string; createdById: string; fields: Record<string, unknown> };
const rows = new Map<string, Row>();
const adapter = {
  createContentResource: vi.fn(async (row: Row) => {
    if (rows.has(row.id)) throw new Error(`Duplicate entry '${row.id}' for key 'ContentResource.PRIMARY'`);
    rows.set(row.id, { ...row });
    return rows.get(row.id);
  }),
  getContentResource: vi.fn(async (id: string) => rows.get(id) ?? null),
  getVideoResource: vi.fn(async (id: string) => {
    const row = rows.get(id);
    return row ? { id, ...row.fields } : null;
  }),
  updateContentResourceFields: vi.fn(async (input: Pick<Row, "id" | "fields">) => {
    const row = rows.get(input.id);
    if (row) row.fields = input.fields;
    return row;
  }),
};

let reply: (url: string, sent: string) => Response;
const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
  reply(String(url), String(init?.body)),
);
/** The addresses a service was told to fetch the file from. */
const askedToRead = () =>
  fetchMock.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([, init]) => {
      const sent = JSON.parse(String(init?.body));
      return new URL(sent.url ?? sent.input[0].url);
    });
const asset = { id: "asset_1", status: "preparing", playback_ids: [{ policy: "public", id: "playback_1" }] };
const accepted = (url: string) =>
  Response.json(url.startsWith(MUX) ? { data: asset } : { request_id: "order_1" });

const logged: unknown[] = [];
beforeEach(() => {
  rows.clear();
  logged.length = 0;
  vi.clearAllMocks();
  reply = accepted;
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("AWS_VIDEO_UPLOAD_BUCKET", "synthetic-bucket");
  vi.stubEnv("AWS_VIDEO_UPLOAD_REGION", "us-east-1");
  vi.stubEnv("AWS_VIDEO_UPLOAD_FOLDER", "synthetic-folder");
  vi.stubEnv("AWS_VIDEO_UPLOAD_ACCESS_KEY_ID", "synthetic-key");
  vi.stubEnv("AWS_VIDEO_UPLOAD_SECRET_ACCESS_KEY", "synthetic-secret");
  for (const level of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, level).mockImplementation((...line) => void logged.push(...line));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Runs one registered job and keeps everything it leaves behind. */
async function run(id: string, data: Record<string, unknown>, eventId = "event_1") {
  const handler = builderCoreFunctions.find(({ config }) => config.id === id)?.handler;
  if (!handler) throw new Error(`No ${id} job`);
  const left: unknown[] = [];
  const step = {
    run: async (_name: string, work: () => unknown) => {
      const result = await work();
      left.push(result);
      return result;
    },
    sendEvent: async (_name: string, event: unknown) => {
      left.push(event);
    },
  };
  const event = { id: eventId, data, user: { id: "user_1" } };
  const outcome = await Promise.resolve(
    handler({ ...h.context, event, runId: `run_${eventId}`, step, db: adapter }),
  ).then(
    (result: unknown) => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error }),
  );
  left.push(outcome.result);
  return { ...outcome, left };
}
const text = (value: unknown): string =>
  value instanceof Error
    ? `${value.name} ${value.message} ${value.stack} ${text(value.cause)}`
    : (JSON.stringify(value) ?? "");
const everythingKept = (ran: Awaited<ReturnType<typeof run>>) =>
  [ran.left, ran.error, [...rows.values()], ...logged].map(text).join("\n") +
  Object.values(adapter)
    .map((write) => text(write.mock.calls))
    .join("\n");

const upload = (originalMediaUrl: string) => ({
  resourceId: "video_1",
  fileName: "video_1",
  title: "Intro",
  originalMediaUrl,
});
const jobs = [
  { service: "Mux", id: UPLOAD_FUNCTION_ID, data: (url: string) => upload(url) },
  {
    service: "the transcriber",
    id: "order-transcript",
    data: (url: string) => {
      rows.set("video_1", { id: "video_1", type: "videoResource", createdById: "user_1", fields: {} });
      return { videoResourceId: "video_1", originalMediaUrl: url };
    },
  },
];

describe.each(jobs)("$service", ({ id, data }) => {
  it("gets an upload's address signed, for six hours, and nothing keeps it", async () => {
    const ran = await run(id, data(UPLOAD));
    expect(ran.error).toBeUndefined();
    const [asked, ...others] = askedToRead();
    expect(others).toEqual([]);
    expect(`${asked?.origin}${asked?.pathname}`).toBe(UPLOAD);
    expect(asked?.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(asked?.searchParams.get("X-Amz-Expires")).toBe("21600");
    expect(asked?.searchParams.get("X-Amz-Credential")).toMatch(/^synthetic-key\//);
    expect(everythingKept(ran)).not.toMatch(SIGNED);
  });

  it.each([
    "https://utfs.io/f/synthetic-file.mp4",
    "https://files.example.test/video.mp4?download=1",
    "https://another-bucket.s3.us-east-1.amazonaws.com/synthetic-folder/a.mp4",
    `https://${HOST}/another-folder/a.mp4`,
    `https://${HOST}.example.test/synthetic-folder/a.mp4`,
  ])("gets %s as it is", async (url) => {
    expect((await run(id, data(url))).error).toBeUndefined();
    expect(askedToRead().map(String)).toEqual([url]);
  });

  it("can repeat the signed address in its answer, and nothing keeps that either", async () => {
    reply = (_url, sent) => Response.json({ message: "cannot read it", sent }, { status: 400 });
    const ran = await run(id, data(UPLOAD));
    expect(askedToRead()[0]?.search).toMatch(SIGNED);
    expect(everythingKept(ran)).toContain("presigned query redacted");
    expect(everythingKept(ran)).not.toMatch(SIGNED);
  });

  it("isn't asked at all when the upload can't be signed", async () => {
    vi.stubEnv("AWS_VIDEO_UPLOAD_SECRET_ACCESS_KEY", "");
    expect(text((await run(id, data(UPLOAD))).error)).toContain("required to sign");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gets a newly signed address on every try", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      reply = () => Response.json({}, { status: 500 });
      vi.setSystemTime("2026-06-01T00:00:00Z");
      await run(id, data(UPLOAD));
      vi.setSystemTime("2026-06-01T08:00:00Z");
      reply = accepted;
      await run(id, data(UPLOAD));
    } finally {
      vi.useRealTimers();
    }
    expect(askedToRead().map((url) => url.searchParams.get("X-Amz-Date"))).toEqual([
      "20260601T000000Z",
      "20260601T080000Z",
    ]);
  });
});

describe("the video's id", () => {
  const muxCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(MUX));

  it("is the one the upload got, also when the event comes twice", async () => {
    expect((await run(UPLOAD_FUNCTION_ID, upload(UPLOAD))).error).toBeUndefined();
    expect((await run(UPLOAD_FUNCTION_ID, upload(UPLOAD), "event_2")).error).toBeUndefined();
    expect([...rows.keys()]).toEqual(["video_1"]);
    expect(rows.get("video_1")?.fields).toMatchObject({ muxAssetId: "asset_1", originalMediaUrl: UPLOAD });
    expect(muxCalls()).toHaveLength(1);
    expect(JSON.parse(String(muxCalls()[0]?.[1]?.body)).passthrough).toBe("video_1");
  });

  it.each([
    ["somebody else's", { createdById: "user_2" }],
    ["another file's", { fields: { originalMediaUrl: "https://files.example.test/other.mp4" } }],
  ])("is never %s", async (_whose, other) => {
    const row = {
      id: "video_1",
      type: "videoResource",
      createdById: "user_1",
      fields: { originalMediaUrl: UPLOAD },
      ...other,
    };
    rows.set("video_1", row);
    const ran = await run(UPLOAD_FUNCTION_ID, upload(UPLOAD));
    expect(text(ran.error)).toContain("does not match the upload claim");
    expect(rows.get("video_1")).toEqual(row);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
