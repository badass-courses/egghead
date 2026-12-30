import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import {
  EGGHEAD_TYPESENSE_COLLECTION_SCHEMA,
  searchDocumentFromResource,
} from "../../src/content/search-document";
import { runTypesenseIndex, searchManifest } from "../../src/content/typesense-rebuild";

const lesson = searchDocumentFromResource({
  instructorNames: ["Fixture Teacher"],
  resource: {
    id: "fixture",
    type: "post",
    fields: { postType: "lesson", slug: "fixture", title: "Example" },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  },
});
const load = async () => [lesson];
const args = ["--stage=" + searchManifest([lesson]).digest, "--publishing-paused"];
afterEach(() => {
  vi.unstubAllEnvs();
});

it("only accepts an approved full build with a pause acknowledgement", async () => {
  vi.stubEnv("EGGHEAD_TYPESENSE_INDEX_APPROVED", undefined);
  await expect(runTypesenseIndex(["--dry-run"], load)).resolves.toEqual(searchManifest([lesson]));
  await expect(runTypesenseIndex(args, load)).rejects.toThrow(/approve/);
  vi.stubEnv("EGGHEAD_TYPESENSE_INDEX_APPROVED", "true");
  await Promise.all(
    [[], ["--recreate"], ["--create-only"], args.slice(0, 1), [...args, "--limit=1"]].map((flags) =>
      expect(runTypesenseIndex(flags, load)).rejects.toThrow(/approve/),
    ),
  );
});

it.each(["success", "alias", "partial", "count", "filter", "drift"] as const)(
  "stages in isolation: %s",
  async (mode) => {
    const requests: string[] = [];
    let imported = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      requests.push([req.method, url.pathname, req.headers["x-typesense-api-key"]].join(" "));
      res.setHeader("content-type", "application/json");
      if (url.pathname === "/collections") return res.end("{}");
      if (url.pathname.endsWith("/import")) {
        imported = true;
        res.setHeader("content-type", "text/plain");
        requests.push(url.searchParams.get("action") ?? "");
        return res.end(JSON.stringify({ success: mode !== "partial" }));
      }
      if (url.pathname.endsWith("/search")) {
        requests.push(url.searchParams.get("filter_by") ?? "");
        return res.end(
          JSON.stringify({
            found: 1,
            hits: [{ document: lesson }],
            facet_counts:
              mode === "filter"
                ? []
                : [
                    {
                      field_name: "instructorKeys",
                      counts: [{ value: "fixtureteacher", count: 1 }],
                    },
                  ],
          }),
        );
      }
      return res.end(
        JSON.stringify({
          ...EGGHEAD_TYPESENSE_COLLECTION_SCHEMA,
          name: mode === "alias" ? "other" : url.pathname.split("/")[2],
          num_documents: imported && mode !== "count" ? 1 : 0,
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      vi.stubEnv("NEXT_PUBLIC_TYPESENSE_HOST", "127.0.0.1");
      vi.stubEnv("NEXT_PUBLIC_TYPESENSE_HOST_HASH", undefined);
      vi.stubEnv("NEXT_PUBLIC_TYPESENSE_PORT", String(address.port));
      vi.stubEnv("NEXT_PUBLIC_TYPESENSE_PROTOCOL", "http");
      vi.stubEnv("NEXT_PUBLIC_TYPESENSE_API_KEY", "reader");
      vi.stubEnv("TYPESENSE_WRITE_API_KEY", "writer");
      vi.stubEnv("TYPESENSE_COLLECTION_NAME", "content_production");
      vi.stubEnv("EGGHEAD_TYPESENSE_INDEX_APPROVED", "true");
      await Promise.all(
        [[], [lesson, lesson], [{ ...lesson, instructorNames: [], instructorKeys: [] }]].map(
          (docs) =>
            expect(
              runTypesenseIndex(
                ["--stage=" + searchManifest(docs).digest, "--publishing-paused"],
                async () => docs,
              ),
            ).rejects.toThrow(/reviewed/),
        ),
      );
      expect(requests).toEqual([]);
      const result = runTypesenseIndex(args, async () =>
        mode === "drift" && imported ? [] : [lesson],
      );
      if (mode === "success") {
        await expect(result).resolves.toMatchObject({
          target: expect.stringMatching(/^egghead_content_/),
        });
        expect(requests).toContain("create");
        expect(requests).toContainEqual(expect.stringMatching(/documents\/search reader$/));
        expect(requests).toContainEqual(
          expect.stringContaining("instructorKeys:=`fixtureteacher`"),
        );
      } else {
        const errors = {
          alias: /Incompatible/,
          partial: /Incomplete/,
          count: /document count/,
          filter: /probe/,
          drift: /changed/,
        };
        await expect(result).rejects.toThrow(errors[mode]);
      }
      expect(requests[0]).toBe("POST /collections writer");
      expect(requests.join(" ")).not.toMatch(/DELETE|aliases|content_production|migration_v1/);
      if (mode === "alias") expect(imported).toBe(false);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  },
);
