import {
  parsePublicCourseDetail,
  parsePublicCourseList,
  type PublicCourseDetail,
  type PublicCourseSummary,
} from "@/lib/public-courses";

// The catalog changes when a course is published, and the server keeps its
// answer for five minutes, so the pages need not ask more often.
const STALE_TIME_MS = 5 * 60_000;

/** A course the public catalog does not have. */
export class PublicCourseNotFound extends Error {}

async function getJson(path: string, signal: AbortSignal): Promise<Response> {
  return fetch(path, { method: "GET", signal });
}

export const publicCoursesQueryOptions = {
  queryKey: ["public-courses"] as const,
  queryFn: async ({ signal }: { signal: AbortSignal }): Promise<PublicCourseSummary[]> => {
    const response = await getJson("/api/public/courses", signal);
    if (!response.ok) throw new Error(`Failed to load the courses (${response.status})`);
    const courses = parsePublicCourseList(await response.json().catch(() => null));
    if (!courses) throw new Error("The course list response is invalid");
    return courses;
  },
  staleTime: STALE_TIME_MS,
  retry: 1,
};

/**
 * Where one public course is read. The Worker refuses an encoded path, so an
 * id that is not a plain slug has no path, and no course.
 */
export function publicCoursePath(courseId: string): string | null {
  return /^[A-Za-z0-9._-]+$/.test(courseId) && !/^\.+$/.test(courseId)
    ? `/api/public/courses/${courseId}`
    : null;
}

export function publicCourseQueryOptions(courseId: string) {
  return {
    queryKey: ["public-courses", courseId] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<PublicCourseDetail> => {
      const path = publicCoursePath(courseId);
      if (!path) throw new PublicCourseNotFound(courseId);
      const response = await getJson(path, signal);
      if (response.status === 404) throw new PublicCourseNotFound(courseId);
      if (!response.ok) throw new Error(`Failed to load the course (${response.status})`);
      const course = parsePublicCourseDetail(await response.json().catch(() => null));
      if (!course) throw new Error("The course response is invalid");
      return course;
    },
    staleTime: STALE_TIME_MS,
    retry: (failures: number, error: unknown) =>
      !(error instanceof PublicCourseNotFound) && failures < 1,
  };
}

export interface DesktopRelease {
  version: string;
  url: string;
}

/** The desktop release the website pins for Apple silicon; null while none is. */
export const desktopReleaseQueryOptions = {
  queryKey: ["desktop-release", "macos_arm64"] as const,
  queryFn: async ({ signal }: { signal: AbortSignal }): Promise<DesktopRelease | null> => {
    const response = await getJson("/api/local/app-release?os=macos&arch=aarch64", signal);
    if (!response.ok) throw new Error(`Failed to load the desktop release (${response.status})`);
    const body: unknown = await response.json().catch(() => null);
    const release =
      typeof body === "object" && body !== null
        ? (body as { release?: unknown }).release
        : null;
    if (
      typeof release !== "object" ||
      release === null ||
      typeof (release as { version?: unknown }).version !== "string" ||
      typeof (release as { url?: unknown }).url !== "string"
    ) {
      return null;
    }
    const { version, url } = release as DesktopRelease;
    // Only the project's own release downloads are offered as a link.
    return url.startsWith("https://github.com/intar-dev/intar-dev/releases/download/")
      ? { version, url }
      : null;
  },
  staleTime: STALE_TIME_MS,
  retry: 1,
};

/** The facts under a course title: lectures, scenarios, and the time they take. */
export function courseFacts(
  course: Pick<PublicCourseSummary, "lectureCount" | "scenarioCount" | "totalMinutes">,
  formatMinutes: (minutes: number) => string,
): string[] {
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  return [
    count(course.lectureCount, "lecture"),
    ...(course.scenarioCount ? [count(course.scenarioCount, "scenario")] : []),
    ...(course.totalMinutes ? [`~${formatMinutes(course.totalMinutes)}`] : []),
  ];
}
