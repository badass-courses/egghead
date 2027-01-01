import Link from "next/link";
import type { RowDataPacket } from "mysql2";
import { courseResourceCondition } from "../../content/home-course";
import { listedResourceSql, routeableLessonResourceSql } from "../../content/publication";
import { getEggheadMysqlPool } from "../../db/local-docker";
import type { TeamSubscriptionMember } from "../../subscriptions/team";

const pageSize = 12;
const day = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "long",
  day: "numeric",
  year: "numeric",
});
const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "numeric",
  minute: "2-digit",
});
const filters = ["All", "Courses", "Lessons"] as const;
type Filter = (typeof filters)[number];
type Completion = {
  userId: string;
  resourceId: string;
  title: string | null;
  kind: "course" | "lesson";
  ms: number;
};
type Scope = { seats: TeamSubscriptionMember[]; course: string | undefined; lessonIds: string[] };

async function completions({ seats, course, lessonIds }: Scope, filter: Filter, page: number) {
  const courseSql = courseResourceCondition("r");
  const lessonSql = "(r.type='lesson' OR (r.type='post' AND r.fields->>'$.postType'='lesson'))";
  // Only counted curriculum lessons may bypass listing. Keep standalone
  // lessons and courses subject to the catalog's normal visibility rules.
  const courseRows = `(${courseSql} ${listedResourceSql("r")}${course ? " AND p.resourceId=?" : ""})`;
  const counted = lessonIds.length
    ? `p.resourceId IN (${lessonIds.map(() => "?").join(",")}) ${routeableLessonResourceSql("r")}`
    : "FALSE";
  const visible = course ? counted : `(TRUE ${listedResourceSql("r")}) OR (${counted})`;
  const lessonRows = `(${lessonSql} AND (${visible}))`;
  const kind =
    filter === "Courses"
      ? courseRows
      : filter === "Lessons"
        ? lessonRows
        : `(${courseRows} OR ${lessonRows})`;
  const resources = [
    ...(course && filter !== "Lessons" ? [course] : []),
    ...(filter === "Courses" ? [] : lessonIds),
  ];
  const where = seats.map(() => "(p.userId=? AND p.completedAt>=FROM_UNIXTIME(?))").join(" OR ");
  // Read progress directly so standalone lessons appear and shared lessons appear only once.
  const [rows] = await getEggheadMysqlPool().execute<(RowDataPacket & Completion)[]>(
    `
 SELECT p.userId,p.resourceId,r.fields->>'$.title' title,
 IF(${courseSql},'course','lesson') kind,CAST(UNIX_TIMESTAMP(p.completedAt)*1000 AS UNSIGNED) ms
 FROM egghead_ResourceProgress p JOIN egghead_ContentResource r ON p.resourceId=r.id
 WHERE (${where}) AND p.completedAt<=NOW(3) AND r.deletedAt IS NULL
 AND ${kind}
 ORDER BY p.completedAt DESC,p.userId,p.resourceId
 LIMIT ${pageSize + 1} OFFSET ${(page - 1) * pageSize}
 `,
    [...seats.flatMap((s) => [s.userId, s.joinedAt.getTime() / 1000]), ...resources],
  );
  return rows;
}

export async function ActivityLog({
  member,
  activity,
  logPage,
  ...scope
}: Scope & {
  member: string | undefined;
  activity: string | undefined;
  logPage: string | undefined;
}) {
  const filter = filters.find((f) => f.toLowerCase() === activity) ?? "All";
  const page = logPage && /^[1-9]\d{0,7}$/.test(logPage) ? Number(logPage) : 1;
  function href(next: Filter, n: number) {
    const params = new URLSearchParams({ view: "learning" });
    if (member) params.set("member", member);
    if (scope.course) params.set("course", scope.course);
    if (next !== "All") params.set("activity", next.toLowerCase());
    if (n > 1) params.set("logPage", String(n));
    return "/team?" + params.toString() + "#activity-log";
  }
  const result = await completions(scope, filter, page).catch(() => null);
  const people = new Map(scope.seats.map((s) => [s.userId, s.name || s.email]));
  const days = new Map<string, Completion[]>();
  for (const event of result?.slice(0, pageSize) ?? []) {
    if (!people.has(event.userId)) continue;
    const key = day.format(event.ms);
    const group = days.get(key) ?? [];
    group.push(event);
    days.set(key, group);
  }
  const more = result && result.length > pageSize;
  return (
    <section
      aria-labelledby="log-title"
      id="activity-log"
      className="min-w-0 scroll-mt-28 space-y-4 wrap-anywhere"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="log-title" className="text-xl font-black tracking-tight sm:text-3xl">
          Activity log
        </h2>
        <nav
          aria-label="Activity type"
          className="flex rounded-xl bg-well p-1 text-sm font-extrabold shadow-well"
        >
          {filters.map((f) => (
            <Link
              key={f}
              prefetch={false}
              href={href(f, 1)}
              aria-current={filter === f ? "page" : undefined}
              className="rounded-lg px-3 py-2 text-muted-foreground hover:text-foreground aria-[current=page]:bg-surface aria-[current=page]:text-foreground aria-[current=page]:shadow-card"
            >
              {f}
            </Link>
          ))}
        </nav>
      </div>
      <div className="overflow-hidden rounded-2xl border border-border-strong bg-surface shadow-card">
        {!result ? (
          <output className="block p-5">
            Activity is unavailable right now. Please try again later.
          </output>
        ) : !days.size ? (
          <p className="p-5">
            {page > 1 ? "No older completions." : "No completions recorded yet."}
          </p>
        ) : (
          Array.from(days, ([label, events]) => (
            <div key={label}>
              <h3 className="border-y border-border bg-well px-4 py-2 text-sm font-extrabold text-muted-foreground sm:px-6">
                {label}
              </h3>
              <ol className="divide-y divide-border">
                {events.map((e) => (
                  <li
                    key={JSON.stringify([e.userId, e.resourceId])}
                    className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 gap-y-1 px-4 py-3 text-sm font-semibold sm:grid-cols-[7rem_1fr] sm:px-6 sm:py-4"
                  >
                    <time
                      dateTime={new Date(e.ms).toISOString()}
                      className="col-start-2 row-start-1 text-muted-foreground tabular-nums sm:col-start-1"
                    >
                      {clock.format(e.ms)}
                    </time>
                    <div
                      className={
                        member
                          ? "contents sm:grid sm:grid-cols-[10rem_1fr] sm:items-baseline"
                          : "contents sm:grid sm:grid-cols-[minmax(0,42%)_1fr] sm:items-baseline lg:grid-cols-[20rem_1fr]"
                      }
                    >
                      <span className="col-start-1 row-start-1 text-muted-foreground">
                        {!member && (
                          <>
                            <Link
                              prefetch={false}
                              className="font-black text-foreground hover:underline"
                              href={"/team?view=learning&member=" + encodeURIComponent(e.userId)}
                            >
                              {people.get(e.userId)}
                            </Link>{" "}
                          </>
                        )}
                        {member ? "Completed" : "completed"} a {e.kind}
                      </span>{" "}
                      <span className="col-span-2 text-base font-extrabold sm:col-span-1 sm:pl-4">
                        {e.kind === "course" && !scope.course ? (
                          <Link
                            className="underline decoration-border-strong underline-offset-4 hover:decoration-current"
                            prefetch={false}
                            href={"/team?view=learning&course=" + encodeURIComponent(e.resourceId)}
                          >
                            {e.title || "Untitled course"}
                          </Link>
                        ) : (
                          e.title || "Untitled " + e.kind
                        )}
                      </span>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          ))
        )}
        {result && (page > 1 || more) && (
          <nav
            aria-label="Activity pages"
            className="flex items-center justify-between border-t border-border px-4 py-4 text-sm font-extrabold sm:px-6"
          >
            {page > 1 && (
              <Link prefetch={false} className="hover:underline" href={href(filter, page - 1)}>
                Newer activity
              </Link>
            )}
            <span className="text-muted-foreground">Page {page}</span>
            {more && (
              <Link prefetch={false} className="hover:underline" href={href(filter, page + 1)}>
                Older activity
              </Link>
            )}
          </nav>
        )}
      </div>
      <p className="text-sm font-semibold text-muted-foreground">
        Recorded completions since joining, newest first. Times are in UTC.
      </p>
    </section>
  );
}
