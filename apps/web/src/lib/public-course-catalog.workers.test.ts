/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it } from "vitest";
import { courseCatalogs, organization, type CourseCatalogSnapshotV2 } from "@/db/schema";
import { publicCourseDetailResponse, publicCourseListResponse } from "@/lib/public-course-catalog";
import { resetD1Database } from "@/test/d1-migrations";

const db = () => drizzle(env.DB);
// The answer is cached per host, so each test asks under its own.
let host = 0;
const request = (path: string) => new Request(`https://public-${host}.example.test${path}`);

function snapshot(courseId: string, lectureBody: string): CourseCatalogSnapshotV2 {
  return {
    version: 2,
    courses: [
      {
        courseId,
        title: `${courseId} title`,
        summary: `${courseId} summary`,
        bodyMarkdown: `${courseId} body`,
        sequential: true,
        lectures: [
          {
            lectureId: "one",
            title: "One",
            summary: "One summary",
            bodyMarkdown: lectureBody,
            category: "linux",
            tags: ["tag"],
            difficulty: "easy",
            estimatedMinutes: 12,
            scenarioId: "scenario-one",
          },
        ],
      },
    ],
  };
}

async function publish(organizationId: string | null, catalog: CourseCatalogSnapshotV2) {
  await db().insert(courseCatalogs).values({
    scopeKey: organizationId ? `organization:${organizationId}` : "public",
    organizationId,
    sourceRevision: "rev",
    catalogJson: catalog,
    createdAt: 1,
    updatedAt: 1,
  });
}

describe("the public course catalog", () => {
  beforeEach(async () => {
    host += 1;
    await resetD1Database();
  });

  it("answers an empty list while nothing is published", async () => {
    const response = await publicCourseListResponse(db(), request("/api/public/courses"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ courses: [] });
  });

  it("lists public courses and never an organization's", async () => {
    await db().insert(organization).values({ id: "org-a", name: "Org A", slug: "org-a", createdAt: new Date(1) });
    await publish(null, snapshot("public-course", "Opening.\n\n## Task\n\nHidden task."));
    await publish("org-a", snapshot("org-course", "Private opening."));

    const list = await publicCourseListResponse(db(), request("/api/public/courses"));
    await expect(list.json()).resolves.toEqual({
      courses: [
        {
          courseId: "public-course",
          title: "public-course title",
          summary: "public-course summary",
          lectureCount: 1,
          scenarioCount: 1,
          totalMinutes: 12,
        },
      ],
    });

    const detail = await publicCourseDetailResponse(db(), request("/api/public/courses/public-course"), "public-course");
    const text = await detail.text();
    expect(detail.status).toBe(200);
    expect(JSON.parse(text).course.excerpt).toEqual({ lectureTitle: "One", markdown: "Opening." });
    expect(text).not.toContain("Hidden task");
    expect(text).not.toContain("scenario-one");

    const organizationCourse = await publicCourseDetailResponse(db(), request("/api/public/courses/org-course"), "org-course");
    expect(organizationCourse.status).toBe(404);
    const inherited = await publicCourseDetailResponse(db(), request("/api/public/courses/toString"), "toString");
    expect(inherited.status).toBe(404);
  });

  it("answers from the cached catalog, whatever the query", async () => {
    await publish(null, snapshot("first", "Opening."));
    const before = await publicCourseListResponse(db(), request("/api/public/courses"));
    expect((await before.json() as { courses: unknown[] }).courses).toHaveLength(1);

    await db().delete(courseCatalogs);
    const after = await publicCourseListResponse(db(), request("/api/public/courses?bust=1"));
    expect((await after.json() as { courses: unknown[] }).courses).toHaveLength(1);
  });
});
