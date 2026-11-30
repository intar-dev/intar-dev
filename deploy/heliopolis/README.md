# Heliopolis

Heliopolis is Intar's OCI registry for machine images
([`crates/heliopolis`](../../crates/heliopolis/README.md)). It runs on one
host, `oci.intar.services`, keeps every byte in an S3 bucket (Contabo Object
Storage), and serves HTTPS on port 443 itself: it gets and renews its Let's
Encrypt certificate over TLS-ALPN-01, so nothing else runs in front of it.

This directory holds what the host needs beside the binary:

- `systemd/heliopolis.service`: the service unit;
- `heliopolis.env.example`: the configuration, `/etc/heliopolis/heliopolis.env`;
- `scripts/intar-deploy-heliopolis`: the root entrypoint that installs a release, shows what runs, and rolls back.

Heliopolis keeps no state on the host that the bucket does not: the upload
spool, the byte budgets and the certificate cache in `/var/lib/heliopolis`.
A restart drops uploads in flight, and their clients retry them, so a rollout
needs no drain.

## Setting up the host

Once, as root, on a fresh Ubuntu host whose DNS name points at it:

1. Open port 443 (and 22), nothing else: `ufw allow 22/tcp`, `ufw allow 443/tcp`, `ufw enable`.
2. Create the service user: `useradd --system --home-dir /var/lib/heliopolis --shell /usr/sbin/nologin heliopolis`.
3. Install the unit and the entrypoint: `install -m 0644 systemd/heliopolis.service /etc/systemd/system/`, `install -m 0755 scripts/intar-deploy-heliopolis /usr/local/sbin/`, then `systemctl daemon-reload` and `systemctl enable heliopolis`.
4. Write `/etc/heliopolis/heliopolis.env` from `heliopolis.env.example` (owner `root:heliopolis`, mode `0640`) with the bucket's keys, and `/etc/heliopolis/token-public.pem` with the public half of the Worker's `HELIOPOLIS_TOKEN_KEY`. For a first trial set `HELIOPOLIS_TLS_STAGING=true`, then back to `false` and remove `/var/lib/heliopolis/acme` once it serves.
5. Roll out the first release as below. `apply` installs it without a backup, since there is nothing to back up yet.

## Rolling out

Roll a release out from the operator's machine. `intar-deploy-heliopolis`
(`/usr/local/sbin` on the host) runs as root:

1. Download `heliopolis_X.Y.Z_linux_amd64.tar.gz` and its checksums from the `heliopolis/vX.Y.Z` release and check them ("Rolling out" in `RELEASING.md`). Note the SHA-256 of the archive and of the `heliopolis` binary inside it.
2. `ssh root@oci.intar.services intar-deploy-heliopolis plan` prints the installed binary's SHA-256 and version, and what `GET /v2/` answers on the host.
3. `ssh root@oci.intar.services intar-deploy-heliopolis apply heliopolis/vX.Y.Z ARCHIVE_SHA256 BINARY_SHA256 < archive` backs up the binary and configuration, installs the release, restarts the service, waits until `https://oci.intar.services/v2/` answers 401 on the host, and prints the `backup_id`. A release that does not come up is replaced by the backup again.
4. Check from outside: `curl -s -o /dev/null -w '%{http_code}' https://oci.intar.services/v2/` answers 401.
5. If something is wrong, `intar-deploy-heliopolis rollback BACKUP_ID` restores the backup.

Configuration changes are made by hand in `/etc/heliopolis/heliopolis.env`,
followed by `systemctl restart heliopolis`; `apply` keeps the file as it is.
