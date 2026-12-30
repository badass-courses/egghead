import { readTeamActivity, type Activity } from "./activity";
import type { OwnedTeamSubscription } from "../../subscriptions/team";
import "./learning.css";

const dates = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
function range(start: number, end: number) {
  return dates.formatRange(start, end - 1);
}

function Participation({ counts, window, comparable }: Activity) {
  // Stack one equal-width band per person, with a gap between active and inactive.
  const gap = 1;
  const groups = [
    {
      label: "neither",
      color: "var(--team-neither)",
      count: counts.neither,
      from: counts.previous + gap + counts.gained,
      to: counts.current + gap + counts.lost,
    },
    {
      label: "previous only",
      color: "var(--team-lost)",
      count: counts.lost,
      from: counts.both,
      to: counts.current + gap,
    },
    {
      label: "this period only",
      color: "var(--color-sky)",
      count: counts.gained,
      from: counts.previous + gap,
      to: counts.both,
    },
    { label: "both periods", color: "var(--color-yolk)", count: counts.both, from: 0, to: 0 },
  ];
  return (
    <section>
      <h2 className="lead">
        <span className="gold">
          {counts.current} of {counts.assigned}
        </span>{" "}
        {counts.assigned === 1 ? "teammate" : "teammates"} completed a lesson
      </h2>
      <p>{range(window.current, window.end)} · Four complete weeks, UTC</p>
      {comparable && counts.gained === 0 && counts.lost === 0 ? (
        <p className="note">
          {counts.both === 0
            ? "No lessons were completed in either period."
            : "The same learners completed lessons in both four-week periods."}
        </p>
      ) : comparable ? (
        <>
          <div className="between dates">
            <span>{range(window.start, window.current)}</span>
            <span>{range(window.current, window.end)}</span>
          </div>
          <div className="flow">
            <Endpoint assigned={counts.assigned} count={counts.previous} />
            <svg
              aria-hidden="true"
              viewBox={`0 0 20 ${counts.assigned + gap}`}
              preserveAspectRatio="none"
            >
              {groups.map(({ label, color, count, from, to }) => (
                <path
                  key={label}
                  fill={color}
                  d={`M0 ${from} C9 ${from} 11 ${to} 20 ${to} v${count} C11 ${to + count} 9 ${from + count} 0 ${from + count}Z`}
                />
              ))}
            </svg>
            <Endpoint assigned={counts.assigned} count={counts.current} />
          </div>
          <div className="legend">
            {groups.toReversed().map((group) => (
              <span key={group.label}>
                <i style={{ background: group.color }} />
                {group.count} {group.label}
              </span>
            ))}
          </div>
        </>
      ) : (
        <p className="note">
          Some members joined in the last eight weeks. The comparison will appear when the current
          roster has eight full weeks of history.
        </p>
      )}
      <div className="totals">
        <span>
          <b>{counts.lessons}</b> {counts.lessons === 1 ? "lesson" : "lessons"} completed
        </span>
        <span>
          <b>{counts.repeat}</b> active in multiple weeks
        </span>
        <span>
          <b>{counts.assigned - counts.current}</b> without completions
        </span>
      </div>
    </section>
  );
}
function Endpoint({ count, assigned }: { count: number; assigned: number }) {
  return (
    <div className="end">
      <div>
        <b>{count}</b>Active
      </div>
      <div>
        <b>{assigned - count}</b>No lessons
      </div>
    </div>
  );
}
function Topics({ topics, weeks, counts }: Activity) {
  const [first] = topics;
  if (!first)
    return (
      <section>
        <h2>Topics</h2>
        <p>No tagged lessons completed in this period.</p>
      </section>
    );
  return (
    <section>
      <h2>Which topics brought people back?</h2>
      <p>
        {first.name} reached{" "}
        <strong className="gold">
          {first.total} of {counts.current} {counts.current === 1 ? "learner" : "learners"}
        </strong>
        . {first.repeat} returned in another week.
      </p>
      <div className="matrix labels" aria-hidden="true">
        <span>Week of</span>
        {weeks.map((date) => (
          <span key={date}>{dates.format(date)}</span>
        ))}
        <span>Total</span>
        <span>Repeat</span>
      </div>
      {topics.map((topic) => (
        <details key={topic.name}>
          <summary className="matrix">
            <strong>{topic.name}</strong>
            {weeks.map((date, i) => (
              <span
                className="cell"
                key={date}
                data-count={Math.ceil((4 * (topic.weekly[i] ?? 0)) / first.total)}
              >
                <span className="sr-only">Week of {dates.format(date)}: </span>
                {topic.weekly[i]}
              </span>
            ))}
            <b>
              <span className="sr-only">Total </span>
              {topic.total}
            </b>
            <span>
              <span className="sr-only">Repeat </span>
              {topic.repeat}
            </span>
          </summary>
          <div className="detail">
            Learners by number of active weeks
            <div className="between">
              {topic.frequency.map((count, i) => (
                <span key={weeks[i]}>
                  {i + 1} {i === 0 ? "week" : "weeks"} · <b>{count}</b>
                </span>
              ))}
            </div>
          </div>
        </details>
      ))}
      <p className="note">
        Select a topic to see how often people returned. Each cell counts people. Total counts each
        learner once per topic. Repeat counts learners active in that topic in at least two weeks.
      </p>
    </section>
  );
}

export async function TeamLearning({ team }: { team: OwnedTeamSubscription }) {
  if (!team.members.length && !team.usedSeats)
    return <p>Assign a seat to start seeing team learning activity.</p>;
  const report =
    team.members.length === team.usedSeats
      ? await readTeamActivity(team.members).catch(() => null)
      : null;
  if (!report)
    return <output>Learning activity is unavailable right now. Please try again later.</output>;
  const [first, second] = report.topics;
  return (
    <div className="team-learning">
      <article>
        <Participation {...report} />
        {report.counts.current > 0 ? (
          <Topics {...report} />
        ) : (
          <section>
            <h2>No completed lessons yet this period</h2>
            <p>
              Completions appear here the following day. Watching part of a lesson doesn’t count as
              a completion.
            </p>
          </section>
        )}
        {first && second && (
          <section>
            <h2>Learning in common</h2>
            <p className="metric">
              <b>
                {report.shared} {report.shared === 1 ? "teammate" : "teammates"}
              </b>{" "}
              explored both {first.name} and {second.name}.
            </p>
            {report.topics.length >= 3 && (
              <p className="metric">
                <b>
                  {report.breadth} {report.breadth === 1 ? "teammate" : "teammates"}
                </b>{" "}
                completed lessons in at least three topics.
              </p>
            )}
          </section>
        )}
      </article>
      <details className="note">
        <summary>How we count participation</summary>
        <p>
          Only current members and their published, listed lesson completions since joining count.
          Pending invitations are excluded. The report covers the last 28 full days in UTC.
        </p>
        <p>
          Topics use the first tag on each lesson. Untagged lessons still count toward
          participation. A person can appear in several topics and weeks.
        </p>
      </details>
    </div>
  );
}
