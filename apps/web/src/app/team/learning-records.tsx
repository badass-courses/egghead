import type { OwnedTeamSubscription } from "../../subscriptions/team";
import { readCourseRecords } from "./course-records";
import { ActivityLog } from "./activity-log";
import { Records } from "./records";

export async function LearningRecords({
  team,
  activity,
  logPage,
  member,
  course,
}: {
  team: OwnedTeamSubscription;
  activity: string | undefined;
  logPage: string | undefined;
  member: string | undefined;
  course: string | undefined;
}) {
  if (!team.members.length && !team.usedSeats)
    return <p>Assign a seat to start seeing team learning activity.</p>;
  const seats = member ? team.members.filter((m) => m.userId === member) : team.members;
  const report =
    team.members.length === team.usedSeats
      ? await readCourseRecords(seats, course).catch(() => null)
      : null;
  if (!report)
    return <output>Learning activity is unavailable right now. Please try again later.</output>;
  const { records, lessonIds } = report;
  const valid =
    seats.length > 0 &&
    !(course && member) &&
    (!course || records.some((r) => r.courseId === course));
  return (
    <>
      <Records
        members={team.members.map(({ userId, name, email }) => ({
          userId,
          name: name || email,
          email,
        }))}
        records={records}
        member={member}
        course={course}
      />
      {valid && (
        <ActivityLog
          seats={seats}
          member={member}
          course={course}
          lessonIds={lessonIds}
          activity={activity}
          logPage={logPage}
        />
      )}
    </>
  );
}
