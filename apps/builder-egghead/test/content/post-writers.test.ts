// A new way to save must not forget egghead.io. This finds every function that
// writes to the tables a page is made from; each has to be in post-writers.ts.
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { OTHER_WRITERS, TELLS_EGGHEAD } from "./post-writers";

const src = new URL("../../src/", import.meta.url);
const WRITE =
  /\.(?:insert|update|delete)\(\s*(?:contentResource|contentResourceResource|contentResourceTag|contentResourceTagTable|contentContributions)\s*\)|\b(?:updateContentResourceFields|savePostFields|addLink|moveLink|removeLink|saveCourseOrder)\(|\bcreateContentResource\(/g;
const TOP_LEVEL =
  /^(?:export )?(?:default )?(?:async )?(?:function|const|let) (\w+)/gm;

const writers = () =>
  readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path))
    .flatMap((path) => {
      const code = readFileSync(new URL(path, src), "utf8");
      const names = [...code.matchAll(TOP_LEVEL)];
      return [...code.matchAll(WRITE)].map(
        ({ index }) => names.findLast((name) => name.index < index)?.[1] ?? path,
      );
    });

it("knows every function that writes what a page is made from", () => {
  expect([...new Set(writers())].toSorted()).toEqual(
    [...TELLS_EGGHEAD, ...Object.keys(OTHER_WRITERS)].toSorted(),
  );
});
