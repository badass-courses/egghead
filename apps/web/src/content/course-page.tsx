import { StructuredData, courseHead } from "./page-head";
import { isEggheadFreeMode } from "../free-mode";
import { Suspense, type ReactNode } from "react";
import { Container } from "@egghead/ui/container";
import { ResourceListLabel } from "@egghead/ui/resource-list";
import { SectionHeader, Stack } from "@egghead/ui/structure";

import type { CourseForPage } from "./course";
import { CourseCurriculum } from "./course-lesson-list";
import { InstructorNames } from "./instructor-names";
import { MarkdownContent } from "./markdown-content";

export async function CoursePageStatic({
  course,
  curriculumComponent,
}: {
  course: CourseForPage;
  curriculumComponent: ReactNode;
}) {
  "use cache";

  return (
    <Container as="main" size="wide">
      <StructuredData page={courseHead(course)} />
      <div className="egghead-collection-lesson-layout">
        <div className="egghead-collection-lesson-main">
          <Stack gap="loose">
            <div
              className="grid grid-cols-1 gap-3"
              data-course-access={isEggheadFreeMode() ? "free" : course.access}
            >
              <SectionHeader
                description={course.description}
                eyebrow={`Course / ${isEggheadFreeMode() || course.access === "free" ? "Free" : "Pro"}`}
                title={course.title}
              />
              <InstructorNames instructors={course.instructors} />
            </div>
            <MarkdownContent label="Course body">{course.body}</MarkdownContent>
          </Stack>
        </div>

        <aside className="egghead-course-aside min-[960px]:sticky-rail" aria-label="Course details">
          <section className="flex min-h-0 flex-col gap-3" aria-labelledby="course-lessons">
            <ResourceListLabel as="h2" className="shrink-0" id="course-lessons">
              {course.lessonCount} {course.lessonCount === 1 ? "lesson" : "lessons"}
            </ResourceListLabel>
            <Suspense fallback={<CourseCurriculum course={course} />}>
              {curriculumComponent}
            </Suspense>
          </section>
        </aside>
      </div>
    </Container>
  );
}
