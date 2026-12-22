#!/usr/bin/env bash
# deploy.yml, job deploy-web, step "Deploy the image registry cleanup worker".
set -euo pipefail
# Astro builds this auxiliary worker next to the parent configuration,
# and the tested artifact carries both. The collector reads the live
# maintenance flag from the parent version that serves traffic, and
# the parent binding to the collector resolves once this step has run.
# The artifact's configuration is deployed as built: its
# REGISTRY_CLEANUP_MODE, pinned by the production configuration step,
# is the mode this release runs.
cleanup_config="${GITHUB_WORKSPACE}/apps/web/.cloudflare/output/v1/workers/intar-dev-image-registry-cleanup/worker.config.json"
test -f "${cleanup_config}"
bucket_name="$(jq -er '.env.VM_IMAGE_REGISTRY_BUCKET.name' "${DEPLOYMENT_CONFIG}")"
tools/deploy/deploy-registry-cleanup.sh \
  "${cleanup_config}" \
  "${DATABASE_ID}" \
  "${bucket_name}" \
  "${REGISTRY_CLEANUP_MODE}" \
  "${RUNNER_TEMP}/registry-cleanup-deploy.json"
