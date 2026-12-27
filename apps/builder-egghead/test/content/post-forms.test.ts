import { createFormControl, type DefaultValues, type FieldValues } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { postSaver } from "../../src/app/(content)/posts/_components/post-saver";
import { submitCreate } from "../../src/components/resources-crud/submit-create";
import { PostSchema, type Post } from "../../src/lib/posts";

/** What the create forms and the post editor do with a real form when a step fails. */
const down = async () => {
  throw new Error("offline");
};
/** A real form with no page. `useForm` marks its control mounted the same way. */
const mounted = <T extends FieldValues>(defaultValues: DefaultValues<T>) => {
  const form = createFormControl<T>({ defaultValues });
  form.control._state.mount = true;
  return form;
};
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("creating a post", () => {
  const entered = { title: "My lesson", videoResourceId: "vid_1" };
  const filled = () => {
    const form = mounted<typeof entered>({ title: "", videoResourceId: "" });
    form.setValue("title", entered.title);
    form.setValue("videoResourceId", entered.videoResourceId);
    return form;
  };

  it.each([
    ["throws", down],
    ["returns nothing", async () => null],
  ])("keeps the title and the video when the create %s", async (_, create) => {
    const form = filled();
    const handOver = vi.fn();
    expect(await submitCreate({ form, create, handOver })).toBe("create");
    expect(form.getValues()).toEqual(entered);
    expect(handOver).not.toHaveBeenCalled();
  });

  it("says the post exists when only the next step failed, and clears the form", async () => {
    const form = filled();
    const create = async () => ({ id: "post_1" });
    expect(await submitCreate({ form, create, handOver: down })).toBe("hand-over");
    expect(form.getValues()).toEqual({ title: "", videoResourceId: "" });
  });

  it("stays submitting, title and all, until a slow hand-over is done", async () => {
    const form = filled();
    let submitting: boolean | undefined;
    // What `useForm` listens to for the state it renders.
    form.control._subjects.state.subscribe({
      next: ({ isSubmitting = submitting }) => {
        submitting = isSubmitting;
      },
    });
    const handOver = Promise.withResolvers<void>();
    const create = vi.fn(async () => ({ id: "post_1" }));
    const submitted = form.handleSubmit(async () => {
      await submitCreate({ form, create, handOver: () => handOver.promise });
    })();
    await vi.waitFor(() => expect(create).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(submitting).toBe(true);
    expect(form.getValues()).toEqual(entered);
    handOver.resolve();
    await submitted;
    expect(submitting).toBe(false);
    expect(form.getValues()).toEqual({ title: "", videoResourceId: "" });
  });

  it("reports nothing when both steps worked", async () => {
    const handOver = vi.fn(async () => {});
    const create = async () => ({ id: "post_1" });
    expect(await submitCreate({ form: filled(), create, handOver })).toBeNull();
    expect(handOver).toHaveBeenCalledWith({ id: "post_1" });
  });
});

describe("saving from the post editor", () => {
  const post = (state: Post["fields"]["state"], title = "My lesson") =>
    PostSchema.parse({
      id: "post_1",
      type: "post",
      createdById: "writer",
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-01"),
      deletedAt: null,
      organizationId: null,
      createdByOrganizationMembershipId: null,
      fields: { title, slug: "my-lesson~1", state },
    });

  const editor = (state: Post["fields"]["state"] = "draft") => {
    const form = mounted<Post>(post(state));
    const toast = vi.fn();
    const send = vi.fn<Parameters<typeof postSaver>[0]["send"]>();
    const save = postSaver({ form, toast, send });
    /** The shared form sets the state first, then saves. */
    const press = (action: "save" | "publish" | "archive", state = form.getValues("fields.state")) => {
      form.setValue("fields.state", state);
      return save(form.getValues(), action);
    };
    return { form, toast, send, press, state: () => form.getValues("fields.state") };
  };

  it("goes back to draft and keeps the edit when a publish is refused", async () => {
    const { form, toast, send, press, state } = editor();
    form.setValue("fields.title", "Edited");
    send.mockResolvedValue({ refused: "Sign in again, then retry." });
    await expect(press("publish", "published")).rejects.toThrow("Sign in again");
    expect(state()).toBe("draft");
    expect(form.getValues("fields.title")).toBe("Edited");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringContaining("Sign in again") }),
    );
  });

  it("asks the author to check the post when nobody knows whether it was saved", async () => {
    const { toast, send, press, state } = editor();
    send.mockRejectedValue(new Error("connection lost"));
    await expect(press("publish", "published")).rejects.toThrow("check its text and status");
    expect(state()).toBe("draft");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "The save may not have finished" }),
    );
  });

  it("goes back to the state the server returned, not the one it was asked for", async () => {
    const { send, press, state } = editor();
    send.mockResolvedValueOnce({ post: post("draft") });
    await press("publish", "published");
    send.mockResolvedValueOnce({ refused: "No." });
    await expect(press("archive", "archived")).rejects.toThrow("No.");
    expect(state()).toBe("draft");
  });

  it.each([
    ["finishes", { post: post("published") }, "published"],
    ["is refused", { refused: "No." }, "draft"],
  ])("sends one save at a time, and settles on what is stored when the first %s", async (_, answer, end) => {
    const { toast, send, press, state } = editor();
    const first = Promise.withResolvers<Awaited<ReturnType<typeof send>>>();
    send.mockReturnValueOnce(first.promise);
    const publish = press("publish", "published").catch(() => null);
    const archive = press("archive", "archived");
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Still saving" }));
    first.resolve(answer);
    await expect(archive).rejects.toThrow("still running");
    await publish;
    expect(send).toHaveBeenCalledTimes(1);
    expect(state()).toBe(end);

    send.mockResolvedValueOnce({ post: post("archived") });
    await press("archive", "archived");
    expect(send).toHaveBeenCalledTimes(2);
    expect(state()).toBe("archived");
  });
});
