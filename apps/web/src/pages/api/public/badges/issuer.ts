import type { APIRoute } from "astro";
import { badgeJson, badgeResponse } from "@/lib/badge-responses";
import { issuerDocument } from "@/lib/course-badges";

export const prerender = false;

// Public: the issuer Profile that every badge's `issuer.id` names.
export const GET: APIRoute = () =>
  badgeResponse(async () => badgeJson(issuerDocument()));
