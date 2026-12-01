import { ErrorsInstrumentation, WebVitalsInstrumentation, initializeFaro } from "@grafana/faro-web-sdk";
import { TracingInstrumentation } from "@grafana/faro-web-tracing";
import { sanitizeBrowserTelemetry } from "./browser-telemetry-privacy";
import { BlockableFetchTransport } from "./browser-telemetry-transport";

/**
 * Reports go to the Worker's relay, never straight to Grafana, and session
 * tracking is off, so nothing is stored in the browser (see /privacy).
 */
export function initializeBrowserTelemetry() {
  if (location.origin !== "https://intar.dev") return;
  try {
    const faro = initializeFaro({
      transports: [new BlockableFetchTransport({ url: "/api/telemetry" })],
      app: { name: "intar-web", version: import.meta.env.PUBLIC_RELEASE_VERSION || "development", environment: "production" },
      sessionTracking: { enabled: false },
      beforeSend: sanitizeBrowserTelemetry,
      instrumentations: [
        new ErrorsInstrumentation(), new WebVitalsInstrumentation(),
        new TracingInstrumentation({
          omitTraceContextForUnsampledSessions: true,
          instrumentationOptions: { propagateTraceHeaderCorsUrls: [] },
        }),
      ],
    });
    // Existing boot marks contain only stage times and correlation IDs.
    const stages = new Set(["start-click", "start-request", "start-accepted", "status-ready", "terminal-module", "terminal-font", "terminal-session-request", "terminal-session", "terminal-websocket-open", "terminal-connected", "terminal-visible", "terminal-first-output", "terminal-input", "terminal-input-output"]);
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const stage = entry.name.replace(/^intar:vm-boot:/u, "");
        const detail = (entry as PerformanceMark).detail;
        if (!entry.name.startsWith("intar:vm-boot:") || !stages.has(stage) || !detail) continue;
        const duration = detail.unixMs - detail.startUnixMs;
        if (Number.isFinite(duration) && duration >= 0 && duration < 3_600_000) {
          faro.api.pushMeasurement({ type: "vm_boot", values: { [stage]: duration } });
          if (typeof detail.runId === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(detail.runId)) {
            const tracer = faro.api.getOTEL()?.trace.getTracer("intar-web");
            const span = tracer?.startSpan("browser.vm_boot_stage", {
              startTime: new Date(detail.startUnixMs),
              attributes: { "intar.run.id": detail.runId, "intar.stage": stage },
            });
            span?.end(new Date(detail.unixMs));
          }
        }
      }
    });
    observer.observe({ type: "mark", buffered: true });
  } catch { /* Telemetry must not stop application or terminal startup. */ }
}
