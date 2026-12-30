import { StructuredData, lessonHead } from "./page-head";
import { SkeletonBox } from "skullet/react";
import { headers } from "next/headers";
import { freeModeLessonAccess, isEggheadFreeMode } from "../free-mode";
import Link from "next/link";
import { cache, Suspense, type ReactNode } from "react";
import { Container } from "@egghead/ui/container";
import { SectionHeader, Stack } from "@egghead/ui/structure";

import {
  ResourceListHeader,
  ResourceListHeaderEyebrow,
  ResourceListHeaderMeta,
  ResourceListHeaderTitle,
} from "@egghead/ui/resource-list";

import { isMembershipApex } from "../membership-host";
import { subscriptionCheckoutReady } from "../subscriptions/configuration";
import { individualPricing } from "../subscriptions/individual-pricing";
import { getCurrentUserFromRequest } from "../coursebuilder/current-user";
import {
  CoursePlaybackProvider,
  LessonProgressProvider,
} from "../progress/lesson-progress-provider";
import type { CourseForPage } from "./course";
import { CourseCurriculum, courseDurationLabel } from "./course-lesson-list";
import { isHlsStream } from "./hls-stream";
import { InstructorNames } from "./instructor-names";
import { lessonRequiresAccess } from "./lesson-access";
import { LessonHtmlVideo } from "./lesson-html-video";
import { LessonMuxPlayer } from "./lesson-mux-player";
import { getLessonProgressSnapshot } from "./lesson-progress-read";
import { LessonProgressStatus } from "./lesson-progress-status";
import { MuxPlayerProvider } from "./mux-player-context";
import { getLessonVideoTranscript } from "./lesson-transcript";
import { LessonTranscriptBody } from "./lesson-transcript-renderer";
import type { LessonForPage } from "./lesson";
import { getLessonPlayback } from "./lesson-playback";
import { MarkdownContent } from "./markdown-content";
import { collectionPath } from "./routes";
import { ViewCode } from "./view-code";

function LessonVideoPlaceholder({
  accessState = "pending",
  children,
  lesson,
  videoState = "pending",
}: {
  accessState?: string;
  children?: ReactNode;
  lesson: LessonForPage;
  videoState?: string;
}) {
  return (
    <div
      className="egghead-video-placeholder"
      data-access-state={accessState}
      data-video-poster={lesson.videoPosterUrl ? "static" : "none"}
      data-video-state={videoState}
      style={
        lesson.videoPosterUrl ? { backgroundImage: `url(${lesson.videoPosterUrl})` } : undefined
      }
    >
      {videoState === "pending" ? (
        <output className="flex h-full items-end bg-linear-to-t from-black/70 to-transparent p-4 [--skullet-base:rgb(255_255_255/0.28)]">
          <span className="sr-only">Loading lesson video…</span>
          <span aria-hidden className="flex w-full items-center gap-3">
            <SkeletonBox width={16} height={16} />
            <SkeletonBox width={44} height={10} />
            <SkeletonBox className="flex-1" height={4} />
            <SkeletonBox width={16} height={16} />
            <SkeletonBox width={16} height={16} />
          </span>
        </output>
      ) : (
        children
      )}
    </div>
  );
}

function LessonFacts({
  accessReason,
  accessRequired,
  lesson,
}: {
  accessReason: string;
  accessRequired: boolean;
  lesson: LessonForPage;
}) {
  return (
    <dl className="egghead-course-facts" aria-label="Lesson facts">
      {lesson.duration ? (
        <div>
          <dt>Duration</dt>
          <dd>{Math.round(lesson.duration / 60)} min</dd>
        </div>
      ) : null}
      <div>
        <dt>Access</dt>
        <dd
          data-access-reason={accessReason}
          data-course-linked={lesson.courseLinked ? "true" : "false"}
        >
          {!accessRequired ? "Free" : lesson.isProContent ? "Pro" : "Included"}
        </dd>
      </div>
      {lesson.hasTranscript || lesson.hasSrt ? (
        <div>
          <dt>Transcript</dt>
          <dd>Available</dd>
        </div>
      ) : null}
    </dl>
  );
}

function LessonAccessFallback({ lesson }: { lesson: LessonForPage }) {
  return (
    <>
      <LessonVideoPlaceholder lesson={lesson} />

      <LessonFacts
        accessReason="pending"
        accessRequired={!freeModeLessonAccess(lesson.state) && lessonRequiresAccess(lesson)}
        lesson={lesson}
      />
    </>
  );
}

/* One access resolution per request: the player and the facts render as
   separate dynamic islands (so the page can place them apart), but they
   share this cached lookup instead of fetching the user twice. */
const resolveLessonAccess = cache(async (lesson: LessonForPage) => {
  // Resolve before session and entitlements.
  // Public readers still filter publication/visibility before reaching this player.
  if (freeModeLessonAccess(lesson.state)) {
    return {
      accessGranted: true,
      accessReason: "free",
      accessRequired: false,
    };
  }
  const accessRequired = lessonRequiresAccess(lesson);

  if (accessRequired) {
    const currentUser = await getCurrentUserFromRequest(
      new Request("http://egghead.local/lesson", { headers: await headers() }),
      {
        legacyRailsPlaylistId: lesson.parentCourseLegacyRailsPlaylistId,
        otherPlaylistIds: lesson.coursePlaylistIds,
      },
    );
    const accessGranted = currentUser.contentAccess?.granted === true;
    const canBuy = subscriptionCheckoutReady();

    return {
      accessGranted,
      accessReason: currentUser.contentAccess?.reason ?? "denied",
      offerMembership: !accessGranted && canBuy,
      // Only for someone signed out. On the apex they may be new or a member, so they get
      // both ways on. Elsewhere it is the one way left when nothing is on sale.
      offerSignIn: !accessGranted && !currentUser.user && (isMembershipApex() || !canBuy),
      accessRequired,
    };
  }

  // A free lesson plays for everyone, signed in or not, however many they've watched.
  return { accessGranted: true, accessReason: "free", accessRequired };
});

export async function LessonPlayerExperience({ lesson }: { lesson: LessonForPage }) {
  // Defence in depth: free mode never opens non-published rows. Staff previews
  // remain in the authenticated builder, not this public player.
  if (isEggheadFreeMode() && !freeModeLessonAccess(lesson.state)) return null;
  const { accessGranted, accessRequired, offerMembership, offerSignIn } =
    await resolveLessonAccess(lesson);
  // Access first, sources second: Mux playback is unsigned, so the playback
  // id (and any Mux poster or stream URL) is read only for a granted viewer.
  const playback = lesson.hasVideo && accessGranted ? await getLessonPlayback(lesson.id) : null;
  const videoUrl = playback?.hlsUrl ?? playback?.dashUrl ?? null;
  const playbackId = playback?.muxPlaybackId ?? null;
  const canWatch = Boolean(playbackId || videoUrl);
  const playerSource = playbackId
    ? { playbackId }
    : videoUrl && isHlsStream(videoUrl)
      ? { src: videoUrl }
      : null;
  const videoState = canWatch
    ? "allowed"
    : lesson.hasVideo && !accessGranted
      ? "gated"
      : "unavailable";

  return (
    <>
      {canWatch && playerSource ? (
        <LessonMuxPlayer
          key={playbackId ?? videoUrl}
          lessonResourceId={lesson.id}
          poster={playback?.posterUrl ?? lesson.videoPosterUrl}
          source={playerSource}
          title={lesson.title}
          videoId={lesson.videoResourceId ?? lesson.id}
        />
      ) : canWatch && videoUrl ? (
        <LessonHtmlVideo
          accessState={accessRequired ? "granted" : "free"}
          lessonResourceId={lesson.id}
          poster={playback?.posterUrl ?? lesson.videoPosterUrl ?? undefined}
          src={videoUrl}
          title={lesson.title}
        />
      ) : (
        <LessonVideoPlaceholder
          accessState={accessGranted ? "granted" : "denied"}
          lesson={lesson}
          videoState={videoState}
        >
          {videoState === "gated" ? (
            <div className="egghead-video-placeholder-content">
              <p className="egghead-eyebrow">Access required</p>
              <p>This lesson is available with an active egghead membership.</p>
              <div className="flex flex-wrap justify-center gap-x-6 gap-y-2">
                {offerMembership ? (
                  <Link
                    data-access-cta={offerSignIn ? "see-plans" : "pro-upgrade"}
                    href={individualPricing(null, "start", lesson.legacyPath)}
                  >
                    {offerSignIn ? "See membership plans" : "Get Pro"}
                  </Link>
                ) : null}
                {offerSignIn ? (
                  <Link
                    data-access-cta="sign-in"
                    // The lesson's lasting address, like the plans: pricing takes no other.
                    href={`/login?${new URLSearchParams({ callbackUrl: lesson.legacyPath }).toString()}`}
                  >
                    Sign in
                  </Link>
                ) : null}
                {offerMembership || offerSignIn ? null : (
                  <Link data-access-cta="browse" href="/courses">
                    Browse courses
                  </Link>
                )}
              </div>
            </div>
          ) : videoState === "unavailable" ? (
            <div className="egghead-video-placeholder-content">
              <h2 className="text-xl font-bold">Video unavailable</h2>
              <p>We can’t play this lesson’s video right now. You can explore other lessons.</p>
              <Link
                href={
                  lesson.parentCourseSlug ? collectionPath(lesson.parentCourseSlug) : "/courses"
                }
              >
                {lesson.parentCourseSlug ? "Back to course" : "Browse courses"}
              </Link>
            </div>
          ) : null}
        </LessonVideoPlaceholder>
      )}
    </>
  );
}

export async function LessonFactsExperience({ lesson }: { lesson: LessonForPage }) {
  const { accessReason, accessRequired } = await resolveLessonAccess(lesson);

  return (
    <LessonFacts accessReason={accessReason} accessRequired={accessRequired} lesson={lesson} />
  );
}

/* Renders the transcript with clickable timestamps that seek the shared
   Mux player, inside a collapsible. */
export async function LessonTranscriptSection({ lesson }: { lesson: LessonForPage }) {
  const transcript = await getLessonVideoTranscript(lesson.id);
  if (!transcript) return null;

  return (
    <details className="egghead-transcript" aria-label="Transcript" open>
      <summary className="egghead-transcript-summary">Video Transcript</summary>
      <div className="egghead-prose egghead-markdown">
        <LessonTranscriptBody transcript={transcript} />
      </div>
    </details>
  );
}

export async function LessonAccessExperience({
  lesson,
  showProgressStatus = false,
}: {
  lesson: LessonForPage;
  showProgressStatus?: boolean;
}) {
  const progress = await getLessonProgressSnapshot([lesson.id]);

  return (
    <LessonProgressProvider {...progress}>
      <LessonPlayerExperience lesson={lesson} />
      {showProgressStatus ? <LessonProgressStatus lessonResourceId={lesson.id} /> : null}
      <LessonFactsExperience lesson={lesson} />
    </LessonProgressProvider>
  );
}

/** Who teaches the lesson, and whether it's still current. Stands right under its title. */
function LessonByline({ lesson }: { lesson: LessonForPage }) {
  return (
    <>
      <InstructorNames instructors={lesson.instructors} />
      {lesson.retired ? (
        <p
          className="justify-self-start rounded-xl border border-border-strong bg-surface px-4 py-3 text-sm font-bold text-foreground"
          role="note"
        >
          ⚠️ This lesson is retired and might contain outdated information.
        </p>
      ) : null}
    </>
  );
}

export function CourseLessonDetails({
  header,
  lesson,
  navigation,
}: {
  header: ReactNode;
  lesson: LessonForPage;
  navigation: ReactNode;
}) {
  return (
    <>
      {navigation}
      <div className="order-2 grid grid-cols-1 gap-3 min-[960px]:order-3 min-[960px]:col-span-2">
        {header}
        <LessonByline lesson={lesson} />
      </div>
    </>
  );
}

/* Lesson rail: sits flush against the player and matches its height
   exactly. The absolutely positioned card takes no part in the grid
   row's height (the player's aspect ratio decides it) and drops its
   left rounding/border so player + curriculum read as one unit. Below
   960px the rail stacks under the player at natural height. */
export function CourseLessonNavigation({
  activeLessonSlug,
  course,
}: {
  activeLessonSlug: string;
  course: CourseForPage;
}) {
  const duration = courseDurationLabel(course.lessons);

  return (
    <aside
      className="relative order-3 min-w-0 min-[960px]:order-2"
      aria-label={`${course.title} lessons`}
    >
      <CourseCurriculum
        activeLessonSlug={activeLessonSlug}
        className="min-[960px]:absolute min-[960px]:inset-0 min-[960px]:rounded-l-none min-[960px]:border-l-0"
        course={course}
        header={
          <ResourceListHeader>
            <ResourceListHeaderEyebrow>Course</ResourceListHeaderEyebrow>
            <ResourceListHeaderTitle
              as={Link}
              className="text-inherit no-underline transition-colors hover:text-rust"
              href={course.canonicalPath}
              prefetch={true}
            >
              {course.title}
            </ResourceListHeaderTitle>
            <ResourceListHeaderMeta>
              {course.lessonCount} {course.lessonCount === 1 ? "lesson" : "lessons"}
              {duration ? ` · ${duration}` : null}
            </ResourceListHeaderMeta>
          </ResourceListHeader>
        }
      />
    </aside>
  );
}

function LessonMain({
  accessComponent,
  eyebrow,
  lesson,
}: {
  accessComponent: ReactNode;
  eyebrow: string;
  lesson: LessonForPage;
}) {
  return (
    <MuxPlayerProvider>
      <Stack gap="loose">
        <div className="grid grid-cols-1 gap-3">
          <SectionHeader description={lesson.description} eyebrow={eyebrow} title={lesson.title} />
          <LessonByline lesson={lesson} />
        </div>
        <Suspense fallback={<LessonAccessFallback lesson={lesson} />}>{accessComponent}</Suspense>
        <ViewCode kind="lesson" links={lesson.codeLinks} />
        <MarkdownContent label="Lesson body">{lesson.body}</MarkdownContent>
        <Suspense>
          <LessonTranscriptSection lesson={lesson} />
        </Suspense>
      </Stack>
    </MuxPlayerProvider>
  );
}

export async function StandaloneLessonPageStatic({
  accessComponent,
  lesson,
}: {
  accessComponent: ReactNode;
  lesson: LessonForPage;
}) {
  "use cache";

  return (
    <Container as="main" size="narrow">
      <StructuredData page={lessonHead(lesson)} />
      <LessonMain accessComponent={accessComponent} eyebrow="Lesson" lesson={lesson} />
    </Container>
  );
}

export async function CourseLessonPageStatic({
  course,
  factsComponent,
  player,
  progressComponent,
  lesson,
}: {
  course: CourseForPage;
  factsComponent: ReactNode;
  player: ReactNode;
  progressComponent: ReactNode;
  lesson: LessonForPage & { originalPath?: string };
}) {
  "use cache";

  return (
    <Container as="main" size="wide" className="pt-4">
      <StructuredData page={lessonHead(lesson, course)} />
      <MuxPlayerProvider>
        <Stack gap="loose">
          <CoursePlaybackProvider key={lesson.id} courseSlug={course.slug}>
            <div className="grid gap-8 min-[960px]:grid-cols-[minmax(0,1fr)_minmax(260px,340px)] min-[960px]:gap-x-0 min-[960px]:gap-y-flow">
              <div className="egghead-lesson-player-cell min-w-0">
                <Suspense fallback={<LessonVideoPlaceholder lesson={lesson} />}>{player}</Suspense>
              </div>
              <Suspense
                fallback={
                  <CourseLessonDetails
                    header={
                      <SectionHeader
                        description={lesson.description}
                        eyebrow="Course lesson"
                        title={lesson.title}
                        titleLeading={
                          <span
                            aria-hidden
                            className="-mx-2 inline-grid size-11 shrink-0 place-items-center"
                          >
                            <SkeletonBox width={28} height={28} radius="50%" />
                          </span>
                        }
                      />
                    }
                    lesson={lesson}
                    navigation={
                      <CourseLessonNavigation activeLessonSlug={lesson.slug} course={course} />
                    }
                  />
                }
              >
                {progressComponent}
              </Suspense>
            </div>
          </CoursePlaybackProvider>
          <Suspense
            fallback={
              <LessonFacts
                accessReason="pending"
                accessRequired={!freeModeLessonAccess(lesson.state) && lessonRequiresAccess(lesson)}
                lesson={lesson}
              />
            }
          >
            {factsComponent}
          </Suspense>
          <ViewCode kind="lesson" links={lesson.codeLinks} />
          <MarkdownContent label="Lesson body">{lesson.body}</MarkdownContent>
          <Suspense>
            <LessonTranscriptSection lesson={lesson} />
          </Suspense>
        </Stack>
      </MuxPlayerProvider>
    </Container>
  );
}

export async function LessonEmbedPageStatic({
  accessComponent,
  lesson,
}: {
  accessComponent: ReactNode;
  lesson: LessonForPage;
}) {
  "use cache";

  return (
    <main className="egghead-embed">
      <Suspense fallback={<LessonAccessFallback lesson={lesson} />}>{accessComponent}</Suspense>
    </main>
  );
}
