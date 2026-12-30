// Some lessons are on the site twice, and the video only plays under the newer name.

import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";

import { proxy } from "../../src/proxy";
import {
  contentGapDestination,
  courseHomeDestination,
  movedPageDestination,
} from "../../src/routing/legacy-redirects";
import { REPLACED_LESSONS, replacedLessonDestination } from "../../src/routing/replaced-lessons";
import { firstMatch, redirects } from "./route-table";

function visit(path: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
  return proxy(new NextRequest(`https://egghead.io${path}`, init));
}

void test("both addresses of the older name go straight to the newer one", () => {
  assert.equal(REPLACED_LESSONS.size, 35);
  for (const [slug, target] of REPLACED_LESSONS) {
    for (const prefix of ["/", "/lessons/"]) {
      const path = prefix + slug;
      assert.equal(firstMatch(redirects, path), undefined, path);
      for (const method of ["GET", "HEAD"]) {
        const response = visit(`${path}?token=discard-this`, { method });
        assert.equal(response.status, 308, path);
        assert.equal(response.headers.get("location"), `https://egghead.io${target}`);
      }
      assert.equal(
        visit(prefix + slug.toUpperCase()).headers.get("location"),
        `https://egghead.io${target}`,
      );
    }
  }
});

void test("a player on another site gets the newer name's player", () => {
  for (const [slug, target] of REPLACED_LESSONS) {
    // Always /lessons/<one part>/embed, also when the lesson is in a course.
    const player = `/lessons/${target.split("/").at(-1)}/embed`;
    for (const path of [`/lessons/${slug}/embed`, `/lessons/${slug.toUpperCase()}/embed`]) {
      const response = visit(path);
      assert.equal(response.status, 308, path);
      assert.equal(response.headers.get("location"), `https://egghead.io${player}`);
    }
    assert.equal(contentGapDestination(player), undefined, player);
    assert.equal(visit(player).headers.get("x-middleware-next"), "1");
  }
});

void test("the newer name stays where it is", () => {
  for (const target of REPLACED_LESSONS.values()) {
    assert.match(target, /^\/[A-Za-z0-9][A-Za-z0-9/.~-]+$/);
    for (const leaves of [
      contentGapDestination,
      courseHomeDestination,
      movedPageDestination,
      replacedLessonDestination,
    ])
      assert.equal(leaves(target), undefined, target);
    assert.equal(visit(target).headers.get("x-middleware-next"), "1");
  }
});

void test("other addresses with the older name in them are left alone", () => {
  const [slug = ""] = REPLACED_LESSONS.keys();
  for (const path of [
    `/courses/${slug}`,
    `/some-course/${slug}`,
    `/${slug}/embed`,
    `/lessons/${slug}/embed/more`,
    `/${slug}-2`,
    "/lessons",
    "/",
  ])
    assert.equal(replacedLessonDestination(path), undefined, path);
  assert.equal(visit(`/${slug}`, { method: "POST" }).headers.get("x-middleware-next"), "1");
});
