import { sign } from "./heliopolis-token";

/**
 * The Worker's own reads from Heliopolis, the S3 registry. While
 * `HELIOPOLIS_URL` is unset, images live in R2 and nothing here is used.
 */

/** Whether images are pushed to Heliopolis rather than to R2. */
export function heliopolisEnabled(env: Cloudflare.Env): boolean {
  return Boolean(env.HELIOPOLIS_URL?.trim() && env.HELIOPOLIS_TOKEN_KEY?.trim());
}

const TOKEN_SECONDS = 300;
let cached: { key: string; token: string; until: number } | null = null;

/**
 * A token that reads every repository and registers manifests in `machines`
 * and `kino`, minted for a few minutes and reused within them.
 */
async function workerToken(key: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cached?.key === key && cached.until > now + 30) return cached.token;
  const access = [
    { type: "repository", name: "machines", actions: ["pull", "push"] },
    { type: "repository", name: "kino", actions: ["pull", "push"] },
    { type: "repository", name: "specs", actions: ["pull"] },
  ];
  const token = await sign(key, {
    iss: "https://intar.dev", aud: "heliopolis", sub: "worker", iat: now, nbf: now, exp: now + TOKEN_SECONDS, access,
  });
  cached = { key, token, until: now + TOKEN_SECONDS };
  return token;
}

function base(env: Cloudflare.Env): string {
  return env.HELIOPOLIS_URL!.trim().replace(/\/+$/, "");
}

/**
 * Pushes manifest `bytes` (digest `digest`) to `repository` again. Heliopolis
 * then checks, under its GC lock, that every blob it names is linked there
 * with that size, and the manifest's link is young again, so a GC pass keeps
 * its blobs until the result is a root. False when a blob is missing.
 */
export async function heliopolisPushManifest(
  env: Cloudflare.Env,
  repository: string,
  digest: string,
  bytes: ArrayBuffer,
  mediaType: string,
): Promise<boolean> {
  const response = await fetch(`${base(env)}/v2/${repository}/manifests/${digest}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${await workerToken(env.HELIOPOLIS_TOKEN_KEY!.trim())}`,
      "content-type": mediaType,
    },
    body: bytes,
  });
  await response.body?.cancel();
  if (response.status === 201) return true;
  if (response.status === 400) return false;
  throw new Error(`Heliopolis answered ${response.status} to a manifest push of ${digest}`);
}

/**
 * The bytes of `digest` in `repository` (a manifest or a blob), or null
 * when Heliopolis does not hold it. Anything larger than `limit` is refused.
 */
export async function heliopolisRead(
  env: Cloudflare.Env,
  repository: string,
  kind: "manifests" | "blobs",
  digest: string,
  limit: number,
): Promise<ArrayBuffer | null> {
  const response = await fetch(`${base(env)}/v2/${repository}/${kind}/${digest}`, {
    headers: {
      authorization: `Bearer ${await workerToken(env.HELIOPOLIS_TOKEN_KEY!.trim())}`,
      accept: "application/vnd.oci.image.manifest.v1+json",
    },
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Heliopolis answered ${response.status} for ${repository} ${kind} ${digest}`);
  }
  if (Number(response.headers.get("content-length") ?? 0) > limit) {
    await response.body?.cancel();
    return null;
  }
  const bytes = await response.arrayBuffer();
  return bytes.byteLength > limit ? null : bytes;
}
