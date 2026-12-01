# Heliopolis

Heliopolis is Intar's OCI registry for machine images. It stores their blobs
and manifests in an S3 bucket, serves the OCI Distribution API, and replaces
R2 for machine images behind the Worker's `/v2` and `/registry/v1` routes.
Kino artifacts and VM specs stay in R2 and on those routes as they are.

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
| Enforces a session's byte budget named in the token | Computes the root set from D1 and writes it to Heliopolis |
| Garbage-collects whatever no root needs | Keeps Kino artifacts and specs in R2 |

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
    { "type": "repository", "name": "machines", "actions": ["pull"], "digests": ["sha256:…"] }
  ],
  "budget": { "id": "pipeline-session-id", "bytes": 53687091200 }
}
```

- `iss` and `aud` must equal the configured values. `exp` is required, and `nbf` is checked when present.
- `access` follows the Docker token specification. The actions are `pull`, `push`, `delete` and `roots`, which writes the root set.
- An entry with `digests` grants only those roots: a root manifest, everything that manifest references (through indexes at any depth), or a root blob. Without `digests`, the entry grants the whole repository.
- `push` grants upload, manifest put and a blob `HEAD` in that repository. A `HEAD` shows only whether a blob exists, as the Worker's `HEAD` does today.
- A client asks the token endpoint for exactly what it is about to read: `scope=repository:machines:pull` with one `digest=sha256:…` per image. The Worker grants the digests it allows, so tokens stay small and are never stale for a new assignment.
- `budget` is optional. When present, every byte a push sends counts against `budget.id` as it arrives, so spooled uploads count too. A blob that turns out to be stored already is refunded. Heliopolis keeps the count on its own disk. A token with a budget may hold at most 8 open uploads, and an upload idle for an hour is dropped. It pushes manifests by digest only: a tag would be a root that GC never drops. Builders and the Worker are trusted and get no budget.
- Revocation takes up to a token's lifetime, where today every request re-checks D1. The Worker should mint tokens for 5 minutes or less.

A request without a valid token gets `401` with
`WWW-Authenticate: Bearer realm="<token realm>",service="<aud>",scope="repository:<name>:<actions>"`.
The realm is the Worker's token endpoint. A request whose token lacks the
grant gets the same `401` with `error="insufficient_scope"`, whether or not the
object exists, so a client asks once for a fresh token. That picks up an
assignment made after the old token was minted. Only a granted request learns
whether an object exists (`404`).

## Repositories

There is one shared repository, `machines`, so a blob is stored and uploaded
once across every image that holds it. A token names the image digests it may
read. The registry takes any valid repository name, but the Worker grants
only this one.

A blob is *in* a repository once it was uploaded there with its body, or
mounted from a repository the token may pull. A manifest `PUT` accepts only
descriptors in its own repository. In the shared `machines` repository, that
means a pusher who knows a digest can reference a layer another scope
uploaded, as it can today (the Worker checks the bucket globally). Repositories
per scope would close that, but every client would then need each image's
scope, which the desired state does not carry. That is the upgrade path if
the hole matters.

Clients move from `/v2/machines/<image>/…` to `/v2/machines/…`. The tags
`machine` and `current` go away, so clients read by digest.

## API

This is the OCI Distribution v1.1 subset that the conformance suite's pull, push, content-discovery and content-management workflows test:

- `GET /v2/`
- `GET`/`HEAD /v2/<name>/blobs/<digest>`, with single `Range` requests
- `POST /v2/<name>/blobs/uploads/`: monolithic (`?digest=`), mount (`?mount=&from=`), or open a session
- `PATCH`/`PUT`/`GET`/`DELETE /v2/<name>/blobs/uploads/<id>`
- `GET`/`HEAD`/`PUT`/`DELETE /v2/<name>/manifests/<tag or digest>`
- `GET /v2/<name>/tags/list`, with `n` and `last`
- `DELETE /v2/<name>/blobs/<digest>`
- `PUT`/`POST`/`GET /v2/<name>/roots` (not OCI): the repository's root set. The Worker writes it whole (`PUT`) or adds digests (`POST`), as `{"digests": [...]}`
- `GET /v2/<name>/usage` (not OCI, needs `roots`): `{"stored": <bytes of every object under oci/>, "images": {"<root digest>": <bytes>}}`. An image's bytes are its manifest and everything it references; a blob that several images share counts in each

Every request is logged as one `registry.request` record: `sub`, repository,
digest, status and bytes. That replaces the Worker's `registry.pull` audit.

The referrers API is not implemented, and neither are blob mounts without
`from`.

## Storage

One bucket, addressed path-style with SigV4, so any S3 provider works:

```text
oci/sha256/<hex>                                  blob or manifest bytes (same keys as the R2 bucket)
repositories/<name>/_layers/sha256/<hex>          the blob is in <name>; empty
repositories/<name>/_manifests/sha256/<hex>       the manifest is in <name>; holds its media type
repositories/<name>/_tags/<tag>                   holds the digest
repositories/<name>/_roots                        the root set: JSON, written whole
```

The blob keys are the R2 bucket's own, so moving the bytes is a single
copy of the machine images' objects, listed from D1's `registry_manifests`
and `registry_manifest_blobs`, which also rebuild the links. A manifest that nothing records is not linked; the dry run
lists those apart.

An upload is spooled to the server's state directory. On the final `PUT`,
Heliopolis hashes it, compares the digest, and only then writes
`oci/sha256/<hex>` and the repository link. A blob that is already stored is
not written again, but its body is still read and checked. Every upload and
every manifest `PUT` rewrites its link, including for content that is already
stored, so the link's age is the time of the last push.

A manifest `PUT` is refused unless every descriptor it references (its config
and layers, or the manifests an index lists) is in the repository with the
stated size.

## Garbage collection

The Worker keeps deciding what is needed: on every sweep pass it computes the
root set of machine images from D1 (revisions, runs, desired states and
preparations) and writes it whole with `PUT /v2/<name>/roots`. Heliopolis never
learns why a digest is a root.

Between root sets, the Worker adds a digest with `POST /v2/<name>/roots`
*before* it hands out a reference to an image that the last root set might
lack. That covers a pipeline result that answers with an image already
standing, or a revision pinned to a build key's current image. It then checks
the image is still there with a `HEAD`, and builds it again if it is not. The
Worker's sweep lease already keeps the add apart from writing a whole set.

Every `gc_interval` (6 h by default), Heliopolis computes what to delete
without a lock. It then takes the write side of a lock and computes again,
with the manifests from the first pass cached, so only what changed in
between costs anything. It deletes what that second pass found. Pushes take
the read side only for the short step that checks a blob and writes its link,
and for a manifest `PUT`, so the write lock waits seconds, not for whole
uploads. For each repository it keeps:

- the roots and the tags, closed over what their manifests reference (config, layers, and the manifests of an index);
- every link younger than `gc_grace` (24 h by default), so a push whose result is not yet recorded survives, and so does a root recorded after the last root set.

It drops every other link, then deletes every `oci/sha256/` object that no
repository keeps and that is older than `gc_grace`.

It fails closed:

- A repository without a root set is never collected.
- A repository whose root set is older than `roots_max_age` (12 h) is skipped and logged, so a stalled Worker sweep deletes nothing.
- An S3 error, or a root whose manifest is unreadable, stops the pass before its first delete.

`gc_mode` is `report` by default: the pass only logs what it would delete. It
becomes `delete` after a report has been compared with the Worker's sweep.

A manifest pushed but never recorded is no root, so it goes away after
`gc_grace`. So does whatever an abandoned pipeline left.

## Limits and choices

- Heliopolis runs as one instance: uploads spool on local disk and the GC lock is in-process. Scaling out needs S3 multipart uploads and a lock shared through the bucket. A GC pass blocks pushes while it runs.
- The spool is capped at `max_spool_bytes` in total, and an upload that would pass the cap is refused. Tokens with a budget may fill at most half of it, so pipelines cannot starve builders.
- A blob is at most `max_blob_bytes` (4 GiB by default, below S3's 5 GB single `PUT`). That is far above today's 95 MB Worker cap.
- Pulls stream through Heliopolis rather than redirecting to presigned URLs. That keeps one endpoint and one firewall rule. A redirect to presigned URLs is the next step if bandwidth matters.

## Testing

`cargo test -p heliopolis` runs the integration tests against an in-process
S3 (`s3s-fs`). With `HELIOPOLIS_TEST_S3=<endpoint>,<region>,<access key>,<secret key>`
they run against a real S3 instead, each in a new bucket. Use that for the
provider before cut-over. Against `rclone serve s3` (v1.69.2), start rclone
with `TZ=UTC`: it labels local times as UTC, so every object looks young and GC
keeps it.

`examples/dev_token_server.rs` is a token realm for local runs that grants
any scope it is asked for. Never deploy it.

## Roll-out slices

1. **This crate**: the registry, tested locally against an in-process S3 (`s3s-fs`), plus a run of the OCI conformance suite against `rclone serve s3`.
2. **Worker as token issuer**: `/heliopolis/token` signs Heliopolis tokens with grants from today's grant SQL, for hosts and for the desktop app, each ending no later than the credential it was minted from. Builders and pipelines get push tokens, and a pipeline's carries its session's budget. Pushes move to Heliopolis behind `HELIOPOLIS_URL`. A client pushes blobs and the manifest there, then registers the manifest with the Worker's manifest `PUT` as today. The Worker keeps the Intar checks, reads the config from Heliopolis, and pushes the manifest to Heliopolis again: that checks every blob and its size under GC's lock, and makes the link young. It then writes the D1 index that the grants and the result routes read, so recording a result stays unchanged, as does provenance: a pipeline records only a manifest registered in its session. Reads fall back to R2 for what was pushed before the copy. Kino artifacts and specs stay on R2. The registry cleanup worker's sweep writes every machine manifest D1 has a row of to Heliopolis as its root set before it removes anything (a row means the image is there, and rows go only over several passes), and keeps sweeping R2 for the rest; a marked machine object that R2 lacks is no fault there. It needs `HELIOPOLIS_URL` and `HELIOPOLIS_TOKEN_KEY` as well.
3. **Clients**: the agent, the desktop app and `intar-image-upload` use the new paths and request a scope for each repository.
4. **Server and migration**: a release product, the systemd unit and `intar-deploy-heliopolis` in `deploy/heliopolis`, on `oci.intar.services` with HTTPS from Let's Encrypt built in (`--tls-domain`) and the bucket on Contabo; an `rclone` copy of `oci/`, links rebuilt from D1, and a dry run that diffs Heliopolis's kept set (in `report` mode) against the sweep's mark set; then the cut-over, setting `HELIOPOLIS_URL` and `HELIOPOLIS_TOKEN_KEY` on both the Worker and the registry cleanup worker: without them the cleanup worker faults on every machine image R2 lacks and writes no root set, so neither side deletes anything. That needs every reader on the new paths first: an agent still pulling the Worker's `/v2` from R2 cannot pull an image pushed only to Heliopolis.
5. **Retire machine images in R2**: once every enrolled host reads machine images from Heliopolis, the Worker's `/v2/machines` routes go away and the machine images' objects are removed from R2. Until then the Worker's `/v2` keeps serving the agents that are already deployed, from R2. Kino artifacts and specs stay there.
