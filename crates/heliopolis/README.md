# Heliopolis

Heliopolis is Intar's OCI registry for machine images. It stores their blobs
and manifests on a mounted filesystem, serves the OCI Distribution API, and replaces
R2 for machine images behind the Worker's `/v2` and `/registry/v1` routes.
Kino artifacts and VM specs stay in R2 and on those routes as they are.

The name comes from Stargate SG-1: Heliopolis is the meeting place of the
Four Great Races, where they kept their shared knowledge for others to find.
Every host and every pipeline finds its images here.

## Boundary

Heliopolis never reads Cloudflare: no D1, no R2, no Worker API. Everything it
decides comes from the request, the signed token, and its registry directory.

| Heliopolis | The Worker (token issuer) |
| --- | --- |
| OCI Distribution API: pull, push, tags, deletes | Decides who may read or write which digests (D1 grants) |
| Verifies the token's signature, lifetime and grants | Signs short-lived tokens that carry those grants |
| Stores files and checks every digest | Pipeline sessions, budgets, build results, catalog |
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
uploaded, as it can today. Repositories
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

Set `HELIOPOLIS_STORAGE_DIR` to the registry directory. The production host mounts a Hetzner Storage Box with encrypted SMB 3. See the [host setup](../../deploy/heliopolis/README.md) for directory initialization and rollback.

```text
oci/sha256/<hex>                                  blob or manifest bytes (same keys as the R2 bucket)
repositories/<name>/_layers/sha256/<hex>          the blob is in <name>; empty
repositories/<name>/_manifests/sha256/<hex>       the manifest is in <name>; holds its media type
repositories/<name>/_tags/<base32 tag>                   holds the digest
repositories/<name>/_roots                        the root set: JSON, written whole
```

Tags use lowercase unpadded Base32 so case and trailing dots survive SMB.
The registry checks the `.heliopolis` marker and both storage trees at
startup and before collection. It writes temporary files at the root of
the share's registry directory, synchronizes them and renames them into
place. Startup removes abandoned files with the `.heliopolis-stage-` prefix.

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
- A storage error, or a root whose manifest is unreadable, stops the pass before its first delete.

`gc_mode` is `report` by default: the pass only logs what it would delete. It
becomes `delete` after a report has been compared with the Worker's sweep.

A manifest pushed but never recorded is no root, so it goes away after
`gc_grace`. So does whatever an abandoned pipeline left.

## Limits and choices

- Run one instance per registry directory. Uploads use local disk and locks are local to the process.
- The spool limit is `max_spool_bytes`. Budgeted tokens can use up to half of it.
- A blob can contain up to `max_blob_bytes` (4 GiB by default).
- Pulls stream through Heliopolis. Range requests read only the requested bytes.

## Testing

Run `cargo test -p heliopolis` for HTTP integration tests. Set
`HELIOPOLIS_TEST_DIR` to a writable test directory on a mounted share to
run them there. Each test uses a new temporary directory.

The example token server grants every requested scope. Use it only for local tests.

## Production

Set `HELIOPOLIS_URL` and `HELIOPOLIS_TOKEN_KEY` on both the Worker and
the registry cleanup worker. The Worker validates manifests and records
the image index in D1. The cleanup worker sends machine roots to Heliopolis.
Kino artifacts and VM specifications stay in R2.
