// Every former name, against everything that answers before the pages do.

import assert from "node:assert/strict";
import { test } from "node:test";

import names from "../../src/routing/former-names.json";
import { formerNameDestination, type RenamedKind } from "../../src/routing/former-names";
import {
  contentForward,
  contentGapDestination,
  courseHomeDestination,
  movedPageDestination,
} from "../../src/routing/legacy-redirects";
import { replacedLessonDestination } from "../../src/routing/replaced-lessons";
import { firstMatch, redirects } from "./route-table";

const kinds: RenamedKind[] = ["course", "lesson", "podcast"];
const entries = kinds.flatMap((kind) => Object.keys(names[kind]).map((name) => ({ kind, name })));
const goesTo = (kind: RenamedKind, name: string) => formerNameDestination(kind, name)?.path;

/** What the Next config or the proxy does with an address before a page sees it. */
const inFront = (path: string) =>
  firstMatch(redirects, path)?.destination ??
  contentForward(path)?.destination ??
  courseHomeDestination(path) ??
  movedPageDestination(path) ??
  replacedLessonDestination(path) ??
  contentGapDestination(path);

// These have a redirect of their own, to the same page. Any other one would hide an entry.
const KNOWN = [
  "/lessons/egghead-egghead-talks-learning-tips-every-developer-should-know",
  "/lessons/egghead-egghead-talks-sleeping-better-at-night",
  "/lessons/egghead-implement-a-custom-preloading-strategy-with-angular",
  "/lessons/egghead-use-environment-variables-with-create-react-app",
  "/talks/egghead-egghead-talks-salary-negotiation-for-software-developers",
  "/talks/react-native-egghead-talks-lessons-learned-from-building-react-native-apps",
  "/talks/tailwind-egghead-talks-tailwind-the-future-of-css-is-here-amadou-sall",
];

void test("nothing in front of the pages hides a former name", () => {
  assert.ok(entries.length > 1000);
  const PREFIXES = {
    course: ["/courses/"],
    lesson: ["/lessons/", "/talks/"],
    podcast: ["/podcasts/"],
  };
  const hidden = entries.flatMap(({ kind, name }) =>
    PREFIXES[kind]
      .map((prefix) => ({ path: prefix + name, own: goesTo(kind, name) }))
      .filter(({ path }) => inFront(path) !== undefined),
  );
  assert.deepEqual(hidden.map(({ path }) => path).toSorted(), KNOWN);
  for (const { path, own } of hidden) assert.equal(inFront(path), own, path);
});

void test("a player's own redirect leads to the same lesson as the list", () => {
  for (const [name, to] of Object.entries(names.lesson)) {
    const own = inFront(`/lessons/${name}/embed`);
    if (own) assert.equal(own, `/lessons/${to.slice(to.lastIndexOf("/") + 1)}/embed`);
  }
});

void test("every name is written the way it is looked up", () => {
  for (const { name } of entries) assert.match(name, /^[a-z0-9_~-]+$/);
});

void test("every former name leads in one step to an address that stays", () => {
  for (const { kind, name } of entries) {
    const found = formerNameDestination(kind, name);
    assert.ok(found, name);
    if (found.temporary) {
      // A search, or home: what the content gaps have for a lesson that isn't here yet.
      assert.match(found.path, /^\/(?:q(?:[/?].*)?)?$/, name);
      continue;
    }
    assert.match(found.path, /^\/[a-z0-9]/, name);
    assert.doesNotMatch(found.path, /^\/(?:lessons|courses|podcasts|talks|q)(?:\/|$)/, name);
    assert.equal(inFront(found.path), undefined, name);
  }
});
