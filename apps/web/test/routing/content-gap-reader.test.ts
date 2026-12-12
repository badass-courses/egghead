import assert from "node:assert/strict";
import { test } from "node:test";

import { CONTENT_GAP_REDIRECTS } from "../../src/routing/legacy-redirects";
import { publishedNativeContentPaths } from "./content-gap-reader";
import { readNativeRedirectGraph } from "./content-gap-native-graph";

// Keep the real database proof separate from Next's in-process routing model.
// DATABASE_URL must be injected from the deployment's read-only credential.
if (process.env["EGGHEAD_REDIRECT_READER_PROOF"] === "1") {
  void test("no fallback key shadows native content in the deployment reader", async () => {
    const native = await publishedNativeContentPaths();
    const collisions = CONTENT_GAP_REDIRECTS.filter(({ source }) => native.paths.has(source)).map(
      ({ source }) => source,
    );
    console.log(
      JSON.stringify({
        nativeContentResources: native.resources,
        nativeContentPaths: native.paths.size,
        fallbackKeys: CONTENT_GAP_REDIRECTS.length,
        collisions,
      }),
    );
    assert.deepEqual(collisions, []);
    const graph = await readNativeRedirectGraph();
    for (const [source, destinations] of Object.entries(graph.nativeRedirects)) {
      assert.deepEqual(
        [...(native.aliases.get(source) ?? [])].toSorted(),
        destinations.toSorted(),
        `native alias snapshot changed: ${source}`,
      );
    }
    for (const path of graph.terminalPaths) {
      assert.ok(native.paths.has(path), `native terminal disappeared: ${path}`);
      assert.equal(native.aliases.has(path), false, `new native redirect at terminal: ${path}`);
    }
    console.log(
      JSON.stringify({
        nativeAliasSourcesVerified: Object.keys(graph.nativeRedirects).length,
        nativeTerminalsVerified: graph.terminalPaths.length,
      }),
    );
  });
}
