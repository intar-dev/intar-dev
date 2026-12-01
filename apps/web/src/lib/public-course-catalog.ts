import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { courseCatalogs, type CourseCatalogSnapshotV2 } from "@/db/schema";
import { jsonResponse } from "@/lib/agent-bridge";
import { PUBLIC_COURSE_CATALOG_SCOPE } from "@/lib/course-catalogs";
import {
  publicCourseDetail,
  publicCourseSummaries,
  type PublicCourseDetail,
  type PublicCourseSummary,
} from "@/lib/public-courses";

/** Everything the two public routes answer from, derived once per snapshot. */
interface PublicCatalog {
  courses: PublicCourseSummary[];
  details: Record<string, PublicCourseDetail>;
}

// These routes take no sign-in, and deriving the answer parses the whole
// catalog, lecture bodies included. So the derived answer is kept in the
// Worker's cache for a while and every request, whatever its course id or
// query, reads that one entry. A course published or purged meanwhile shows
// when the entry has expired.
export const PUBLIC_CATALOG_CACHE_SECONDS = 300;
const CACHE_PATH = "/__cache/public-course-catalog/v1";

/**
 * The published public catalog, and never an organization's: the row is read
 * by the one public scope key, which the table's check ties to no organization.
 */
async function loadPublicSnapshot(
  db: DrizzleD1Database,
): Promise<CourseCatalogSnapshotV2 | null> {
  const [row] = await db
    .select({ catalog: courseCatalogs.catalogJson })
    .from(courseCatalogs)
    .where(eq(courseCatalogs.scopeKey, PUBLIC_COURSE_CATALOG_SCOPE))
    .limit(1);
  // A snapshot of a version this code does not know is shown as no catalog.
  return row && row.catalog.version === 2 ? row.catalog : null;
}

async function derivePublicCatalog(
  db: DrizzleD1Database,
): Promise<PublicCatalog> {
  const snapshot = await loadPublicSnapshot(db);
  const courses = publicCourseSummaries(snapshot);
  const details: Record<string, PublicCourseDetail> = {};
  for (const { courseId } of courses) {
    const detail = publicCourseDetail(snapshot, courseId);
    if (detail) details[courseId] = detail;
  }
  return { courses, details };
}

async function loadPublicCatalog(
  db: DrizzleD1Database,
  request: Request,
): Promise<PublicCatalog> {
  const key = new Request(new URL(CACHE_PATH, request.url), { method: "GET" });
  // `caches.default` is the Worker's own cache; the DOM types know only the
  // browser's CacheStorage.
  const cache =
    typeof caches === "undefined"
      ? null
      : ((caches as unknown as { default?: Cache }).default ?? null);
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) {
    const cached = (await hit.json().catch(() => null)) as PublicCatalog | null;
    if (cached) return cached;
  }
  const catalog = await derivePublicCatalog(db);
  // The stored copy carries the lifetime; the answer to the visitor is made
  // fresh below and takes the Worker's usual headers.
  await cache
    ?.put(
      key,
      new Response(JSON.stringify(catalog), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": `public, max-age=${PUBLIC_CATALOG_CACHE_SECONDS}`,
        },
      }),
    )
    .catch(() => undefined);
  return catalog;
}

/** `GET /api/public/courses`: the public courses, for signed-out visitors. */
export async function publicCourseListResponse(
  db: DrizzleD1Database,
  request: Request,
): Promise<Response> {
  const { courses } = await loadPublicCatalog(db, request);
  return jsonResponse({ courses });
}

/**
 * `GET /api/public/courses/:courseId`: one public course with its table of
 * contents and the excerpt. The lecture bodies stay on the server.
 */
export async function publicCourseDetailResponse(
  db: DrizzleD1Database,
  request: Request,
  courseId: string,
): Promise<Response> {
  const { details } = await loadPublicCatalog(db, request);
  const course = Object.hasOwn(details, courseId) ? details[courseId] : null;
  return course
    ? jsonResponse({ course })
    : jsonResponse({ error: "course not found" }, { status: 404 });
}
