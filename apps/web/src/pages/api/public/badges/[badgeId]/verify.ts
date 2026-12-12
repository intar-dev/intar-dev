import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { jsonResponse } from "@/lib/agent-bridge";
import { badgeResponse } from "@/lib/badge-responses";
import { badgeKey, badgeUrls, loadCourseBadge } from "@/lib/course-badges";
import { verifyCredential } from "@/lib/openbadges";

export const prerender = false;

// Public: what the badge page shows, with the proof checked against our key.
export const GET: APIRoute = ({ params }) =>
  badgeResponse(async () => {
    const badge = await loadCourseBadge(drizzle(env.DB), params.badgeId ?? "");
    const verified = await verifyCredential(badge.credential, await badgeKey());
    return jsonResponse({
      badgeId: badge.id,
      courseId: badge.courseId,
      courseTitle: badge.courseTitle,
      issuedAt: badge.issuedAt,
      recipientName: badge.recipientName || badge.recipientUsername || "An intar learner",
      verified,
      credentialUrl: badgeUrls.credential(badge.id),
      imageUrl: badgeUrls.image(badge.id),
    });
  });
