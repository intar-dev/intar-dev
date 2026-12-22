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
    expect(init.headers).toEqual({ "content-type": "application/json", origin: "https://intar.dev" });
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('{"meta":{}}');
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
