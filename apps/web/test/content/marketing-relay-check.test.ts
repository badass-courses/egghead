import { InngestTestEngine } from "@inngest/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { marketingRelayCheck, relayCheckEnabled } from "../../src/inngest/marketing-relay-check";
import { marked, relayCall, relayFailures, relaySettings } from "./marketing-relay";

type Call = ReturnType<typeof relayCall>;
const SETTING = "EGGHEAD_MARKETING_RELAY_CHECK";
const email = "Test@example.invalid";
const own = () => ({
  identifiers: { id: "contact-A", cio_id: "number-A", email: "test@example.invalid" },
  unsubscribed: false,
  attributes: {},
});
const nobody = { person: { id: "marketing-relay-check-nobody", by: "contact" } };
const gone = () => Response.json({}, { status: 404 });

let calls: Call[] = [];
let lines: string[] = [];
let person = own();
/** Takes the place of one answer. */
let instead: (call: Call) => Response | undefined;

function customerIo(call: Call) {
  if (call.stop) person.unsubscribed = true;
  if (call.stop) return Response.json({});
  if (call.find) return Response.json({ results: [{ cio_id: "number-A" }] });
  const { id, by } = call.person ?? {};
  const known = by === "cio" ? "number-A" : "contact-A";
  return id === known ? Response.json({ customer: person }) : gone();
}

beforeEach(() => {
  calls = [];
  lines = [];
  person = own();
  instead = () => undefined;
  // Neither the receiver nor delivery is on.
  for (const [name, value] of Object.entries(relaySettings)) vi.stubEnv(name, value);
  vi.stubEnv(SETTING, `${email}, contact-A,number-A`);
  for (const level of ["info", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...line) => void lines.push(line.join(" ")));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const call = relayCall(url, init);
    calls.push(call);
    return instead(call) ?? marked(customerIo(call));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  expect(lines.join()).not.toMatch(/@|contact-A|number-A/);
});

const execute = () => new InngestTestEngine({ function: marketingRelayCheck }).execute();
/** The one line that gets mailed once the tries are used up. */
function alarmAfter(error: unknown) {
  const options: unknown = Reflect.get(marketingRelayCheck, "opts");
  const failed: unknown = Reflect.get(Object(options), "onFailure");
  if (typeof failed !== "function") throw new Error("No failure handler");
  lines = [];
  failed({ error });
  return lines;
}
const alarm = (reason: string) => ["marketing_relay count=1 alert=marketing-relay-check " + reason];
const stops = () => calls.filter((call) => call.stop);

it("finds the test profile, stops it, and says that it saw the stop", async () => {
  expect((await execute()).result).toBe("seen");
  const number = { person: { id: "number-A", by: "cio" } };
  expect(calls).toEqual([
    { find: email },
    { person: { id: "contact-A", by: "contact" } },
    number,
    nobody,
    number,
    { stop: "number-A" },
    number,
  ]);
  expect(lines).toEqual(["marketing_relay reads=works stop=seen"]);
});

it("only says that a stop was accepted once the profile is off anyway", async () => {
  person.unsubscribed = true;
  expect((await execute()).result).toBe("accepted");
  expect(stops()).toEqual([{ stop: "number-A" }]);
  expect(lines).toEqual(["marketing_relay reads=works stop=accepted"]);
});

const hits = (...numbers: string[]) =>
  Response.json({ results: numbers.map((number) => ({ cio_id: number })) });
const other = (change: object) =>
  Response.json({ customer: { ...own(), identifiers: { ...own().identifiers, ...change } } });
const reading = (by: string, id: string) => (call: Call) =>
  call.person?.by === by && call.person.id === id;
const byContact = reading("contact", "contact-A");
const byNumber = reading("cio", "number-A");
const byNobody = reading("contact", nobody.person.id);
const byAddress = (call: Call) => call.find !== undefined;

it.each<[string, (call: Call) => boolean, () => Response]>([
  ["at=address reason=not-found", byAddress, () => hits()],
  ["at=address reason=not-found", byAddress, () => hits("number-B")],
  ["at=address reason=not-found", byAddress, () => hits("number-A", "number-B")],
  ["at=address reason=unclear", byAddress, gone],
  ["at=contact reason=not-found", byContact, gone],
  ["at=contact reason=not-found", byContact, () => other({ cio_id: "number-B" })],
  ["at=contact reason=not-found", byContact, () => other({ email: "b@example.invalid" })],
  ["at=contact reason=unclear", byContact, () => other({ id: "contact-B" })],
  ["at=number reason=not-found", byNumber, gone],
  ["at=number reason=not-found", byNumber, () => other({ id: "contact-B" })],
  [
    "at=number reason=unclear",
    byNumber,
    () => Response.json({ customer: { ...own(), unsubscribed: undefined } }),
  ],
  ["at=nobody reason=found", byNobody, () => Response.json({ customer: own() })],
  ["at=address reason=unreadable", byAddress, () => new Response("private " + email)],
  ["at=contact reason=unexpected", byContact, () => Response.json({}, { status: 202 })],
])("stops nobody and says %s", async (reason, when, answer) => {
  instead = (call) => (when(call) ? marked(answer()) : undefined);
  const { error } = await execute();
  expect(alarmAfter(error)).toEqual(alarm(reason));
  expect(stops()).toEqual([]);
});

it("looks again right before the stop, on every try", async () => {
  let reads = 0;
  instead = (call) => {
    if (!byNumber(call)) return undefined;
    reads++;
    return reads === 2 ? marked(other({ id: "contact-B" })) : undefined;
  };
  const { error } = await execute();
  expect(alarmAfter(error)).toEqual(alarm("at=number reason=not-found"));
  expect(stops()).toEqual([]);
});

it("doesn't take an accepted stop for a stop", async () => {
  instead = (call) => (call.stop ? marked(Response.json({})) : undefined);
  const { error } = await execute();
  expect(alarmAfter(error)).toEqual(alarm("at=readback reason=not-stopped"));
  instead = (call) => (call.stop ? marked(gone()) : undefined);
  expect(alarmAfter((await execute()).error)).toEqual(alarm("at=stop reason=unexpected"));
});

const reasons: Record<string, string> = {
  refused: "refused",
  "over the minute": "limit",
  "over the day": "limit",
  "without Customer.io": "unavailable",
  gone: "unmarked",
  "gone, with an empty list": "unmarked",
  "gone, with a page": "unmarked",
  "not answering": "unreachable",
};
const places: [string, (call: Call) => boolean][] = [
  ["address", byAddress],
  ["nobody", byNobody],
  ["stop", (call) => call.stop !== undefined],
];
const failures = Object.entries(reasons).flatMap(([name, reason]) =>
  places.map(([at, when]) => ({ name, reason, at, when })),
);
it.each(failures)(
  "says why there's no answer: $name at $at",
  async ({ name, reason, at, when }) => {
    instead = (call) => (when(call) ? relayFailures[name]?.() : undefined);
    const { error } = await execute();
    expect(lines).toContain("marketing_relay failed=" + reason);
    expect(lines.join()).not.toContain("works");
    expect(alarmAfter(error)).toEqual(alarm(`at=${at} reason=${reason}`));
  },
);

it("says so when it can't sign in", async () => {
  vi.stubEnv("VERCEL_OIDC_TOKEN", undefined);
  const { error } = await execute();
  expect(alarmAfter(error)).toEqual(alarm("at=address reason=token"));
  expect(calls).toEqual([]);
});

it("passes on the relay's alarm about the day, and still takes the answer", async () => {
  instead = (call) => {
    if (!byAddress(call)) return undefined;
    const answer = marked(hits("number-A"));
    answer.headers.set("x-customer-io-relay-day", "1");
    return answer;
  };
  expect((await execute()).result).toBe("seen");
  expect(lines).toEqual([
    "marketing_relay count=1 alert=marketing-relay-day-mostly-used",
    "marketing_relay reads=works stop=seen",
  ]);
});

it("never passes on an error it doesn't know", () => {
  expect(alarmAfter(new Error("private " + email))).toEqual(alarm("at=unknown reason=unknown"));
  expect(alarmAfter(undefined)).toEqual(alarm("at=unknown reason=unknown"));
});

it.each(["nonsense", `${email},contact-A`, `${email},contact-A,number-A,more`, "a,b,c"])(
  "asks nobody with a setting it can't read (%s)",
  async (value) => {
    vi.stubEnv(SETTING, value);
    expect(alarmAfter((await execute()).error)).toEqual(alarm("at=setting reason=malformed"));
    expect(calls).toEqual([]);
  },
);

it("is off without its setting", () => {
  expect(relayCheckEnabled()).toBe(true);
  vi.stubEnv(SETTING, undefined);
  expect(relayCheckEnabled()).toBe(false);
});
