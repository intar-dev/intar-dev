import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { badgeJson, badgeResponse } from "@/lib/badge-responses";
import { loadCourseBadge } from "@/lib/course-badges";

export const prerender = false;

// Public: the signed credential; its `id` is this URL.
export const GET: APIRoute = ({ params }) =>
  badgeResponse(async () => {
    const badge = await loadCourseBadge(drizzle(env.DB), params.badgeId ?? "");
    return badgeJson(badge.credential);
  });
