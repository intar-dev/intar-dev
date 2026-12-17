import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { jsonResponse, requireUserContext } from "@/lib/agent-bridge";
import { toErrorResponse } from "@/lib/app-error";
import { claimCourseBadge, findCourseBadgeId } from "@/lib/course-badges";

export const prerender = false;

// The signed-in user's badge for a public course, if they claimed one.
export const GET: APIRoute = async ({ request, params }) => {
  const authz = await requireUserContext(request);
  if (!authz.ok) return authz.response;
  try {
    const badgeId = await findCourseBadgeId(
      drizzle(env.DB),
      authz.context.userId,
      params.courseId ?? "",
    );
    return jsonResponse({ badgeId });
  } catch (error) {
    const { status, body } = toErrorResponse(error, "failed to load the badge");
    return jsonResponse(body, { status });
  }
};

// Claims the badge once every lecture of the course is complete.
export const POST: APIRoute = async ({ request, params }) => {
  const authz = await requireUserContext(request);
  if (!authz.ok) return authz.response;
  try {
    const badgeId = await claimCourseBadge({
      db: drizzle(env.DB),
      userId: authz.context.userId,
      courseId: params.courseId ?? "",
    });
    return jsonResponse({ badgeId });
  } catch (error) {
    const { status, body } = toErrorResponse(error, "failed to claim the badge");
    return jsonResponse(body, { status });
  }
};
