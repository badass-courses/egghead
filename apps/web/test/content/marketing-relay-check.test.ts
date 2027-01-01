import { InngestTestEngine } from "@inngest/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { marketingRelayCheck, relayCheckEnabled } from "../../src/inngest/marketing-relay-check";
import { marked, relayCall, relayFailures, relaySettings } from "./marketing-relay";

const SETTING = "EGGHEAD_MARKETING_RELAY_CHECK";
const email = "test@example.invalid";
const identifiers = { id: "contact-A", cio_id: "number-A", email };
const person = { identifiers, attributes: {} };
let calls: unknown[] = [];
let lines: unknown[][] = [];
let found = { hits: [{ cio_id: "number-A" }], contact: person, cio: person };

beforeEach(() => {
  calls = [];
  lines = [];
  found = { hits: [{ cio_id: "number-A" }], contact: person, cio: person };
  // Neither the receiver nor delivery is on.
  for (const [name, value] of Object.entries(relaySettings)) vi.stubEnv(name, value);
  vi.stubEnv(SETTING, `${email}, contact-A,number-A`);
  for (const level of ["info", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...line) => void lines.push(line));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call = relayCall(url, init);
    calls.push(call);
    if (call.person) return marked(Response.json({ customer: found[call.person.by] }));
    return marked(Response.json({ results: found.hits }));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  expect(JSON.stringify(lines)).not.toMatch(/@|contact-A|number-A/);
});

const run = async () =>
  (await new InngestTestEngine({ function: marketingRelayCheck }).execute()).result;
const alarm = (reason: string) => [
  ["marketing_relay count=1 alert=marketing-relay-check reason=" + reason],
];

it("reads a known profile by its address and both numbers, and changes nothing", async () => {
  expect(await run()).toBe("works");
  expect(calls).toEqual([
    { find: email },
    { person: { id: "contact-A", by: "contact" } },
    { person: { id: "number-A", by: "cio" } },
  ]);
  expect(lines).toEqual([["marketing_relay check=works"]]);
});

const other = { identifiers: { ...identifiers, cio_id: "number-B" }, attributes: {} };
it.each([
  ["not-found-by-address", { hits: [] }],
  ["not-found-by-address", { hits: [{ cio_id: "number-B" }] }],
  ["not-found-by-contact", { contact: other }],
  ["not-found-by-number", { cio: { ...person, identifiers: { ...identifiers, id: "other" } } }],
])("says %s when the answer isn't our profile", async (reason, answer) => {
  Object.assign(found, answer);
  expect(await run()).toBe(reason);
  expect(lines).toEqual(alarm(reason));
});

it("says so when nobody has the contact", async () => {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
    marked(
      relayCall(url, init).person
        ? Response.json({}, { status: 404 })
        : Response.json({ results: found.hits }),
    ),
  );
  expect(await run()).toBe("not-found-by-contact");
  expect(lines).toEqual(alarm("not-found-by-contact"));
});

it.each(Object.entries(relayFailures))("fails and is tried again: %s", async (_name, failure) => {
  vi.stubGlobal("fetch", vi.fn(failure));
  const { error } = await new InngestTestEngine({ function: marketingRelayCheck }).execute();
  expect(error).toMatchObject({ message: "No answer" });
  expect(lines.filter(([line]) => String(line).includes("check="))).toEqual([]);
});

it("raises one alarm once the tries are used up", () => {
  const options: unknown = Reflect.get(marketingRelayCheck, "opts");
  if (typeof options !== "object" || options === null) throw new Error("No options");
  const failed: unknown = Reflect.get(options, "onFailure");
  if (typeof failed !== "function") throw new Error("No failure handler");
  failed({ error: new Error("private " + email) });
  expect(lines).toEqual(alarm("no-answer"));
});

it.each(["nonsense", `${email},contact-A`, `${email},contact-A,number-A,more`, "a,b,c"])(
  "asks nobody with a setting it can't read (%s)",
  async (value) => {
    vi.stubEnv(SETTING, value);
    expect(await run()).toBe("setting-malformed");
    expect(calls).toEqual([]);
    expect(lines).toEqual(alarm("setting-malformed"));
  },
);

it("is off without its setting", () => {
  expect(relayCheckEnabled()).toBe(true);
  vi.stubEnv(SETTING, undefined);
  expect(relayCheckEnabled()).toBe(false);
});
