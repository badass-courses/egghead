"use client";
import { EggoMark } from "@egghead/ui/eggo-mark";
import Link from "next/link";
import { useRef, useState } from "react";
import type { CourseRecord } from "./course-records";
import "./records.css";

type Member = { userId: string; name: string; email: string };
type Entry = CourseRecord & { person: Member };
const date = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const home = "/team?view=learning";
const status = (row: Entry) =>
  row.completed ? "Completed" : row.finished ? "In progress" : "No progress recorded";
const action =
  "inline-flex whitespace-nowrap items-center gap-2 rounded-xl border border-border-strong bg-surface px-3 py-2 text-sm font-black shadow-card hover:bg-well";
const link =
  "font-black underline decoration-border-strong underline-offset-4 hover:decoration-current";
const paths = {
  check: "M4 12l5 5L20 6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
  download: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  back: "M20 12H4m7 7-7-7 7-7",
  document: "M5 2h9l5 5v15H5zM14 2v6h5M9 14l2 2 5-5",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

function exportRecords(entries: Entry[]) {
  const rows = [
    [
      "Name",
      "Email",
      "Course",
      "Status",
      "Lessons since joining",
      "Current lesson count",
      "Last lesson or completion (UTC)",
      "Completed (UTC)",
    ],
    ...entries.map((r) => [
      r.person.name,
      r.person.email,
      r.title,
      status(r),
      r.finished,
      r.total,
      r.latest ? new Date(r.latest).toISOString() : "",
      r.completed ? new Date(r.completed).toISOString() : "",
    ]),
  ];
  const csv = rows
    .map((row) =>
      row
        .map((value) => {
          const s = String(value);
          const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(s) ? "'" + s : s;
          return '"' + safe.replaceAll('"', '""') + '"';
        })
        .join(","),
    )
    .join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = "team-learning.csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function Proof({ entry }: { entry: Entry }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { person, title, completed } = entry;
  if (!completed) return null;
  return (
    <>
      <button
        className={action}
        aria-label={`Proof for ${person.name}, ${title}`}
        onClick={() => dialog.current?.showModal()}
      >
        <Icon name="document" /> Proof
      </button>
      <dialog
        ref={dialog}
        aria-label="Certificate of completion"
        className="team-proof m-auto w-[min(42rem,95vw)] rounded-2xl bg-surface p-4 text-foreground shadow-card-deep backdrop:bg-black/50"
      >
        <div className="mb-4 flex justify-between print:hidden">
          <button className={action} onClick={() => dialog.current?.close()}>
            Close
          </button>
          <button className={action} onClick={() => window.print()}>
            Print / Save PDF
          </button>
        </div>
        <article className="border-4 border-double border-yolk-shadow px-4 py-10 text-center">
          <p className="flex items-center justify-center gap-2 text-xl font-black tracking-tight">
            <EggoMark size={40} />
            egghead
          </p>
          <h2 className="mt-6 font-serif text-3xl">Certificate of completion</h2>
          <p className="mt-8 text-3xl font-black">{person.name}</p>
          {person.name !== person.email && <p>{person.email}</p>}
          <p className="my-4">completed the course</p>
          <p className="mx-auto max-w-md text-2xl font-black">{title}</p>
          <div
            aria-hidden
            className="mx-auto my-6 grid size-14 place-items-center rounded-full border-4 border-double border-yolk-shadow bg-yolk text-3xl font-black text-yolk-foreground"
          >
            <Icon name="check" />
          </div>
          <p className="font-bold">{date.format(completed)} UTC</p>
        </article>
      </dialog>
    </>
  );
}

const shortDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function RecordProgress({ entry: r }: { entry: Entry }) {
  if (r.completed)
    return (
      <span className="inline-flex items-center gap-1.5 font-extrabold text-sage-foreground">
        <Icon name="check" />
        Completed
      </span>
    );
  if (!r.finished) return <span className="text-muted-foreground">No progress recorded</span>;
  return (
    <div className="max-w-32 tabular-nums">
      {r.finished} / {r.total} lessons
      <progress
        className="mt-1.5 block h-1.5 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-well [&::-webkit-progress-value]:bg-sky [&::-moz-progress-bar]:bg-sky"
        aria-label={r.title}
        value={r.finished}
        max={r.total}
      />
      {r.finished === r.total && (
        <span className="mt-1 block text-xs text-muted-foreground">No completion recorded</span>
      )}
    </div>
  );
}

function RecordList({
  rows,
  profile,
  byCourse,
}: {
  rows: Entry[];
  profile: boolean;
  byCourse: boolean;
}) {
  return (
    <table
      className="team-records"
      aria-label={profile ? "Course history" : byCourse ? "Team progress" : "Course records"}
    >
      <thead>
        <tr>
          {!profile && (
            <th scope="col" className={byCourse ? "" : "w-[22%]"}>
              Teammate
            </th>
          )}
          {!byCourse && <th scope="col">Course</th>}
          <th scope="col" className="w-44">
            Progress
          </th>
          <th scope="col" className="w-40">
            Last activity
          </th>
          <th scope="col" className="w-32 text-right">
            Record
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={JSON.stringify([r.userId, r.courseId])}>
            {!profile && (
              <td className="record-name">
                <Link
                  prefetch={false}
                  href={home + "&member=" + encodeURIComponent(r.userId)}
                  className={link}
                >
                  {r.person.name}
                </Link>
              </td>
            )}
            {!byCourse && (
              <td className="record-course">
                <Link
                  prefetch={false}
                  href={home + "&course=" + encodeURIComponent(r.courseId)}
                  className={link}
                >
                  {r.title}
                </Link>
              </td>
            )}
            <td className="record-progress">
              <RecordProgress entry={r} />
            </td>
            <td className="record-date text-muted-foreground">
              {r.latest ? (
                <time dateTime={new Date(r.latest).toISOString()}>
                  <span className="sr-only">
                    {r.completed === r.latest ? "Completed on " : "Last lesson on "}
                  </span>
                  {shortDate.format(r.latest)}
                </time>
              ) : null}
            </td>
            <td className="record-action text-right">{r.completed && <Proof entry={r} />}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Records({
  members,
  records,
  member,
  course,
}: {
  members: Member[];
  records: CourseRecord[];
  member: string | undefined;
  course: string | undefined;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All activity");
  const [days, setDays] = useState(0);
  const [now] = useState(() => Date.now());
  const people = new Map(members.map((p) => [p.userId, p]));
  const person = member ? people.get(member) : undefined;
  const selected = records.find((r) => r.courseId === course);
  if ((member && !person) || (course && !selected) || (member && course))
    return (
      <p>
        This learning record is unavailable.{" "}
        <Link className={link} href={home}>
          All records
        </Link>
      </p>
    );
  const all = records.flatMap((r) => {
    const owner = people.get(r.userId);
    return owner ? [{ ...r, person: owner }] : [];
  });
  const summary = !person && !selected;
  const rows = selected
    ? members
        .map(
          (p) =>
            all.find((r) => r.courseId === course && r.userId === p.userId) ?? {
              ...selected,
              person: p,
              userId: p.userId,
              completed: null,
              latest: 0,
              finished: 0,
            },
        )
        .toSorted(
          (a, b) =>
            Number(Boolean(b.completed)) - Number(Boolean(a.completed)) ||
            b.finished - a.finished ||
            b.latest - a.latest,
        )
    : person
      ? all.filter((r) => r.userId === member)
      : all.filter(
          (r) =>
            (filter === "All activity" || filter === status(r)) &&
            (!days || r.latest >= now - days * 86400000) &&
            [r.title, r.person.name, r.person.email].some((s) =>
              s.toLowerCase().includes(query.trim().toLowerCase()),
            ),
        );
  const complete = rows.filter((r) => r.completed);
  const ongoing = rows.filter((r) => !r.completed && r.finished);
  const groups = person
    ? [
        { heading: "Completed courses", items: complete },
        { heading: "In progress", items: ongoing },
      ]
    : [{ heading: "", items: rows }];
  return (
    <div className="min-w-0 space-y-5 wrap-anywhere">
      {!summary && (
        <Link href={home} className={"inline-flex items-center gap-2 " + link}>
          <Icon name="back" /> All course records
        </Link>
      )}
      <div className="flex flex-wrap items-center justify-between gap-4">
        {person && (
          <span
            aria-hidden
            className="hidden size-16 items-center justify-center rounded-full bg-yolk text-xl font-black text-yolk-foreground shadow-card sm:flex"
          >
            {person.name
              .split(/\s+/)
              .slice(0, 2)
              .map((part) => part[0])
              .join("")
              .toUpperCase()}
          </span>
        )}
        <div className="min-w-0 flex-1">
          {!summary && (
            <p className="mb-1 text-sm font-bold text-muted-foreground">
              {person ? "Learning profile" : "Course progress"}
            </p>
          )}
          <h2 className="text-xl font-black tracking-tight sm:text-3xl">
            {person?.name ?? selected?.title ?? "Course records"}
          </h2>
          {person && person.name !== person.email && (
            <p className="text-sm font-bold text-muted-foreground">{person.email}</p>
          )}
        </div>
        {rows.length > 0 && (
          <button className={action} onClick={() => exportRecords(rows)}>
            <Icon name="download" /> Export CSV
          </button>
        )}
      </div>
      {selected && (
        <div className="space-y-3">
          <p className="text-lg font-black">
            {complete.length} of {members.length} teammates finished
          </p>
          <div className="flex h-3 gap-1 overflow-hidden rounded" aria-hidden>
            {rows.map((r) => (
              <span
                key={r.userId}
                className={
                  r.completed
                    ? "flex-1 bg-sage"
                    : "flex-1 " + (r.finished ? "bg-yolk" : "bg-border-strong")
                }
              />
            ))}
          </div>
          <p className="text-sm font-bold">
            {complete.length} completed · {ongoing.length} in progress ·{" "}
            {rows.length - complete.length - ongoing.length} without recorded progress
          </p>
        </div>
      )}
      {groups.map(({ heading, items }) => (
        <section
          className="overflow-hidden rounded-2xl border border-border-strong bg-surface shadow-card"
          key={heading}
        >
          {heading && (
            <h3 className="border-b border-border p-4 text-xl font-black sm:px-6">
              {heading} <span className="ml-2 text-muted-foreground">{items.length}</span>
            </h3>
          )}
          {summary && (
            <div className="record-filters">
              <label>
                <Icon name="search" />
                <input
                  type="search"
                  aria-label="Find a person or course"
                  placeholder="Find a person or course"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
              <select
                aria-label="Progress"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                <option>All activity</option>
                <option>Completed</option>
                <option>In progress</option>
              </select>
              <select
                aria-label="Activity period"
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              >
                <option value={0}>All time</option>
                <option value={30}>Last 30 days</option>
                <option value={90}>Last 90 days</option>
              </select>
            </div>
          )}
          {items.length ? (
            <RecordList rows={items} profile={!!person} byCourse={!!selected} />
          ) : (
            <p className="p-5 text-muted-foreground">
              {heading === "Completed courses"
                ? "No courses completed yet."
                : heading
                  ? "No courses in progress."
                  : records.length
                    ? "No matching records."
                    : "No course progress recorded yet."}
            </p>
          )}
        </section>
      ))}
      <p className="text-sm font-semibold text-muted-foreground">
        Current seats only. Counts include lessons completed since joining that are still in the
        course. Proof appears when egghead records a course completion. Dates are in UTC.
      </p>
    </div>
  );
}
