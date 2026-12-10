import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { z } from "zod";

import { CONTENT_GAP_REDIRECTS } from "../../src/routing/legacy-redirects";

const countSchema = z.number().int().nonnegative();
const accountingSchema = z.object({
  parentCourseSources: z.array(z.string().startsWith("/")),
  expected: z.object({
    exactPage: countSchema,
    parentCourse: countSchema,
    topicSearch: countSchema,
    instructorSearch: countSchema,
    nativeIndex: countSchema,
    closedMembership: countSchema,
    home: countSchema,
  }),
  total: z.literal(2420),
});

export async function readContentGapAccounting() {
  const fixture = accountingSchema.parse(
    JSON.parse(
      await readFile(new URL("./fixtures/content-gap-accounting.json", import.meta.url), "utf8"),
    ),
  );
  const parents = new Set(fixture.parentCourseSources);
  assert.equal(parents.size, fixture.parentCourseSources.length);
  const counts = {
    exactPage: 0,
    parentCourse: 0,
    topicSearch: 0,
    instructorSearch: 0,
    nativeIndex: 0,
    closedMembership: 0,
    home: 0,
  };
  for (const { source, destination } of CONTENT_GAP_REDIRECTS) {
    const url = new URL(destination, "https://egghead.io");
    if (parents.has(source)) {
      assert.ok(!["/", "/q", "/courses"].includes(url.pathname));
      assert.ok(!url.pathname.startsWith("/q/"));
      counts.parentCourse++;
    } else if (destination === "/pricing") counts.closedMembership++;
    else if (destination === "/") counts.home++;
    else if (destination === "/courses" || destination === "/q") counts.nativeIndex++;
    else if (url.pathname.startsWith("/q/")) counts.topicSearch++;
    else if (url.pathname === "/q" && url.searchParams.has("instructor")) counts.instructorSearch++;
    else {
      assert.notEqual(url.pathname, "/q", `unclassified search: ${source}`);
      assert.equal(url.search, "", `unclassified destination query: ${source}`);
      counts.exactPage++;
    }
  }
  const sources = new Set(CONTENT_GAP_REDIRECTS.map(({ source }) => source));
  for (const source of parents) assert.ok(sources.has(source), `stale parent decision: ${source}`);
  assert.deepEqual(counts, fixture.expected);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  assert.equal(total, fixture.total);
  assert.equal(total, CONTENT_GAP_REDIRECTS.length);
  return { counts, total, parentCourseSources: fixture.parentCourseSources };
}
