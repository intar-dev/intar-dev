#!/usr/bin/env bash
# `cuenv task check-web-artifact`, the last step of the web lane, which ci.yml
# runs before it uploads the tested build that deploy.yml deploys.
set -euo pipefail
# The build holds two Workers and no other: the site, and the image registry
# cleanup worker, which has no public surface. The deploy lane deploys both out
# of this artifact.
workers="${GITHUB_WORKSPACE:-${PWD}}/apps/web/.cloudflare/output/v1/workers"
test "$(ls "${workers}")" = $'default\nintar-dev-image-registry-cleanup'
cleanup_config="${workers}/intar-dev-image-registry-cleanup/worker.config.json"
jq -e '
  (.name == "intar-dev-image-registry-cleanup") and
  (.triggers == [{type: "scheduled", schedule: "17 */6 * * *"}]) and
  (.env.REGISTRY_CLEANUP_MODE.value == "report-only" or .env.REGISTRY_CLEANUP_MODE.value == "delete") and
  (((.domains // []) | length) == 0) and
  (.workersDev == false) and
  (.previewUrls == false) and
  (.assets == null) and
  (((.exports // {}) | length) == 0) and
  ([.env[] | select(.type == "durable-object")] == []) and
  (.env.DB.type == "d1") and
  (.env.VM_IMAGE_REGISTRY_BUCKET.type == "r2") and
  (.env.CONTROL_PLANE.exportName == "MaintenanceState")
' "${cleanup_config}" >/dev/null
printf 'auxiliary worker config: %s\n' "${cleanup_config}" \
  | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
