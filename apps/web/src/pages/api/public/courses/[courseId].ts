import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { jsonResponse } from "@/lib/agent-bridge";
import { toErrorResponse } from "@/lib/app-error";
import { publicCourseDetailResponse } from "@/lib/public-course-catalog";

export const prerender = false;

// Public: one course as a signed-out visitor may see it.
export const GET: APIRoute = async ({ params, request }) => {
  try {
    return await publicCourseDetailResponse(
      drizzle(env.DB),
      request,
      params.courseId ?? "",
    );
  } catch (error) {
    const { status, body } = toErrorResponse(error, "failed to load the course");
    return jsonResponse(body, { status });
  }
};
