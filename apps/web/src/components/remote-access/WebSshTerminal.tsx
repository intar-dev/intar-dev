import "@xterm/xterm/css/xterm.css";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Button } from "@/components/ui/button";
import { InlineFeedback } from "@/components/app/patterns/InlineFeedback";
import { RUN_QUERY } from "@/components/app/run/run-viewport";
import { cn } from "@/lib/utils";
import { TerminalKeyRow } from "./TerminalKeyRow";
import { applyCtrl, arrowSequence, type CtrlState } from "./terminal-keys";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  REPLAY_TERMINAL_COLS,
  REPLAY_TERMINAL_FALLBACK_FONT_FAMILY,
  REPLAY_TERMINAL_FONT_FAMILY,
  REPLAY_TERMINAL_LINE_HEIGHT,
  REPLAY_TERMINAL_ROWS,
  REPLAY_TERMINAL_XTERM_THEME,
  isReplayTerminalFontLoaded,
  loadReplayTerminalFont,
} from "@/lib/replay/config";
import {
  markScenarioRunBootStage,
  startScenarioRunBootBenchmark,
} from "@/lib/scenario-run-performance";
import { shouldSendBenchmarkCommand } from "@/components/app/lib/scenario-terminal-readiness";

interface WebSshTerminalProps {
  vmName: string;
  sessionRequest: {
    url: string;
    body: Record<string, unknown>;
  };
  variant?: "sheet" | "embedded";
  title?: string;
  onClose?: () => void;
  showCloseButton?: boolean;
  bootEvidence?: { runId: string; scenarioId: string } | null;
  /**
   * True when the parent has this shell on screen for the learner. The
   * benchmark command waits for it, because the primary metric counts a
   * terminal the learner can see, not a warm hidden socket.
   */
  visible?: boolean;
  /**
   * Embedded variant only: show the key row (Esc, Tab, Ctrl, arrows, Paste,
   * Hide keyboard) while the on-screen keyboard is up.
   */
  keyRow?: boolean;
  /**
   * Reports the gateway-ready truth of this transport attempt. The parent
   * reveals the shell from this signal instead of waiting for the run
   * projection poll, and clears it on disconnect, error, and unmount.
   */
  onTransportStateChange?: (state: { attempt: number; ready: boolean }) => void;
}

interface VmBrowserTerminalSessionResponse {
  routeUsername: string;
  expiresAt: number;
  generation: string;
  browser: {
    websocketUrl: string;
  };
}

type SessionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "error";

// The connection state in a learner's words; the raw enum never shows.
const STATUS_WORDS: Record<SessionStatus, string> = {
  idle: "Not connected",
  connecting: "Connecting…",
  connected: "Connected",
  disconnected: "Disconnected",
  error: "Connection failed",
};

type TerminalControlMessage =
  | { type: "open"; cols: number; rows: number }
  | { type: "resize"; cols: number; rows: number }
  | { type: "close" };

type TerminalEventMessage =
  /**
   * The only new server frame. The gateway sends it while the route waits for
   * the admin attach; the socket stays open and silently held.
   */
  | { type: "pending"; deadline_ms?: number }
  | { type: "ready" }
  | { type: "exit"; code: number }
  | { type: "error"; message: string };

/**
 * The gateway opens the SSH PTY only after the admin attach. Before that the
 * socket carries no terminal output, so the client keeps the transport up and
 * drops keyboard input instead of buffering it.
 */
type TerminalTargetState = "pending" | "ready";

const SSH_CONNECT_RETRY_ATTEMPTS = 6;
const SSH_CONNECT_RETRY_BASE_MS = 250;
const TERMINAL_MIN_COLS = 20;
const RESIZE_SEND_DEBOUNCE_MS = 200;
const textEncoder = new TextEncoder();

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The gateway's error frame when the route's target did not attach in time. */
const TARGET_TIMEOUT_MESSAGE = "terminal target timeout";

/** The target is not up yet; the caller waits on with a fresh session. */
class TargetNotReadyError extends Error {
  constructor() {
    super(TARGET_TIMEOUT_MESSAGE);
  }
}

function isTransientBootstrapError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("still warming up") ||
    m.includes("not ready") ||
    m.includes("temporarily unavailable") ||
    m.includes("gateway timeout")
  );
}

function isTransientConnectError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("timeout") ||
    m.includes("timed out") ||
    m.includes("temporarily unavailable") ||
    m.includes("connection reset") ||
    m.includes("websocket") ||
    m.includes("closed")
  );
}

export function WebSshTerminal({
  vmName,
  sessionRequest,
  variant = "sheet",
  title: titleOverride,
  onClose,
  showCloseButton = true,
  bootEvidence = null,
  visible = true,
  keyRow = false,
  onTransportStateChange,
}: WebSshTerminalProps) {
  const terminalContainerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitGridRef = useRef<(() => void) | null>(null);
  const websocketRef = useRef<WebSocket | null>(null);
  const connectionGenerationRef = useRef(0);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const resizeSendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markedStagesRef = useRef(new Set<string>());
  const inputObservedRef = useRef(false);
  const benchmarkRef = useRef<
    ReturnType<typeof startScenarioRunBootBenchmark>
  >(null);
  const benchmarkAttemptRef = useRef<number | null>(null);
  // The reporter is called from connection callbacks, which must stay stable.
  // A ref keeps a caller that passes an inline function from changing the
  // identity of connect and restarting the socket on every parent render.
  const transportStateCallbackRef = useRef(onTransportStateChange);
  useEffect(() => {
    transportStateCallbackRef.current = onTransportStateChange;
  }, [onTransportStateChange]);
  const reportTransport = useCallback((attempt: number, ready: boolean) => {
    transportStateCallbackRef.current?.({ attempt, ready });
  }, []);
  // The transport rejects control frames and input before the gateway sends
  // the ready target. This latch keeps keystrokes off the socket while the
  // VM boots, so a typed credential is never buffered.
  const targetStateRef = useRef<TerminalTargetState>("pending");

  const [status, setStatus] = useState<SessionStatus>("idle");
  // The gateway holds the socket until the lab's start-up checks have passed.
  // That wait is the lab starting, not a slow connection, so it gets its own words.
  const [labStarting, setLabStarting] = useState(false);
  const statusWords =
    status === "connecting" && labStarting
      ? "Starting the lab. The terminal opens when it is ready…"
      : STATUS_WORDS[status];
  const [error, setError] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(true);
  // Ctrl on the key row is read by the input path below, which is why it is
  // a ref as well as state: a latched Ctrl must catch the very next keystroke.
  const [ctrl, setCtrl] = useState<CtrlState>("off");
  const ctrlRef = useRef<CtrlState>("off");
  const changeCtrl = useCallback((next: CtrlState) => {
    ctrlRef.current = next;
    setCtrl(next);
  }, []);
  const sendKey = useCallback((sequence: string) => {
    // wasUserInput routes the bytes through onData, the one input path.
    terminalRef.current?.input(sequence, true);
  }, []);
  const pasteFromClipboard = useCallback(() => {
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (text) terminalRef.current?.paste(text);
      })
      .catch(() => {
        // Clipboard access can be refused; typing and long-press paste remain.
      });
  }, []);
  const hideKeyboard = useCallback(() => {
    terminalRef.current?.blur();
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  }, []);

  const title = useMemo(
    () => titleOverride ?? `Web SSH · ${vmName}`,
    [titleOverride, vmName],
  );
  const needsRecovery = status === "disconnected" || status === "error";
  const markTerminalStage = useCallback(
    (stage: string) => {
      if (!bootEvidence || markedStagesRef.current.has(stage)) return;
      markedStagesRef.current.add(stage);
      markScenarioRunBootStage({ ...bootEvidence, stage });
    },
    [bootEvidence],
  );
  const sessionRequestUrl = sessionRequest?.url ?? null;
  const sessionRequestBodyJson = useMemo(() => {
    if (!sessionRequest?.body) {
      return null;
    }

    return JSON.stringify(sessionRequest.body);
  }, [sessionRequest?.body]);

  const closeCurrentSocket = useCallback(() => {
    if (resizeSendTimerRef.current !== null) {
      clearTimeout(resizeSendTimerRef.current);
      resizeSendTimerRef.current = null;
    }
    const websocket = websocketRef.current;
    websocketRef.current = null;
    if (websocket) {
      try {
        if (websocket.readyState === WebSocket.OPEN) {
          sendTerminalControl(websocket, { type: "close" });
        }
      } catch {
        // ignore
      }
      try {
        websocket.close();
      } catch {
        // ignore
      }
    }
  }, []);

  const disconnect = useCallback(() => {
    // Invalidate callbacks before closing the socket. A delayed close from an
    // old connection must not clear a newer live connection.
    connectionGenerationRef.current += 1;
    closeCurrentSocket();
  }, [closeCurrentSocket]);

  const ensureTerminal = useCallback(() => {
    if (terminalRef.current) {
      return terminalRef.current;
    }

    // 13px on phones buys about four columns at 390px; 14px from bp-md.
    const typeQuery = window.matchMedia(RUN_QUERY.terminalType);
    // 120x30 is only the pre-fit fallback; the grid reflows to the container
    // and every change is forwarded to the PTY as a resize control frame.
    const terminal = new Terminal({
      cols: REPLAY_TERMINAL_COLS,
      rows: REPLAY_TERMINAL_ROWS,
      convertEol: true,
      // xterm's blink is an animation the reduced-motion styles only shorten.
      cursorBlink: !window.matchMedia("(prefers-reduced-motion: reduce)")
        .matches,
      // An unfocused terminal keeps a dimmed block (global.css), not an outline.
      cursorInactiveStyle: "block",
      fontFamily: isReplayTerminalFontLoaded()
        ? REPLAY_TERMINAL_FONT_FAMILY
        : REPLAY_TERMINAL_FALLBACK_FONT_FAMILY,
      fontSize: typeQuery.matches ? 14 : 13,
      lineHeight: REPLAY_TERMINAL_LINE_HEIGHT,
      theme: REPLAY_TERMINAL_XTERM_THEME,
    });

    if (!terminalContainerRef.current) {
      throw new Error("terminal container not available");
    }

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(terminalContainerRef.current);

    terminal.onData((input) => {
      const websocket = websocketRef.current;
      if (
        !websocket ||
        websocket.readyState !== WebSocket.OPEN ||
        targetStateRef.current !== "ready"
      ) {
        return;
      }
      let data = input;
      if (ctrlRef.current !== "off") {
        data = applyCtrl(input);
        // A latched Ctrl covers one key; a locked one stays until tapped.
        if (ctrlRef.current === "latched") changeCtrl("off");
      }
      inputObservedRef.current = true;
      markTerminalStage("terminal-input");
      websocket.send(textEncoder.encode(data));
    });

    terminal.onResize(({ cols, rows }) => {
      if (resizeSendTimerRef.current !== null) {
        clearTimeout(resizeSendTimerRef.current);
      }
      resizeSendTimerRef.current = setTimeout(() => {
        resizeSendTimerRef.current = null;
        const websocket = websocketRef.current;
        if (websocket && websocket.readyState === WebSocket.OPEN) {
          sendTerminalControl(websocket, { type: "resize", cols, rows });
        }
      }, RESIZE_SEND_DEBOUNCE_MS);
    });

    const fitGrid = () => {
      // proposeDimensions() returns undefined for hidden/zero-size containers.
      const dims = fitAddon.proposeDimensions();
      if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) {
        return;
      }
      const cols = Math.max(TERMINAL_MIN_COLS, dims.cols);
      // Never grow the grid past the visible area: a floor on rows would
      // clip the prompt line on short landscape screens.
      const rows = Math.max(1, dims.rows);
      if (cols !== terminal.cols || rows !== terminal.rows) {
        terminal.resize(cols, rows);
      }
    };
    fitGrid();

    const container = terminalContainerRef.current;
    let fitFrame: number | null = null;
    const scheduleFit = () => {
      if (fitFrame !== null) {
        return;
      }
      fitFrame = requestAnimationFrame(() => {
        fitFrame = null;
        fitGrid();
      });
    };
    window.addEventListener("resize", scheduleFit);
    // Crossing bp-md changes the type size, which changes the grid; the
    // existing resize path forwards the new size to the PTY.
    const applyTypeSize = () => {
      terminal.options.fontSize = typeQuery.matches ? 14 : 13;
      scheduleFit();
    };
    typeQuery.addEventListener("change", applyTypeSize);
    const resizeObserver =
      typeof ResizeObserver !== "undefined" && container
        ? new ResizeObserver(scheduleFit)
        : null;
    if (resizeObserver && container) {
      resizeObserver.observe(container);
    }
    resizeCleanupRef.current = () => {
      window.removeEventListener("resize", scheduleFit);
      typeQuery.removeEventListener("change", applyTypeSize);
      resizeObserver?.disconnect();
      if (fitFrame !== null) {
        cancelAnimationFrame(fitFrame);
        fitFrame = null;
      }
    };

    terminalRef.current = terminal;
    fitGridRef.current = fitGrid;
    return terminal;
  }, [changeCtrl, markTerminalStage]);

  const connect = useCallback(async () => {
    const connectionGeneration = connectionGenerationRef.current + 1;
    connectionGenerationRef.current = connectionGeneration;
    targetStateRef.current = "pending";
    // A reconnect must re-measure, so this attempt starts with no benchmark.
    benchmarkRef.current = null;
    benchmarkAttemptRef.current = null;
    reportTransport(connectionGeneration, false);
    setError(null);
    setLabStarting(false);
    setStatus("connecting");

    try {
      const fontLoad = loadReplayTerminalFont();

      const connectedTerminal = ensureTerminal();
      connectedTerminal.clear();
      void fontLoad
        .then((loaded) => {
          if (
            !loaded ||
            connectionGenerationRef.current !== connectionGeneration ||
            terminalRef.current !== connectedTerminal
          ) {
            return;
          }
          markTerminalStage("terminal-font");
          connectedTerminal.options.fontFamily = REPLAY_TERMINAL_FONT_FAMILY;
          fitGridRef.current?.();
          const websocket = websocketRef.current;
          if (websocket?.readyState === WebSocket.OPEN) {
            sendTerminalControl(websocket, {
              type: "resize",
              cols: connectedTerminal.cols,
              rows: connectedTerminal.rows,
            });
          }
        })
        .catch(() => {
          // Font loading is best effort and cannot affect the SSH session.
        });

      // The generation was invalidated before the old socket is closed, so
      // its delayed close callback cannot overwrite this attempt.
      closeCurrentSocket();
      // Fit before the websocket dance so `open` carries the real grid.
      fitGridRef.current?.();

      const openSocket = (sessionBundle: VmBrowserTerminalSessionResponse) =>
        connectBrowserTerminalWithRetries({
        session: sessionBundle,
        terminal: connectedTerminal,
        isCurrent: () =>
          connectionGenerationRef.current === connectionGeneration,
        onWebSocketCreated: (websocket) => {
          // Own the socket before it is ready so a cancel, a page hide, or an
          // unmount still closes a socket that is waiting for its target.
          if (connectionGenerationRef.current !== connectionGeneration) {
            websocket.close();
            return;
          }
          websocketRef.current = websocket;
        },
        onWebSocketOpen: () => {
          if (connectionGenerationRef.current !== connectionGeneration) return;
          markTerminalStage("terminal-websocket-open");
        },
        onTargetState: (state) => {
          if (connectionGenerationRef.current !== connectionGeneration) return;
          targetStateRef.current = state;
          setLabStarting(state === "pending");
          if (state === "ready") {
            markTerminalStage("terminal-target-ready");
          }
        },
        onRemoteClose: () => {
          if (connectionGenerationRef.current !== connectionGeneration) return;
          targetStateRef.current = "pending";
          websocketRef.current = null;
          reportTransport(connectionGeneration, false);
          setStatus("disconnected");
        },
        onRemoteError: (message) => {
          if (connectionGenerationRef.current !== connectionGeneration) return;
          targetStateRef.current = "pending";
          websocketRef.current = null;
          reportTransport(connectionGeneration, false);
          setError(message);
          setStatus("error");
        },
        onOutput: (payload) => {
          benchmarkRef.current?.observe(payload);
          markTerminalStage("terminal-first-output");
          if (inputObservedRef.current) {
            // This records visible byte responsiveness only. A benchmark must
            // verify a unique remote command result before calling it success.
            markTerminalStage("terminal-input-output");
          }
        },
      });

      let websocket: WebSocket | null = null;
      while (!websocket) {
        markTerminalStage("terminal-session-request");
        const sessionBundle = await createSessionWithRetries({
          sessionRequestBodyJson,
          sessionRequestUrl,
        });
        if (connectionGenerationRef.current !== connectionGeneration) return;
        markTerminalStage("terminal-session");
        try {
          websocket = await openSocket(sessionBundle);
        } catch (openError) {
          // A machine that waits on others, such as a Talos cluster's
          // management machine, can outlast the gateway's attach wait. It is
          // still starting: wait on with a fresh session. The session request
          // refuses once the run ends or fails.
          if (!(openError instanceof TargetNotReadyError)) throw openError;
          if (connectionGenerationRef.current !== connectionGeneration) return;
          setLabStarting(true);
        }
      }
      if (connectionGenerationRef.current !== connectionGeneration) {
        websocket.close();
        return;
      }
      websocketRef.current = websocket;

      fitGridRef.current?.();
      // Cover a container resize during the connect window; server-side this
      // is an idempotent SIGWINCH.
      sendTerminalControl(websocket, {
        type: "resize",
        cols: connectedTerminal.cols,
        rows: connectedTerminal.rows,
      });
      setStatus("connected");
      markTerminalStage("terminal-connected");
      // The gateway owns the truth that the shell works. The parent reveals
      // from this signal; the benchmark effect below waits for that reveal.
      reportTransport(connectionGeneration, true);
    } catch (connectError) {
      if (connectionGenerationRef.current !== connectionGeneration) return;
      closeCurrentSocket();
      const message =
        connectError instanceof Error
          ? connectError.message
          : "failed to establish terminal session";
      setError(message);
      setStatus("error");
    }
  }, [
    bootEvidence,
    vmName,
    closeCurrentSocket,
    ensureTerminal,
    markTerminalStage,
    reportTransport,
    sessionRequestBodyJson,
    sessionRequestUrl,
  ]);

  const closeTerminal = useCallback(() => {
    disconnect();
    // Let the dialog commit its closed state before the parent removes it so
    // Base UI can restore focus to the element that opened the terminal.
    window.setTimeout(() => onClose?.(), 0);
  }, [disconnect, onClose]);

  useEffect(() => {
    void connect();

    return () => {
      disconnect();
      // A superseded or unmounted transport is not a usable terminal.
      reportTransport(connectionGenerationRef.current, false);
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      terminalRef.current?.dispose();
      terminalRef.current = null;
      fitGridRef.current = null;
    };
  }, [connect, disconnect]);

  /**
   * Sends the one benchmark command that proves a usable terminal.
   *
   * The primary interval is Start click to nonce round trip, and it is never
   * reset: the reveal does not restart the clock, it only decides when the
   * command may be sent. This effect is therefore a gate on the command, not
   * a second start boundary.
   *
   * The command may only leave the client when the gateway handshake is
   * current AND the learner can see the shell. The reveal commits first, then
   * one animation frame later the grid is fitted to the real visible box and
   * the command is sent, so the interval ends on a terminal the learner could
   * use. A hidden warm socket never ends the measurement.
   */
  useEffect(() => {
    if (!bootEvidence) return;
    const attempt = connectionGenerationRef.current;
    const websocket = websocketRef.current;
    if (
      !shouldSendBenchmarkCommand({
        gatewayReady: status === "connected",
        terminalVisible: visible,
        connectionCurrent: Boolean(
          websocket && websocket.readyState === WebSocket.OPEN,
        ),
        commandAlreadySent: benchmarkAttemptRef.current === attempt,
      })
    ) {
      return;
    }

    const frame = requestAnimationFrame(() => {
      if (connectionGenerationRef.current !== attempt) return;
      const live = websocketRef.current;
      if (!live || live.readyState !== WebSocket.OPEN) return;
      if (benchmarkAttemptRef.current === attempt) return;
      // The container is on screen, so this is the real geometry: fit before
      // the clock starts instead of measuring the pre-fit fallback grid. The
      // font load must never gate this.
      fitGridRef.current?.();
      // Take focus only when nothing else holds it: a learner who moved to
      // the back link or the guidance while the VM booted keeps their place.
      // An element around the terminal does not count: in-app navigation
      // focuses the page's main region, so every started run arrives there.
      const active = document.activeElement;
      if (!active || active.contains(terminalContainerRef.current)) {
        terminalRef.current?.focus();
      }
      markTerminalStage("terminal-visible");
      const benchmark = startScenarioRunBootBenchmark({
        ...bootEvidence,
        vmName,
        isCurrent: () => connectionGenerationRef.current === attempt,
      });
      if (!benchmark) return;
      benchmarkRef.current = benchmark;
      benchmarkAttemptRef.current = attempt;
      live.send(textEncoder.encode(benchmark.command));
    });
    return () => cancelAnimationFrame(frame);
  }, [bootEvidence, markTerminalStage, status, visible, vmName]);

  if (variant === "embedded") {
    return (
      <div
        data-terminal-status={status}
        data-run-terminal
        // The terminal is always dark: its edge is a terminal colour and
        // warms toward the brand while it has focus or the keyboard is up.
        className="flex h-full min-h-0 w-full max-w-full flex-col overflow-hidden rounded-xl border border-terminal-border bg-terminal-background text-terminal-foreground transition-[border-color] duration-(--duration-fast) ease-standard focus-within:border-[color-mix(in_oklab,var(--terminal-brand)_55%,var(--terminal-border))] group-data-[kb]/run:border-[color-mix(in_oklab,var(--terminal-brand)_55%,var(--terminal-border))]"
      >
        {/* The machine is named by the region and the shell prompt, so this
            strip shows only while the connection needs attention. It stays
            in the DOM as the transport live region. */}
        <div
          className={
            status === "connected" && !showCloseButton
              ? "sr-only"
              : "terminal-surface flex shrink-0 items-center justify-between gap-3 border-b px-3 py-1.5"
          }
        >
          <div className="flex min-w-0 items-center gap-2">
            {status === "connected" ? null : (
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  needsRecovery ? "bg-terminal-destructive" : "bg-terminal-warning",
                )}
              />
            )}
            <p
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className={
                status === "connected" ? "sr-only" : "text-xs text-terminal-muted"
              }
            >
              Terminal status: {statusWords}
            </p>
          </div>
          {showCloseButton ? (
            <Button size="sm" variant="outline" onClick={closeTerminal}>
              Close
            </Button>
          ) : null}
        </div>

        <div className="min-h-0 flex-1 bg-terminal-background py-2 pr-2 pl-3 short:py-1">
          <div className="relative h-full w-full">
            <div
              ref={terminalContainerRef}
              className="absolute inset-0 overflow-hidden"
            />
          </div>
        </div>

        {keyRow ? (
          <TerminalKeyRow
            ctrl={ctrl}
            onCtrlChange={changeCtrl}
            onKey={sendKey}
            onArrow={(arrow) =>
              sendKey(
                arrowSequence(
                  arrow,
                  terminalRef.current?.modes.applicationCursorKeysMode ?? false,
                ),
              )
            }
            onPaste={pasteFromClipboard}
            onHide={hideKeyboard}
          />
        ) : null}

        {needsRecovery ? (
          <TerminalRecoveryNotice
            error={error}
            terminal
            onReconnect={() => {
              void connect();
            }}
          />
        ) : null}
      </div>
    );
  }

  // A tool, not a decision: it opens as a side sheet beside the page (the
  // full width on a phone), never as a centred dialog.
  return (
    <Sheet
      open={sheetOpen}
      onOpenChange={(open) => {
        setSheetOpen(open);
        if (!open) closeTerminal();
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        data-terminal-status={status}
        data-web-ssh-sheet
        className="gap-0 overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-[min(72rem,calc(100%-3rem))] sm:data-[side=right]:rounded-l-2xl"
      >
        <div className="flex flex-col gap-3 border-b px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            {/* A title wraps; it is never cut off. */}
            <SheetTitle className="text-card-title text-balance [overflow-wrap:anywhere]">
              {title}
            </SheetTitle>
            <SheetDescription
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className={
                status === "connected"
                  ? "sr-only"
                  : "text-xs text-muted-foreground"
              }
            >
              Terminal status: {statusWords}
            </SheetDescription>
          </div>
          <div className="flex items-center gap-2">
            {status === "connected" ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void connect();
                }}
              >
                Reconnect
              </Button>
            ) : null}
            {showCloseButton ? (
              <SheetClose render={<Button size="sm" variant="outline" />}>
                Close
              </SheetClose>
            ) : null}
          </div>
        </div>

        <div className="min-h-0 flex-1 bg-terminal-background py-2 pr-2 pl-3 [@media(max-height:500px)]:py-1">
          <div className="relative h-full w-full">
            <div
              ref={terminalContainerRef}
              className="absolute inset-0 overflow-hidden"
            />
          </div>
        </div>

        {needsRecovery ? (
          <TerminalRecoveryNotice
            error={error}
            onReconnect={() => {
              void connect();
            }}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function TerminalRecoveryNotice({
  error,
  terminal = false,
  onReconnect,
}: {
  error: string | null;
  /** The embedded frame is always dark, so its notice speaks in terminal colours. */
  terminal?: boolean;
  onReconnect: () => void;
}) {
  const hasError = error !== null;

  return (
    <div
      className={cn(
        "flex shrink-0 flex-col gap-3 border-t px-4 py-3 sm:flex-row sm:items-center sm:justify-between",
        terminal && "terminal-surface",
      )}
    >
      {/* Two elements, one per state, so the alert mounts fresh and is
          announced; a node that changes its role is not re-announced. */}
      {hasError ? (
        <InlineFeedback
          key="error"
          tone="error"
          {...(terminal ? { className: "text-terminal-destructive" } : {})}
        >
          Connection lost. Reconnect to try again.
        </InlineFeedback>
      ) : (
        <p
          key="ended"
          role="status"
          className={cn(
            "text-support",
            terminal ? "text-terminal-muted" : "text-muted-foreground",
          )}
        >
          The terminal session ended. Reconnect to continue.
        </p>
      )}
      <Button
        size="sm"
        variant="outline"
        className="w-full shrink-0 sm:w-auto"
        onClick={onReconnect}
      >
        Reconnect terminal
      </Button>
    </div>
  );
}

async function createSessionWithRetries(input: {
  sessionRequestBodyJson: string | null;
  sessionRequestUrl: string | null;
}): Promise<VmBrowserTerminalSessionResponse> {
  let lastError = "unknown error";

  for (let attempt = 1; attempt <= SSH_CONNECT_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const sessionUrl = input.sessionRequestUrl;
      const sessionBody =
        input.sessionRequestBodyJson !== null
          ? (JSON.parse(input.sessionRequestBodyJson) as Record<string, unknown>)
          : null;
      if (!sessionUrl || !sessionBody) {
        throw new Error("terminal session request is not configured");
      }
      const response = await fetch(sessionUrl, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...sessionBody,
          mode: "browser",
        }),
      });

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(
          body?.error ?? `session bootstrap failed (${response.status})`,
        );
      }

      const session = (await response.json()) as VmBrowserTerminalSessionResponse;
      if (
        typeof session.routeUsername !== "string" ||
        typeof session.expiresAt !== "number" ||
        typeof session.browser?.websocketUrl !== "string"
      ) {
        throw new Error("session bootstrap returned an invalid payload");
      }
      return session;
    } catch (error) {
      lastError = toErrorMessage(error);
      if (
        !isTransientBootstrapError(lastError) ||
        attempt === SSH_CONNECT_RETRY_ATTEMPTS
      ) {
        throw new Error(`session bootstrap failed: ${lastError}`);
      }

      const backoffMs = SSH_CONNECT_RETRY_BASE_MS * Math.pow(2, attempt - 1);
      await sleep(Math.min(backoffMs, 5_000));
    }
  }

  throw new Error(`session bootstrap failed: ${lastError}`);
}

async function connectBrowserTerminalWithRetries(input: {
  session: VmBrowserTerminalSessionResponse;
  terminal: Terminal;
  isCurrent: () => boolean;
  onWebSocketCreated: (websocket: WebSocket) => void;
  onWebSocketOpen: () => void;
  onTargetState: (state: TerminalTargetState) => void;
  onRemoteClose: () => void;
  onRemoteError: (message: string) => void;
  onOutput: (payload: Uint8Array) => void;
}): Promise<WebSocket> {
  let lastError = "unknown error";

  for (let attempt = 1; attempt <= SSH_CONNECT_RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await connectBrowserTerminal(input);
    } catch (error) {
      lastError = toErrorMessage(error);
      if (lastError === TARGET_TIMEOUT_MESSAGE) {
        throw new TargetNotReadyError();
      }
      if (
        !isTransientConnectError(lastError) ||
        attempt === SSH_CONNECT_RETRY_ATTEMPTS
      ) {
        throw new Error(`terminal connection failed: ${lastError}`);
      }

      const backoffMs = SSH_CONNECT_RETRY_BASE_MS * Math.pow(2, attempt - 1);
      await sleep(Math.min(backoffMs, 5_000));
    }
  }

  throw new Error(`terminal connection failed: ${lastError}`);
}

async function connectBrowserTerminal(input: {
  session: VmBrowserTerminalSessionResponse;
  terminal: Terminal;
  isCurrent: () => boolean;
  onWebSocketCreated: (websocket: WebSocket) => void;
  onWebSocketOpen: () => void;
  onTargetState: (state: TerminalTargetState) => void;
  onRemoteClose: () => void;
  onRemoteError: (message: string) => void;
  onOutput: (payload: Uint8Array) => void;
}): Promise<WebSocket> {
  const websocket = new WebSocket(input.session.browser.websocketUrl);
  websocket.binaryType = "arraybuffer";
  input.onWebSocketCreated(websocket);
  await waitForWebSocketOpen(websocket);

  try {
    input.onWebSocketOpen();
    const target = new Promise<void>((resolve, reject) => {
      let resolved = false;
      let terminalEnded = false;

      const handleMessage = (event: MessageEvent) => {
        if (typeof event.data === "string") {
          const control = parseTerminalEvent(event.data);
          if (!control) {
            return;
          }
          switch (control.type) {
            case "pending":
              // The route has no target yet and the gateway holds the open
              // frame. Nothing is written to the terminal and no input is
              // sent until the ready frame arrives.
              input.onTargetState("pending");
              return;
            case "ready":
              input.onTargetState("ready");
              resolved = true;
              resolve();
              return;
            case "exit":
              if (!terminalEnded) {
                terminalEnded = true;
                input.onRemoteClose();
              }
              try {
                websocket.close();
              } catch {
                // ignore
              }
              return;
            case "error":
              if (!resolved) {
                terminalEnded = true;
                reject(new Error(control.message));
              } else if (!terminalEnded) {
                terminalEnded = true;
                input.onRemoteError(control.message);
              }
              try {
                websocket.close();
              } catch {
                // ignore
              }
              return;
          }
        }

        if (event.data instanceof ArrayBuffer && input.isCurrent()) {
          input.onOutput(new Uint8Array(event.data));
          input.terminal.write(decodeTerminalOutput(event.data));
        }
      };

      const handleClose = () => {
        if (!resolved) {
          reject(new Error("websocket closed before terminal opened"));
        } else if (!terminalEnded) {
          terminalEnded = true;
          input.onRemoteClose();
        }
      };

      const handleError = () => {
        if (!resolved) {
          reject(new Error("websocket connection failed"));
        }
      };

      websocket.addEventListener("message", handleMessage);
      websocket.addEventListener("close", handleClose, { once: true });
      websocket.addEventListener("error", handleError, { once: true });
    });

    sendTerminalControl(websocket, {
      type: "open",
      cols: input.terminal.cols,
      rows: input.terminal.rows,
    });
    await target;
    return websocket;
  } catch (error) {
    try {
      websocket.close();
    } catch {
      // ignore
    }
    throw error;
  }
}

function parseTerminalEvent(raw: string): TerminalEventMessage | null {
  try {
    const parsed = JSON.parse(raw) as TerminalEventMessage;
    if (parsed?.type === "ready") {
      return parsed;
    }
    if (parsed?.type === "pending") {
      return parsed;
    }
    if (parsed?.type === "exit" && typeof parsed.code === "number") {
      return parsed;
    }
    if (parsed?.type === "error" && typeof parsed.message === "string") {
      return parsed;
    }
  } catch {
    // ignore malformed control frames
  }
  return null;
}

function sendTerminalControl(
  websocket: WebSocket,
  message: TerminalControlMessage,
): void {
  if (websocket.readyState !== WebSocket.OPEN) {
    return;
  }
  websocket.send(JSON.stringify(message));
}

function waitForWebSocketOpen(websocket: WebSocket): Promise<void> {
  if (websocket.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const handleOpen = () => {
      cleanup();
      resolve();
    };
    const handleError = () => {
      cleanup();
      reject(new Error("websocket connection failed"));
    };
    const handleClose = () => {
      cleanup();
      reject(new Error("websocket closed before terminal session opened"));
    };
    const cleanup = () => {
      websocket.removeEventListener("open", handleOpen);
      websocket.removeEventListener("error", handleError);
      websocket.removeEventListener("close", handleClose);
    };

    websocket.addEventListener("open", handleOpen);
    websocket.addEventListener("error", handleError);
    websocket.addEventListener("close", handleClose);
  });
}

function decodeTerminalOutput(data: ArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(data));
}
