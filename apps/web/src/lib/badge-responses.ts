import { jsonResponse } from "@/lib/agent-bridge";
import { toErrorResponse } from "@/lib/app-error";

// Badge documents are public and read by other platforms' verifiers.
export const BADGE_HEADERS = { "access-control-allow-origin": "*" };

export async function badgeResponse(build: () => Promise<Response>): Promise<Response> {
  try {
    return await build();
  } catch (error) {
    const { status, body } = toErrorResponse(error, "failed to load the badge");
    return jsonResponse(body, { status, headers: BADGE_HEADERS });
  }
}

export function badgeJson(body: unknown): Response {
  return jsonResponse(body, {
    headers: { ...BADGE_HEADERS, "content-type": "application/ld+json; charset=utf-8" },
  });
}
