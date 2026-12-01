// What the public pages may show of the public course catalog, and nothing
// else: course texts, a table of contents, and one excerpt. This module has no
// server imports, so the pages share its types.

export type PublicLectureDifficulty = "easy" | "medium" | "hard";

/** The fields of a stored course snapshot this module reads. */
interface CourseCatalogLectureV2 {
  title: string;
  bodyMarkdown: string;
  category: string;
  difficulty?: PublicLectureDifficulty | null;
  estimatedMinutes?: number | null;
  scenarioId?: string | null;
}

interface CourseCatalogCourseV2 {
  courseId: string;
  title: string;
  summary: string;
  bodyMarkdown: string;
  sequential: boolean;
  lectures: CourseCatalogLectureV2[];
}

interface CourseCatalogSnapshotV2 {
  courses: CourseCatalogCourseV2[];
}

export interface PublicCourseSummary {
  courseId: string;
  title: string;
  summary: string;
  lectureCount: number;
  scenarioCount: number;
  totalMinutes: number;
}

export interface PublicCourseLecture {
  title: string;
  category: string;
  difficulty: PublicLectureDifficulty | null;
  estimatedMinutes: number | null;
  hasScenario: boolean;
}

export interface PublicCourseExcerpt {
  lectureTitle: string;
  markdown: string;
}

export interface PublicCourseDetail extends PublicCourseSummary {
  bodyMarkdown: string;
  sequential: boolean;
  lectures: PublicCourseLecture[];
  /** The first section of the first lecture, or null when it has no text. */
  excerpt: PublicCourseExcerpt | null;
}

/** An excerpt never runs past this, however long the first section is. */
export const PUBLIC_EXCERPT_MAX_CHARS = 1_200;

const HEADING = /^(#{1,6})\s+\S/;
const FENCE = /^\s*(```|~~~)/;

/**
 * The first section of a lecture: its opening text up to the next heading. A
 * body that opens with a heading keeps that heading and stops at the next one
 * of the same or a higher level. The cut happens here, on the server, so the
 * rest of the lecture never reaches a signed-out visitor.
 */
export function firstSection(
  markdown: string,
  maxChars = PUBLIC_EXCERPT_MAX_CHARS,
): string {
  const lines = markdown.replace(/\r\n?/g, "\n").trim().split("\n");
  const kept: string[] = [];
  let fenced = false;
  let openingLevel: number | null = null;
  for (const [index, line] of lines.entries()) {
    if (FENCE.test(line)) fenced = !fenced;
    const level = fenced ? null : (HEADING.exec(line)?.[1]?.length ?? null);
    if (level !== null) {
      if (index === 0) openingLevel = level;
      else if (openingLevel === null || level <= openingLevel) break;
    }
    kept.push(line);
  }
  return capAtBlock(kept.join("\n").trim(), maxChars);
}

/** Cuts between blocks, so a paragraph or a code block is whole or absent. */
function capAtBlock(section: string, maxChars: number): string {
  if (section.length <= maxChars) return section;
  const blocks = splitBlocks(section);
  const kept: string[] = [];
  let length = 0;
  for (const block of blocks) {
    const next = length + block.length + (kept.length ? 2 : 0);
    if (next > maxChars && kept.length) break;
    kept.push(block);
    length = next;
    if (length >= maxChars) break;
  }
  const joined = kept.join("\n\n");
  if (joined.length <= maxChars) return joined;
  // One block longer than the cap: a paragraph is cut on a word, and a code
  // block is dropped, because half a fence would swallow the rest of the page.
  return joined.split("\n").some((line) => FENCE.test(line))
    ? ""
    : `${joined.slice(0, maxChars).replace(/\s+\S*$/, "")}…`;
}

function splitBlocks(section: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fenced = false;
  for (const line of section.split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    if (!fenced && line.trim() === "") {
      if (current.length) blocks.push(current.join("\n"));
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current.join("\n"));
  return blocks;
}

function summarize(course: CourseCatalogCourseV2): PublicCourseSummary {
  return {
    courseId: course.courseId,
    title: course.title,
    summary: course.summary,
    lectureCount: course.lectures.length,
    scenarioCount: course.lectures.filter((lecture) => lecture.scenarioId)
      .length,
    totalMinutes: course.lectures.reduce(
      (total, lecture) => total + (lecture.estimatedMinutes ?? 0),
      0,
    ),
  };
}

export function publicCourseSummaries(
  snapshot: CourseCatalogSnapshotV2 | null,
): PublicCourseSummary[] {
  return (snapshot?.courses ?? [])
    .filter((course) => course.lectures.length > 0)
    .map(summarize);
}

export function publicCourseDetail(
  snapshot: CourseCatalogSnapshotV2 | null,
  courseId: string,
): PublicCourseDetail | null {
  const course = snapshot?.courses.find(
    (candidate) =>
      candidate.courseId === courseId && candidate.lectures.length > 0,
  );
  if (!course) return null;
  const first = course.lectures[0];
  const markdown = first ? firstSection(first.bodyMarkdown) : "";
  return {
    ...summarize(course),
    bodyMarkdown: course.bodyMarkdown,
    sequential: course.sequential,
    lectures: course.lectures.map((lecture) => ({
      title: lecture.title,
      category: lecture.category,
      difficulty: lecture.difficulty ?? null,
      estimatedMinutes: lecture.estimatedMinutes ?? null,
      hasScenario: Boolean(lecture.scenarioId),
    })),
    excerpt: first && markdown ? { lectureTitle: first.title, markdown } : null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseSummaryFields(value: unknown): PublicCourseSummary | null {
  if (
    !isRecord(value) ||
    typeof value.courseId !== "string" ||
    typeof value.title !== "string" ||
    typeof value.summary !== "string" ||
    typeof value.lectureCount !== "number" ||
    typeof value.scenarioCount !== "number" ||
    typeof value.totalMinutes !== "number"
  ) {
    return null;
  }
  return {
    courseId: value.courseId,
    title: value.title,
    summary: value.summary,
    lectureCount: value.lectureCount,
    scenarioCount: value.scenarioCount,
    totalMinutes: value.totalMinutes,
  };
}

/** Reads the list answer; null when it is not one. */
export function parsePublicCourseList(
  value: unknown,
): PublicCourseSummary[] | null {
  if (!isRecord(value) || !Array.isArray(value.courses)) return null;
  const courses = value.courses.map(parseSummaryFields);
  return courses.every((course) => course !== null) ? courses : null;
}

const DIFFICULTIES: readonly unknown[] = ["easy", "medium", "hard"];

/** Reads the detail answer; null when it is not one. */
export function parsePublicCourseDetail(
  value: unknown,
): PublicCourseDetail | null {
  const course = isRecord(value) ? value.course : null;
  const summary = parseSummaryFields(course);
  if (
    !summary ||
    !isRecord(course) ||
    typeof course.bodyMarkdown !== "string" ||
    typeof course.sequential !== "boolean" ||
    !Array.isArray(course.lectures)
  ) {
    return null;
  }
  const lectures: PublicCourseLecture[] = [];
  for (const lecture of course.lectures) {
    if (
      !isRecord(lecture) ||
      typeof lecture.title !== "string" ||
      typeof lecture.category !== "string" ||
      typeof lecture.hasScenario !== "boolean"
    ) {
      return null;
    }
    lectures.push({
      title: lecture.title,
      category: lecture.category,
      difficulty: DIFFICULTIES.includes(lecture.difficulty)
        ? (lecture.difficulty as PublicLectureDifficulty)
        : null,
      estimatedMinutes:
        typeof lecture.estimatedMinutes === "number"
          ? lecture.estimatedMinutes
          : null,
      hasScenario: lecture.hasScenario,
    });
  }
  const excerpt =
    isRecord(course.excerpt) &&
    typeof course.excerpt.lectureTitle === "string" &&
    typeof course.excerpt.markdown === "string"
      ? {
          lectureTitle: course.excerpt.lectureTitle,
          markdown: course.excerpt.markdown,
        }
      : null;
  return {
    ...summary,
    bodyMarkdown: course.bodyMarkdown,
    sequential: course.sequential,
    lectures,
    excerpt,
  };
}
