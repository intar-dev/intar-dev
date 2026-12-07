import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { BADGE_HEADERS, badgeResponse } from "@/lib/badge-responses";
import { bakedBadgeSvg, loadCourseBadge } from "@/lib/course-badges";

export const prerender = false;

// Public: the badge image with the credential baked in.
export const GET: APIRoute = ({ params }) =>
  badgeResponse(async () => {
    const badge = await loadCourseBadge(drizzle(env.DB), params.badgeId ?? "");
    return new Response(bakedBadgeSvg(badge), {
      headers: {
        ...BADGE_HEADERS,
        "content-type": "image/svg+xml; charset=utf-8",
        "content-disposition": `inline; filename="intar-badge-${badge.id}.svg"`,
        // The SVG is served from our origin; never let it run script.
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      },
    });
  });
