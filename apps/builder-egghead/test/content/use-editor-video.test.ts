import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Query = {
  data: unknown;
  dataUpdatedAt: number;
  errorUpdatedAt: number;
};
type Options = {
  refetchInterval: (query: { state: { data: unknown } }) => number | false;
};
const mocks = vi.hoisted(() => ({
  useQuery: vi.fn<(input: unknown, options: Options) => Query>(),
  reprocess: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@/trpc/react", () => ({
  api: { videoResources: { get: { useQuery: mocks.useQuery } } },
}));
vi.mock("@/app/(content)/posts/[slug]/edit/actions", () => ({ reprocessTranscript: mocks.reprocess }));
vi.mock("@coursebuilder/ui", () => ({ useToast: () => ({ toast: mocks.toast }) }));

const { useEditorVideo } = await import("@/hooks/use-editor-video");
const { SLOW_AFTER_MS } = await import("@/utils/video-wait");

const opened = Date.UTC(2026, 0, 2);
const later = opened + SLOW_AFTER_MS;
const processing = { state: "processing", createdAt: new Date(opened) };

const editorAfter = (query: Query) => {
  mocks.useQuery.mockReturnValue(query);
  let editor: ReturnType<typeof useEditorVideo> | undefined;
  const Page = () => {
    editor = useEditorVideo("video_1");
    return null;
  };
  renderToString(createElement(Page));
  return editor;
};

describe("useEditorVideo", () => {
  beforeEach(() => vi.useFakeTimers({ now: opened }));
  afterEach(() => vi.useRealTimers());

  it.each([
    ["no answer ever came", { data: undefined, dataUpdatedAt: 0 }],
    ["answers stopped coming", { data: processing, dataUpdatedAt: opened }],
  ])("says it is slow when only failures arrive: %s", (_, query) => {
    expect(editorAfter({ ...query, errorUpdatedAt: later - 1 })?.slow).toBe(false);
    expect(editorAfter({ ...query, errorUpdatedAt: later })).toMatchObject({
      waitingFor: "video",
      slow: true,
      failed: false,
    });
  });

  it("asks every 5 seconds, then every 30, and stops when the video has failed", () => {
    editorAfter({ data: processing, dataUpdatedAt: opened, errorUpdatedAt: 0 });
    const interval = (data: unknown) =>
      mocks.useQuery.mock.lastCall?.[1].refetchInterval({ state: { data } });
    expect(interval(processing)).toBe(5_000);
    vi.setSystemTime(later);
    expect(interval(processing)).toBe(30_000);
    expect(interval({ ...processing, state: "errored" })).toBe(false);
  });

  it("keeps the editor message when transcription cannot be confirmed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mocks.reprocess.mockRejectedValueOnce(new Error("Unconfirmed"));
      await editorAfter({ data: processing, dataUpdatedAt: opened, errorUpdatedAt: 0 })?.reprocess();
      expect(mocks.toast).toHaveBeenCalledWith({
        title: "The transcript could not be reprocessed",
        variant: "destructive",
      });
    } finally {
      log.mockRestore();
    }
  });

  it.each(["errored", "deleted"])("a video that is %s has failed", (state) => {
    const data = { ...processing, state };
    expect(editorAfter({ data, dataUpdatedAt: later, errorUpdatedAt: 0 })).toMatchObject({
      waitingFor: null,
      failed: true,
    });
  });
});
