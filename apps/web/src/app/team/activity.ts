import type { RowDataPacket } from "mysql2";
import { listedResourceSql } from "../../content/publication";
import { getEggheadMysqlPool } from "../../db/local-docker";
import type { TeamSubscriptionMember } from "../../subscriptions/team";

const day = 86400000;
const week = 7 * day;
type Seat = Pick<TeamSubscriptionMember, "userId" | "joinedAt">;
type Completion = { userId: string; completedMs: number; topic: string | null };

export function reportingWindow(now: number) {
  // Exclude today so both windows have four complete weeks in UTC.
  const end = Math.floor(now / day) * day;
  return { start: end - 8 * week, current: end - 4 * week, end };
}

export function summarizeActivity(
  seats: Seat[],
  rows: Completion[],
  window: ReturnType<typeof reportingWindow>,
) {
  const joined = new Map(seats.map((seat) => [seat.userId, seat.joinedAt.getTime()]));
  const previous = new Set<string>();
  const current = new Map<string, Set<number>>();
  const byTopic = new Map<string, Map<string, Set<number>>>();
  const subjects = new Map<string, Set<string>>();
  let lessons = 0;
  for (const row of rows) {
    const { userId, completedMs } = row;
    const since = joined.get(userId);
    if (
      since === undefined ||
      !(completedMs >= Math.max(since, window.start) && completedMs < window.end)
    )
      continue;
    if (completedMs < window.current) {
      previous.add(userId);
      continue;
    }
    lessons++;
    const index = Math.floor((completedMs - window.current) / week);
    const dates = current.get(userId) ?? new Set<number>();
    current.set(userId, dates.add(index));
    const topic = row.topic?.trim();
    if (!topic) continue;
    const learners = byTopic.get(topic) ?? new Map<string, Set<number>>();
    learners.set(userId, (learners.get(userId) ?? new Set<number>()).add(index));
    byTopic.set(topic, learners);
    subjects.set(userId, (subjects.get(userId) ?? new Set<string>()).add(topic));
  }
  const weeks = Array.from({ length: 4 }, (_, i) => window.current + i * week);
  const topics = Array.from(byTopic, ([name, learners]) => {
    const visits = [...learners.values()];
    return {
      name,
      total: learners.size,
      repeat: visits.filter((days) => days.size > 1).length,
      weekly: weeks.map((_, i) => visits.filter((days) => days.has(i)).length),
      frequency: weeks.map((_, i) => visits.filter((days) => days.size === i + 1).length),
    };
  }).toSorted((a, b) => b.total - a.total || b.repeat - a.repeat || a.name.localeCompare(b.name));
  const both = [...current.keys()].filter((id) => previous.has(id)).length;
  const [first, second] = topics;
  const interests = [...subjects.values()];
  return {
    window,
    weeks,
    topics,
    shared:
      first && second
        ? interests.filter((set) => set.has(first.name) && set.has(second.name)).length
        : 0,
    breadth: interests.filter((set) => set.size >= 3).length,
    comparable: seats.every((seat) => seat.joinedAt.getTime() <= window.start),
    counts: {
      assigned: joined.size,
      previous: previous.size,
      current: current.size,
      both,
      gained: current.size - both,
      lost: previous.size - both,
      neither: joined.size - previous.size - current.size + both,
      lessons,
      repeat: [...current.values()].filter((days) => days.size > 1).length,
    },
  };
}

export type Activity = ReturnType<typeof summarizeActivity>;

// Only the owner page supplies these seats. Never accept a client-provided roster.
export async function readTeamActivity(seats: Seat[]) {
  const window = reportingWindow(Date.now());
  if (!seats.length) return summarizeActivity([], [], window);
  const where = seats
    .map(() => "(p.userId = ? AND p.completedAt >= FROM_UNIXTIME(?))")
    .join(" OR ");
  const [rows] = await getEggheadMysqlPool().execute<(RowDataPacket & Completion)[]>(
    `
 SELECT p.userId, CAST(UNIX_TIMESTAMP(p.completedAt)*1000 AS UNSIGNED) AS completedMs,
 (SELECT COALESCE(NULLIF(tag.fields->>'$.label','null'),NULLIF(tag.fields->>'$.name','null'))
  FROM egghead_ContentResourceTag link JOIN egghead_Tag tag ON tag.id=link.tagId AND tag.deletedAt IS NULL
  WHERE link.contentResourceId=r.id ORDER BY link.position, tag.id LIMIT 1) AS topic
 FROM egghead_ResourceProgress p
 JOIN egghead_ContentResource r ON r.id=p.resourceId AND r.deletedAt IS NULL
 WHERE (${where}) AND p.completedAt < FROM_UNIXTIME(?)
 AND (r.type='lesson' OR (r.type='post' AND r.fields->>'$.postType'='lesson'))
 ${listedResourceSql("r")}
 `,
    [
      ...seats.flatMap((seat) => [
        seat.userId,
        Math.max(window.start, seat.joinedAt.getTime()) / 1000,
      ]),
      window.end / 1000,
    ],
  );
  return summarizeActivity(seats, rows, window);
}
