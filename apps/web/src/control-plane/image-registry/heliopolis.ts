import { sign } from "./heliopolis-token";

/**
 * The Worker's own reads from Heliopolis, the S3 registry. While
 * `HELIOPOLIS_URL` is unset, images live in R2 and nothing here is used.
 */

/** What the Worker and the registry cleanup worker need to reach Heliopolis. */
export type HeliopolisEnv = { HELIOPOLIS_URL?: string | undefined; HELIOPOLIS_TOKEN_KEY?: string | undefined };

/** Whether machine images are pushed to Heliopolis rather than to R2. Kino artifacts and specs always stay in R2. */
export function heliopolisEnabled(env: HeliopolisEnv): boolean {
  return Boolean(env.HELIOPOLIS_URL?.trim() && env.HELIOPOLIS_TOKEN_KEY?.trim());
}

const TOKEN_SECONDS = 300;
const REQUEST_MS = 30_000;
/**
 * A manifest push makes Heliopolis check every blob the manifest names in its
 * bucket first: a kubeadm machine names some 470, and that takes longer than
 * {@link REQUEST_MS} when the bucket is slow. The CLI waits 300 s for the push.
 */
const MANIFEST_PUSH_MS = 240_000;
/** The admin usage read; see {@link heliopolisUsage}. */
const USAGE_MS = 120_000;

/**
 * Heliopolis could not answer: it failed, timed out, or refused the Worker's
 * token. Nothing was written, so the router answers it as a refusal to retry.
 */
export class HeliopolisUnavailable extends Error {}

/** A request to Heliopolis, its failures all {@link HeliopolisUnavailable}. */
async function request(env: HeliopolisEnv, path: string, init: RequestInit, timeoutMs = REQUEST_MS): Promise<Response> {
  try {
    const key = env.HELIOPOLIS_TOKEN_KEY!.trim();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${await workerToken(key)}`);
    return await fetch(`${env.HELIOPOLIS_URL!.trim().replace(/\/+$/, "")}${path}`, {
      ...init, headers, signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new HeliopolisUnavailable(`Heliopolis ${path}: ${String(error)}`);
  }
}
let cached: { key: string; token: string; until: number } | null = null;

/** A token that reads and registers machine images and writes their root set, minted for a few minutes and reused within them. */
async function workerToken(key: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cached?.key === key && cached.until > now + 30) return cached.token;
  const access = [{ type: "repository", name: "machines", actions: ["pull", "push", "roots"] }];
  const token = await sign(key, {
    iss: "https://intar.dev", aud: "heliopolis", sub: "worker", iat: now, nbf: now, exp: now + TOKEN_SECONDS, access,
  });
  cached = { key, token, until: now + TOKEN_SECONDS };
  return token;
}

/**
 * Pushes machine image manifest `bytes` (digest `digest`) again. Heliopolis
 * then checks, under its GC lock, that every blob it names is linked there
 * with that size, and the manifest's link is young again, so a GC pass keeps
 * its blobs until the result is a root. False when a blob is missing.
 */
export async function heliopolisPushManifest(
  env: Cloudflare.Env,
  digest: string,
  bytes: ArrayBuffer,
  mediaType: string,
): Promise<boolean> {
  const response = await request(env, `/v2/machines/manifests/${digest}`, {
    method: "PUT",
    headers: { "content-type": mediaType },
    body: bytes,
  }, MANIFEST_PUSH_MS);
  await response.body?.cancel();
  if (response.status === 201) return true;
  if (response.status === 400) return false;
  throw new HeliopolisUnavailable(`Heliopolis answered ${response.status} to a manifest push of ${digest}`);
}

/**
 * The bytes of `digest` in `machines` (a manifest or a blob), or null
 * when Heliopolis does not hold it. Anything larger than `limit` is refused.
 */
export async function heliopolisRead(
  env: Cloudflare.Env,
  kind: "manifests" | "blobs",
  digest: string,
  limit: number,
): Promise<ArrayBuffer | null> {
  const response = await request(env, `/v2/machines/${kind}/${digest}`, {});
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new HeliopolisUnavailable(`Heliopolis answered ${response.status} for ${kind} ${digest}`);
  }
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel();
    return null;
  }
  const bytes = await response.arrayBuffer();
  return bytes.byteLength > limit ? null : bytes;
}

/**
 * Replaces the root set of `machines` with `digests`: Heliopolis's GC keeps
 * them, what they reference, and every link younger than its grace period.
 */
export async function heliopolisWriteRoots(env: HeliopolisEnv, digests: string[]): Promise<void> {
  const response = await request(env, "/v2/machines/roots", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ digests }),
  });
  await response.body?.cancel();
  if (response.status !== 204) throw new HeliopolisUnavailable(`Heliopolis answered ${response.status} to the root set`);
}

/** What Heliopolis stores: every object's bytes, and each root image's bytes by digest. */
export type HeliopolisUsage = { stored: number; images: Record<string, number> };

/** {@link HeliopolisUsage} of `machines`, read whole; shared blobs count in every image. */
export async function heliopolisUsage(env: HeliopolisEnv): Promise<HeliopolisUsage> {
  // It lists the whole bucket and walks every root's manifests: more than REQUEST_MS on a cold cache.
  const response = await request(env, "/v2/machines/usage", {}, USAGE_MS);
  if (!response.ok) {
    await response.body?.cancel();
    throw new HeliopolisUnavailable(`Heliopolis answered ${response.status} to usage`);
  }
  return (await response.json()) as HeliopolisUsage;
}
