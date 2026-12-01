import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, SearchX } from "lucide-react";
import { Markdown } from "@/components/app/Markdown";
import { MetaDifficulty, MetaLine } from "@/components/app/patterns/MetaLine";
import { EmptyState, ErrorState } from "@/components/app/patterns/StateCard";
import { formatMinutes, sentenceCase } from "@/components/app/lib/format";
import { buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { PublicCourseDetail, PublicCourseLecture } from "@/lib/public-courses";
import { LectureScenarioLabel } from "../learn/LectureScenarioLabel";
import { PublicPage } from "./PublicFrame";
import {
  courseFacts,
  PublicCourseNotFound,
  publicCourseQueryOptions,
} from "./public-data";

const nextLinkClassName =
  "group inline-flex min-h-(--control-standard) items-center gap-2 text-sm font-semibold pointer-coarse:min-h-11";

function lectureFacts(lecture: PublicCourseLecture) {
  return [
    lecture.difficulty ? (
      <MetaDifficulty key="difficulty" difficulty={lecture.difficulty} />
    ) : null,
    lecture.estimatedMinutes ? `~${formatMinutes(lecture.estimatedMinutes)}` : null,
    // The label only tells a scenario from a lecture without one.
    <LectureScenarioLabel key="scenario" scenarioId={lecture.hasScenario ? "scenario" : null} />,
  ];
}

function BackLink() {
  return (
    <Link
      to="/catalog"
      className={buttonVariants({ variant: "ghost", className: "-ml-3 pointer-coarse:min-h-11" })}
    >
      <ArrowLeft aria-hidden />
      All courses
    </Link>
  );
}

function CourseBody({ course }: { course: PublicCourseDetail }) {
  const first = course.lectures[0];
  return (
    <div className="surface-raised grid rounded-xl border bg-background lg:grid-cols-[minmax(0,1fr)_24rem]">
      <article className="min-w-0 space-y-6 p-6 lg:p-8">
        <div className="space-y-4">
          <BackLink />
          <header className="space-y-2">
            <h1 className="text-content-title max-w-[46rem] text-balance [overflow-wrap:anywhere]">
              {course.title}
            </h1>
            <p className="text-lede">{course.summary}</p>
            <MetaLine
              items={[
                ...courseFacts(course, formatMinutes),
                course.sequential ? "Sequence required" : "Any order",
              ]}
            />
          </header>
        </div>

        {course.bodyMarkdown.trim() ? (
          <section className="border-y py-6">
            <Markdown pageContent className="text-prose [&>:not([data-wide])]:prose-measure">
              {course.bodyMarkdown}
            </Markdown>
          </section>
        ) : null}

        {course.excerpt && first ? (
          <section aria-labelledby="public-excerpt-heading" className="space-y-4">
            <header className="space-y-2">
              <p className="text-label">From the first lecture</p>
              <h2 id="public-excerpt-heading" className="text-page-title text-balance">
                {course.excerpt.lectureTitle}
              </h2>
              <MetaLine
                items={[
                  `Lecture 1 of ${course.lectures.length}`,
                  first.category ? sentenceCase(first.category) : null,
                  ...lectureFacts(first),
                ]}
              />
            </header>
            <Markdown pageContent className="text-prose [&>:not([data-wide])]:prose-measure">
              {course.excerpt.markdown}
            </Markdown>
            <p className="max-w-[36em] text-support text-muted-foreground">
              The excerpt ends here. The rest of the lecture and its scenario are part
              of the course inside Intar.
            </p>
          </section>
        ) : null}

        <nav
          aria-label="Where to go next"
          className="flex flex-wrap gap-x-6 border-t pt-4"
        >
          <Link to="/" className={`${nextLinkClassName} text-brand-text`}>
            See how a run works
            <ArrowRight
              className="size-4 transition-transform duration-(--duration-moderate) ease-enter group-hover:translate-x-(--move-nudge)"
              aria-hidden
            />
          </Link>
          <Link to="/catalog" className={`${nextLinkClassName} text-muted-foreground hover:text-foreground`}>
            All courses
          </Link>
          <Link to="/desktop" className={`${nextLinkClassName} text-muted-foreground hover:text-foreground`}>
            Desktop app
          </Link>
        </nav>
      </article>

      <aside
        aria-labelledby="public-lectures-heading"
        className="min-w-0 space-y-4 border-t p-6 lg:border-t-0 lg:border-l lg:px-6 lg:py-8"
      >
        <div className="flex items-baseline justify-between gap-4">
          <h2 id="public-lectures-heading" className="text-section-title">
            Course lectures
          </h2>
          <span className="text-metadata tabular-nums">{course.lectures.length} total</span>
        </div>
        <ol className="surface-raised divide-y overflow-hidden rounded-xl border bg-card">
          {course.lectures.map((lecture, index) => (
            <li key={index} className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 px-4 py-4">
              <span
                aria-hidden="true"
                className="flex size-9 shrink-0 items-center justify-center rounded-[0.5625rem] bg-secondary text-sm font-semibold tabular-nums text-muted-foreground"
              >
                {index + 1}
              </span>
              <span className="min-w-0 space-y-1">
                <span className="block text-card-title [overflow-wrap:anywhere]">
                  <span className="sr-only">Lecture {index + 1}: </span>
                  {lecture.title}
                </span>
                <MetaLine as="span" dense items={lectureFacts(lecture)} />
              </span>
            </li>
          ))}
        </ol>
      </aside>
    </div>
  );
}

export function PublicCourse() {
  const { courseId } = useParams({ strict: false }) as { courseId: string };
  const course = useQuery(publicCourseQueryOptions(courseId));

  return (
    <PublicPage>
      <div className="mx-auto w-full max-w-7xl px-[var(--page-inset)] pt-2 pb-16 sm:pt-4">
        {/* A course that was loaded stays on the page when a later refresh fails. */}
        {course.data ? (
          <CourseBody course={course.data} />
        ) : (
          <>
            <h1 className="sr-only">Course</h1>
            {course.error instanceof PublicCourseNotFound ? (
              <div className="space-y-4">
                <BackLink />
                <EmptyState
                  icon={<SearchX />}
                  title="This course is not in the public catalog"
                  description="It may have been renamed or removed."
                />
              </div>
            ) : course.isError ? (
              <ErrorState
                title="The course could not be loaded"
                description="Intar may be under maintenance. Try again in a moment."
                onRetry={() => course.refetch()}
              />
            ) : (
              <div
                className="surface-raised space-y-4 rounded-xl border bg-background p-6 lg:p-8"
                aria-hidden="true"
              >
                <Skeleton className="h-9 w-80 max-w-full" />
                <Skeleton className="h-6 w-full max-w-2xl" />
                <Skeleton className="h-40 w-full max-w-2xl" />
              </div>
            )}
          </>
        )}
      </div>
    </PublicPage>
  );
}
