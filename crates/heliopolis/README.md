# Heliopolis

Heliopolis is Intar's OCI registry. It stores blobs and manifests in an S3
bucket, serves the OCI Distribution API, and replaces the R2-backed `/v2` and
`/registry/v1` image routes of the Worker.

The name comes from Stargate SG-1: Heliopolis is the meeting place of the
Four Great Races, where they kept their shared knowledge for others to find.
Every host and every pipeline finds its images here.

## Boundary

Heliopolis never reads Cloudflare: no D1, no R2, no Worker API. Everything it
decides comes from the request, the signed token, and its own S3 bucket.

| Heliopolis | The Worker (token issuer) |
| --- | --- |
| OCI Distribution API: pull, push, tags, deletes | Decides who may read or write which digests (D1 grants) |
| Verifies the token's signature, lifetime and grants | Signs short-lived tokens that carry those grants |
| Stores bytes in S3, checks every digest | Pipeline sessions, budgets, build results, catalog |
| Enforces a session's byte budget named in the token | Picks which manifests are no longer rooted and deletes them |
| Garbage-collects blobs no manifest or link needs | |

Heliopolis stays a plain OCI registry without Intar's own rules. Intar-specific
manifest checks (artifact types, guest contract) run in the Worker when it
records a build result, after it reads the manifest back from Heliopolis.

## Token contract

The only contract between Heliopolis and the Worker is the token: a JWT signed
with Ed25519 (`alg: EdDSA`). Heliopolis is configured with one or more public
keys and accepts a token that any of them verifies, so keys can be rotated
without downtime.

```json
{
  "iss": "https://intar.dev",
  "aud": "heliopolis",
  "sub": "host:4f2c…",
  "exp": 1764000300,
  "access": [
    { "type": "repository", "name": "machines", "actions": ["pull"], "digests": ["sha256:…"] },
    { "type": "repository", "name": "kino", "actions": ["pull"] }
  ],
  "budget": { "id": "pipeline-session-id", "bytes": 53687091200 }
}
```

- `iss` and `aud` must equal the configured values. `exp` is required, and `nbf` is checked when present.
- `access` follows the Docker token specification. The actions are `pull`, `push` and `delete`.
- An entry with `digests` grants only those roots: a root manifest, everything that manifest references (one level deep, or through an index), or a root blob. Without `digests`, the entry grants the whole repository.
- `push` grants upload, manifest put and a blob `HEAD` in that repository. A `HEAD` shows only whether a blob exists, as the Worker's `HEAD` does today.
- `budget` is optional. When present, the new bytes a push stores count against `budget.id`, and the push stops at `budget.bytes`. A blob that is already stored counts nothing. Heliopolis keeps the count on its own disk.
- Revocation takes up to a token's lifetime, where today every request re-checks D1. The Worker should mint tokens for 5 minutes or less.

An unauthenticated or under-granted request gets `401` with
`WWW-Authenticate: Bearer realm="<token realm>",service="<aud>",scope="repository:<name>:<actions>"`.
The realm is the Worker's token endpoint. A grant that is missing looks the same as an unknown object (`404`), as it does today.

## Repositories

There are three shared repositories, so a blob is stored and uploaded once
across every image that holds it:

- `machines`: machine images. A host's token names the image digests it is assigned.
- `kino`: Kino artifacts. Every current agent host may read the whole repository. The tag `current` replaces the Worker's Kino pin.
- `specs`: VM specs, stored as plain blobs. A token names the spec digests it may read.

Clients change their paths from `/v2/machines/<image>/…` to `/v2/machines/…`,
and the tag `machine` goes away (they read by digest).

## API

This is the OCI Distribution v1.1 subset that the conformance suite's pull, push, content-discovery and content-management workflows test:

- `GET /v2/`
- `GET`/`HEAD /v2/<name>/blobs/<digest>`, with single `Range` requests
- `POST /v2/<name>/blobs/uploads/`: monolithic (`?digest=`), mount (`?mount=&from=`), or open a session
- `PATCH`/`PUT`/`GET`/`DELETE /v2/<name>/blobs/uploads/<id>`
- `GET`/`HEAD`/`PUT`/`DELETE /v2/<name>/manifests/<tag or digest>`
- `GET /v2/<name>/tags/list`, with `n` and `last`
- `DELETE /v2/<name>/blobs/<digest>`

The referrers API is not implemented, and neither are blob mounts without
`from`.

## Storage

One bucket, addressed path-style with SigV4, so any S3 provider works:

```text
oci/sha256/<hex>                                  blob or manifest bytes (same keys as the R2 bucket)
repositories/<name>/_layers/sha256/<hex>          the blob is in <name>; empty
repositories/<name>/_manifests/sha256/<hex>       the manifest is in <name>; holds its media type
repositories/<name>/_tags/<tag>                   holds the digest
```

The blob keys are the R2 bucket's own, so moving the bytes is a single
`rclone copy r2:…/oci s3:…/oci`. The links are rebuilt from D1's
`registry_manifests`.

An upload is spooled to the server's state directory. On the final `PUT`,
Heliopolis hashes it, compares the digest, and only then writes
`oci/sha256/<hex>` and the repository link. A blob that is already stored is
not written again, but its body is still read and checked. That proves the
pusher holds the content before the blob becomes readable in its repository.

A manifest `PUT` is refused unless every descriptor it references (its config
and layers, or the manifests an index lists) is in the repository with the
stated size.

## Garbage collection

Heliopolis deletes a manifest only when it is asked to (`DELETE`). The Worker
decides which manifests D1 no longer roots, as the sweep does today. Blob
collection is Heliopolis's own. Every `gc_interval` (6 h by default), it
takes the write side of a lock that every upload holds for reading, then:

1. For each repository, it drops the `_layers` links that no manifest in that repository references and that are older than `gc_grace` (24 h by default).
2. It deletes every `oci/sha256/` object that is not a manifest, is not referenced by a manifest, has no `_layers` link, and is older than `gc_grace`.
3. It deletes spooled uploads older than `gc_grace`.

## Limits and choices

- Heliopolis runs as one instance: uploads spool on local disk and the GC lock is in-process. Scaling out needs S3 multipart uploads and a lock shared through the bucket.
- A blob is at most `max_blob_bytes` (4 GiB by default, below S3's 5 GB single `PUT`). That is far above today's 95 MB Worker cap.
- Pulls stream through Heliopolis rather than redirecting to presigned URLs. That keeps one endpoint and one firewall rule. A redirect to presigned URLs is the next step if bandwidth matters.

## Roll-out slices

1. **This crate**: the registry, tested locally against an in-process S3 (`s3s-fs`), plus a run of the OCI conformance suite against `rclone serve s3`.
2. **Worker as token issuer**: `/v2/token` signs Heliopolis tokens with grants from today's grant SQL. Push credentials (builders, pipelines, the publish token) get push tokens with budgets. Build-result recording reads the manifest from Heliopolis and keeps the Intar checks.
3. **Clients**: the agent, the desktop app and `intar-image-upload` use the new paths and request a scope for each repository.
4. **Server and migration**: a release product and systemd unit; `rclone` copy of `oci/`, links rebuilt from D1, then a cut-over flag.
5. **Retire R2's `oci/`**: the sweep deletes through Heliopolis, and the `oci/` prefix is removed from R2.
