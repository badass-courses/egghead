import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { PERSONAL_PAGES, PERSONAL_WHEN_SIGNED_IN } from "../../src/routing/personal-pages";

const src = fileURLToPath(new URL("../../src", import.meta.url));
const app = join(src, "app");

/** Pages that read who is signed in and that the browser may keep, each with the reason. */
const MAY_BE_KEPT = new Map([
  ["/[slug]", "A lesson: only which lessons are watched, and no name."],
  ["/[slug]/[entry]", "A lesson in its course, like the one above."],
  ["/lessons/[slug]/embed", "A lesson's player on another site."],
  ["/local/workshops", "Only on a developer's machine."],
  ["/local/workshops/[id]", "Only on a developer's machine."],
  ["/login", "Has a stricter rule of its own in next.config.ts."],
  ["/signup/checkout", "Sends somebody signed in on to the pricing page, and shows nothing."],
  ["/team/invite/[token]", "Shows the same to anybody who has the link."],
]);

const code = (file: string) => readFileSync(file, "utf8");
const isServerAction = (file: string) => /^["']use server["'];/m.test(code(file));

/** The files of ours that this one imports, also the ones it loads later. */
function imported(file: string) {
  return [...code(file).matchAll(/(?:\bfrom|\bimport|\bimport\()\s*["'](\.[^"']+)["']/g)].flatMap(
    ([, to]) => {
      const path = join(dirname(file), to ?? "");
      const found = [`${path}.ts`, `${path}.tsx`, path].find(
        (one) => /\.tsx?$/.test(one) && existsSync(one),
      );
      return found ? [found] : [];
    },
  );
}

/** Whether rendering this page can read who is signed in. What a button does on the server is
 * left out, because its answer is never the page that the browser keeps. */
function readsWhoIsSignedIn(page: string) {
  const seen = new Set([page]);
  for (const file of seen)
    for (const next of imported(file)) if (!isServerAction(next)) seen.add(next);
  return seen.has(join(src, "coursebuilder/current-user.ts"));
}

const pages = readdirSync(app, { recursive: true, encoding: "utf8" })
  .filter((file) => /(?:^|\/)page\.tsx$/.test(file))
  .map((file) => join(app, file));
const address = (page: string) => `/${relative(app, dirname(page))}`;

it("every page that reads who is signed in is under the rule, or says why it isn't", () => {
  const personal = pages.filter(readsWhoIsSignedIn).map(address);
  expect(personal.toSorted()).toEqual(
    [...PERSONAL_PAGES, ...PERSONAL_WHEN_SIGNED_IN, ...MAY_BE_KEPT.keys()].toSorted(),
  );
});

it("every page under the rule also has the part that covers coming to it inside the site", () => {
  const has = (one: string) => /<NotKept \/>/.test(code(join(app, one, "page.tsx")));
  expect([...PERSONAL_PAGES, ...PERSONAL_WHEN_SIGNED_IN].filter((one) => !has(one))).toEqual([]);
  // A visitor's pricing page is never loaded again by itself.
  expect(code(join(app, "pricing/page.tsx"))).toContain("{user ? <NotKept /> : null}");
});

it("only current-user.ts reads the session, so the list above can go by it", () => {
  const readers = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) =>
      /\.tsx?$/.test(file) &&
      !/\.test\.tsx?$/.test(file) &&
      /import (?:type )?\{[^}]*\bauth\b[^}]*\} from "[./]*\/server\/auth"/.test(
        code(join(src, file)),
      ),
  );
  expect(readers).toEqual(["coursebuilder/current-user.ts"]);
});
