import type { APIRoute } from "astro";

export const prerender = false;

/** The collector ID is public and restricted to this origin in Grafana. */
export const FARO_COLLECTOR_URL =
  "https://faro-collector-prod-eu-west-2.grafana.net/collect/267676b3afb447820d9a46f07140de07";

/**
 * Browser reports come here instead of going to Grafana, so a visitor's
 * browser never contacts Grafana and their IP address never reaches it. The
 * Worker's request security has already checked the origin, the JSON content
 * type and the body size. Only the body is forwarded, never the visitor's
 * headers.
 */
export const POST: APIRoute = async ({ request }) => {
  // Development and preview builds have nothing to report.
  if (new URL(request.url).origin !== "https://intar.dev") {
    return new Response(null, { status: 204 });
  }
  try {
    const upstream = await fetch(FARO_COLLECTOR_URL, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://intar.dev" },
      body: await request.arrayBuffer(),
      signal: AbortSignal.timeout(5_000),
    });
    const retryAfter = upstream.headers.get("retry-after");
    return new Response(null, {
      status: upstream.ok ? 204 : upstream.status,
      headers: retryAfter ? { "retry-after": retryAfter } : {},
    });
  } catch {
    return new Response(null, { status: 502 });
  }
};
