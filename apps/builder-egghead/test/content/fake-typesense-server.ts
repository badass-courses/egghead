import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import { reads } from "./fake-old-index";

type Entry = Record<string, unknown> & { id: string };

async function bodyOf(request: IncomingMessage) {
  let text = "";
  for await (const part of request) text += String(part);
  return text;
}
const linesOf = (text: string): Entry[] =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

/** A real one keeps no null. */
const stored = (entry: Entry): Entry =>
  JSON.parse(JSON.stringify(entry), (_, value) => value ?? undefined);

/** The few calls the builder and `search:check` make, over the real client's wire. */
export async function fakeTypesenseServer(collection: string) {
  const entries = new Map<string, Entry>();
  const hooks = {
    down: false,
    cut: false,
    beforeSearch: async (_filter: string): Promise<void> => {},
    afterWrite: () => {},
    /**
     * Whether a search still has the old state of an entry that was just written. `read`
     * counts the searches since the write, `nth` the entries of it, both from 0.
     */
    lag: (_read: number, _nth: number): boolean => false,
  };
  let written: { id: string; old: Entry | undefined }[] = [];
  let read = 0;
  const isWriting = (ids: string[]) => {
    written = ids.map((id) => ({ id, old: entries.get(id) }));
    read = 0;
  };
  const seen = () => {
    const now = new Map(entries);
    for (const [nth, { id, old }] of written.entries())
      if (hooks.lag(read, nth)) {
        if (old) now.set(id, old);
        else now.delete(id);
      }
    read++;
    return [...now.values()];
  };
  const base = `/collections/${collection}`;
  const server = createServer((request, response) => {
    // Lines of JSON aren't JSON, and the client goes by this.
    const answer = (status: number, body: string, type = "application/json") =>
      response.writeHead(status, { "content-type": type }).end(body);
    void (async () => {
      const body = await bodyOf(request);
      if (hooks.down) return answer(503, '{"message":"Not Ready"}');
      const url = new URL(request.url ?? "/", "http://localhost");
      const filter = url.searchParams.get("filter_by") ?? "";
      const call = `${request.method} ${url.pathname.replace(base, "")}`;
      const all = [...entries.values()];
      if (call === "GET ") return answer(200, JSON.stringify({ num_documents: entries.size }));
      if (call === "GET /documents/export")
        return answer(200, (hooks.cut ? all.slice(1) : all).map((entry) => JSON.stringify(entry)).join("\n"), "text/plain");
      if (call === "GET /documents/search") {
        await hooks.beforeSearch(filter);
        const hits = seen().filter(reads(filter)).slice(0, Number(url.searchParams.get("per_page") ?? 10));
        return answer(200, JSON.stringify({ hits: hits.map((document) => ({ document })) }));
      }
      if (call === "POST /documents/import" || call === "POST /documents") {
        isWriting(linesOf(body).map(({ id }) => id));
        for (const entry of linesOf(body)) entries.set(entry.id, stored(entry));
        hooks.afterWrite();
        return answer(200, linesOf(body).map(() => '{"success":true}').join("\n"), "text/plain");
      }
      if (call === "DELETE /documents") {
        const gone = all.filter(reads(filter));
        isWriting(gone.map(({ id }) => id));
        for (const { id } of gone) entries.delete(id);
        hooks.afterWrite();
        return answer(200, JSON.stringify({ num_deleted: gone.length }));
      }
      return answer(404, JSON.stringify({ message: `Not Found: ${call}` }));
    })().catch((error: unknown) => answer(400, JSON.stringify({ message: String(error) })));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    hooks,
    /** Every server has the last write now. */
    catchUp() {
      written = [];
    },
    async put(entry: Entry) {
      entries.set(entry.id, stored(entry));
    },
    async all() {
      return new Map(entries);
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
