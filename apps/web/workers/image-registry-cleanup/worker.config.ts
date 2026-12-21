import { bindings, defineWorker, triggers } from "cf/config";

// The image registry cleanup worker. It builds and deploys with the site
// (astro.config.ts). It has no public surface: the control plane reaches it
// through the REGISTRY_CLEANUP service binding and nothing else reaches it.
export const cleanupWorker = (local: boolean) =>
  defineWorker({
    name: local ? "intar-dev-image-registry-cleanup-local" : "intar-dev-image-registry-cleanup",
    entrypoint: "workers/image-registry-cleanup/src/worker.ts",
    compatibilityDate: "2026-08-20",
    compatibilityFlags: ["global_fetch_strictly_public", "nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    // Every six hours at minute 17 UTC: 00:17, 06:17, 12:17, 18:17. Each tick
    // sweeps one key window of the OCI store.
    triggers: local ? [] : [triggers.scheduled({ schedule: "17 */6 * * *" })],
    env: {
      // The live mode, deployed as committed on every release. "report-only"
      // lists candidates and writes no delete. The OCI store's sweep ran in
      // report-only from its start until its plan listed the expected set
      // (2026-11-22: no image a live or candidate revision needs among them).
      REGISTRY_CLEANUP_MODE: bindings.text(local ? "report-only" : "delete"),
      // The control plane's own database: the collector reads reference state
      // from it and never migrates it.
      DB: local
        ? bindings.d1({ id: "00000000-0000-4000-8000-000000000001", name: "intar-dev-local" })
        : bindings.d1({ id: "c53ff120-c555-4702-b3a1-eaab44fd76f6", name: "intar-dev-control-plane-v3-20260813-r2" }),
      VM_IMAGE_REGISTRY_BUCKET: bindings.r2({ name: "intar-dev-vm-image-registry-20260709", jurisdiction: "eu" }),
      // The live maintenance flag has one source of truth: the parent version
      // that currently serves traffic. A copied variable would drift.
      CONTROL_PLANE: bindings.worker({ worker: local ? "intar-dev-local" : "intar-dev", exportName: "MaintenanceState" }),
    },
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: { enabled: true, persist: false, headSamplingRate: 1, invocationLogs: true, destinations: ["intar-grafana-logs"] },
      traces: { enabled: true, persist: false, headSamplingRate: 1, destinations: ["intar-grafana-traces"] },
    },
  });
