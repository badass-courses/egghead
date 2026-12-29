import Image from "next/image";

import { sharedPicture } from "../profile/contracts";
import type { RecordedInstructor } from "./instructors";

function instructorInitials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const firstInitial = words[0]?.slice(0, 1) ?? "";
  const lastInitial = words.length > 1 ? (words.at(-1)?.slice(0, 1) ?? "") : "";

  return `${firstInitial}${lastInitial}`.toUpperCase();
}

function InstructorName({ image, name, title }: RecordedInstructor & { title: string }) {
  const safeImage = sharedPicture(image);

  return (
    <div className="inline-flex min-w-0 max-w-full items-center gap-2 text-sm font-extrabold text-foreground">
      <span className="sr-only">{`${title}: `}</span>
      <span
        aria-hidden="true"
        className="relative grid size-8 shrink-0 place-items-center overflow-hidden rounded-full border border-border-strong bg-surface text-xs font-black tracking-tight"
      >
        {instructorInitials(name)}
        {safeImage ? (
          <Image alt="" className="object-cover" fill sizes="32px" src={safeImage} />
        ) : null}
      </span>
      <span className="truncate">{name}</span>
    </div>
  );
}

/** Who teaches a course or a lesson, or gave a talk. `title` is what a screen reader calls them.
 * Nothing at all when nobody is recorded. */
export function InstructorNames({
  instructors,
  title = "Instructor",
}: {
  instructors: RecordedInstructor[];
  title?: string | undefined;
}) {
  if (instructors.length === 0) return null;

  return (
    <div className="flex min-w-0 flex-wrap gap-x-5 gap-y-2">
      {instructors.map(({ image, name }) => (
        <InstructorName image={image} key={name} name={name} title={title} />
      ))}
    </div>
  );
}
