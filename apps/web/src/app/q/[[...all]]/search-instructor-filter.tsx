"use client";

import { useEffect, useId, useRef, useState } from "react";
import { SkeletonBox } from "skullet/react";
import { useRouter } from "next/navigation";

import type { SearchInstructor } from "../../../content/instructors";
import { searchHref } from "./search-href";

function ChevronsUpDownIcon() {
  return (
    <svg
      aria-hidden
      fill="none"
      height="16"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
      width="16"
    >
      <path d="m7 15 5 5 5-5M7 9l5-5 5 5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      aria-hidden
      fill="none"
      height="16"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.5"
      viewBox="0 0 24 24"
      width="16"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

const INSTRUCTOR_SKELETON_WIDTHS = ["72%", "58%", "81%", "49%", "66%", "54%"];

function instructorsFromResponse(value: unknown): SearchInstructor[] {
  if (typeof value !== "object" || value === null || !("instructors" in value)) return [];
  const { instructors } = value;
  if (!Array.isArray(instructors)) return [];
  return instructors.filter(
    (entry: unknown): entry is SearchInstructor =>
      typeof entry === "object" &&
      entry !== null &&
      "name" in entry &&
      typeof entry.name === "string" &&
      "resourceCount" in entry &&
      typeof entry.resourceCount === "number",
  );
}

export function SearchInstructorFilter({
  contentType,
  instructor,
  term,
}: {
  contentType?: string | undefined;
  instructor?: string | undefined;
  term?: string | undefined;
}) {
  const router = useRouter();
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [filterTerm, setFilterTerm] = useState("");
  const [matches, setMatches] = useState<SearchInstructor[]>([]);
  const [lookupState, setLookupState] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    if (!open) return () => {};

    function closeOnOutsidePress(event: PointerEvent) {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      setOpen(false);
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        // Closing unmounts the focused panel input — put keyboard users back
        // on the trigger instead of dropping focus to <body>.
        triggerRef.current?.focus();
      }
    }

    document.addEventListener("pointerdown", closeOnOutsidePress);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePress);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return () => {};
    const query = filterTerm.trim();
    setMatches([]);
    setLookupState("loading");

    const controller = new AbortController();
    const timeout = setTimeout(
      async () => {
        try {
          const response = await fetch(`/api/instructors?q=${encodeURIComponent(query)}`, {
            signal: controller.signal,
          });
          if (!response.ok) throw new Error("Instructor lookup failed.");
          const instructors = instructorsFromResponse(await response.json());
          if (controller.signal.aborted) return;
          setMatches(instructors);
          setLookupState("ready");
        } catch {
          if (!controller.signal.aborted) setLookupState("error");
        }
      },
      query ? 200 : 0,
    );

    return () => {
      controller.abort();
      clearTimeout(timeout);
    };
  }, [filterTerm, open]);

  function toggleOpen() {
    setOpen((wasOpen) => {
      if (wasOpen) return false;
      setFilterTerm("");
      setMatches([]);
      setLookupState("loading");
      return true;
    });
  }

  function refine(value: string) {
    router.push(
      searchHref({
        contentType,
        // Re-selecting the active instructor clears the filter.
        instructor: value === instructor ? "" : value,
        term,
      }),
    );
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div className="egghead-search-filter" ref={rootRef}>
      <button
        ref={triggerRef}
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={toggleOpen}
        type="button"
      >
        <span>{instructor || "Instructor"}</span>
        <ChevronsUpDownIcon />
      </button>
      {open ? (
        <div className="egghead-search-filter-panel">
          <input
            aria-label="Search instructors"
            // The panel exists to be typed in the moment it opens.
            // oxlint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            onChange={(event) => setFilterTerm(event.currentTarget.value)}
            placeholder="Search instructors"
            type="search"
            value={filterTerm}
          />
          <output className="sr-only">
            {lookupState === "loading" ? "Loading instructors." : ""}
          </output>
          {/* A styled combobox popover — the native select/datalist the rule
              suggests is exactly what this component replaces. */}
          {/* oxlint-disable jsx-a11y/no-noninteractive-element-to-interactive-role, jsx-a11y/prefer-tag-over-role */}
          <ul aria-label="Filter by instructor" id={listboxId} role="listbox">
            {instructor ? (
              <li key="all" role="none">
                <button
                  aria-selected={false}
                  onClick={() => refine("")}
                  role="option"
                  type="button"
                >
                  All instructors
                  <span data-option-check="hidden">
                    <CheckIcon />
                  </span>
                </button>
              </li>
            ) : null}
            {matches.map((match) => (
              <li key={match.name} role="none">
                <button
                  aria-selected={match.name === instructor}
                  onClick={() => refine(match.name)}
                  role="option"
                  type="button"
                >
                  {match.name}
                  <span data-option-check={match.name === instructor ? "visible" : "hidden"}>
                    <CheckIcon />
                  </span>
                </button>
              </li>
            ))}
            {lookupState === "loading" ? (
              INSTRUCTOR_SKELETON_WIDTHS.map((width) => (
                <li aria-hidden className="egghead-search-filter-skeleton" key={width}>
                  <SkeletonBox height="1rem" width={width} />
                </li>
              ))
            ) : lookupState === "error" || matches.length === 0 ? (
              <li className="egghead-search-filter-empty">
                {lookupState === "error" ? "Unable to load instructors." : "No instructors found."}
              </li>
            ) : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
