# Heliopolis

[Heliopolis](../../crates/heliopolis/README.md) serves the machine image registry
on `oci.intar.services`. One process writes to a Hetzner Storage Box over
encrypted SMB 3. Uploads, byte budgets and the Let's Encrypt certificate
cache stay on local disk in `/var/lib/heliopolis`. A restart interrupts active
uploads. Their clients must retry.

## Prepare the host

Run the host commands as root on Ubuntu. For a new host, point DNS at the
host, allow inbound SSH and HTTPS, and create the service user with
`useradd --system --home-dir /var/lib/heliopolis --shell /usr/sbin/nologin heliopolis`.
Heliopolis uses port 443 directly for HTTPS and TLS-ALPN-01.

1. Enable [SMB on the Storage Box](https://docs.hetzner.com/storage/storage-box/access/access-smb-cifs/).
   Create a writable subaccount restricted to an empty directory for Heliopolis.
   Allow outbound TCP 445 from the host. Enable external reachability only if
   the host is outside the Hetzner network.
2. Install `cifs-utils`. Create `/etc/heliopolis-smb.credentials` with owner
   `root:root` and mode `0600`. Use a secure editor to enter two lines,
   `username=uXXXXX-subX` and `password=...`. Keep the password out of the
   environment file and shell history.
3. Create the empty mount point once with
   `install -d -o root -g root -m 0700 /mnt/heliopolis`. The service cannot
   write to the local directory if the mount disappears. Add this line to
   `/etc/fstab`. Replace both instances of the subaccount name.

```fstab
//uXXXXX-subX.your-storagebox.de/uXXXXX-subX /mnt/heliopolis cifs _netdev,nofail,rw,vers=3.0,seal,cache=none,nosuid,nodev,noexec,credentials=/etc/heliopolis-smb.credentials,uid=heliopolis,gid=heliopolis,file_mode=0600,dir_mode=0700 0 0
```

4. Mount and initialize the empty share **once**. Stop on any error.
   Never recreate a missing marker automatically. Verify the share identity first.

```sh
set -eu
systemctl daemon-reload
systemctl start mnt-heliopolis.mount
findmnt --mountpoint /mnt/heliopolis --types cifs --output SOURCE,TARGET,OPTIONS
runuser -u heliopolis -- sh -ec '
  cd /mnt/heliopolis
  mkdir registry
  mkdir -p registry/oci/sha256 registry/repositories
  printf "v1\n" > registry/.heliopolis
'
```

5. Test reads, writes, atomic replacement and a 4 GiB transfer as
   `heliopolis` in a separate test directory on the share. Verify the
   transferred checksum. Check actual free space with `df -h /mnt/heliopolis`
   before and during the rebuild. The Worker counts shared layers in each
   image. Its quota does not measure free space.

## Install the service

For an existing S3 host, follow the backup steps below **before** changing
the unit or configuration. From this directory on the host, run

```sh
install -d -o root -g heliopolis -m 0750 /etc/heliopolis
install -m 0644 systemd/heliopolis.service /etc/systemd/system/
install -m 0755 scripts/intar-deploy-heliopolis /usr/local/sbin/
systemctl daemon-reload
systemctl enable heliopolis
```

The service depends on `mnt-heliopolis.mount` and stops if the mount stops.
Only `/mnt/heliopolis/registry` is writable on the share in the service
namespace. After a mount failure, check the share and restart the service.

Use `heliopolis.env.example` for `/etc/heliopolis/heliopolis.env` with owner
`root:heliopolis` and mode `0640`. Install the public half of the Worker's
`HELIOPOLIS_TOKEN_KEY` in `/etc/heliopolis/token-public.pem`. Keep GC in
`report` mode until its results agree with the Worker sweep.

## Switch from S3

Prepare the share first. Pause publications and drain uploads. Save the
current binary, environment and service unit together on the host.
Before you invalidate mappings, export the public source's matching
`scope_machine_images` rows and the affected scenarios' live and candidate
revision pointers from D1. Save them with the source commit in a private
operator directory. Check row counts against the build plan. During rollback,
restore only rows that still match this rebuild. Keep unrelated writes.

```sh
set -eu
backup=$(mktemp -d /var/backups/heliopolis-s3.XXXXXXXX)
cp -p /usr/local/bin/heliopolis /etc/heliopolis/heliopolis.env \
  /etc/systemd/system/heliopolis.service "$backup/"
(cd "$backup" && sha256sum heliopolis heliopolis.env heliopolis.service > SHA256SUMS)
printf 'S3 backup %s\n' "$backup"
systemctl stop heliopolis
```

Record the backup path. Install the new unit. Preserve the existing TLS,
token and local spool settings. Remove all `HELIOPOLIS_S3_*` entries, set
`HELIOPOLIS_STORAGE_DIR=/mnt/heliopolis/registry` and set
`HELIOPOLIS_GC_MODE=report`. Roll out the new release. Keep the S3 bucket
intact. The share starts empty. Existing image references can fail until
the rebuild and publication of new revisions finish.

**For rollback across this switch**, use the saved path as `backup`.
The regular `apply` backup contains the edited environment and omits the
unit. Its automatic recovery cannot restore S3 access on its own.

```sh
set -eu
(cd "${backup:?set the S3 backup path}" && sha256sum --check SHA256SUMS)
systemctl stop heliopolis
install -m 0755 "$backup/heliopolis" /usr/local/bin/heliopolis
install -o root -g heliopolis -m 0640 "$backup/heliopolis.env" /etc/heliopolis/
install -m 0644 "$backup/heliopolis.service" /etc/systemd/system/
systemctl daemon-reload
systemctl start heliopolis
intar-deploy-heliopolis plan
```

Restore the matching image mappings and live revision pointers if they
changed during the rebuild. Verify a pull from S3 before resuming publication.

## Rolling out

Run these steps from the operator's machine.

1. Download `heliopolis_X.Y.Z_linux_amd64.tar.gz` and its checksums from
   `heliopolis/vX.Y.Z`. Verify them as described in [Rolling out](../../RELEASING.md).
   Record the archive SHA-256 and the SHA-256 of the extracted binary.
2. Run `ssh root@oci.intar.services intar-deploy-heliopolis plan` to check
   the installed version, binary SHA-256 and local HTTP status.
3. Run `ssh root@oci.intar.services intar-deploy-heliopolis apply heliopolis/vX.Y.Z ARCHIVE_SHA256 BINARY_SHA256 < archive`.
   This saves the current binary and environment if installed, installs the
   release, restarts the service and waits for HTTP 401 on `/v2/`. Record
   the returned `backup_id`.
4. Verify HTTP 401 with `curl -sS -o /dev/null -w '%{http_code}' https://oci.intar.services/v2/`.
   Check an authenticated push and pull. Restart the service and repeat
   the pull from an empty client cache.
5. For a rollback with the same storage configuration, use
   `ssh root@oci.intar.services intar-deploy-heliopolis rollback BACKUP_ID`.
