import { readFile } from "node:fs/promises";
import { z } from "zod";

const pathSchema = z.string().startsWith("/");
const graphSchema = z.object({
  capturedAt: z.iso.datetime(),
  reader: z.literal("main-after-cleanup"),
  nativeRedirects: z.record(pathSchema, z.array(pathSchema).min(1)),
  terminalPaths: z.array(pathSchema),
});

// Sparse closure of every map key through Next config and native aliases.
// Contains public paths only. The opt-in reader proof checks the closure against
// live main, so an omitted/new alias or a stale terminal cannot silently pass.
export async function readNativeRedirectGraph() {
  return graphSchema.parse(
    JSON.parse(
      await readFile(new URL("./fixtures/content-gap-native-graph.json", import.meta.url), "utf8"),
    ),
  );
}
