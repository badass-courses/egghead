import { randomBytes } from "node:crypto";
import type { Choice } from "./page-choices";
import { pageStyle } from "./page-style";

type Action = { contact: string } | { proof: string };
export type Page =
  | Choice
  | { view: "auto" | "manual" | "topic"; contact: string }
  | { view: "missing" | "confirmed" | "closed" }
  | { view: "retry"; action: Action };
const support = '<a href="mailto:support@egghead.io">support@egghead.io</a>';
const topicHeading = "<h1>Do you want to stop our newsletters, announcements and offers?</h1>";
const receipts = "You’ll still get receipts, renewal notices and <span>sign-in</span> links.";
const questions = `<p>Questions? Email ${support}.</p>`;
const missing = `<h1>We couldn’t unsubscribe you here.</h1>
  <p>Please email ${support} from the address that gets our emails, and we’ll take it off the list.</p>`;
const closed = `<h1>We couldn’t turn your emails back on here.</h1>
  <p>Please email ${support} from the address you want them at.</p>`;

function retry(action: Action, button: string) {
  const stop = "contact" in action;
  const operation = stop ? "unsubscribe you" : "turn your emails back on";
  const address = stop ? "that gets our emails" : "you want them at";
  return `<h1>We couldn’t ${operation} yet. Please try again.</h1>
    ${button}
    <p>If it keeps failing, please email ${support} from the address ${address}, and we’ll do it for you.</p>`;
}

function form(action: Action, label: string, inline = false) {
  const [path, name, value] =
    "contact" in action
      ? ["unsubscribe", "cio_id", action.contact]
      : ["confirm", "proof", action.proof];
  // Only a validated contact or a base64url receipt can enter the markup.
  if (!/^[A-Za-z0-9_.-]+$/.test(value)) throw new Error("Invalid form value");
  return `<form action="/api/marketing/${path}" method="post"${inline ? ' class="inline"' : ""}>
    <input type="hidden" name="${name}" value="${value}"><button type="submit">${label}</button>
    <template class="retry">${retry(action, "<slot></slot>")}</template>
    <template class="refused">${"contact" in action ? missing : closed}</template></form>`;
}

function content(page: Page): string {
  switch (page.view) {
    case "auto":
    case "manual":
      return `${topicHeading}<p>${receipts}</p>${form(page, "Unsubscribe")}${questions}`;
    case "saved":
      return `<h1>You’ve been unsubscribed from egghead’s newsletters, announcements and offers.</h1>
        <p>${receipts}</p>
        ${page.signedIn ? `<p>This covers the account you’re signed in with and the address we sent this email to. If another address still gets our emails, please email ${support} and we’ll take it off the list.</p>` : `<p>An email that’s already on its way may still arrive. If they keep coming, email ${support} and we’ll stop them.</p>`}
        <div class="after">If this was a mistake, ${page.proof ? `you can ${form({ proof: page.proof }, "get our emails again", true)}.` : `please email ${support}.`}</div>`;
    case "topic":
      return `${topicHeading}
        <p>We can’t stop just the kind of email this link came with. This button stops our newsletters, announcements and offers. ${receipts}</p>
        ${form(page, "Unsubscribe")}${questions}`;
    case "missing":
      return missing;
    case "retry":
      return retry(page.action, form(page.action, "Try again"));
    case "ask":
      return `<h1>Do you want our emails again?</h1>
        <p>You’ll get our newsletters, announcements and offers. You can unsubscribe at any time.</p>
        ${form({ proof: page.proof ?? "" }, "Yes, send me those emails")}`;
    case "confirmed":
      return "<h1>You’ll get our emails again.</h1><p>You can unsubscribe at any time.</p>";
    case "closed":
      return closed;
    case "support":
      return `<h1>We couldn’t turn your emails back on here.</h1>
        <p>Please <a href="/login">sign in</a> and open this page again, or email ${support} from the address you want them at.</p>`;
    default:
      page satisfies never;
      throw new Error("Unknown mail page");
  }
}

// Only an ordinary link can submit without a click. Keep the HTML form
// available when scripts are blocked or the browser lacks fetch.
const automatic = `
    const navigation = window.performance && typeof performance.getEntriesByType === "function"
      && performance.getEntriesByType("navigation")[0];
    function start() {
      const heading = document.createElement("h1");
      heading.textContent = "Unsubscribing you…";
      result.textContent = "";
      result.appendChild(heading);
      save(initial, false);
    }
    if (!navigation || navigation.type !== "back_forward") {
      if (document.prerendering) document.addEventListener("prerenderingchange", start, {once:true});
      else start();
    }`;

function script(page: Page, nonce: string) {
  if (!("contact" in page || page.view === "retry" || ("proof" in page && page.proof))) return "";
  return `<script nonce="${nonce}">
  (function () {
    const result = document.querySelector("section");
    const initial = result.querySelector("form");
    if (!window.fetch || !window.AbortController || !window.URLSearchParams ||
        !window.FormData || !initial.querySelector("template").content) return;
    const question = initial.elements.cio_id && location.pathname === "/unsubscribed"
      ? result.cloneNode(true) : null;
    let confirmation;
    let askWhenRestored = false;
    let busy = false;
    function askOnReturn() {
      if (!question) return;
      askWhenRestored = true;
      if (result.dataset.choice === "auto") {
        history.replaceState(null, "", "/unsubscribed?cio_id=" +
          encodeURIComponent(initial.elements.cio_id.value) + "&ask=1");
      }
    }
    function show(source) {
      const copy = source.cloneNode(true);
      result.textContent = "";
      while (copy.firstChild) result.appendChild(copy.firstChild);
    }
    async function save(form, afterClick) {
      if (busy) return;
      busy = true;
      const button = form.querySelector("button");
      button.disabled = true;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const undo = question && form.elements.proof;
        if (undo) askOnReturn();
        const response = await fetch(form.getAttribute("action"), {
          method:"POST", body:new URLSearchParams(new FormData(form)),
          signal:controller.signal, redirect:"error", keepalive:true
        });
        if (!response.ok && response.status !== 403) throw new Error();
        const answer = new DOMParser().parseFromString(await response.text(),"text/html");
        const saved = answer.querySelector("section[data-choice]");
        if (response.status === 403) {
          askOnReturn();
          show(saved || form.querySelector(".refused").content);
          return;
        }
        if (!saved) throw new Error();
        askWhenRestored = false;
        if (undo && saved.dataset.choice === "confirmed") {
          // Back from an undo must show the question, even without a new GET.
          confirmation = saved;
          history.pushState(null, "", "/confirmed");
        }
        show(saved);
      } catch {
        // A firewall can return plain text. Reuse this form, including its
        // original action and hidden field, even after repeated failures.
        show(form.querySelector(".retry").content);
        button.textContent = "Try again";
        form.className = "";
        result.querySelector("slot").replaceWith(form);
        askOnReturn();
      } finally {
        clearTimeout(timer);
        button.disabled = false;
        busy = false;
        if (afterClick) {
          const title = result.querySelector("h1");
          title.tabIndex = -1;
          title.focus();
        }
      }
    }
    result.addEventListener("submit", event => {
      event.preventDefault();
      save(event.target, true);
    });
    addEventListener("popstate", () => {
      if (confirmation) show(location.pathname === "/confirmed" ? confirmation : question);
    });
    addEventListener("pageshow", event => {
      if (event.persisted && askWhenRestored) show(question);
    });
    ${page.view === "auto" ? automatic : ""}
  })();
  </script>`;
}

export const privateHeaders = {
  "cache-control": "private, no-store",
  "referrer-policy": "strict-origin",
  "x-robots-tag": "noindex, nofollow",
};
export function mailPage(page: Page, status = 200) {
  const nonce = randomBytes(16).toString("base64");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Emails | egghead</title><style nonce="${nonce}">${pageStyle}</style></head>
    <body><main>
      <a class="brand" href="/"><img src="/images/eggo.svg" alt="" width="38" height="39">egghead</a>
      <article>
        <svg class="letter" aria-hidden="true" viewBox="0 0 132 96" fill="none" stroke-linejoin="round" stroke-linecap="round" stroke-width="3">
          <g stroke="currentColor"><path d="M17 32l-7-2m9 14H5m107-12 7-2m-4 14h12"/>
          <path d="M59 10l-3-6m16 7 4-7m6 14 6-3M48 17l-5-3"/></g>
          <g transform="rotate(-6 66 53)" stroke="#1e2a38">
            <rect x="27" y="26" width="78" height="56" rx="7" fill="#e8b229"/>
            <path d="M29 77l34-29q3-3 6 0l34 29q-2 5-7 5H36q-6 0-7-5Z" fill="#f7c948"/>
            <path d="M28 31l34 26q4 3 8 0l34-26q-2-5-7-5H35q-5 0-7 5Z" fill="#ffdf78"/>
            <circle cx="66" cy="56" r="9" fill="#fdf8ec"/><circle cx="66" cy="56" r="4" fill="#f7c948" stroke="none"/>
          </g>
        </svg>
        <section data-choice="${page.view}" aria-live="polite" aria-atomic="true">${content(page)}</section>
      </article></main>${script(page, nonce)}</body></html>`,
    {
      status,
      headers: {
        ...privateHeaders,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
}
