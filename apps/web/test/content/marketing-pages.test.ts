import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as openLink } from "../../src/app/unsubscribed/route";
import { GET as openConfirmation } from "../../src/app/confirmed/route";
import { POST as stop } from "../../src/app/api/marketing/unsubscribe/route";
import { POST as yes } from "../../src/app/api/marketing/confirm/route";

const api = vi.hoisted(() => ({
  unsubscribe: vi.fn(),
  confirm: vi.fn(),
  offerConfirmation: vi.fn(),
  session: vi.fn(),
  database: vi.fn(),
}));
vi.mock("../../src/db/adapter", () => ({ getEggheadDatabase: api.database }));
vi.mock("../../src/marketing/page-choices", () => api);
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: api.session }));
const origin = "https://egghead.io";
const contact = "co_123456789abcd";
const proof = "synthetic.signature";
const visit = (query = "") => openLink(new Request(origin + "/unsubscribed?" + query));
function send(name: string, value: string, from = origin) {
  return new Request(origin + "/api/marketing/" + (name === "proof" ? "confirm" : "unsubscribe"), {
    method: "POST",
    headers: { origin: from },
    body: new URLSearchParams({ [name]: value }),
  });
}
beforeEach(() => {
  vi.stubEnv("EGGHEAD_MARKETING_PAGES", "true");
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  api.session.mockResolvedValue(null);
  api.database.mockReturnValue({});
  api.unsubscribe.mockResolvedValue({ view: "saved", proof });
  api.confirm.mockResolvedValue(true);
  api.offerConfirmation.mockResolvedValue({ view: "ask", proof });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it.each([contact, "co_0123456789abcdef1234"])(
  "both contact formats work without a lookup on GET and have a real form without scripts (%s)",
  async (id) => {
    const page = await visit("cio_id=" + id).text();
    expect(page).toContain(
      "<noscript><h1>Do you want to stop our newsletters, announcements and offers?</h1>",
    );
    expect(page).toContain('action="/api/marketing/unsubscribe"');
    expect(page).toContain('value="' + id + '"');
    expect(page).toContain("Unsubscribing you…");
    expect(page).toContain('aria-live="polite"');
    expect(page).toContain("controller.abort(), 10000");
    expect(page).toContain('addEventListener("load"');
    expect(page).not.toContain("You’ve been unsubscribed");
    expect(api.database).not.toHaveBeenCalled();
    const answer = await stop(send("cio_id", id));
    expect(await answer.text()).toContain("You’ve been unsubscribed");
    expect(api.unsubscribe).toHaveBeenCalledWith({}, id, null);
  },
);
it("only the three topic links need a click, including mixed case and repeated lists", async () => {
  await Promise.all(
    ["onboarding", "Course_completions", "5day_cursor_workshop", "other&from=onboarding"].map(
      async (from) => {
        const page = await visit("cio_id=" + contact + "&from=" + from).text();
        expect(page).toContain("Do you want to stop");
        expect(page).toContain("This button stops our newsletters, announcements and offers.");
        expect(page).toContain("<span>sign-in</span> links.");
        expect(page).not.toContain("Unsubscribing you…");
        expect(page).not.toContain("<div data-auto");
      },
    ),
  );
  await Promise.all(
    ["", "all", "<invalid>"].map(async (from) => {
      expect(await visit("cio_id=" + contact + "&from=" + from).text()).toContain("data-auto");
    }),
  );
  expect(api.unsubscribe).not.toHaveBeenCalled();
});
it("missing and malformed contacts never use a cookie, and log only lengths", async () => {
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  api.session.mockResolvedValue({ id: "member" });
  await Promise.all(
    [
      "",
      "cio_id=",
      "cio_id=private",
      "cio_id=" + contact + "&cio_id=" + contact,
      "cio_id=co_" + "a".repeat(101),
    ].map(async (query) => {
      expect(await visit(query).text()).toContain("We couldn’t unsubscribe");
    }),
  );
  expect(await (await stop(send("cio_id", "private"))).text()).toContain("We couldn’t unsubscribe");
  expect(JSON.stringify(warning.mock.calls)).toContain("length=7");
  expect(JSON.stringify(warning.mock.calls)).not.toMatch(/private|co_/);
  expect(api.database).not.toHaveBeenCalled();
});
it("neither a query nor an unsigned click can confirm a contact", async () => {
  const url = origin + "/confirmed?cio_id=" + contact;
  expect(await (await openConfirmation(new Request(url))).text()).toContain("We couldn’t turn");
  expect(await (await yes(send("cio_id", contact))).text()).toContain("We couldn’t turn");
  expect(api.confirm).not.toHaveBeenCalled();
  api.session.mockResolvedValue({ id: "member" });
  expect(await (await openConfirmation(new Request(url))).text()).toContain(
    "Yes, send me those emails",
  );
  expect(api.offerConfirmation).toHaveBeenCalledWith({}, "member");
  expect(api.confirm).not.toHaveBeenCalled();
  expect(await (await yes(send("proof", proof))).text()).toContain("You’ll get our emails again.");
  expect(api.confirm).toHaveBeenCalledWith({}, proof, "member");
});
it("refuses other origins, read-only hosts and the off switch before reading a session", async () => {
  await Promise.all(
    ["", "null", "https://other.example", "https://egghead.io.example"].map(async (from) => {
      expect((await stop(send("cio_id", contact, from))).status).toBe(403);
      expect((await yes(send("proof", proof, from))).status).toBe(403);
    }),
  );
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  expect((await stop(send("cio_id", contact))).ok).toBe(false);
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("EGGHEAD_MARKETING_PAGES", undefined);
  expect((await stop(send("cio_id", contact))).status).toBe(404);
  expect((await yes(send("proof", proof))).status).toBe(404);
  expect(api.session).not.toHaveBeenCalled();
  expect(api.database).not.toHaveBeenCalled();
});
it("a failed save offers the same operation again without showing success or logging the exception", async () => {
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  api.unsubscribe.mockRejectedValue(new Error("private detail"));
  const response = await stop(send("cio_id", contact));
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).toContain("Try again");
  expect(body).toContain('value="' + contact + '"');
  expect(body + JSON.stringify(warning.mock.calls)).not.toMatch(
    /private detail|You’ve been unsubscribed/,
  );
});

it("a signed-in visitor sees both recipients and can only undo with the proof from this save", async () => {
  api.session.mockResolvedValue({ id: "member" });
  api.unsubscribe.mockResolvedValue({ view: "saved", signedIn: true, proof });
  const first = await (await stop(send("cio_id", contact))).text();
  expect(api.unsubscribe).toHaveBeenCalledWith({}, contact, "member");
  expect(first).toContain(
    "That’s for the account you’re signed in with, and for the address this link was sent to.",
  );
  expect(first).toContain('name="proof" value="' + proof + '"');
  expect(first).not.toContain(contact);
  api.unsubscribe.mockResolvedValue({ view: "saved", signedIn: true });
  const second = await (await stop(send("cio_id", contact))).text();
  expect(second).not.toContain("get our emails again");
  expect(second).toContain("If this was a mistake, please email");
});

it("oversize forms and failed session reads never save a partial choice", async () => {
  expect((await stop(send("cio_id", "a".repeat(2049)))).status).toBe(400);
  vi.spyOn(console, "error").mockImplementation(() => {});
  api.session.mockRejectedValue(new Error("private session error"));
  expect((await stop(send("cio_id", contact))).status).toBe(500);
  expect(api.unsubscribe).not.toHaveBeenCalled();
});
