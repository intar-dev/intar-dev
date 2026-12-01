import { describe, expect, it } from "vitest";
import {
  firstSection,
  parsePublicCourseDetail,
  parsePublicCourseList,
  publicCourseDetail,
  publicCourseSummaries,
} from "@/lib/public-courses";

const lecture = (title: string, bodyMarkdown: string, scenarioId?: string) => ({
  lectureId: `id-${title}`,
  title,
  summary: `${title} summary`,
  bodyMarkdown,
  category: "linux",
  tags: ["secret-tag"],
  difficulty: "easy" as const,
  estimatedMinutes: 10,
  ...(scenarioId ? { scenarioId } : {}),
});

const snapshot = {
  version: 2 as const,
  courses: [
    {
      courseId: "ops",
      title: "Operations",
      summary: "Operate things.",
      bodyMarkdown: "About the course.",
      sequential: true,
      lectures: [
        lecture("First", "Intro text.\n\n## Task\n\nThe secret task."),
        lecture("Second", "## Theory\n\nSecond body.", "scenario-2"),
      ],
    },
    { courseId: "empty", title: "Empty", summary: "", bodyMarkdown: "", sequential: false, lectures: [] },
  ],
};

describe("firstSection", () => {
  it("keeps the opening text up to the first heading", () => {
    expect(firstSection("Intro one.\n\nIntro two.\n\n## Next\n\nHidden.")).toBe("Intro one.\n\nIntro two.");
  });

  it("keeps an opening heading and stops at the next heading of any level", () => {
    expect(firstSection("## Theory\n\nKept.\n\n### Detail\n\nHidden.\n\n## Apply it\n\nHidden.")).toBe("## Theory\n\nKept.");
    expect(firstSection("# Title\n\n## Theory\n\nKept.\n\n## Task\n\nHidden.")).toBe("# Title\n\n## Theory\n\nKept.");
    expect(firstSection("# Title\r\n\r\nKept.\r\n\r\n## Task\r\n\r\nHidden.")).toBe("# Title\n\nKept.");
  });

  it.each([
    ["a setext heading", "Kept.\n\nTask\n----\n\nHidden."],
    ["an indented heading", "Kept.\n\n   ## Task\n\nHidden."],
    ["an empty heading", "Kept.\n\n##\n\nHidden."],
    ["an HTML heading", "Kept.\n\n<h2>Task</h2>\n\nHidden."],
  ])("stops at %s", (_name, body) => {
    expect(firstSection(body)).toBe("Kept.");
  });

  it("keeps a setext title that opens the lecture", () => {
    expect(firstSection("Title\n=====\n\nKept.\n\nTask\n----\n\nHidden.")).toBe("Title\n=====\n\nKept.");
  });

  it("closes a code block only with its own fence", () => {
    const tilde = "Kept.\n\n```sh\n~~~\n# not a heading\n```\n\n## Task\n\nHidden.";
    expect(firstSection(tilde)).toBe("Kept.\n\n```sh\n~~~\n# not a heading\n```");
    const longer = "Kept.\n\n````md\n```\n# still code\n```\n````\n\n## Task\n\nHidden.";
    expect(firstSection(longer)).toBe("Kept.\n\n````md\n```\n# still code\n```\n````");
    expect(firstSection("```inline``` code.\n\n## Task\n\nHidden.")).toBe("```inline``` code.");
  });

  it("does not take a shell comment in a code block for a heading", () => {
    const body = "Run this:\n\n```sh\n# list the units\nsystemctl list-units\n```\n\nThen read on.\n\n## Next\n\nHidden.";
    expect(firstSection(body)).toBe("Run this:\n\n```sh\n# list the units\nsystemctl list-units\n```\n\nThen read on.");
  });

  it("cuts a long section between blocks and never inside a code block", () => {
    const fence = "```sh\n" + "echo line\n".repeat(30) + "```";
    const cut = firstSection(`Short opening.\n\n${fence}\n\nAfter.`, 120);
    expect(cut).toBe("Short opening.");
    expect(firstSection(fence, 120)).toBe("");
  });

  it("cuts one long paragraph on a word", () => {
    const cut = firstSection("word ".repeat(100), 42);
    expect(cut.length).toBeLessThanOrEqual(43);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut).not.toMatch(/wor…$/);
  });
});

describe("the public course shapes", () => {
  it("lists courses that have lectures, with counts only", () => {
    expect(publicCourseSummaries(snapshot)).toEqual([
      { courseId: "ops", title: "Operations", summary: "Operate things.", lectureCount: 2, scenarioCount: 1, totalMinutes: 20 },
    ]);
    expect(publicCourseSummaries(null)).toEqual([]);
  });

  it("gives a course's contents and only the first lecture's first section", () => {
    const detail = publicCourseDetail(snapshot, "ops");
    expect(detail?.excerpt).toEqual({ lectureTitle: "First", markdown: "Intro text." });
    expect(detail?.lectures).toEqual([
      { title: "First", category: "linux", difficulty: "easy", estimatedMinutes: 10, hasScenario: false },
      { title: "Second", category: "linux", difficulty: "easy", estimatedMinutes: 10, hasScenario: true },
    ]);
    const sent = JSON.stringify(detail);
    for (const hidden of ["secret task", "Second body", "scenario-2", "id-First", "secret-tag", "First summary"]) {
      expect(sent).not.toContain(hidden);
    }
    expect(publicCourseDetail(snapshot, "empty")).toBeNull();
    expect(publicCourseDetail(snapshot, "missing")).toBeNull();
  });

  it("reads back what it sends and refuses anything else", () => {
    const courses = publicCourseSummaries(snapshot);
    expect(parsePublicCourseList({ courses })).toEqual(courses);
    expect(parsePublicCourseList({ courses: [{ title: "x" }] })).toBeNull();
    const course = publicCourseDetail(snapshot, "ops");
    expect(parsePublicCourseDetail({ course })).toEqual(course);
    expect(parsePublicCourseDetail({ course: { ...course, lectures: "no" } })).toBeNull();
  });
});
