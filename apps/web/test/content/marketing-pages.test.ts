import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as openLink } from "../../src/app/unsubscribed/route";
import { GET as openConfirmation } from "../../src/app/confirmed/route";
import { POST as stop } from "../../src/app/api/marketing/unsubscribe/route";
import { POST as yes } from "../../src/app/api/marketing/confirm/route";
import { noteSessionReadFailed } from "../../src/coursebuilder/session-read";

const api = vi.hoisted(() => ({
  unsubscribe: vi.fn(),
  confirm: vi.fn(),
  offerConfirmation: vi.fn(),
  session: vi.fn(),
  database: vi.fn(),
}));
vi.mock("../../src/marketing/list-database", () => ({ getMarketingListDatabase: api.database }));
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
  vi.stubEnv("EGGHEAD_MARKETING_CONFIRM", "true");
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
      "<h1>Do you want to stop our newsletters, announcements and offers?</h1>",
    );
    expect(page).not.toMatch(/<noscript|replaceChildren|\?\.|addEventListener\("load"/);
    expect(page).toContain('action="/api/marketing/unsubscribe"');
    expect(page).toContain('value="' + id + '"');
    expect(page).toContain("Unsubscribing you…");
    expect(page).toContain('aria-live="polite"');
    expect(page).toContain("controller.abort(), 10000");
    expect(page).toContain("prerenderingchange");
    expect(page).not.toContain("You’ve been unsubscribed");
    expect(api.database).not.toHaveBeenCalled();
    const answer = await stop(send("cio_id", id));
    expect(await answer.text()).toContain("You’ve been unsubscribed");
    expect(api.unsubscribe).toHaveBeenCalledWith({}, id, null, expect.any(Function));
  },
);
it("all five topic links need a click, including mixed case and repeated lists", async () => {
  await Promise.all(
    [
      "onboarding",
      "Course_completions",
      "5day_cursor_workshop",
      "online_presence",
      "portfolio_foundations",
      "other&from=ONLINE_PRESENCE",
      "Portfolio_Foundations&from=all",
    ].map(async (from) => {
      const page = await visit("cio_id=" + contact + "&from=" + from).text();
      expect(page).toContain("Do you want to stop");
      expect(page).toContain("This button stops our newsletters, announcements and offers.");
      expect(page).toContain("<span>sign-in</span> links.");
      expect(page).toContain(`Questions? Email ${support}.`);
      expect(page).toContain('addEventListener("submit"');
      expect(page).not.toContain("Unsubscribing you…");
      expect(page).not.toContain("prerenderingchange");
    }),
  );
  await Promise.all(
    ["", "all", "<invalid>"].map(async (from) => {
      expect(await visit("cio_id=" + contact + "&from=" + from).text()).toContain(
        "Unsubscribing you…",
      );
    }),
  );
  expect(api.unsubscribe).not.toHaveBeenCalled();
});
it("the address kept in history always asks before saving again", async () => {
  const html = await visit("cio_id=" + contact + "&ask=1").text();
  expect(html).toContain("Do you want to stop");
  expect(html).toContain('action="/api/marketing/unsubscribe"');
  expect(html).toContain("You’ll still get receipts");
  expect(html).toContain(`Questions? Email ${support}.`);
  expect(html).toContain('addEventListener("submit"');
  expect(html).not.toContain("prerenderingchange");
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
      const no = await stop(send("cio_id", contact, from));
      const again = await yes(send("proof", proof, from));
      expect(no.status).toBe(403);
      expect(again.status).toBe(403);
      expect(await no.text()).toContain("mailto:support@egghead.io");
      expect(await again.text()).toContain("mailto:support@egghead.io");
    }),
  );
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  expect(visit("cio_id=" + contact).status).toBe(404);
  expect((await openConfirmation(new Request(origin + "/confirmed"))).status).toBe(404);
  expect((await stop(send("cio_id", contact))).status).toBe(404);
  expect((await yes(send("proof", proof))).status).toBe(404);
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("EGGHEAD_MARKETING_PAGES", undefined);
  expect((await stop(send("cio_id", contact))).status).toBe(404);
  expect((await yes(send("proof", proof))).status).toBe(404);
  expect(api.session).not.toHaveBeenCalled();
  expect(api.database).not.toHaveBeenCalled();
});
async function wayBack() {
  api.session.mockResolvedValue({ id: "member" });
  const [receipt, offer, post] = await Promise.all([
    stop(send("cio_id", contact)),
    openConfirmation(new Request(origin + "/confirmed")),
    yes(send("proof", proof)),
  ]);
  return {
    status: [receipt.status, offer.status, post.status],
    receipt: await receipt.text(),
    offer: await offer.text(),
    post: await post.text(),
  };
}
const support = '<a href="mailto:support@egghead.io">support@egghead.io</a>';

it("with both settings the receipt, /confirmed and the POST lead back to our mail", async () => {
  const seen = await wayBack();
  expect(seen.status).toEqual([200, 200, 200]);
  expect(seen.receipt).toContain('action="/api/marketing/confirm"');
  expect(seen.receipt).toContain("get our emails again");
  expect(seen.offer).toContain("Yes, send me those emails");
  for (const html of [seen.receipt, seen.offer]) {
    expect(html).toContain('addEventListener("submit"');
    expect(html).not.toContain("prerenderingchange");
  }
  expect(seen.post).toContain("You’ll get our emails again.");
  expect(api.confirm).toHaveBeenCalledExactlyOnceWith({}, proof, "member");
});
it.each([undefined, "", "1", "TRUE", " true", "false"])(
  "with only the pages people can unsubscribe and nothing leads back (%s)",
  async (setting) => {
    vi.stubEnv("EGGHEAD_MARKETING_CONFIRM", setting);
    const seen = await wayBack();
    expect(seen.status).toEqual([200, 200, 403]);
    expect(api.unsubscribe).toHaveBeenCalledExactlyOnceWith(
      {},
      contact,
      "member",
      expect.any(Function),
    );
    expect(seen.receipt).toContain("You’ve been unsubscribed");
    expect(seen.receipt).toContain(`If this was a mistake, please email ${support}.`);
    for (const page of [seen.offer, seen.post]) {
      expect(page).toContain("We couldn’t turn your emails back on here.");
      expect(page).toContain(`Please email ${support} from the address you want them at.`);
    }
    for (const page of [seen.receipt, seen.offer, seen.post])
      expect(page).not.toMatch(
        /<script|<form|<button|proof|marketing\/confirm|sign in<|emails again/,
      );
    // Nothing was read or written for either of them.
    expect(api.offerConfirmation).not.toHaveBeenCalled();
    expect(api.confirm).not.toHaveBeenCalled();
    expect(api.session).toHaveBeenCalledOnce();
    expect(api.database).toHaveBeenCalledOnce();
  },
);
it.each(["true", undefined])(
  "without the pages the second setting opens nothing (%s)",
  async (setting) => {
    vi.stubEnv("EGGHEAD_MARKETING_PAGES", undefined);
    vi.stubEnv("EGGHEAD_MARKETING_CONFIRM", setting);
    const seen = await wayBack();
    expect(seen).toEqual({ status: [404, 404, 404], receipt: "", offer: "", post: "" });
    expect(api.session).not.toHaveBeenCalled();
    expect(api.database).not.toHaveBeenCalled();
  },
);
it("a read-only host opens nothing even with both settings", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  expect((await wayBack()).status).toEqual([404, 404, 404]);
  expect(api.database).not.toHaveBeenCalled();
});
it("a failed save offers the same operation again without showing success or logging the exception", async () => {
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  api.unsubscribe.mockRejectedValue(new Error("private detail"));
  const response = await stop(send("cio_id", contact));
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).toContain("<h1>We couldn’t unsubscribe you yet. Please try again.</h1>");
  expect(body).toContain(
    `${support} from the address that gets our emails, and we’ll do it for you.`,
  );
  expect(body).toContain("Try again");
  expect(body).toContain('value="' + contact + '"');
  expect(body + JSON.stringify(warning.mock.calls)).not.toMatch(
    /private detail|You’ve been unsubscribed/,
  );
});

it("a failed restart offers a restart with the original proof", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  api.confirm.mockRejectedValue(new Error());
  const response = await yes(send("proof", proof));
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).toContain("<h1>We couldn’t turn your emails back on yet. Please try again.</h1>");
  expect(body).toContain(`${support} from the address you want them at, and we’ll do it for you.`);
  expect(body).toContain('action="/api/marketing/confirm"');
  expect(body).toContain('name="proof" value="' + proof + '"');
  expect(body).not.toContain('action="/api/marketing/unsubscribe"');
  expect(body).not.toContain("prerenderingchange");
});

it("a signed-out reader can get help if mail keeps coming", async () => {
  const html = await (await stop(send("cio_id", contact))).text();
  expect(html).toContain("An email that’s already on its way may still arrive.");
  expect(html).toContain(
    `If they keep coming, email ${support} from the address that gets them, and we’ll stop them.`,
  );
  const question = (await visit("cio_id=" + contact).text()).split("<script")[0];
  expect(question).toContain("You’ll still get receipts");
  expect(question).toContain(`Questions? Email ${support}.`);
});

it("a signed-in visitor sees both recipients and can only undo with the proof from this save", async () => {
  api.session.mockResolvedValue({ id: "member" });
  api.unsubscribe.mockResolvedValue({ view: "saved", signedIn: true, proof });
  const first = await (await stop(send("cio_id", contact))).text();
  expect(api.unsubscribe).toHaveBeenCalledWith({}, contact, "member", expect.any(Function));
  expect(first).toContain("<p>An email that’s already on its way may still arrive.</p>");
  expect(first).toContain(
    `<p>We’ve unsubscribed the account you’re signed in with and the address your email came to. If another address still gets our emails, please email ${support} and we’ll take it off the list.</p>`,
  );
  expect(first).not.toContain("If they keep coming");
  expect(first).toContain('name="proof" value="' + proof + '"');
  expect(first).not.toContain(contact);
  api.unsubscribe.mockResolvedValue({ view: "saved", signedIn: true });
  const second = await (await stop(send("cio_id", contact))).text();
  expect(second).not.toContain("get our emails again");
  expect(second).toContain("If this was a mistake, please email");
});

it("oversize forms and failed session reads never save a partial choice", async () => {
  const large = "a".repeat(2049);
  const answers = await Promise.all([stop(send("cio_id", large)), yes(send("proof", large))]);
  expect(answers.map((answer) => answer.status)).toEqual([400, 400]);
  for (const html of await Promise.all(answers.map((answer) => answer.text())))
    expect(html).toContain("mailto:support@egghead.io");
  vi.spyOn(console, "error").mockImplementation(() => {});
  api.session.mockImplementationOnce(() => {
    noteSessionReadFailed();
    return null;
  });
  expect((await stop(send("cio_id", contact))).status).toBe(500);
  api.session.mockRejectedValue(new Error("private session error"));
  expect((await stop(send("cio_id", contact))).status).toBe(500);
  expect(api.unsubscribe).not.toHaveBeenCalled();
});
