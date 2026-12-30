import { vi } from "vitest";

type Entry = Record<string, unknown> & { id: string };

const list = (text: string) => text.replaceAll("`", "").split(", ");

/** The entries a filter names, like Typesense does. A filter it can't read is an error. */
export function reads(filter: string) {
  const parts = filter.split(" || ").map((part) => {
    const [, field, names, kinds] =
      /^\((id|slug):=\[(`[^\]]+`)\] && type:=\[([a-z, -]+)\]\)$/.exec(part) ?? [];
    if (field && names && kinds) {
      const [wanted, types] = [list(names), list(kinds)];
      return (entry: Entry) =>
        wanted.includes(String(entry[field])) && types.includes(String(entry["type"]));
    }
    const [, key, values] = /^(id|slug):=\[(`[\w~`, -]+`)\]$/.exec(part) ?? [];
    if (!key || !values) throw new Error(`can't read ${part}`);
    const wanted = list(values);
    return (entry: Entry) => wanted.includes(String(entry[key]));
  });
  return (entry: Entry) => parts.some((part) => part(entry));
}

/** The index the old site left, in memory. Its three calls can be made to fail. */
export function fakeOldIndex() {
  const entries = new Map<string, Entry>();
  const upsert = vi.fn(async (entry: Entry) => {
    // What arrives there went over the wire.
    entries.set(entry.id, JSON.parse(JSON.stringify(entry)));
  });
  const search = vi.fn(async ({ q, filter_by }: { q: string; filter_by: string }) => {
    if (q !== "*") throw new Error("only by filter");
    return { hits: [...entries.values()].filter(reads(filter_by)).map((document) => ({ document })) };
  });
  const remove = vi.fn(async ({ filter_by }: { filter_by: string }) => {
    const gone = [...entries.values()].filter(reads(filter_by));
    for (const { id } of gone) entries.delete(id);
    return { num_deleted: gone.length };
  });
  return {
    entries,
    upsert,
    search,
    remove,
    collection: { documents: () => ({ upsert, search, delete: remove }) },
  };
}
