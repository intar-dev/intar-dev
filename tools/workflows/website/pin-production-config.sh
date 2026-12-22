#!/usr/bin/env bash
# deploy.yml, job deploy-web, step "Pin and verify production configuration".
cd apps/web
set -euo pipefail
workers="${GITHUB_WORKSPACE}/apps/web/.cloudflare/output/v1/workers"
config="${workers}/default/worker.config.json"
test -f "${config}"
database_id="$(jq -er '.env.DB | select(.type == "d1") | .id' "${config}")"
[[ "${database_id}" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
jq -e '
  .name == "intar-dev" and
  .env.CONTROL_PLANE_MAINTENANCE == {type: "text", value: "off"} and
  (.env | has("SESSION") | not) and
  .env.ASSETS.type == "assets" and
  .assets.runWorkerFirst == ["/api/*"]
' "${config}" >/dev/null
# The workflow refs the source card shows are ones the Worker accepts.
"${GITHUB_WORKSPACE}/tools/workflows/website/check-scenario-publish-refs.sh" "${config}"
test -f "${workers}/default/assets/favicon.svg"
test -f "${workers}/default/assets/_headers"
# The image registry cleanup worker is an auxiliary worker of this
# site. Its built configuration travels in the same tested artifact,
# so this lane refuses an artifact that lost it. Its mode is committed
# in its worker.config.ts, and this release deploys that mode.
# deploy-registry-cleanup.sh checks the rest of it before it deploys.
cleanup_config="${workers}/intar-dev-image-registry-cleanup/worker.config.json"
test -f "${cleanup_config}"
cleanup_mode="$(jq -er '.env.REGISTRY_CLEANUP_MODE.value' "${cleanup_config}")"
case "${cleanup_mode}" in
  report-only|delete) ;;
  *) echo "the artifact's REGISTRY_CLEANUP_MODE must be report-only or delete" >&2; exit 1 ;;
esac
jq -e --slurpfile parent "${config}" '
  .env.DB.id == $parent[0].env.DB.id and
  .env.VM_IMAGE_REGISTRY_BUCKET == $parent[0].env.VM_IMAGE_REGISTRY_BUCKET
' "${cleanup_config}" >/dev/null
{
  printf 'DATABASE_ID=%s\n' "${database_id}"
  printf 'DEPLOYMENT_CONFIG=%s\n' "${config}"
  printf 'REGISTRY_CLEANUP_MODE=%s\n' "${cleanup_mode}"
} >> "${GITHUB_ENV}"
