import type { ReactNode } from "react";

import type { CodeLinks } from "./code-links";

function CodeLink({ children, href, icon }: { children: ReactNode; href: string; icon: string }) {
  return (
    <a
      className="inline-flex min-h-11 items-center gap-2 text-sm font-bold text-foreground underline decoration-border-strong underline-offset-4 transition-colors hover:text-rust hover:decoration-current"
      href={href}
      rel="noopener noreferrer"
      target="_blank"
    >
      <svg
        aria-hidden
        className="shrink-0"
        fill="currentColor"
        height="16"
        viewBox="0 0 16 16"
        width="16"
      >
        <path d={icon} />
      </svg>
      {children}
    </a>
  );
}

const GITHUB =
  "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z";
const ANGLES =
  "M5.3 3.3 6.7 4.7 3.4 8l3.3 3.3-1.4 1.4L.6 8zM10.7 3.3 9.3 4.7 12.6 8l-3.3 3.3 1.4 1.4L15.4 8z";

/** The links to the code, and nothing at all without one. Open to everybody, member or not. */
export function ViewCode({ kind, links }: { kind: string; links: CodeLinks }) {
  if (!links.github && !links.playground) return null;

  return (
    <div className="-my-3 flex flex-wrap gap-x-6">
      {links.playground ? (
        <CodeLink href={links.playground} icon={ANGLES}>
          {`View code for this ${kind}`}
        </CodeLink>
      ) : null}
      {links.github ? (
        <CodeLink href={links.github} icon={GITHUB}>
          View code on GitHub
        </CodeLink>
      ) : null}
    </div>
  );
}
