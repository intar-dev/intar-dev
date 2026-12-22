//! `intar-image-cli setup`: what a pipeline's job runs before `build` (#441).
//! It brings the tools no package does, each checked against a pinned hash,
//! writes the build configuration, and checks the rest of the computer by
//! using it. It installs no package and starts no daemon.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use clap::Args;
use intar_image_build::tools::{
    BUILDKIT_ARCHIVE_SHA256, BUILDKIT_IMAGE, BUILDKIT_MAX_USED_BYTES, BUILDKIT_VERSION,
    UMOCI_SHA256, UMOCI_VERSION, extract_member,
};
use intar_image_build::{BuildArch, sha256_file_hex};

/// Of `buildkit-<version>.linux-arm64.tar.gz`, beside the amd64 one the
/// builder shares. The daemon's image is an index that has both.
pub(crate) const BUILDKIT_ARCHIVE_SHA256_ARM64: &str =
    "d0c9601e49f441dcc5c6493c884275a5470dcc9c188c96573c4dd503f2fde97d";
/// Of `umoci.linux.arm64`.
pub(crate) const UMOCI_SHA256_ARM64: &str =
    "5cfd17f2e7a4bcf9ed67ea1b955ca893d200349b9ce6a3d3707dba415f458a1f";

/// The oldest QEMU whose `migrate` takes the channels a checkpoint is saved
/// and restored through.
const QEMU_FLOOR: (u32, u32) = (8, 2);
const MIRROR: &str = "mirror.gcr.io";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
const DOWNLOAD_TRIES: u32 = if cfg!(test) { 1 } else { 3 };

#[derive(Debug, Args)]
pub(crate) struct SetupCommand {
    /// Where the tools, the configuration and the work directories go.
    #[arg(long)]
    dir: PathBuf,
    /// The compiler descriptor (`GET /registry/v1/sources/compiler`), as the
    /// workflow fetched it to install this program: it names the Kino the
    /// platform runs.
    #[arg(long)]
    descriptor: PathBuf,
    /// Where the caches go: a directory that outlives the job, when there is
    /// one. Defaults to `<dir>/cache`.
    #[arg(long)]
    cache: Option<PathBuf>,
    /// The free space the caches leave on their disk, in GiB. Below it a
    /// build stores nothing more and evicts checkpoints to get back above
    /// it. A builder host keeps 20 for the work it shares its disk with; a
    /// job's cache volume has no such neighbour, and with 20 kept free a
    /// 50 GB volume holds one lab's checkpoints, not two.
    #[arg(long, default_value_t = 4)]
    cache_min_free_gib: u32,
    /// Also append what is printed to this file, as a workflow step's outputs.
    #[arg(long)]
    github_output: Option<PathBuf>,
}

/// Where the tools are downloaded from and the hashes they must have.
pub(crate) struct Sources {
    /// `https://github.com`, or a test's server.
    pub(crate) github: String,
    pub(crate) mirror: String,
    /// This computer's architecture: the tools are its own, and it builds
    /// its own images natively.
    pub(crate) host: BuildArch,
    pub(crate) buildkit_sha256: String,
    pub(crate) umoci_sha256: String,
}

impl Sources {
    /// GitHub, with the hashes pinned for a computer of `host`.
    pub(crate) fn pinned(host: BuildArch) -> Self {
        let (buildkit, umoci) = match host {
            BuildArch::Amd64 => (BUILDKIT_ARCHIVE_SHA256, UMOCI_SHA256),
            BuildArch::Arm64 => (BUILDKIT_ARCHIVE_SHA256_ARM64, UMOCI_SHA256_ARM64),
        };
        Self {
            github: "https://github.com".to_owned(),
            mirror: format!("https://{MIRROR}"),
            host,
            buildkit_sha256: buildkit.to_owned(),
            umoci_sha256: umoci.to_owned(),
        }
    }
}

/// The Kino release of one architecture, as the descriptor names it.
#[derive(Debug, serde::Deserialize)]
struct KinoRelease {
    version: String,
    sha256: String,
}

/// What `setup` laid out; printed as `name=value` lines.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Installed {
    pub(crate) config: PathBuf,
    pub(crate) kino_amd64: PathBuf,
    pub(crate) kino_arm64: PathBuf,
    pub(crate) buildkit_socket: PathBuf,
    /// The daemon's image and arguments, for `docker run … <this>`.
    pub(crate) buildkit_run: String,
}

impl Installed {
    fn lines(&self) -> String {
        format!(
            "config={}\nkino_amd64={}\nkino_arm64={}\nbuildkit_socket={}\nbuildkit_run={}\n",
            self.config.display(),
            self.kino_amd64.display(),
            self.kino_arm64.display(),
            self.buildkit_socket.display(),
            self.buildkit_run
        )
    }
}

pub(crate) fn setup_command(args: &SetupCommand) -> Result<()> {
    // A computer builds its own architecture with KVM and emulates the
    // other (#438); the pinned tools are its own.
    let host = BuildArch::host()
        .filter(|_| cfg!(target_os = "linux"))
        .context("setup is for a Linux amd64 or arm64 computer")?;
    let installed = install(args, &Sources::pinned(host))?;
    let problems = check_host(host);
    for problem in &problems {
        eprintln!("{problem}");
    }
    ensure!(
        problems.is_empty(),
        "this computer cannot build images yet: {} problem(s)",
        problems.len()
    );
    print!("{}", installed.lines());
    if let Some(path) = &args.github_output {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .and_then(|mut file| file.write_all(installed.lines().as_bytes()))
            .with_context(|| format!("failed to write {}", path.display()))?;
    }
    Ok(())
}

/// Downloads and lays out the tools and writes the configuration.
pub(crate) fn install(args: &SetupCommand, sources: &Sources) -> Result<Installed> {
    let descriptor: serde_json::Value = serde_json::from_slice(
        &std::fs::read(&args.descriptor)
            .with_context(|| format!("read {}", args.descriptor.display()))?,
    )
    .with_context(|| format!("{} is not a compiler descriptor", args.descriptor.display()))?;
    let kino = |arch: BuildArch| -> Result<KinoRelease> {
        let release: KinoRelease = descriptor
            .get("kino")
            .and_then(|kino| kino.get(arch.debian()))
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .context("the descriptor's Kino is not a release")?
            .with_context(|| {
                format!(
                    "the descriptor names no {} Kino yet: the platform has to pin a Kino release first",
                    arch.debian()
                )
            })?;
        ensure!(
            release
                .version
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b'.')
                && !release.version.is_empty(),
            "the descriptor's Kino version '{}' is not a version",
            release.version
        );
        Ok(release)
    };
    let kinos = [
        (BuildArch::Amd64, kino(BuildArch::Amd64)?),
        (BuildArch::Arm64, kino(BuildArch::Arm64)?),
    ];

    let dir = absolute(&args.dir)?;
    let cache = match &args.cache {
        Some(cache) => absolute(cache)?,
        None => dir.join("cache"),
    };
    let downloads = dir.join("downloads");
    let bin = dir.join("bin");
    let oci = cache.join("oci");
    for path in [
        &downloads,
        &bin,
        &oci,
        &cache.join("checkpoints"),
        &cache.join("buildkit"),
        &dir.join("work"),
        &dir.join("dist"),
    ] {
        std::fs::create_dir_all(path)
            .with_context(|| format!("failed to create {}", path.display()))?;
    }

    let github = sources.github.trim_end_matches('/');
    let host = sources.host.debian();
    let archive = downloads.join("buildkit.tar.gz");
    fetch(
        &format!(
            "{github}/moby/buildkit/releases/download/{BUILDKIT_VERSION}/buildkit-{BUILDKIT_VERSION}.linux-{host}.tar.gz"
        ),
        &sources.buildkit_sha256,
        &archive,
    )?;
    let buildctl = bin.join("buildctl");
    extract_member(&archive, "bin/buildctl", &buildctl)?;
    executable(&buildctl)?;
    let umoci = bin.join("umoci");
    fetch(
        &format!(
            "{github}/opencontainers/umoci/releases/download/{UMOCI_VERSION}/umoci.linux.{host}"
        ),
        &sources.umoci_sha256,
        &umoci,
    )?;
    executable(&umoci)?;
    let mut kino_paths = Vec::new();
    for (arch, release) in &kinos {
        let name = arch.debian();
        let archive = downloads.join(format!("kino-{name}.tar.gz"));
        fetch(
            &format!(
                "{github}/intar-dev/intar-dev/releases/download/kino%2Fv{version}/kino_{version}_linux_{name}.tar.gz",
                version = release.version
            ),
            &release.sha256,
            &archive,
        )?;
        let path = dir.join("kino").join(name).join("kino");
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        extract_member(&archive, "kino", &path)?;
        executable(&path)?;
        kino_paths.push(path);
    }

    // The daemon collects what it keeps beyond its share of the OCI cache.
    let daemon_config = oci.join("buildkitd.toml");
    std::fs::write(
        &daemon_config,
        format!(
            "[worker.oci]\n  enabled = true\n  gc = true\n  max-parallelism = 2\n  maxUsedSpace = {BUILDKIT_MAX_USED_BYTES}\n\n[worker.containerd]\n  enabled = false\n\n[registry.\"docker.io\"]\n  mirrors = [\"{MIRROR}\"]\n"
        ),
    )
    .with_context(|| format!("failed to write {}", daemon_config.display()))?;
    let socket = oci.join("buildkitd.sock");

    // The work directories are here, not in the directory `build` is run
    // from, which is the repository's checkout.
    let config = dir.join("build.json");
    let mut document = serde_json::json!({
        "target_arch": host,
        "work_root": dir.join("work"),
        "output_root": dir.join("dist"),
        "layered": {
            "buildctl_binary": buildctl,
            "umoci_binary": umoci,
            "oci_cache_root": oci,
            "checkpoint_cache_root": cache.join("checkpoints"),
            // ponytail: no cache on an arm64 computer. On the arm64 runner
            // this was measured on (KVM nested under Apple's hypervisor) a
            // guest answers nothing for half a minute after the pause a
            // checkpoint takes, and a lab's next stage fails; without
            // checkpoints the same image builds in two minutes. It also
            // gives up the converted bases and BuildKit's layer cache, so
            // `--cache` holds little there. Split the settings, or find the
            // stall, when arm64 builds get slow enough to want any of it.
            "use_cache": sources.host != BuildArch::Arm64,
            "minimum_free_bytes": u64::from(args.cache_min_free_gib) * 1024 * 1024 * 1024,
        },
    });
    // Without one named, `build` takes amd64's QEMU for any architecture.
    if sources.host != BuildArch::Amd64 {
        document["qemu_binary"] = sources.host.qemu_binary().into();
    }
    std::fs::write(&config, serde_json::to_vec_pretty(&document)?)
        .with_context(|| format!("failed to write {}", config.display()))?;

    // Docker starts the daemon before BuildKit can use its own mirrors.
    // Keep the original pinned image if Google has evicted this index.
    let (_, digest) = BUILDKIT_IMAGE
        .split_once('@')
        .context("missing BuildKit digest")?;
    let cached = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()?
        .head(format!("{}/v2/moby/buildkit/manifests/{digest}", sources.mirror))
        .header(reqwest::header::ACCEPT, "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json")
        .send()
        .is_ok_and(|response| response.status().is_success());
    let image = if cached {
        format!("{MIRROR}/{BUILDKIT_IMAGE}")
    } else {
        BUILDKIT_IMAGE.to_owned()
    };

    Ok(Installed {
        config,
        kino_amd64: kino_paths.remove(0),
        kino_arm64: kino_paths.remove(0),
        buildkit_run: format!(
            "{image} --addr unix://{} --root {} --config {}",
            socket.display(),
            cache.join("buildkit").display(),
            daemon_config.display()
        ),
        buildkit_socket: socket,
    })
}

fn absolute(path: &Path) -> Result<PathBuf> {
    std::path::absolute(path).with_context(|| format!("{} is not a path", path.display()))
}

/// Downloads `url` to `dest` and keeps it only with the hash `sha256`.
fn fetch(url: &str, sha256: &str, dest: &Path) -> Result<()> {
    // Beside its place until it has its hash: nothing cut short or with
    // another hash is ever where a later step, or a later run, could use it.
    let part = dest.with_extension("part");
    let _ = std::fs::remove_file(dest);
    let download = || -> Result<()> {
        // reqwest has no crypto provider of its own; install ring first.
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut response = reqwest::blocking::Client::builder()
            .timeout(DOWNLOAD_TIMEOUT)
            .build()?
            .get(url)
            .send()?;
        // Not error_for_status: it lets through any status outside 4xx and
        // 5xx, such as the 618 some runners' networks answer with, and the
        // error page would be kept as the download.
        ensure!(
            response.status().is_success(),
            "{url} answered {}",
            response.status()
        );
        let mut file = std::fs::File::create(&part)
            .with_context(|| format!("failed to create {}", part.display()))?;
        let bytes = response.copy_to(&mut file)?;
        let actual = sha256_file_hex(&part)?;
        ensure!(
            actual == sha256,
            "{url} has the SHA-256 {actual} ({bytes} bytes), not the pinned {sha256}"
        );
        Ok(())
    };
    let mut tries = 0;
    loop {
        tries += 1;
        match download() {
            Ok(()) => break,
            Err(error) if tries >= DOWNLOAD_TRIES => {
                let _ = std::fs::remove_file(&part);
                return Err(error.context(format!("failed to download {url}")));
            }
            Err(_) => std::thread::sleep(Duration::from_secs(10)),
        }
    }
    std::fs::rename(&part, dest).with_context(|| format!("failed to write {}", dest.display()))
}

fn executable(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .with_context(|| format!("failed to make {} executable", path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// The `major.minor` of `qemu --version`'s first line.
pub(crate) fn qemu_version(output: &str) -> Option<(u32, u32)> {
    let version = output.lines().next()?.split("version ").nth(1)?;
    let mut parts = version.split(|c: char| !c.is_ascii_digit());
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// Each QEMU a computer of `host` builds with, the package that brings it,
/// and the machine a build starts: the host's own with KVM, the other
/// emulated.
pub(crate) fn qemus(host: BuildArch) -> [(&'static str, &'static str, &'static str); 2] {
    match host {
        BuildArch::Amd64 => [
            (
                "qemu-system-x86_64",
                "qemu-system-x86",
                "-M q35 -accel kvm -cpu host",
            ),
            (
                "qemu-system-aarch64",
                "qemu-system-arm",
                "-M virt,highmem=on -accel tcg -cpu max,pauth-impdef=on",
            ),
        ],
        BuildArch::Arm64 => [
            (
                "qemu-system-aarch64",
                "qemu-system-arm",
                "-M virt,its=off,highmem=on -accel kvm -cpu host",
            ),
            (
                "qemu-system-x86_64",
                "qemu-system-x86",
                "-M q35 -accel tcg -cpu max",
            ),
        ],
    }
}

/// What of this computer a build would fail on, each as one line that says
/// what to do. Checked by using it: a program that is there but cannot start
/// with the devices a build gives it is found here, not twenty minutes in.
fn check_host(host: BuildArch) -> Vec<String> {
    let mut problems = Vec::new();
    if let Err(error) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/kvm")
    {
        problems.push(format!(
            "/dev/kvm cannot be opened ({error}): this computer needs KVM, and `setup` and `build` run as root"
        ));
    }
    for (qemu, package, machine) in qemus(host) {
        match Command::new(qemu).arg("--version").output() {
            Err(_) => {
                problems.push(format!("{qemu} is missing: install the package {package}"));
                continue;
            }
            Ok(output) => match qemu_version(&String::from_utf8_lossy(&output.stdout)) {
                Some(version) if version >= QEMU_FLOOR => {}
                version => {
                    problems.push(format!(
                        "{qemu} is {}; a build needs QEMU {}.{} or newer",
                        version.map_or("of an unknown version".to_owned(), |(major, minor)| {
                            format!("{major}.{minor}")
                        }),
                        QEMU_FLOOR.0,
                        QEMU_FLOOR.1
                    ));
                    continue;
                }
            },
        }
        if let Some(problem) = start_once(qemu, machine) {
            problems.push(problem);
        }
    }
    for (tool, package) in [
        ("qemu-img", "qemu-utils"),
        ("mke2fs", "e2fsprogs"),
        ("e2fsck", "e2fsprogs"),
        ("resize2fs", "e2fsprogs"),
        // A checkpoint's memory is compressed and read back with it.
        ("zstd", "zstd"),
    ] {
        // Every one of them answers -V, or at least starts.
        if Command::new(tool)
            .arg("-V")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_err()
        {
            problems.push(format!("{tool} is missing: install the package {package}"));
        }
    }
    problems
}

/// Starts `qemu` paused with a build's machine, its firmware and its network
/// device, and stops it. A problem when it does not stay up.
fn start_once(qemu: &str, machine: &str) -> Option<String> {
    let mut child = Command::new(qemu)
        .args(machine.split(' '))
        .args([
            "-m",
            "256",
            "-nodefaults",
            "-display",
            "none",
            "-S",
            "-serial",
            "none",
            "-monitor",
            "none",
            "-netdev",
            "user,id=net0",
            "-device",
            "virtio-net-pci,netdev=net0",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    std::thread::sleep(Duration::from_millis(1500));
    let stopped = child.try_wait().ok().flatten();
    let _ = child.kill();
    let output = child.wait_with_output().ok()?;
    stopped.map(|status| {
        format!(
            "{qemu} does not start as a build starts it ({status}): {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )
    })
}

#[cfg(test)]
mod tests {
    use std::io::{Read as _, Write as _};

    /// Serves one response with `status` and `body` on a local port.
    fn serve_once(status: &'static str, body: &'static str) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("address");
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut request = [0_u8; 1024];
                let _ = stream.read(&mut request);
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        format!("http://{address}/kino.tar.gz")
    }

    #[test]
    fn fetch_refuses_a_status_outside_2xx() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("kino.tar.gz");
        let url = serve_once("618 Unknown", "an error page");
        let error = super::fetch(&url, &"0".repeat(64), &dest).expect_err("618 is no download");
        assert!(format!("{error:#}").contains("618"), "{error:#}");
        assert!(!dest.exists() && !dest.with_extension("part").exists());
    }

    #[test]
    fn fetch_keeps_a_download_with_the_pinned_hash() {
        let dir = tempfile::tempdir().expect("tempdir");
        let dest = dir.path().join("kino.tar.gz");
        let url = serve_once("200 OK", "kino");
        // SHA-256 of "kino".
        let pinned = "ddcd2b747d1b6983fa3314509013b8c20ba4bb250e31d511ea6c342dd898fc2f";
        super::fetch(&url, pinned, &dest).expect("the pinned download");
        assert_eq!(std::fs::read(&dest).expect("kept"), b"kino");
    }
}
