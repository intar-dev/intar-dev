import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";

import react from "@astrojs/react";

import tailwindcss from "@tailwindcss/vite";

import { cleanupWorker } from "./workers/image-registry-cleanup/worker.config";

// `astro dev`, and `astro build --mode development` for a local preview.
const isLocalDevelopment = process.argv.some((arg) => /^(dev|(--mode=)?development)$/.test(arg));

// https://astro.build/config
export default defineConfig({
  devToolbar: { enabled: false },
  adapter: cloudflare({
    imageService: "compile",
    prerenderEnvironment: "node",
    auxiliaryWorkers: [{ config: cleanupWorker(isLocalDevelopment) }],
    persistState: process.env.PLAYWRIGHT_UI !== "1",
    remoteBindings: false,
  }),

  output: "server",

  session: false,

  vite: {
    resolve: {
      // jsonld's Node entry pulls in undici, which workerd cannot load
      // (src/lib/openbadges.ts signs badges with it).
      alias: [{ find: /^jsonld$/, replacement: "jsonld/dist/jsonld.esm.min.js" }],
    },
    define: {
      "import.meta.env.PUBLIC_RELEASE_VERSION": JSON.stringify(process.env.GITHUB_SHA ?? "development"),
    },
    optimizeDeps: {
      // The telemetry page script is outside Astro's client scan entries,
      // which skip .astro files. Found on the first page load instead, it
      // re-bundles every client dependency and in-flight chunk requests 404.
      include: ["@grafana/faro-web-sdk", "@grafana/faro-web-tracing"],
    },
    server: {
      watch: {
        ignored: [
          "**/tests/ui/__screenshots__/**",
          "**/playwright-report/**",
          "**/test-results/**",
        ],
      },
    },
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                // Not "terminal": lucide's Terminal icon gets that chunk name.
                name: "xterm",
                test: /node_modules[\\/]@xterm[\\/]/,
                priority: 30,
              },
            ],
          },
        },
      },
    },
    ssr: {
      optimizeDeps: {
        // Pre-bundle what the first server render needs. A dependency found
        // on that request re-optimizes the bundle and reloads every open page,
        // which fails the first UI test of each worker.
        include: [
          "@better-auth/core/context",
          "@better-auth/oauth-provider",
          "@better-auth/sso",
          "astro/app/manifest",
          "better-auth",
          "better-auth/adapters/drizzle",
          "better-auth/api",
          "better-auth/plugins",
        ],
      },
      external: [
        "node:async_hooks",
        "node:util",
        "node:stream",
        "node:events",
        "node:os",
        "node:path",
        "node:crypto",
        "node:child_process",
        "node:fs",
        "child_process",
        "fs",
      ],
    },

    plugins: [tailwindcss() as any],
  },

  integrations: [react()],
});
