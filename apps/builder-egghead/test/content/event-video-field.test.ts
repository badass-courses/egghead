import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { useForm, type FieldValues, type UseFormReturn } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";

// There is no DOM here, and a server render runs no effects. So the field's own
// effects are kept, and run once it has rendered, as they are after a mount.
const mocks = vi.hoisted(() => ({ effects: new Array<() => unknown>() }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: () => unknown) => mocks.effects.push(effect),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/app/(content)/_components/lesson-player", () => ({ LessonPlayer: () => null }));
vi.mock("@/app/(content)/posts/_components/post-player", () => ({ SimplePostPlayer: () => null }));
vi.mock("@/components/resources-crud/video-uploader", () => ({ VideoUploader: () => null }));
vi.mock("@/components/content/video-is-stuck", () => ({ VideoIsStuck: () => null }));
vi.mock("@/components/spinner", () => ({ default: () => null }));
vi.mock("@/transcript-editor/transcript-dialog", () => ({ TranscriptDialog: () => null }));
vi.mock("@/hooks/use-editor-video", () => ({ useEditorVideo: () => ({}) }));
vi.mock("@/trpc/react", () => ({
  api: { videoResources: { detachFromPost: { useMutation: () => ({}) } } },
}));
vi.mock("@coursebuilder/ui", () => {
  const Part = ({ children }: { children?: React.ReactNode }) => children;
  const names = ["Button", "FormDescription", "FormLabel", "TooltipProvider"];
  return Object.fromEntries(names.map((name) => [name, Part]));
});

const { ContentVideoResourceField } =
  await import("@/components/content/content-video-resource-field");

/**
 * What a Save would send after one mount, as a refresh does it: a form built
 * from the saved field, next to the attached video.
 */
const savedAfterMount = async (
  uploadedVideoId: { current: string | null },
  saved: string | undefined,
  attached: string | undefined,
) => {
  let form: UseFormReturn | undefined;
  const Editor = () => {
    const editorForm = useForm<FieldValues>({ defaultValues: { fields: { videoResourceId: saved } } });
    form = editorForm;
    return createElement(ContentVideoResourceField, {
      resource: { id: "event_1", fields: {} },
      form: editorForm,
      videoResource: attached ? { id: attached, state: "ready" } : null,
      uploadedVideoId,
    });
  };
  renderToString(createElement(Editor));
  for (const effect of mocks.effects.splice(0)) effect();
  const save = vi.fn();
  await form?.handleSubmit(save)();
  return save.mock.lastCall?.[0].fields.videoResourceId;
};

describe("the video an event's Save sends after a refresh rebuilds its form", () => {
  beforeEach(() => mocks.effects.splice(0));

  it.each([
    ["the upload isn't attached yet", "video_b", "video_b"],
    ["it is a first video, not attached yet", undefined, undefined],
    ["the upload is attached, but nobody has saved since", "video_b", "video_c"],
  ])("is the upload when %s", async (_, saved, attached) => {
    const uploaded = { current: "video_c" };
    expect(await savedAfterMount(uploaded, saved, attached)).toBe("video_c");
    expect(uploaded.current).toBe(attached === "video_c" ? null : "video_c");
  });

  it("is the saved one when nothing was uploaded here", async () => {
    expect(await savedAfterMount({ current: null }, "video_b", "video_b")).toBe("video_b");
  });
});
