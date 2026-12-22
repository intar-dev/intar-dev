import { bindings, defineConfig, exports, triggers } from "cf/config";

// A local Worker sees only the values of `.dev.vars` that are declared as
// secrets, so what the deploy fills in is listed here too. A deploy keeps every
// secret of the live Worker, declared or not.
const localSecrets = {
  AGENT_JWT_SECRET: bindings.secret(),
  BETTER_AUTH_SECRET: bindings.secret(),
  GITHUB_APP_CLIENT_ID: bindings.secret(),
  GITHUB_APP_SLUG: bindings.secret(),
  GITHUB_CLIENT_ID: bindings.secret(),
  GITHUB_CLIENT_SECRET: bindings.secret(),
  HELIOPOLIS_TOKEN_KEY: bindings.secret(),
  HELIOPOLIS_URL: bindings.secret(),
  JUMPER_RELEASE_JSON: bindings.secret(),
  KINO_PINS_JSON: bindings.secret(),
  KINO_RELEASES_JSON: bindings.secret(),
  REGISTRY_PUBLISH_TOKEN: bindings.secret(),
  SCENARIO_COMPILER_CLI_SHA256: bindings.secret(),
  SCENARIO_COMPILER_CLI_VERSION: bindings.secret(),
  SCENARIO_RUN_KEY_ENCRYPTION_SECRET: bindings.secret(),
  SHARE_LIVE_PURGE_TOKEN: bindings.secret(),
  STARGATE_ADMIN_AUTH_SECRET: bindings.secret(),
  STARGATE_ADMIN_BASE_URL: bindings.secret(),
};

// `astro dev` and `astro build --mode development` use local resources only.
// Any other build is the production one.
export default defineConfig(({ mode }) => {
  const local = mode === "development";
  return {
    worker: {
      name: local ? "intar-dev-local" : "intar-dev",
      compatibilityDate: "2026-08-20",
      compatibilityFlags: ["global_fetch_strictly_public", "nodejs_compat"],
      entrypoint: "src/worker.ts",
      assets: { runWorkerFirst: ["/api/*"] },
      domains: local ? [] : ["intar.dev"],
      workersDev: false,
      previewUrls: false,
      triggers: local ? [] : [triggers.scheduled({ schedule: "* * * * *" })],
      env: {
        BETTER_AUTH_APP_NAME: bindings.text(local ? "intar.dev local" : "intar.dev"),
        BETTER_AUTH_URL: bindings.text(local ? "http://localhost:4321" : "https://intar.dev"),
        // Planned control-plane maintenance generates a temporary
        // maintenance-on version; committed steady state is open.
        CONTROL_PLANE_MAINTENANCE: bindings.text("off"),
        AGENT_JWT_ISSUER: bindings.text("intar-agent-bridge"),
        AGENT_JWT_AUDIENCE: bindings.text("agent-connect"),
        STARGATE_ROUTE_TTL_SECONDS: bindings.text("14400"),
        STARGATE_ADMIN_AUTH_HEADER: bindings.text("cf-access-jwt-assertion"),
        STARGATE_ADMIN_AUTH_ISSUER: bindings.text("intar.dev"),
        STARGATE_ADMIN_AUTH_AUDIENCE: bindings.text("stargate-admin"),
        // The GitHub App client fails closed while this or the
        // GITHUB_APP_PRIVATE_KEY secret is empty.
        GITHUB_APP_CLIENT_ID: bindings.text("Iv23lifjtuTYzowesJsG"),
        // The App's URL name, for the scenario source card's install link.
        GITHUB_APP_SLUG: bindings.text("intar-dev-image-builder"),
        // The only GitHub repository id the public scope may bind. Empty: none.
        PUBLIC_SCENARIO_SOURCE_REPOSITORY_ID: bindings.text(local ? "" : "1305773952"),
        // The refs of the scenario-publish workflow the source card shows a
        // repository to call: for a source whose images the builder builds, and
        // for one whose pipeline builds them, which needs version 2. A tag
        // scenario-publish-vN or a commit; the second is version 2's commit
        // until its tag is released. The deploy refuses a ref that does not
        // resolve to a commit on SCENARIO_PUBLISH_WORKFLOW_SHAS.
        SCENARIO_PUBLISH_WORKFLOW_REF: bindings.text("scenario-publish-v1"),
        SCENARIO_PUBLISH_PIPELINE_WORKFLOW_REF: bindings.text(local ? "" : "4eeb320034a0e0cc06a0c2847a0de5265d0bc66e"),
        // Peeled commit SHAs of the released scenario-publish-vN tags,
        // separated by whitespace. Empty: every push upload is refused.
        // 6c83304d is what scenario-publish-v1 resolves to; a73e571c is the
        // commit that last changed the workflow, for a caller that pins it.
        // b72793b3 is version 2, which builds and pushes a repository's images;
        // 635a4d71 is version 2 with a job for each image; 594dd143 is version
        // 2 with an amd64 and then an arm64 job for each image; 4eeb3200 also
        // builds a Talos cluster's images as one set, and the source card names
        // it; ced70f6a also builds `parallel` images at once; 8e629963 also
        // shows the CLI's build and push log in the job log. None has a tag
        // yet, and the ones before them stay for a caller that still pins one.
        SCENARIO_PUBLISH_WORKFLOW_SHAS: bindings.text(local ? "" : [
          "6c83304d76405e8297933e3e6c24044eca19fd75",
          "a73e571caccc35b499fa11e021f4ac6a9546b647",
          "b72793b3d9a51c81b339de8511cd98a00b5c68e4",
          "635a4d711df45f12e7038cb2119d0d1d37089372",
          "594dd143c4f586d106578a0ccb6c2a034b1a30d2",
          "4eeb320034a0e0cc06a0c2847a0de5265d0bc66e",
          "ced70f6a1305a29be1c211c30e07a26ff16a35b0",
          "8e62996391b08ab5d283c22dde31ec039b942e59",
        ].join(" ")),
        // The commits of SCENARIO_PUBLISH_WORKFLOW_SHAS whose image jobs build
        // and push a Talos cluster as one set. Empty: a bundle with a cluster
        // is refused at upload.
        SCENARIO_CLUSTER_WORKFLOW_SHAS: bindings.text(local ? "" : [
          "4eeb320034a0e0cc06a0c2847a0de5265d0bc66e",
          "ced70f6a1305a29be1c211c30e07a26ff16a35b0",
          "8e62996391b08ab5d283c22dde31ec039b942e59",
        ].join(" ")),
        // Public run shares keep their terminal logs next to the run
        // recordings. Local workerd has no jurisdictions, so it is unset there.
        RUN_SHARE_JURISDICTION: local ? undefined : bindings.text("eu"),
        // The public origin of SHARE_LIVE_BUCKET, and its zone for cache purges
        // (with the optional SHARE_LIVE_PURGE_TOKEN secret).
        SHARE_LIVE_ORIGIN: local ? undefined : bindings.text("https://live.intar.dev"),
        CONTROL_PLANE_MAINTENANCE_BYPASS_SECRET: bindings.secret(),
        GITHUB_APP_PRIVATE_KEY: bindings.secret(),
        GITHUB_APP_WEBHOOK_SECRET: bindings.secret(),
        ...(local ? localSecrets : {}),
        // D1 has no supported database-name mutation; the UUID is the stable
        // production identity and must remain paired with its actual name.
        DB: local
          ? bindings.d1({ id: "00000000-0000-4000-8000-000000000001", name: "intar-dev-local" })
          : bindings.d1({ id: "c53ff120-c555-4702-b3a1-eaab44fd76f6", name: "intar-dev-control-plane-v3-20260813-r2" }),
        FLAGS: bindings.flagship({ id: "12f35c20-55f4-47ee-8b31-b3ad202d1f04", dev: { remote: true } }),
        VM_IMAGE_REGISTRY_BUCKET: bindings.r2({ name: "intar-dev-vm-image-registry-20260709", jurisdiction: "eu" }),
        // Public run shares, served to viewers from the CDN by a custom domain
        // (SHARE_LIVE_ORIGIN). Holds only what owners chose to share.
        SHARE_LIVE_BUCKET: bindings.r2({ name: "intar-dev-share-live-20261005", jurisdiction: "eu" }),
        VM_RUN_ARTIFACTS_BUCKET: bindings.r2({ name: "intar-dev-vm-run-artifacts-20260709", jurisdiction: "eu" }),
        STARGATE_ADMIN_SERVICE: local ? undefined : bindings.vpcService({ id: "019cfe24-0643-7f91-baa3-cd890fdb8af4" }),
        // The image registry cleanup worker has no public route, so this
        // binding is the only path to its RPC surface.
        REGISTRY_CLEANUP: bindings.worker({
          worker: local ? "intar-dev-image-registry-cleanup-local" : "intar-dev-image-registry-cleanup",
          exportName: "RegistryCleanup",
        }),
        HOST_RUNTIME: bindings.durableObject({ worker: local ? "intar-dev-local" : "intar-dev", exportName: "HostRuntimeDO" }),
        // One per scenario source binding, named by its scope key.
        SCENARIO_SOURCE: bindings.durableObject({ worker: local ? "intar-dev-local" : "intar-dev", exportName: "ScenarioSourceDO" }),
        // One per public run share, named by its share id in the EU
        // jurisdiction: the share's terminal log, written once, read by every
        // viewer.
        RUN_SHARE: bindings.durableObject({ worker: local ? "intar-dev-local" : "intar-dev", exportName: "RunShareDO" }),
        ACCESS_INVITE_RATE_LIMITER: bindings.rateLimit({ namespace: "88427091", simple: { limit: 20, period: 60 } }),
        // Registry token exchanges per client IP; content reads are not limited.
        REGISTRY_TOKEN_RATE_LIMITER: bindings.rateLimit({ namespace: "88427092", simple: { limit: 30, period: 60 } }),
        // Heliopolis token requests per client IP: one per image a host or the
        // desktop app pulls, so above what a host warming its images sends.
        HELIOPOLIS_TOKEN_RATE_LIMITER: bindings.rateLimit({ namespace: "88427094", simple: { limit: 600, period: 60 } }),
        // Blob, manifest and result calls of one pipeline upload session. An
        // image is a layer per 4 MiB, each a HEAD and a PUT, eight at a time:
        // the limit is above what one push can send, not near it.
        REGISTRY_PIPELINE_RATE_LIMITER: bindings.rateLimit({ namespace: "88427093", simple: { limit: 2000, period: 10 } }),
        ASSETS: bindings.assets(),
      },
      // A change that drops one of these classes must keep its name here as
      // `exports.durableObject({ state: "deleted" })` in the same deploy. That
      // deletes the class's stored objects for good.
      exports: {
        HostRuntimeDO: exports.durableObject({ storage: "sqlite" }),
        ScenarioSourceDO: exports.durableObject({ storage: "sqlite" }),
        RunShareDO: exports.durableObject({ storage: "sqlite" }),
      },
      observability: {
        enabled: true,
        redactQueryString: true,
        logs: { enabled: true, persist: false, headSamplingRate: 1, invocationLogs: true, destinations: ["intar-grafana-logs"] },
        traces: { enabled: true, persist: false, headSamplingRate: 1, destinations: ["intar-grafana-traces"] },
      },
    },
  };
});
