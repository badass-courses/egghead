"use client";

import { useEffect } from "react";

/** Whether this document has shown a personal page. */
let watching = false;

/** `!important`, because nothing on the page may show it again. Only a fresh load does. */
function hidePage() {
  document.body.style.setProperty("display", "none", "important");
}

/** Hides this document and loads it again, if it has shown a personal page. Any other
 * document is left alone. Hidden first, so nothing shows in between, nor when it can't be
 * loaded. */
export function dropPersonalPages() {
  if (!watching) return;
  hidePage();
  window.location.reload();
}

/** On every page that shows something about the person who is signed in (personal-pages.ts).
 *
 * The header rule there covers a page that was opened by its address. Somebody who came by
 * a link of the site is still in the document of the page before, which the browser may keep
 * in memory with everything in it. So once a document has shown a personal page, it is
 * hidden when the browser puts it away, and loaded again if it ever comes back. The header
 * (site-nav-with-account.tsx) does the same with it once somebody has signed out, here or in
 * another tab.
 *
 * That holds for the rest of the document's life, also on other pages and after this
 * component has gone: Next keeps earlier pages in memory for the way back. */
export function NotKept() {
  useEffect(() => {
    if (watching) return;
    watching = true;
    window.addEventListener("pagehide", (event) => {
      if (event.persisted) hidePage();
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) dropPersonalPages();
    });
  }, []);
  return null;
}
