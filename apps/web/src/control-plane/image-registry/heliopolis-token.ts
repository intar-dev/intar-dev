import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { requireDesktopCaller } from "@/lib/desktop-channel";
import { readRegistryAuth } from "@/lib/image-registry-admission";
import { PIPELINE_SESSION_MAX_BYTES, readPipelineSessionToken } from "@/lib/pipeline-upload-sessions";
import { decodeBase64Url, encodeBase64Url } from "@/lib/base64url";
import { currentAgentHost } from "./image-access";
import { JWT_RE, audit, ociError, readGrant, readHostCredential, readLocalRunGrant } from "./oci";
import { DIGEST_RE } from "./push";

/**
 * `GET /heliopolis/token`: tokens for Heliopolis, the S3 registry
 * (`crates/heliopolis/README.md`, "Token contract"). A client names what it
 * is about to do, `scope=repository:<name>:<actions>` with one
 * `digest=sha256:…` per root it reads, and gets what it asked for that its
 * credential allows; whatever is not allowed is left out of the token.
 *
 * - An agent host: `pull` of the machine images and specs it is assigned
 *   (the grant SQL of `/v2`), and of the whole `kino` repository.
 * - The desktop app: `pull` of what the learner's active local run names.
 * - The publish token: `push` to `machines` and `kino`.
 * - A builder: `push` to `machines`.
 * - A pipeline: `push` to `machines`, within its session's byte budget.
 */

export const HELIOPOLIS_TOKEN_PATH = "/heliopolis/token";
const ISSUER = "https://intar.dev";
const AUDIENCE = "heliopolis";
const TTL_SECONDS = 300;
const REPOSITORIES = ["machines", "kino", "specs"] as const;
const MAX_SCOPES = 8;
const MAX_DIGESTS = 64;

type Name = (typeof REPOSITORIES)[number];
type Entry = { type: "repository"; name: Name; actions: string[]; digests?: string[] };

/** Who asks; `notAfter` (Unix seconds) is when its credential ends, which no token outlives. */
type Principal = { notAfter?: number | undefined } & (
  | { kind: "host"; agent: Parameters<typeof readGrant>[1] }
  | { kind: "user"; userId: string }
  | { kind: "publish" }
  | { kind: "builder"; hostId: string }
  | { kind: "pipeline"; sessionId: string });

export async function handleHeliopolisToken(request: Request, env: Cloudflare.Env): Promise<Response> {
  const key = env.HELIOPOLIS_TOKEN_KEY?.trim();
  if (!key) return ociError(404, "NAME_UNKNOWN", "Heliopolis is not configured");
  if (request.method !== "GET") return ociError(405, "UNSUPPORTED", "token requests are GET");
  const ip = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  const { success } = await env.REGISTRY_TOKEN_RATE_LIMITER.limit({ key: `ip:${ip}` });
  if (!success) {
    const response = ociError(429, "TOOMANYREQUESTS", "too many token requests");
    response.headers.set("retry-after", "60");
    return response;
  }

  const url = new URL(request.url);
  const scopes = url.searchParams.getAll("scope");
  const digests = [...new Set(url.searchParams.getAll("digest"))];
  if (scopes.length > MAX_SCOPES || digests.length > MAX_DIGESTS || !digests.every((digest) => DIGEST_RE.test(digest))) {
    return ociError(400, "DENIED", `at most ${MAX_SCOPES} scopes and ${MAX_DIGESTS} sha256 digests`);
  }
  const requested = parseScopes(scopes);
  if (!requested) return ociError(400, "DENIED", "a scope is repository:<machines|kino|specs>:<actions>");

  const principal = await authenticate(request, env);
  if (!principal) {
    audit({ event: "heliopolis.token", principal: null, outcome: "refused" });
    const realm = `${url.origin}${HELIOPOLIS_TOKEN_PATH}`;
    const presented = request.headers.has("authorization");
    return ociError(401, "UNAUTHORIZED", "authentication required", new Headers({
      "www-authenticate": `Bearer realm="${realm}",service="${AUDIENCE}"${presented ? ',error="invalid_token"' : ""}`,
    }));
  }

  const access: Entry[] = [];
  for (const [name, actions] of requested) {
    const entry = await grant(env, principal, name, actions, digests);
    if (entry) access.push(entry);
  }
  const now = Math.floor(Date.now() / 1000);
  const exp = Math.min(now + TTL_SECONDS, principal.notAfter ?? Infinity);
  const sub = subject(principal);
  const budget = principal.kind === "pipeline" && access.some((entry) => entry.actions.includes("push"))
    ? { id: `pipeline:${principal.sessionId}`, bytes: PIPELINE_SESSION_MAX_BYTES }
    : undefined;
  const token = await sign(key, { iss: ISSUER, aud: AUDIENCE, sub, iat: now, nbf: now, exp, access, ...budget ? { budget } : {} });
  audit({
    event: "heliopolis.token",
    principal: sub,
    outcome: "issued",
    access: access.map((entry) => `${entry.name}:${entry.actions.join(",")}${entry.digests ? `:${entry.digests.length}` : ""}`),
    exp,
  });
  return Response.json(
    { token, access_token: token, expires_in: exp - now, issued_at: new Date(now * 1000).toISOString() },
    { headers: { "cache-control": "no-store" } },
  );
}

/** The requested actions per repository, or null when a scope is malformed. */
export function parseScopes(scopes: string[]): Map<Name, Set<string>> | null {
  const requested = new Map<Name, Set<string>>();
  for (const scope of scopes) {
    const match = scope.match(/^repository:([a-z]+):([a-z*,]+)$/);
    const name = match?.[1] as Name | undefined;
    if (!match || !name || !REPOSITORIES.includes(name)) return null;
    const actions = requested.get(name) ?? new Set<string>();
    for (const action of match[2]!.split(",")) if (action) actions.add(action);
    requested.set(name, actions);
  }
  return requested;
}

/**
 * Which credential the request carries. The push credentials go first: the
 * admission check knows each of them (a builder only by its Bearer JWT), and
 * a pipeline token is never tried as anything else. Then an agent host's
 * JWT or enrollment credential, and last the desktop app's opaque token.
 */
async function authenticate(request: Request, env: Cloudflare.Env): Promise<Principal | null> {
  const writer = await readRegistryAuth(request, env);
  if (writer.ok) {
    switch (writer.owner.kind) {
      case "publish_token": return { kind: "publish" };
      case "builder": return { kind: "builder", hostId: writer.owner.id, notAfter: await agentExpiry(request) };
      case "pipeline": {
        const expiresAt = await env.DB.prepare("SELECT expires_at FROM pipeline_upload_sessions WHERE id = ?1")
          .bind(writer.owner.id).first<number>("expires_at");
        return expiresAt ? { kind: "pipeline", sessionId: writer.owner.id, notAfter: Math.floor(expiresAt / 1000) } : null;
      }
      default: return null;
    }
  }
  if (readPipelineSessionToken(request)) return null;
  const host = await readHostCredential(request, env);
  if (host.kind !== "none") {
    return host.verified?.agent.role === "agent"
      ? { kind: "host", agent: host.verified.agent, notAfter: host.verified.notAfter }
      : null;
  }
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ") || JWT_RE.test(header.slice(7).trim())) return null;
  const caller = await requireDesktopCaller(request, env.DB);
  if (!caller.ok) return null;
  const expiresAt = await env.DB.prepare("SELECT expires_at FROM oauth_access_token WHERE id = ?1")
    .bind(caller.accessTokenId).first<number>("expires_at");
  return { kind: "user", userId: caller.userId, notAfter: Math.floor(Number(expiresAt ?? 0) / 1000) };
}

/** The `exp` of the request's Bearer JWT, already verified. */
async function agentExpiry(request: Request): Promise<number | undefined> {
  const payload = (request.headers.get("authorization") ?? "").slice(7).trim().split(".")[1];
  try {
    const exp = (JSON.parse(new TextDecoder().decode(decodeBase64Url(payload ?? ""))) as { exp?: unknown }).exp;
    return typeof exp === "number" ? exp : 0;
  } catch {
    return 0;
  }
}

async function grant(
  env: Cloudflare.Env,
  principal: Principal,
  name: Name,
  requested: Set<string>,
  digests: string[],
): Promise<Entry | null> {
  const wants = (action: string) => requested.has(action) || requested.has("*");
  if (principal.kind === "publish" || principal.kind === "builder" || principal.kind === "pipeline") {
    const pushes = name === "machines" || (name === "kino" && principal.kind === "publish");
    return pushes && wants("push") ? { type: "repository", name, actions: ["push"] } : null;
  }
  if (!wants("pull")) return null;
  if (name === "kino" && principal.kind === "host") {
    const current = await drizzle(env.DB).get<{ ok: number }>(sql`SELECT 1 AS ok WHERE ${currentAgentHost(principal.agent)}`);
    return current ? { type: "repository", name, actions: ["pull"] } : null;
  }
  const granted: string[] = [];
  for (const digest of digests) {
    const repository = name === "machines" ? { kind: name, image: digest } as const : { kind: name };
    const manifest = name !== "specs";
    const mediaType = principal.kind === "host"
      ? await readGrant(env, principal.agent, repository, manifest, digest)
      : await readLocalRunGrant(env, principal.userId, repository, manifest, digest);
    if (mediaType !== null) granted.push(digest);
  }
  return granted.length ? { type: "repository", name, actions: ["pull"], digests: granted } : null;
}

function subject(principal: Principal): string {
  switch (principal.kind) {
    case "host": return `host:${principal.agent.hostId}`;
    case "user": return `user:${principal.userId}`;
    case "publish": return "publish";
    case "builder": return `builder:${principal.hostId}`;
    case "pipeline": return `pipeline:${principal.sessionId}`;
  }
}

let signingKey: { pem: string; key: Promise<CryptoKey> } | null = null;

/** An EdDSA JWT signed with the PKCS#8 PEM Ed25519 key `pem`. */
export async function sign(pem: string, claims: Record<string, unknown>): Promise<string> {
  if (signingKey?.pem !== pem) {
    const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (char) => char.charCodeAt(0));
    signingKey = { pem, key: crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]) };
  }
  const encoder = new TextEncoder();
  const part = (value: unknown) => encodeBase64Url(encoder.encode(JSON.stringify(value)));
  const input = `${part({ alg: "EdDSA", typ: "JWT" })}.${part(claims)}`;
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, await signingKey.key, encoder.encode(input));
  return `${input}.${encodeBase64Url(new Uint8Array(signature))}`;
}
