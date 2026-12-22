#!/usr/bin/env bash
# deploy.yml, job deploy-web, step "Enable maintenance for pending migrations".
set -euo pipefail
# The maintenance version is the tested build with only the maintenance
# variable changed, in a copy: the production deploy still needs the original.
# It keeps the binding to the collector, and deploy-web.sh tags it
# web-<sha12>-maintenance, the tag the collector gate recognises when a failed
# deploy leaves it serving.
output=.cloudflare/output/v1/workers/default/worker.config.json
root="${DEPLOYMENT_CONFIG%/"${output}"}"
test "${root}" != "${DEPLOYMENT_CONFIG}"
maintenance_root="${root}/.cloudflare/maintenance"
test ! -e "${maintenance_root}"
mkdir -p "${maintenance_root}/.cloudflare"
cp -R "${root}/.cloudflare/output" "${maintenance_root}/.cloudflare/output"
maintenance_config="${maintenance_root}/${output}"
jq '.env.CONTROL_PLANE_MAINTENANCE.value = "on"' \
  "${DEPLOYMENT_CONFIG}" > "${maintenance_config}"
jq -e '.env.CONTROL_PLANE_MAINTENANCE == {type: "text", value: "on"}' \
  "${maintenance_config}" >/dev/null
WEB_DEPLOY_LABEL=maintenance tools/deploy/deploy-web.sh \
  "${maintenance_config}" \
  "${DATABASE_ID}" \
  "${RUNNER_TEMP}/web-maintenance.json"
