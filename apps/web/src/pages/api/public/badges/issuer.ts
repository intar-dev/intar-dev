import type { APIRoute } from "astro";
import { badgeJson, badgeResponse } from "@/lib/badge-responses";
import { issuerProfile } from "@/lib/course-badges";
import { OB_CONTEXT } from "@/lib/openbadges";

export const prerender = false;

// Public: the issuer Profile that every badge's `issuer.id` names.
export const GET: APIRoute = () =>
  badgeResponse(async () => badgeJson({ "@context": OB_CONTEXT, ...issuerProfile() }));
