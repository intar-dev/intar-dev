import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const deployScriptPath = join(repositoryRoot, "tools/deploy/deploy-web.sh");
const script = readFileSync(deployScriptPath, "utf8");
const beforeVersionId = "11111111-2222-4333-8444-555555555555";
const deployedVersionId = "22222222-3333-4444-8555-666666666666";
const databaseId = "33333333-4444-4555-8666-777777777777";
// These tests drive the real deploy script through a fake PATH. One run
// spawns dozens of subprocesses and repeats the health probe loop, so the
// 5 s default is too tight when the whole suite runs in parallel.
const DEPLOY_LIVENESS_TIMEOUT_MS = 20_000;

interface RunOptions {
  beforeMaintenance?: boolean;
  deploySucceeds?: boolean;
  deployedTag?: string;
  includeRetiredSessionBinding?: boolean;
  omitDurableObjectExport?: boolean;
  retainRetiredSessionAfterDeploy?: boolean;
  targetHealthFailures?: number;
  targetMaintenance?: boolean;
}

function runDeployment(options: RunOptions = {}) {
  const beforeMaintenance = options.beforeMaintenance ?? false;
  const deploySucceeds = options.deploySucceeds ?? true;
  const includeRetiredSessionBinding =
    options.includeRetiredSessionBinding ?? false;
  const retainRetiredSessionAfterDeploy =
    options.retainRetiredSessionAfterDeploy ?? false;
  const targetHealthFailures = options.targetHealthFailures ?? 0;
  const targetMaintenance = options.targetMaintenance ?? false;
  const root = mkdtempSync(join(tmpdir(), "intar-web-deploy-test-"));
  const bin = join(root, "bin");
  const runnerTemp = join(root, "runner");
  const workerDir = join(root, ".cloudflare/output/v1/workers/default");
  const assetsDir = join(workerDir, "assets");
  const state = join(root, "state");
  const targetHealthCount = join(root, "target-health-count");
  const config = join(workerDir, "worker.config.json");
  const favicon = join(assetsDir, "favicon.svg");
  const evidence = join(root, "evidence.json");
  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(state, beforeVersionId);
  writeFileSync(targetHealthCount, "0");
  writeFileSync(favicon, '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  writeFileSync(
    config,
    JSON.stringify({
      name: "intar-dev",
      assets: { runWorkerFirst: ["/api/*"] },
      env: {
        DB: { type: "d1", id: databaseId },
        ...(includeRetiredSessionBinding ? { SESSION: { type: "kv", id: "retired" } } : {}),
        CONTROL_PLANE_MAINTENANCE: { type: "text", value: targetMaintenance ? "on" : "off" },
        HOST_RUNTIME: { type: "durable-object", worker: "intar-dev", exportName: "HostRuntimeDO" },
      },
      exports: options.omitDurableObjectExport
        ? {}
        : { HostRuntimeDO: { type: "durable-object", storage: "sqlite" } },
    }),
  );

  const bunx = join(bin, "bunx");
  writeFileSync(
    bunx,
    `#!/usr/bin/env bash
set -u
[ "$1" != --no-install ] || shift
shift
if [ "$1 $2" = "deployments status" ]; then
  current="$(<"$MOCK_STATE")"
  if [ "$current" = "$DEPLOYED_VERSION_ID" ]; then deployment="$AFTER_DEPLOYMENT_ID"; else deployment="$BEFORE_DEPLOYMENT_ID"; fi
  jq -cn --arg id "$deployment" --arg version "$current" '{id:$id,versions:[{version_id:$version,percentage:100}]}'
  exit 0
fi
if [ "$1 $2" = "versions view" ]; then
  version="$3"
  if [ "$version" = "$BEFORE_VERSION_ID" ]; then maintenance="$BEFORE_MAINTENANCE"; else maintenance="$TARGET_MAINTENANCE"; fi
  if [ "$version" = "$BEFORE_VERSION_ID" ] || [ "$MOCK_RETAIN_RETIRED_SESSION" = true ]; then retired_session='[{"type":"kv_namespace","name":"SESSION","namespace_id":"retired"}]'; else retired_session='[]'; fi
  jq -cn --arg id "$version" --arg db "$DATABASE_ID" --arg do_id "$DO_NAMESPACE_ID" --arg maintenance "$maintenance" --argjson retired_session "$retired_session" --arg tag "$MOCK_DEPLOYED_TAG" '{id:$id,annotations:{"workers/tag":$tag},resources:{bindings:([{type:"d1",name:"DB",id:$db}] + $retired_session + [{type:"durable_object_namespace",name:"HOST_RUNTIME",namespace_id:$do_id,class_name:"HostRuntimeDO"},{type:"secret_text",name:"CONTROL_PLANE_MAINTENANCE_BYPASS_SECRET"},{type:"plain_text",name:"CONTROL_PLANE_MAINTENANCE",text:(if $maintenance == "true" then "on" else "off" end)}])}}'
  exit 0
fi
if [ "$1" = "deploy" ]; then
  [ -f .cloudflare/output/v1/workers/default/worker.config.json ] || exit 93
  printf '%s' "$*" > "$MOCK_STATE.deploy-args"
  printf '%s' "$DEPLOYED_VERSION_ID" > "$MOCK_STATE"
  [ "$MOCK_DEPLOY_SUCCEEDS" = true ] || exit 42
  exit 0
fi
exit 90
`,
  );

  const bun = join(bin, "bun");
  writeFileSync(
    bun,
    `#!/usr/bin/env bash
set -u
case "$1" in
  *worker-version.ts) exit 0 ;;
  *) exit 91 ;;
esac
`,
  );

  const curl = join(bin, "curl");
  writeFileSync(
    curl,
    `#!/usr/bin/env bash
set -u
output=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output="$2"; shift 2 ;;
    http*) url="$1"; shift ;;
    *) shift ;;
  esac
done
current="$(<"$MOCK_STATE")"
unhealthy=false
if [ "$current" = "$BEFORE_VERSION_ID" ]; then
  maintenance="$BEFORE_MAINTENANCE"
else
  count="$(<"$MOCK_TARGET_HEALTH_COUNT")"
  if [ "$url" = "https://intar.dev/" ]; then
    count="$((count + 1))"
    printf '%s' "$count" > "$MOCK_TARGET_HEALTH_COUNT"
  fi
  if [ "$count" -le "$MOCK_TARGET_HEALTH_FAILURES" ]; then unhealthy=true; fi
  maintenance="$TARGET_MAINTENANCE"
fi
if [ "$unhealthy" = true ]; then
  : > "$output"
  printf '502'
  exit 0
fi
case "$url" in
  https://intar.dev/api/control-plane-maintenance-probe)
    if [ "$maintenance" = true ]; then printf '%s' '{"code":"maintenance"}' > "$output"; printf '503'; else printf '%s' '{"code":"not-found"}' > "$output"; printf '404'; fi
    ;;
  https://intar.dev/api/health)
    if [ "$maintenance" = true ]; then printf '%s' '{"code":"maintenance"}' > "$output"; printf '503'; else printf '%s' '{"status":"ok"}' > "$output"; printf '200'; fi
    ;;
  https://intar.dev/favicon.svg)
    cp "$MOCK_FAVICON" "$output"
    printf '200'
    ;;
  https://intar.dev/)
    if [ "$maintenance" = true ]; then printf '%s' '<h1>Maintenance</h1>' > "$output"; printf '503'; else printf '%s' '<h1>intar.dev</h1>' > "$output"; printf '200'; fi
    ;;
  *) exit 92 ;;
esac
`,
  );
  writeFileSync(join(bin, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
  for (const executable of [bunx, bun, curl, join(bin, "sleep")]) {
    chmodSync(executable, 0o755);
  }

  const result = spawnSync(
    "bash",
    [deployScriptPath, config, databaseId, evidence],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_SHA: "a".repeat(40),
        GITHUB_RUN_ID: "12345",
        GITHUB_RUN_ATTEMPT: "1",
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_TOKEN: "token",
        MOCK_STATE: state,
        MOCK_FAVICON: favicon,
        MOCK_TARGET_HEALTH_COUNT: targetHealthCount,
        MOCK_TARGET_HEALTH_FAILURES: String(targetHealthFailures),
        MOCK_DEPLOY_SUCCEEDS: String(deploySucceeds),
        MOCK_DEPLOYED_TAG: options.deployedTag ?? `web-${"a".repeat(12)}-standard`,
        MOCK_RETAIN_RETIRED_SESSION: String(retainRetiredSessionAfterDeploy),
        BEFORE_VERSION_ID: beforeVersionId,
        DEPLOYED_VERSION_ID: deployedVersionId,
        DATABASE_ID: databaseId,
        DO_NAMESPACE_ID: "667e00c5c90a4a68b08676230cbb6e5c",
        BEFORE_DEPLOYMENT_ID: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        AFTER_DEPLOYMENT_ID: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
        BEFORE_MAINTENANCE: String(beforeMaintenance),
        TARGET_MAINTENANCE: String(targetMaintenance),
      },
    },
  );
  const parsedEvidence = existsSync(evidence)
    ? (JSON.parse(readFileSync(evidence, "utf8")) as Record<string, unknown>)
    : null;
  return {
    result,
    state: readFileSync(state, "utf8"),
    deployArgs: existsSync(`${state}.deploy-args`)
      ? readFileSync(`${state}.deploy-args`, "utf8")
      : "",
    evidence: parsedEvidence,
    runtime: join(runnerTemp, "intar-web-deploy-12345-standard"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("automatic web deployment", () => {
  it("deploys the repository configuration with no rollback path", () => {
    expect(script).toContain("bunx --no-install cf deploy --prebuilt --no-provision --force");
    expect(script).toContain('--worker "${worker_name}"');
    expect(script).not.toContain("--secrets-file");
    expect(script).not.toContain("wrangler versions upload");
    expect(script).not.toContain("wrangler versions deploy");
    expect(script).not.toMatch(/rollback|restore_previous/iu);
    expect(script).toContain("https://intar.dev/api/health");
    expect(script).toContain("https://intar.dev/favicon.svg");
    expect(script).toContain("full_configuration_deployed: true");
  });

  it("deploys the exact version and waits for stable live health", () => {
    const run = runDeployment({ targetHealthFailures: 2 });
    try {
      expect(run.result.status).toBe(0);
      expect(run.state).toBe(deployedVersionId);
      expect(run.evidence).toMatchObject({
        operation: "deploy-web",
        deployed_version_id: deployedVersionId,
        target_mode: "open",
        exact_version_active: true,
        full_configuration_deployed: true,
        propagation_required_consecutive_healthy: 5,
        propagation_observed_consecutive_healthy: 5,
        propagation_observed_attempt: 7,
        live_health_proven: true,
      });
    } finally {
      run.cleanup();
    }
  }, DEPLOY_LIVENESS_TIMEOUT_MS);

  it("rejects a configuration that retains the SESSION binding", () => {
    const run = runDeployment({ includeRetiredSessionBinding: true });
    try {
      expect(run.result.status).not.toBe(0);
      expect(run.state).toBe(beforeVersionId);
      expect(run.evidence).toBeNull();
    } finally {
      run.cleanup();
    }
  });

  it("rejects a configuration that binds a Durable Object it does not export", () => {
    const run = runDeployment({ omitDurableObjectExport: true });
    try {
      expect(run.result.status).not.toBe(0);
      expect(run.state).toBe(beforeVersionId);
    } finally {
      run.cleanup();
    }
  });

  it("rejects a new version that another deploy made", () => {
    const run = runDeployment({ deployedTag: "web-bbbbbbbbbbbb-standard" });
    try {
      expect(run.result.status).not.toBe(0);
      expect(run.evidence).toBeNull();
    } finally {
      run.cleanup();
    }
  });

  it("rejects a deployed version that retains the SESSION binding", () => {
    const run = runDeployment({ retainRetiredSessionAfterDeploy: true });
    try {
      expect(run.result.status).not.toBe(0);
      expect(run.state).toBe(deployedVersionId);
      expect(run.evidence).toBeNull();
    } finally {
      run.cleanup();
    }
  });

  it("can activate maintenance and later reopen from maintenance", () => {
    const maintenance = runDeployment({ targetMaintenance: true });
    try {
      expect(maintenance.result.status).toBe(0);
      expect(maintenance.evidence).toMatchObject({ target_mode: "maintenance" });
      // Old Durable Object code must not reach D1 while migrations run.
      expect(maintenance.deployArgs).toContain("--durable-objects-code-update-mode immediate");
    } finally {
      maintenance.cleanup();
    }

    const open = runDeployment({ beforeMaintenance: true });
    try {
      expect(open.result.status).toBe(0);
      expect(open.deployArgs).toContain("--durable-objects-code-update-mode deferred");
      expect(open.evidence).toMatchObject({
        target_mode: "open",
        before_health: { expected_mode: "maintenance", healthy: true },
      });
    } finally {
      open.cleanup();
    }
  }, DEPLOY_LIVENESS_TIMEOUT_MS);

  it("keeps maintenance closed when the cutover redeploys the candidate", () => {
    // The cutover deploys a maintenance-on candidate while the control plane is
    // already closed, so both the before and target modes are maintenance.
    const run = runDeployment({
      beforeMaintenance: true,
      targetMaintenance: true,
    });
    try {
      expect(run.result.status).toBe(0);
      expect(run.state).toBe(deployedVersionId);
      expect(run.evidence).toMatchObject({
        target_mode: "maintenance",
        before_health: { expected_mode: "maintenance", healthy: true },
        live_health_proven: true,
      });
    } finally {
      run.cleanup();
    }
  }, DEPLOY_LIVENESS_TIMEOUT_MS);

  it("does not restore the old version after an ambiguous deploy failure", () => {
    const run = runDeployment({ deploySucceeds: false });
    try {
      expect(run.result.status).toBe(42);
      expect(run.state).toBe(deployedVersionId);
      expect(run.evidence).toBeNull();
    } finally {
      run.cleanup();
    }
  });

  it("leaves the deployed version active when live health never stabilizes", () => {
    const run = runDeployment({ targetHealthFailures: 99 });
    try {
      expect(run.result.status).not.toBe(0);
      expect(run.state).toBe(deployedVersionId);
      expect(run.evidence).toBeNull();
      expect(
        readFileSync(join(run.runtime, "propagation-attempts.ndjson"), "utf8"),
      ).toContain('"root_healthy":false');
    } finally {
      run.cleanup();
    }
  }, DEPLOY_LIVENESS_TIMEOUT_MS);
});
