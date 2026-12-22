import { afterEach, describe, expect, it, vi } from "vitest";
import { FARO_COLLECTOR_URL, POST } from "./telemetry";

const post = (origin: string) =>
  POST({
    request: new Request(`${origin}/api/telemetry`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.7",
        "x-forwarded-for": "203.0.113.7",
        "user-agent": "visitor-browser",
        cookie: "session=secret",
      },
      body: '{"meta":{}}',
    }),
  } as never);

describe("telemetry relay", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("forwards only the body, never the visitor's IP, agent or cookies", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await post("https://intar.dev");

    expect(response.status).toBe(204);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(FARO_COLLECTOR_URL);
    expect(init.headers).toEqual({
      "content-type": "application/json",
      origin: "https://intar.dev",
      "x-faro-session-id": expect.any(String),
    });
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('{"meta":{}}');
  });

  it("gives every report its own session ID, so reports cannot be linked", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);

    await post("https://intar.dev");
    await post("https://intar.dev");

    const ids = fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("x-faro-session-id"));
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBeTruthy();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("logs a report the collector rejects", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("missing header", { status: 400 })));

    const response = await post("https://intar.dev");

    expect(response.status).toBe(400);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ message: "browser telemetry rejected", status: 400 }));
  });

  it("passes the collector's rate limit back to the browser", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "30" } })));

    const response = await post("https://intar.dev");

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
  });

  it("gives up on a collector that does not answer", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) =>
      init.signal?.aborted ? Promise.reject(init.signal.reason) : new Promise(() => {}));

    const response = await post("https://intar.dev");

    expect(response.status).toBe(502);
    expect(timeout).toHaveBeenCalledWith(5_000);
  });

  it("sends nothing outside production", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await post("http://127.0.0.1:4330");

    expect(response.status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
