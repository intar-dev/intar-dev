import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight, BookOpen, Search, SearchX } from "lucide-react";
import { MetaLine } from "@/components/app/patterns/MetaLine";
import { EmptyState, ErrorState } from "@/components/app/patterns/StateCard";
import { formatMinutes } from "@/components/app/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import type { PublicCourseSummary } from "@/lib/public-courses";
import { PublicPage } from "./PublicFrame";
import { courseFacts, publicCoursesQueryOptions } from "./public-data";

/** The public courses, one row each, as the signed-in Courses page lists them. */
export function PublicCourseList({
  courses,
}: {
  courses: readonly PublicCourseSummary[];
}) {
  return (
    <ul className="surface-raised divide-y overflow-hidden rounded-xl border bg-card">
      {courses.map((course) => (
        <li key={course.courseId}>
          <Link
            to="/catalog/$courseId"
            params={{ courseId: course.courseId }}
            className="group grid min-h-24 gap-4 px-4 py-4 transition-colors duration-(--duration-fast) ease-standard hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start sm:px-5 dark:hover:bg-accent/60"
          >
            <span className="min-w-0 space-y-1">
              <span className="block text-card-title text-balance [overflow-wrap:anywhere]">
                {course.title}
              </span>
              <span className="block text-support text-muted-foreground text-pretty">
                {course.summary}
              </span>
              <span className="block pt-1">
                <MetaLine as="span" items={courseFacts(course, formatMinutes)} />
              </span>
            </span>
            <span className="inline-flex min-h-(--control-standard) items-center gap-2 text-sm font-semibold text-brand-text sm:justify-self-end">
              View course
              <ArrowRight
                className="size-4 transition-transform duration-(--duration-moderate) ease-enter group-hover:translate-x-(--move-nudge)"
                aria-hidden
              />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function PublicCourseListSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div
      className="surface-raised divide-y overflow-hidden rounded-xl border bg-card"
      aria-hidden="true"
    >
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="space-y-2 px-4 py-4 sm:px-5">
          <Skeleton className="h-5 w-56 max-w-full" />
          <Skeleton className="h-4 w-full max-w-xl" />
          <Skeleton className="h-4 w-40" />
        </div>
      ))}
    </div>
  );
}

function matches(course: PublicCourseSummary, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || `${course.title} ${course.summary}`.toLowerCase().includes(needle);
}

export function PublicCatalog() {
  const catalog = useQuery(publicCoursesQueryOptions);
  const [query, setQuery] = useState("");
  const courses = (catalog.data ?? []).filter((course) => matches(course, query));

  return (
    <PublicPage>
      <div className="mx-auto w-full max-w-7xl space-y-8 px-[var(--page-inset)] pt-6 pb-16 sm:pt-10">
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
          <div className="space-y-1">
            <h1 className="text-page-title">Courses</h1>
            <p className="text-support text-muted-foreground">
              Learn the idea first, then apply it in a scenario.
            </p>
          </div>
          <div className="relative w-full sm:w-80">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint-foreground"
              aria-hidden
            />
            <Input
              type="search"
              aria-label="Search courses"
              placeholder="Search courses"
              className="max-w-none pl-9"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>

        {catalog.isPending ? (
          <PublicCourseListSkeleton />
        ) : catalog.isError ? (
          <ErrorState
            title="The courses could not be loaded"
            description="Intar may be under maintenance. Try again in a moment."
            onRetry={() => catalog.refetch()}
            headingLevel={2}
          />
        ) : courses.length ? (
          <PublicCourseList courses={courses} />
        ) : query.trim() ? (
          <EmptyState
            icon={<SearchX />}
            title="No courses match your filters"
            description="Try a different search term or clear the filters."
            action={
              <Button variant="outline" onClick={() => setQuery("")}>
                Clear filters
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={<BookOpen />}
            title="No courses are available"
            description="A published course will appear here when it is ready."
          />
        )}
      </div>
    </PublicPage>
  );
}
