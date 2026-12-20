import { describe, expect, it, vi } from "vitest";
import {
  addResourceOnce,
  resourceFormReducer,
} from "../../src/app/(content)/posts/_components/resource-form";
import { getInitialTreeState, treeStateReducer } from "../../src/components/lesson-list/data/tree";

describe("adding a lesson to the resource list", () => {
  const item = { id: "lesson", children: [] };
  const add = { type: "add-item", itemId: item.id, item } as const;

  it("ignores duplicate completions without triggering another reorder", () => {
    const once = treeStateReducer(getInitialTreeState([]), add);
    expect(once.data).toEqual([item]);
    expect(treeStateReducer(once, { ...add })).toBe(once);
    const nested = getInitialTreeState([{ id: "section", children: [item] }]);
    expect(treeStateReducer(nested, add)).toBe(nested);
  });

  it("sends a rapid double selection once and allows retry after failure", async () => {
    const pending = new Set<string>();
    const request = Promise.withResolvers<void>();
    const save = vi.fn(() => request.promise);
    const first = addResourceOnce(pending, item.id, save);
    expect(await addResourceOnce(pending, item.id, save)).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    request.reject(new Error("offline"));
    await expect(first).rejects.toThrow("offline");
    expect(await addResourceOnce(pending, item.id, async () => {})).toBe(true);
  });

  it.each(["lesson", "existing_lesson"] as const)(
    "keeps a newly opened %s form when the previous selection completes",
    (form) => {
      const source = resourceFormReducer(null, { type: "open", form: "existing_lesson" });
      const closed = resourceFormReducer(source, { type: "cancel" });
      const current = resourceFormReducer(closed, { type: "open", form });
      expect(current?.activeForm).toBe(form);
      expect(resourceFormReducer(current, { type: "added", source })).toBe(current);
      expect(resourceFormReducer(current, { type: "added", source: current })).toBeNull();
    },
  );
});
