import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { jsonResponse } from "@/lib/agent-bridge";
import { toErrorResponse } from "@/lib/app-error";
import { publicCourseListResponse } from "@/lib/public-course-catalog";

export const prerender = false;

// Public: the catalog page and the landing page list the public courses for
// visitors who are not signed in.
export const GET: APIRoute = async ({ request }) => {
  try {
    return await publicCourseListResponse(drizzle(env.DB), request);
  } catch (error) {
    const { status, body } = toErrorResponse(error, "failed to load courses");
    return jsonResponse(body, { status });
  }
};
