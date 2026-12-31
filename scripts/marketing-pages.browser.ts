// Run locally and open the printed URL. Real documents and navigation, fake saves.
import { createServer } from "node:http";
import { mailPage } from "../apps/web/src/marketing/page-html";
import { unsubscribePage } from "../apps/web/src/marketing/page-routes";

process.env["EGGHEAD_RUNTIME"] = "local";
process.env["EGGHEAD_MARKETING_PAGES"] = "true";
const contact = "co_123456789abcd";
const harness = `<!doctype html><meta charset="utf-8"><title>Mail page checks</title>
<pre>Running…</pre><iframe width="390" height="700"></iframe>
<script type="module">
  const report = document.querySelector("pre");
  const frame = document.querySelector("iframe");
  const doc = () => frame.contentDocument;
  const heading = () => doc().querySelector("h1")?.textContent || "";
  const question = () => heading().startsWith("Do you want to stop");
  const button = () => doc().querySelector("button");
  const receipt = () => heading().startsWith("You’ve been unsubscribed");
  function check(ok, message) { if (!ok) throw new Error(message); }
  async function wait(test, message) {
    const until = Date.now() + 5000;
    while (!test()) {
      check(Date.now() < until, message);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  async function calls(expected) {
    const actual = await (await fetch("/calls")).text();
    check(actual === expected, "Expected [" + expected + "], saw [" + actual + "]");
  }
  async function limited(path, label, operation) {
    const previous = doc();
    const before = await (await fetch("/calls")).text();
    frame.src = path;
    await wait(() => doc() !== previous && button()?.innerText === label &&
      doc().readyState === "complete", "missing form on " + path);
    const undo = label === "get our emails again";
    const opened = undo ? before + ",stop" : before;
    await calls(opened);
    const stop = operation === "stop";
    const title = stop ? "We couldn’t unsubscribe you yet." : "We couldn’t turn your emails back on yet.";
    for (let i = 1; i <= 2; i++) {
      await fetch("/limit-next");
      const old = doc().querySelector("h1");
      button().click();
      await wait(() => doc().querySelector("h1") !== old && button()?.innerText === "Try again",
        "missing retry on " + path);
      check(heading() === title + " Please try again.", "wrong retry");
      check(doc().querySelector('a[href="mailto:support@egghead.io"]'), "missing Support link");
      check(doc().activeElement === doc().querySelector("h1"), "retry heading lost focus");
      check(!doc().location.href.includes("synthetic"), "proof in address");
      await calls(opened + ("," + operation).repeat(i));
    }
    button().click();
    await wait(() => stop ? receipt() : heading().startsWith("You’ll get"), "retry failed on " + path);
    await calls(opened + ("," + operation).repeat(3));
    restore();
    check(path === "/confirmed" ? heading() === "Do you want our emails again?" : question(),
      "restored an outdated answer on " + path);
    await calls(opened + ("," + operation).repeat(3));
    report.textContent += "\\nPASS — 429, retry and success for " + label;
  }
  function restore() {
    frame.contentWindow.dispatchEvent(new PageTransitionEvent("pageshow", {persisted:true}));
  }
  async function undo(expected) {
    await wait(receipt, "no receipt");
    button().click();
    await wait(() => heading().startsWith("You’ll get"), "undo failed");
    check(doc().location.pathname === "/unsubscribed" && doc().location.search.includes("ask=1"),
      "undo should stay on the question page");
    await calls(expected);
  }
  async function reloadQuestion(expected) {
    const previous = doc();
    frame.contentWindow.location.reload();
    await wait(() => doc() !== previous && doc().readyState === "complete" && question(), "reload should ask");
    await calls(expected);
  }
  try {
    const link = "/unsubscribed?cio_id=${contact}";
    frame.src = link + "&blocked";
    await wait(() => question() && doc().readyState === "complete", "no fallback");
    check(doc().querySelector("h1").offsetHeight > 0, "no visible heading");
    check(button().innerText === "Unsubscribe" && button().offsetWidth > 0, "no button");
    await calls("");
    button().click();
    await wait(receipt, "manual save failed");
    await calls("stop");
    report.textContent = "PASS — blocked script and manual save";

    frame.src = link + "&slow";
    await wait(() => doc().location.search.includes("slow") && receipt(), "save waited for logo");
    check(!doc().querySelector("img").complete, "expected a pending image");
    await fetch("/release");
    await wait(() => doc().readyState === "complete", "logo did not finish");
    await undo("stop,stop,undo");
    await reloadQuestion("stop,stop,undo");
    report.textContent += "\\nPASS — pending logo, undo and reload";

    frame.src = "/away";
    await wait(() => doc().location.pathname === "/away" && doc().readyState === "complete", "missing previous page");
    frame.src = link + "&fail";
    await wait(() => button()?.innerText === "Try again", "no retry");
    check(frame.contentWindow.location.search.includes("ask=1"), "automatic retry in history");
    button().click();
    const untilUndo = "stop,stop,undo,stop,stop,undo";
    await undo(untilUndo);
    frame.contentWindow.history.back();
    await wait(() => doc().location.pathname === "/away", "Back should leave the undo");
    frame.contentWindow.history.forward();
    await wait(() => question() && doc().readyState === "complete", "Forward should ask");
    await calls(untilUndo);
    button().click();
    await wait(receipt, "no receipt after unsubscribing again");
    await calls(untilUndo + ",stop");
    restore();
    check(question(), "restored receipt should ask");
    await calls(untilUndo + ",stop");
    report.textContent += "\\nPASS — retry, undo, Back, Forward, another stop and restore";

    frame.src = link + "&refused";
    await wait(() => heading().startsWith("We couldn’t unsubscribe"), "no refusal page");
    check(!button(), "403 should lead to Support");
    check(doc().querySelector('a[href="mailto:support@egghead.io"]'), "missing Support link");
    report.textContent += "\\nPASS — refused form shows Support";

    frame.src = link + "&slow-body";
    await wait(() => button()?.innerText === "Try again", "400 should allow a retry");
    button().focus();
    button().click();
    await wait(receipt, "retry after 400 failed");
    check(doc().activeElement === doc().querySelector("h1"), "lost focus on retry");
    report.textContent += "\\nPASS — 400, retry and keyboard focus";

    const saved = doc();
    frame.src = link;
    await wait(() => doc() !== saved && receipt(), "no first save");
    check(doc().activeElement !== doc().querySelector("h1"), "automatic focus");
    const previous = doc();
    const beforeReload = await (await fetch("/calls")).text();
    frame.contentWindow.location.reload();
    await wait(() => doc() !== previous && receipt(), "reload should save");
    const beforeBack = beforeReload + ",stop";
    await calls(beforeBack);
    frame.src = "/away";
    await wait(() => doc().location.pathname === "/away", "failed to leave");
    frame.contentWindow.history.back();
    await wait(() => question() && doc().readyState === "complete", "Back should ask after a save");
    await calls(beforeBack);
    report.textContent += "\\nPASS — reload saves, Back asks";
    frame.src = link + "&bare";
    await wait(() => heading().startsWith("We couldn’t unsubscribe"), "no plain refusal page");
    check(!button() && doc().querySelector('a[href="mailto:support@egghead.io"]'), "bare 403 should lead to Support");
    report.textContent += "\\nPASS — plain refusal shows Support";
    await limited(link + "&from=other&from=ONLINE_PRESENCE", "Unsubscribe", "stop");
    await limited(link + "&from=portfolio_foundations", "Unsubscribe", "stop");
    await limited(link + "&ask=1", "Unsubscribe", "stop");
    await limited(link, "get our emails again", "undo");
    await limited("/confirmed", "Yes, send me those emails", "undo");
    report.textContent += "\\nPASS — all forms";
  } catch (error) {
    report.textContent += "\\nFAIL — " + error.message;
  }
</script>`;

const calls: string[] = [];
let fail = false;
let slowBody = false;
let refused = false;
let bare = false;
let limited = false;
let slow = false;
let release: (() => void) | undefined;
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const send = async (page: Response) => {
    // Only the test fixture can be embedded by the same-origin test runner.
    const headers = Object.fromEntries(page.headers);
    let policy = (headers["content-security-policy"] ?? "").replace(
      "frame-ancestors 'none'",
      "frame-ancestors 'self'",
    );
    if (url.searchParams.has("blocked"))
      policy = policy.replace(/script-src [^;]+/, "script-src 'none'");
    headers["content-security-policy"] = policy;
    res.writeHead(page.status, headers).end(await page.text());
  };
  res.setHeader("Cache-Control", "no-store");
  switch (url.pathname) {
    case "/":
      calls.length = 0;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(harness);
      break;
    case "/calls":
      res.end(calls.join(","));
      break;
    case "/limit-next":
      limited = true;
      res.end();
      break;
    case "/confirmed":
      void send(mailPage({ view: "ask", proof: "synthetic.signature" }));
      break;
    case "/away":
      res.end("Another page");
      break;
    case "/unsubscribed":
      fail = url.searchParams.has("fail");
      slowBody = url.searchParams.has("slow-body");
      refused = url.searchParams.has("refused");
      bare = url.searchParams.has("bare");
      slow = url.searchParams.has("slow");
      void send(unsubscribePage(new Request(url)));
      break;
    case "/images/eggo.svg":
      if (slow) release = () => res.end();
      else res.end();
      break;
    case "/release":
      release?.();
      release = undefined;
      slow = false;
      res.end();
      break;
    case "/api/marketing/unsubscribe":
    case "/api/marketing/confirm": {
      const stop = url.pathname.endsWith("/unsubscribe");
      const expected = stop ? "cio_id=" + contact : "proof=synthetic.signature";
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        calls.push(
          req.method !== "POST" || body !== expected ? "unexpected" : stop ? "stop" : "undo",
        );
        if (limited) {
          limited = false;
          res.writeHead(429, { "content-type": "text/plain" }).end("Too Many Requests");
        } else if (bare) {
          res.writeHead(403).end("Forbidden");
        } else if (!stop) {
          void send(mailPage({ view: "confirmed" }));
        } else if (refused || slowBody) {
          void send(mailPage({ view: "missing" }, refused ? 403 : 400));
          slowBody = false;
        } else {
          void send(
            fail
              ? mailPage({ view: "retry", action: { contact } }, 500)
              : mailPage({ view: "saved", signedIn: false, proof: "synthetic.signature" }),
          );
          fail = false;
        }
      });
      break;
    }
    default:
      res.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log("http://127.0.0.1:" + address.port);
});
