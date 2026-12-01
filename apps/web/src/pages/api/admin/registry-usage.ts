import { env } from "cloudflare:workers";
import type { APIRoute } from "astro";
import { heliopolisEnabled, heliopolisUsage } from "@/control-plane/image-registry/heliopolis";
import { jsonResponse, requireAdminUserContext } from "@/lib/agent-bridge";
import { toErrorResponse } from "@/lib/app-error";

export const prerender = false;

const HEADERS = { "cache-control": "private, no-store" };

/** Platform admins: what Heliopolis stores, or `usage: null` while images live in R2. */
export const GET: APIRoute = async ({ request }) => {
  try {
    const authz = await requireAdminUserContext(request);
    if (!authz.ok) return authz.response;
    const usage = heliopolisEnabled(env) ? await heliopolisUsage(env) : null;
    return jsonResponse({ usage }, { headers: HEADERS });
  } catch (error) {
    const { status, body } = toErrorResponse(error, "failed to read registry usage");
    return jsonResponse(body, { status, headers: HEADERS });
  }
};
