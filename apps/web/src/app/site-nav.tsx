"use client";

import Form from "next/form";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { EggoMark } from "@egghead/ui/eggo-mark";
import { cn } from "@egghead/ui/utils";

/* Primary navigation from egghead-brand/navigation.html ("The Main Bar"):
   a floating tactile shelf — active page sits raised like the key you just
   pressed, search is a well, one yolk CTA per shelf. */

const NAV_LINKS = [{ href: "/workshops", label: "Workshops", prefetch: null }];
/** The page is made for each visitor, so nobody loads it before a click. */
const PRICING_LINK = { href: "/pricing", label: "Pricing", prefetch: false };

/** `unknown` until the first answer. `unchecked` when that check failed: the
 * visitor can sign in, and nothing here takes them for a visitor without access. */
export type SiteAccountState = "authenticated" | "anonymous" | "unchecked" | "unknown";

type SiteNavAccount = {
  displayName: string;
  hasProSubscription: boolean;
};

function isActive(pathname: string | null, href: string) {
  if (pathname === null) return false;
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

function SearchIcon() {
  return (
    <svg
      fill="none"
      height="15"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="2"
      viewBox="0 0 17 17"
      width="15"
    >
      <circle cx="7" cy="7" r="5.5" />
      <path d="M11.5 11.5L15.5 15.5" />
    </svg>
  );
}

function EggIcon() {
  return (
    <svg height="17" viewBox="0 0 24 28" width="14">
      <path
        d="M12 1.5C7 1.5 3 9.5 3 16c0 6 3.8 10.5 9 10.5S21 22 21 16c0-6.5-4-14.5-9-14.5z"
        fill="var(--color-cream)"
        stroke="var(--color-yolk-shadow)"
        strokeWidth="2"
      />
    </svg>
  );
}

/* The layout streams pathname and account state through one Suspense
   boundary. Its fallback keeps the same shelf visible without claiming
   the visitor is signed in or signed out before the request resolves. */
export function SiteNav({
  account,
  accountState,
}: {
  account?: SiteNavAccount;
  accountState: SiteAccountState;
}) {
  const pathname = usePathname();

  return (
    <SiteNavView
      accountState={accountState}
      pathname={pathname}
      {...(account ? { account } : {})}
    />
  );
}

function AccountLink({
  account,
  accountState,
  mobile = false,
}: {
  account?: SiteNavAccount;
  accountState: SiteAccountState;
  mobile?: boolean;
}) {
  const authenticated = accountState === "authenticated";
  const offersSignIn = accountState === "anonymous" || accountState === "unchecked";
  const accountName = account?.displayName || "Profile";
  const proLabel = account?.hasProSubscription ? "Pro" : "Free";

  return (
    <Link
      className={cn(
        "press rounded-xl text-sm font-extrabold",
        mobile
          ? "flex items-center justify-center gap-2 px-4 pt-[13px] pb-[11px] text-center"
          : "hidden items-center gap-2 px-5 pt-[11px] pb-[9px] lg:flex",
        offersSignIn
          ? "border border-yolk-shadow/40 bg-yolk-grad text-yolk-foreground shadow-btn hover:shadow-btn-hover"
          : "border border-border-strong bg-raised-grad text-foreground shadow-btn-ghost",
      )}
      href="/profile"
      aria-label={authenticated ? `Your profile, ${accountName}, ${proLabel} account` : undefined}
      prefetch={false}
    >
      {authenticated ? (
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-full bg-sage shadow-[0_0_4px_var(--color-sage)]"
        />
      ) : null}
      {authenticated ? (
        <span className="grid min-w-0 text-left leading-tight">
          <span className="max-w-[8rem] truncate">{accountName}</span>
          <span className="text-[0.65rem] font-black uppercase tracking-[0.12em] text-muted-foreground">
            {proLabel}
          </span>
        </span>
      ) : (
        <span>{offersSignIn ? "Sign in" : "Account"}</span>
      )}
    </Link>
  );
}

export function SiteNavView({
  account,
  accountState,
  freeMode = false,
  pathname,
}: {
  account?: SiteNavAccount;
  accountState: SiteAccountState;
  freeMode?: boolean;
  pathname: string | null;
}) {
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  // Not while the state is unknown, or it would show and go again for a member.
  const canBuy =
    !freeMode &&
    (accountState === "anonymous" ||
      (accountState === "authenticated" && account?.hasProSubscription === false));
  const links = canBuy ? [...NAV_LINKS, PRICING_LINK] : NAV_LINKS;

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();

        // Focus the nav search where it exists (desktop); otherwise go
        // to the search page, which focuses its own input.
        const input = searchRef.current;
        if (input && input.offsetParent !== null) {
          input.focus();
          input.select();
        } else {
          router.push("/q");
        }
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [router]);

  return (
    <header className="sticky top-3 z-40 mt-3 px-(--spacing-gutter)">
      <div className="relative mx-auto max-w-[70rem]">
        <nav
          aria-label="Primary"
          className="flex items-center gap-2.5 rounded-2xl border bg-surface-grad py-3 pr-3 pl-4 shadow-card"
        >
          <Link className="press flex items-center gap-1 rounded-xl pr-1.5" href="/">
            <EggoMark className="drop-shadow-[0_3px_4px_rgba(0,0,0,0.25)]" size={34} />
            <span className="text-xl font-black tracking-tight">egghead</span>
          </Link>

          <span aria-hidden className="mx-0.5 hidden size-1.5 lg:block" />

          <div className="hidden items-center gap-1.5 lg:flex">
            {links.map((link) => {
              const active = isActive(pathname, link.href);

              return (
                <Link
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "rounded-full text-sm",
                    active
                      ? "border border-border-strong bg-raised-grad px-4 py-2 font-extrabold text-foreground shadow-btn-ghost"
                      : "press px-4 py-2 font-bold text-muted-foreground hover:bg-(--hover-wash) hover:text-foreground",
                  )}
                  href={link.href}
                  key={link.href}
                  prefetch={link.prefetch}
                >
                  {link.label}
                </Link>
              );
            })}
          </div>

          <Form
            action="/q"
            className="ml-auto hidden w-48 items-center gap-2.5 rounded-full border border-border-strong bg-well px-4 py-2 text-muted-foreground shadow-well focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring xl:flex"
          >
            <SearchIcon />
            <input
              aria-label="Search egghead"
              className="w-full min-w-0 bg-transparent text-sm font-semibold text-foreground outline-none placeholder:text-foreground/35"
              name="q"
              placeholder="Search…"
              ref={searchRef}
            />
            <kbd className="ml-auto rounded-md border border-border-strong bg-surface-grad px-1.5 py-0.5 text-[10px] font-extrabold text-muted-foreground shadow-btn-ghost">
              ⌘K
            </kbd>
          </Form>

          <Link
            aria-label="Search"
            className="press ml-auto grid size-10 place-items-center rounded-xl border border-border-strong bg-surface-grad text-muted-foreground shadow-btn-ghost xl:hidden"
            href="/q"
          >
            <SearchIcon />
          </Link>

          {!freeMode ? (
            <AccountLink accountState={accountState} {...(account ? { account } : {})} />
          ) : null}

          <button
            aria-expanded={menuOpen}
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            className={cn(
              "grid size-10 place-items-center rounded-xl border lg:hidden",
              menuOpen
                ? "border-border-strong bg-well font-black text-foreground shadow-well"
                : "press border-yolk-shadow/40 bg-yolk-grad shadow-btn",
            )}
            onClick={() => setMenuOpen((open) => !open)}
            type="button"
          >
            {menuOpen ? (
              "✕"
            ) : (
              <span className="block space-y-1">
                <span className="block h-[2.5px] w-[18px] rounded-full bg-yolk-foreground" />
                <span className="block h-[2.5px] w-[18px] rounded-full bg-yolk-foreground" />
                <span className="block h-[2.5px] w-[12px] rounded-full bg-yolk-foreground" />
              </span>
            )}
          </button>
        </nav>

        {menuOpen ? (
          <div className="absolute inset-x-0 top-[calc(100%+0.75rem)] space-y-1.5 rounded-2xl border bg-surface-grad p-3 shadow-card-deep lg:hidden">
            {links.map((link) => {
              const active = isActive(pathname, link.href);

              return (
                <Link
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex items-center rounded-xl px-4",
                    active
                      ? "gap-3 border border-border-strong bg-raised-grad pt-[13px] pb-[11px] font-extrabold text-foreground shadow-btn-ghost"
                      : "press justify-between py-3 font-bold text-muted-foreground hover:bg-(--hover-wash)",
                  )}
                  href={link.href}
                  key={link.href}
                  prefetch={link.prefetch}
                >
                  {active ? <EggIcon /> : null}
                  {link.label}
                  {active ? null : <span className="font-black text-muted-foreground/40">→</span>}
                </Link>
              );
            })}

            {!freeMode ? (
              <>
                <div className="my-2 border-t border-border-soft" />
                <AccountLink accountState={accountState} mobile {...(account ? { account } : {})} />
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </header>
  );
}
