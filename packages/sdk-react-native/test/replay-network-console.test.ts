import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeModuleBag } from "../src/deviceInfo.js";

const native = vi.hoisted(() => ({ bag: {} as Record<string, unknown> }));
vi.mock("../src/deviceInfo.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/deviceInfo.js")>();
  return { ...actual, loadNativeModules: () => native.bag as NativeModuleBag };
});

import { CohorlyClient } from "../src/client.js";
import { teardownExceptionCapture } from "../src/exceptions/handlers.js";
import { replayConfigKey } from "../src/replay/remote-config.js";
import type { CohorlyOptions } from "../src/types.js";
import { FakeStorage } from "./helpers.js";
import {
  advance,
  fakeAppState,
  fakeReplayModule,
  full,
  meta,
  type ReplayRequest,
  type RrEvent,
  replayFetch,
  settle,
  touch,
  useClock,
} from "./replay-helpers.js";

const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
const API = "http://localhost:4000";
const g = globalThis as Record<string, unknown>;
const realFetch = globalThis.fetch;
const clients: CohorlyClient[] = [];
const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug", "trace", "table", "group", "assert"] as const;

/** React Native's XMLHttpRequest as far as the SDK sees it: open/send and EventTarget listeners. */
class FakeXhr {
  static sent: FakeXhr[] = [];
  status = 0;
  method = "";
  url = "";
  private listeners = new Map<string, Set<() => void>>();
  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  send(_body?: unknown): void {
    FakeXhr.sent.push(this);
  }
  addEventListener(type: string, listener: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  respond(status: number): void {
    this.status = status;
    this.emit("load");
    this.emit("loadend");
  }
  emit(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
}
const xhrOpen = FakeXhr.prototype.open;
const xhrSend = FakeXhr.prototype.send;

/** The app's network: each fetch waits until the test answers it. */
function appNetwork() {
  const calls: {
    url: string;
    resolve(status: number): void;
    resolveWith(value: unknown): void;
    reject(err: unknown): void;
  }[] = [];
  const fetch = vi.fn(
    (input: unknown, _init?: unknown) =>
      new Promise<Response>((resolve, reject) => {
        calls.push({
          url: String(input),
          resolve: (status) => resolve(new Response(null, { status })),
          resolveWith: (value) => resolve(value as Response),
          reject,
        });
      }),
  );
  return { fetch, calls, last: () => calls[calls.length - 1] };
}

/** The whatwg-fetch polyfill React Native ships: fetch() opens and sends an XHR synchronously. */
function xhrFetch(input: string, init?: { method?: string }): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new (g.XMLHttpRequest as typeof FakeXhr)();
    xhr.open(init?.method ?? "GET", input);
    xhr.addEventListener("load", () => resolve({ status: xhr.status }));
    xhr.addEventListener("error", () => reject(new TypeError("Network request failed")));
    xhr.send();
  });
}

function openXhr(method: string, url: string): FakeXhr {
  const xhr = new (g.XMLHttpRequest as typeof FakeXhr)();
  xhr.open(method, url);
  xhr.send();
  return xhr;
}

beforeEach(() => {
  useClock(T0);
  vi.spyOn(performance, "now").mockImplementation(() => Date.now());
  for (const method of CONSOLE_METHODS) vi.spyOn(console, method).mockImplementation(() => {});
  FakeXhr.sent = [];
  FakeXhr.prototype.open = xhrOpen;
  FakeXhr.prototype.send = xhrSend;
  g.XMLHttpRequest = FakeXhr;
});

afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
  teardownExceptionCapture();
  globalThis.fetch = realFetch;
  delete g.XMLHttpRequest;
  vi.useRealTimers();
  vi.restoreAllMocks();
  native.bag = {};
});

function link(replay = fakeReplayModule()) {
  native.bag = { rn: { NativeModules: { CohorlyReactNativeReplay: replay.mod } } };
  return replay;
}

async function makeClient(options: Partial<CohorlyOptions> = {}) {
  const net = replayFetch();
  const client = new CohorlyClient({
    apiHost: API,
    token: "proj_test",
    fetch: net.fetchImpl,
    flushInterval: 600_000,
    flushAt: 1000,
    loadFeatureFlags: false,
    platformInfo: { os: "iOS" },
    appState: fakeAppState(),
    sessionReplay: { sampleRate: 1 },
    storage: new FakeStorage(),
    ...options,
  });
  clients.push(client);
  await client.ready;
  await client.exceptionsReady;
  await settle();
  return { client, ...net };
}

const customs = (replays: ReplayRequest[], tag: string) =>
  replays
    .flatMap((r) => r.body.events)
    .filter((e: RrEvent) => e.type === 5 && (e.data as { tag?: unknown } | undefined)?.tag === tag);
const payloads = (replays: ReplayRequest[], tag: string) =>
  customs(replays, tag).map((e) => (e.data as { payload: Record<string, unknown> }).payload);
const tagOf = (e: RrEvent) => (e.data as { tag?: string } | undefined)?.tag;
const console$ = (message: string, at: number, level = "warn"): RrEvent => ({
  type: 5,
  timestamp: at,
  data: { tag: "$console", payload: { level, message } },
});

/** The fetch breadcrumbs of the `$exception` events the client sent to /track. */
const fetchCrumbs = (tracked: { event: string; properties: Record<string, unknown> }[]) =>
  tracked
    .filter((e) => e.event === "$exception")
    .flatMap((e) => (e.properties.$exception_breadcrumbs ?? []) as Record<string, unknown>[])
    .filter((c) => c.category === "fetch")
    .map((c) => c.message);

describe("$network", () => {
  it("records each app fetch and XMLHttpRequest once, in the replay chunk, with method, URL without query or fragment, status and duration only", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));

    const ok = globalThis.fetch("https://api.example.com/v1/cart?token=s3cr3t#frag", {
      method: "post",
      headers: { authorization: "Bearer s3cr3t" },
      body: '{"card":"4111"}',
    });
    vi.setSystemTime(T0 + 250);
    app.last().resolve(201);
    await ok;

    const failed = globalThis.fetch("https://api.example.com/offline").catch(() => "rejected");
    vi.setSystemTime(T0 + 400);
    app.last().reject(new TypeError("Network request failed"));
    expect(await failed).toBe("rejected");

    const xhr = openXhr("get", "https://api.example.com/v1/orders?page=2#top");
    vi.setSystemTime(T0 + 900);
    xhr.respond(500);
    const broken = openXhr("PUT", "https://api.example.com/v1/profile");
    vi.setSystemTime(T0 + 1000);
    broken.emit("error");
    const aborted = openXhr("GET", "https://api.example.com/v1/aborted");
    aborted.emit("abort");

    await advance(5000);
    expect(replays).toHaveLength(1);
    const network = (method: string, url: string, status: number, duration: number, at: number) => ({
      type: 5,
      timestamp: at,
      data: { tag: "$network", payload: { method, url, status, duration_ms: duration } },
    });
    expect(replays[0].body.events).toEqual([
      meta(T0),
      full(T0),
      network("POST", "https://api.example.com/v1/cart", 201, 250, T0 + 250),
      network("GET", "https://api.example.com/offline", 0, 150, T0 + 400),
      network("GET", "https://api.example.com/v1/orders", 500, 500, T0 + 900),
      network("PUT", "https://api.example.com/v1/profile", 0, 100, T0 + 1000),
    ]);
    expect(replays[0].raw).not.toContain("s3cr3t");
    expect(replays[0].raw).not.toContain("4111");
  });

  it("passes the URL without credentials, query or fragment through the app's sanitizeUrl; a sanitizeUrl that throws records an empty URL", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const sanitizeUrl = vi.fn((url: string) => {
      if (url.includes("boom")) throw new Error("bad hook");
      return url.replace(/\/customers\/[^/]+/, "/customers/:id");
    });
    const { replays } = await makeClient({ sanitizeUrl });
    replay.capture(meta(T0), full(T0));

    const named = globalThis.fetch("https://ana:s3nha@api.example.com/customers/maria-souza/orders?ref=mail");
    app.last().resolve(200);
    await named;
    openXhr("GET", "https://api.example.com/boom?x=1").respond(200);
    await advance(5000);

    expect(sanitizeUrl).toHaveBeenCalledWith("https://api.example.com/customers/maria-souza/orders");
    expect(payloads(replays, "$network").map((p) => p.url)).toEqual(["https://api.example.com/customers/:id/orders", ""]);
    expect(replays[0].raw).not.toContain("maria-souza");
    expect(replays[0].raw).not.toContain("s3nha");
  });

  it("records a fetch made by the polyfill on top of XMLHttpRequest once, as the fetch", async () => {
    const replay = link();
    globalThis.fetch = xhrFetch as unknown as typeof fetch;
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));

    const pending = globalThis.fetch("https://api.example.com/v1/cart", { method: "DELETE" });
    expect(FakeXhr.sent).toHaveLength(1);
    FakeXhr.sent[0].respond(204);
    await pending;
    // An XHR the app opens itself afterwards is still recorded.
    openXhr("GET", "https://api.example.com/v1/after").respond(200);
    await advance(5000);

    expect(payloads(replays, "$network").map((p) => [p.method, p.url, p.status])).toEqual([
      ["DELETE", "https://api.example.com/v1/cart", 204],
      ["GET", "https://api.example.com/v1/after", 200],
    ]);
  });

  it("never records the SDK's own requests to apiHost; the app's other requests to that host are recorded", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));

    for (const path of ["/track", "/engage", "/alias", "/flags/evaluate", "/replay", "/replay/config?token=proj_test"]) {
      const request = globalThis.fetch(`${API}${path}`, { method: "POST" });
      app.last().resolve(200);
      await request;
      openXhr("POST", `${API}${path}`).respond(200);
    }
    const own = globalThis.fetch(`${API}/v1/orders`);
    app.last().resolve(200);
    await own;
    await advance(5000);

    expect(payloads(replays, "$network").map((p) => p.url)).toEqual([`${API}/v1/orders`]);
  });

  /** The app's fetch: settled by the test, directly or through the XHRs of the polyfill. */
  const fetchKinds = [
    {
      kind: "plain fetch",
      install: () => {
        const app = appNetwork();
        globalThis.fetch = app.fetch as unknown as typeof fetch;
        return { urls: () => app.calls.map((c) => c.url), answerAll: () => app.calls.forEach((c) => c.resolve(200)) };
      },
    },
    {
      kind: "fetch polyfilled over XMLHttpRequest",
      install: () => {
        globalThis.fetch = xhrFetch as unknown as typeof fetch;
        return { urls: () => FakeXhr.sent.map((x) => x.url), answerAll: () => FakeXhr.sent.forEach((x) => x.respond(200)) };
      },
    },
  ];

  it.each(fetchKinds)(
    "with a $kind, a second client on another apiHost sends through the original fetch, never into the first one's recording",
    async ({ install }) => {
      const replay = link();
      const app = install();
      const { replays } = await makeClient();
      replay.capture(meta(T0), full(T0));
      const wrapped = globalThis.fetch;

      const other = new CohorlyClient({
        apiHost: "https://other.example",
        token: "proj_other",
        flushInterval: 600_000,
        loadFeatureFlags: false,
        storage: new FakeStorage(),
      });
      clients.push(other);
      await other.ready;
      other.track("E");
      const flushed = other.flush();
      await settle();
      expect(app.urls()).toContain("https://other.example/track");
      app.answerAll();
      await flushed;
      // The app's own request still goes through the wrapper and is recorded.
      expect(globalThis.fetch).toBe(wrapped);
      const own = globalThis.fetch("https://api.example.com/v1/after");
      app.answerAll();
      await own;
      await advance(5000);

      expect(payloads(replays, "$network").map((p) => p.url)).toEqual(["https://api.example.com/v1/after"]);
    },
  );

  it("reads the URL and method of a Request or a { url, method } object", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));

    const request = globalThis.fetch(new Request("https://api.example.com/v1/cart?id=1", { method: "POST" }));
    app.last().resolve(201);
    await request;
    const like = globalThis.fetch({ url: "https://api.example.com/v1/like", method: "patch" } as unknown as Request);
    app.last().resolve(200);
    await like;
    // init's method wins over the Request's.
    const both = globalThis.fetch(new Request("https://api.example.com/v1/both", { method: "POST" }), { method: "PUT" });
    app.last().resolve(200);
    await both;
    await advance(5000);

    expect(payloads(replays, "$network").map((p) => [p.method, p.url, p.status])).toEqual([
      ["POST", "https://api.example.com/v1/cart", 201],
      ["PATCH", "https://api.example.com/v1/like", 200],
      ["PUT", "https://api.example.com/v1/both", 200],
    ]);
  });

  it("an XMLHttpRequest opened again is one request, the last one; a timeout is status 0; an abort records nothing", async () => {
    const replay = link();
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));

    const reopened = openXhr("GET", "https://api.example.com/v1/first");
    reopened.open("POST", "https://api.example.com/v1/second");
    reopened.send();
    reopened.respond(200);
    const twice = new (g.XMLHttpRequest as typeof FakeXhr)();
    twice.open("GET", "https://api.example.com/v1/unsent");
    twice.open("DELETE", "https://api.example.com/v1/sent");
    twice.send();
    twice.respond(204);
    vi.setSystemTime(T0 + 100);
    const slow = openXhr("GET", "https://api.example.com/v1/slow");
    vi.setSystemTime(T0 + 400);
    slow.emit("timeout");
    openXhr("GET", "https://api.example.com/v1/aborted").emit("abort");
    await advance(5000);

    expect(payloads(replays, "$network")).toEqual([
      { method: "POST", url: "https://api.example.com/v1/second", status: 200, duration_ms: 0 },
      { method: "DELETE", url: "https://api.example.com/v1/sent", status: 204, duration_ms: 0 },
      { method: "GET", url: "https://api.example.com/v1/slow", status: 0, duration_ms: 300 },
    ]);
  });

  it("a fetch that throws synchronously throws the same error to the app and records nothing; later requests still are", async () => {
    const replay = link();
    const boom = new TypeError("bad init");
    globalThis.fetch = (() => {
      throw boom;
    }) as unknown as typeof fetch;
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));

    expect(() => globalThis.fetch("https://api.example.com/v1/cart")).toThrow(boom);
    // Not left inside a fetch: an XHR the app opens itself is its own request.
    openXhr("GET", "https://api.example.com/v1/orders").respond(200);
    await advance(5000);

    expect(payloads(replays, "$network").map((p) => p.url)).toEqual(["https://api.example.com/v1/orders"]);
  });
});

describe("$console", () => {
  it("records log, info, warn and error as { level, message }, scrubbed; never debug, trace, table, group, assert or the SDK's own lines", async () => {
    const replay = link();
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    vi.setSystemTime(T0 + 10);
    console.log("cart", 3, { items: ["a"] });
    console.info("info");
    console.warn("login", { password: "hunter2" });
    console.error(new TypeError("boom"));
    console.debug("debug");
    console.trace("trace");
    console.table([1]);
    console.group("group");
    console.assert(false, "assert");
    console.warn("Cohorly: session replay is off");
    console.warn("[cohorly]", "sanitizeUrl threw");
    await advance(5000);

    const events = customs(replays, "$console");
    expect(events.every((e) => e.timestamp === T0 + 10)).toBe(true);
    const lines = payloads(replays, "$console");
    expect(lines.map((l) => l.level)).toEqual(["log", "info", "warn", "error"]);
    expect(lines[0]).toEqual({ level: "log", message: 'cart 3 {"items":["a"]}' });
    expect(lines[1]).toEqual({ level: "info", message: "info" });
    expect(lines[2].message).toContain("login");
    expect(lines[2].message).not.toContain("hunter2");
    expect(String(lines[3].message).startsWith("TypeError: boom")).toBe(true);
  });

  it("keeps 500 lines a minute, then writes one dropped line when the window closes", async () => {
    const replay = link();
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    for (let i = 0; i < 503; i += 1) console.log(`line ${i}`);
    // The window closes at 60 s; the drain after it carries the dropped line.
    await advance(66_000);

    const lines = payloads(replays, "$console");
    expect(lines).toHaveLength(501);
    expect(lines[499]).toEqual({ level: "log", message: "line 499" });
    expect(lines[500]).toEqual({ level: "warn", message: "", dropped: 3, at: T0 });
  });

  it("writes the dropped line into the recording when it is paused before the window closes", async () => {
    const replay = link();
    const { client, replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    for (let i = 0; i < 504; i += 1) console.log(`line ${i}`);
    vi.setSystemTime(T0 + 2000);
    client.pauseSessionReplay();
    await advance(70_000);

    const lines = payloads(replays, "$console");
    expect(lines).toHaveLength(501);
    expect(lines[500]).toEqual({ level: "warn", message: "", dropped: 4, at: T0 });
  });

  it("a request started before reset() and finished after it is recorded in neither session", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { client, replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    const spanning = globalThis.fetch("https://api.example.com/spanning");
    const spanningXhr = openXhr("GET", "https://api.example.com/spanning-xhr");
    client.reset();
    await settle();
    replay.capture(meta(T0 + 100), full(T0 + 100));
    vi.setSystemTime(T0 + 200);
    app.last().resolve(200);
    await spanning;
    spanningXhr.respond(200);
    openXhr("GET", "https://api.example.com/after").respond(200);
    await advance(5000);

    expect(new Set(replays.map((r) => r.body.session_id)).size).toBe(2);
    expect(payloads(replays, "$network").map((p) => p.url)).toEqual(["https://api.example.com/after"]);
  });

  it("writes the dropped line into the outgoing session when it rotates before the window closes", async () => {
    const replay = link();
    const { client, replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    for (let i = 0; i < 502; i += 1) console.log(`line ${i}`);
    vi.setSystemTime(T0 + 2000);
    client.reset();
    await settle();
    replay.capture(meta(T0 + 2100), full(T0 + 2100));
    await advance(70_000);

    const outgoing = replays.filter((r) => r.body.session_id === replays[0].body.session_id);
    const lines = payloads(outgoing, "$console");
    expect(lines).toHaveLength(501);
    expect(lines[500]).toEqual({ level: "warn", message: "", dropped: 2, at: T0 });
    // The new session never gets it.
    const next = replays.filter((r) => r.body.session_id !== replays[0].body.session_id);
    expect(next.length).toBeGreaterThan(0);
    expect(payloads(next, "$console")).toEqual([]);
  });

  it("always calls the original with the same this and arguments and returns its result, even for a line it drops", async () => {
    const replay = link();
    const original = vi.spyOn(console, "error").mockImplementation(() => "logged" as never);
    const { client } = await makeClient();
    replay.capture(meta(T0), full(T0));
    expect(console.error).not.toBe(original);

    const self = { tag: "caller" };
    const payload = { id: 1 };
    const call = (...args: unknown[]) => (console.error as (...a: unknown[]) => unknown).apply(self, args);
    expect(call("render failed", payload)).toBe("logged");
    expect(call("Cohorly: own line")).toBe("logged");
    for (let i = 0; i < 600; i += 1) call(`flood ${i}`);
    client.pauseSessionReplay();
    await settle();
    expect(call("while paused")).toBe("logged");

    expect(original).toHaveBeenCalledTimes(603);
    expect(original.mock.calls[0]).toEqual(["render failed", payload]);
    expect(original.mock.calls[0][1]).toBe(payload);
    expect(original.mock.contexts.every((ctx) => ctx === self)).toBe(true);
    expect(original.mock.calls[602]).toEqual(["while paused"]);
  });
});

describe("network and console options", () => {
  it("wraps fetch, XMLHttpRequest and console by default and restores them all on stop()", async () => {
    link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const log = console.log;
    const { client } = await makeClient();
    expect(globalThis.fetch).not.toBe(app.fetch);
    expect(FakeXhr.prototype.open).not.toBe(xhrOpen);
    expect(FakeXhr.prototype.send).not.toBe(xhrSend);
    expect(console.log).not.toBe(log);

    client.stop();
    expect(globalThis.fetch).toBe(app.fetch);
    expect(FakeXhr.prototype.open).toBe(xhrOpen);
    expect(FakeXhr.prototype.send).toBe(xhrSend);
    expect(console.log).toBe(log);
  });

  it("network: false and console: false wrap nothing and record nothing", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const before = Object.fromEntries(CONSOLE_METHODS.map((m) => [m, console[m]]));
    const { replays } = await makeClient({ sessionReplay: { sampleRate: 1, network: false, console: false } });
    expect(globalThis.fetch).toBe(app.fetch);
    expect(FakeXhr.prototype.open).toBe(xhrOpen);
    expect(FakeXhr.prototype.send).toBe(xhrSend);
    for (const method of CONSOLE_METHODS) expect(console[method]).toBe(before[method]);

    replay.capture(meta(T0), full(T0));
    const request = globalThis.fetch("https://api.example.com/v1/cart");
    app.last().resolve(200);
    await request;
    openXhr("GET", "https://api.example.com/v1/orders").respond(200);
    console.warn("not recorded");
    await advance(5000);
    expect(replays).toHaveLength(1);
    expect(customs(replays, "$network")).toEqual([]);
    expect(customs(replays, "$console")).toEqual([]);
  });

  it("network: false with captureExceptions: fetch breadcrumbs reach the exception, nothing reaches the replay", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { client, replays, tracked } = await makeClient({
      captureExceptions: true,
      sessionReplay: { sampleRate: 1, network: false },
    });
    expect(FakeXhr.prototype.open).toBe(xhrOpen);
    replay.capture(meta(T0), full(T0));
    const unavailable = globalThis.fetch("https://api.example.com/v1/cart?token=s3cr3t");
    app.last().resolve(503);
    expect((await unavailable).status).toBe(503);
    const offline = globalThis.fetch("https://api.example.com/v1/pay", { method: "POST" });
    app.last().reject(new TypeError("Network request failed"));
    await expect(offline).rejects.toThrow("Network request failed");
    const opaque = globalThis.fetch("https://api.example.com/v1/opaque");
    app.last().resolveWith({ type: "opaque" });
    await opaque;
    client.captureException(new Error("checkout failed"));
    await client.flush();
    await advance(5000);

    expect(fetchCrumbs(tracked)).toEqual([
      "GET https://api.example.com/v1/cart 503",
      "POST https://api.example.com/v1/pay failed",
    ]);
    expect(replays.length).toBeGreaterThan(0);
    expect(customs(replays, "$network")).toEqual([]);
  });

  it("with captureExceptions and network on, one fetch becomes both a $network event and a breadcrumb", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { client, replays, tracked } = await makeClient({ captureExceptions: true });
    replay.capture(meta(T0), full(T0));
    const request = globalThis.fetch("https://api.example.com/v1/cart");
    app.last().resolve(503);
    await request;
    client.captureException(new Error("checkout failed"));
    await client.flush();
    await advance(5000);

    expect(fetchCrumbs(tracked)).toEqual(["GET https://api.example.com/v1/cart 503"]);
    expect(payloads(replays, "$network").map((p) => [p.url, p.status])).toEqual([
      ["https://api.example.com/v1/cart", 503],
    ]);
    expect(app.fetch).toHaveBeenCalledTimes(1);
  });

  it("with captureExceptions and network on, one fetch wrapper serves both until the last one leaves", async () => {
    link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { client } = await makeClient({ captureExceptions: true });
    const wrapped = globalThis.fetch;
    expect(wrapped).not.toBe(app.fetch);

    teardownExceptionCapture();
    // The replay still observes: the same wrapper stays.
    expect(globalThis.fetch).toBe(wrapped);
    client.stop();
    expect(globalThis.fetch).toBe(app.fetch);
  });
});

describe("only while recording", () => {
  it("drops events from before the recording's first Meta + FullSnapshot", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { replays } = await makeClient();
    console.warn("before any snapshot");
    const early = globalThis.fetch("https://api.example.com/early");
    app.last().resolve(200);
    await early;
    await advance(5000);
    expect(replays).toHaveLength(0);

    vi.setSystemTime(T0 + 6000);
    console.warn("still before");
    replay.capture(meta(T0 + 6100), full(T0 + 6100));
    vi.setSystemTime(T0 + 6200);
    console.warn("after the snapshot");
    await advance(5000);

    expect(payloads(replays, "$console").map((p) => p.message)).toEqual(["after the snapshot"]);
    expect(customs(replays, "$network")).toEqual([]);
    expect(replays[0].body.events[0]).toEqual(meta(T0 + 6100));
  });

  it("records nothing while paused, and nothing in a session drawn out of the sample", async () => {
    const replay = link();
    const { client, replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    console.warn("recorded");
    client.pauseSessionReplay();
    await settle();
    console.warn("while paused");
    await advance(10_000);
    expect(payloads(replays, "$console").map((p) => p.message)).toEqual(["recorded"]);
    client.stop();

    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const out = link();
    const unsampled = await makeClient({ sessionReplay: { sampleRate: 0.5 } });
    out.capture(meta(Date.now()), full(Date.now()));
    console.warn("out of the sample");
    await advance(10_000);
    expect(out.mod.replayStart).not.toHaveBeenCalled();
    expect(unsampled.replays).toEqual([]);
  });

  it("a request started while recording and finished during a pause is not recorded", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { client, replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    const before = globalThis.fetch("https://api.example.com/v1/before");
    app.last().resolve(200);
    await before;
    const slow = globalThis.fetch("https://api.example.com/v1/slow");
    const xhr = openXhr("GET", "https://api.example.com/v1/slow-xhr");
    client.pauseSessionReplay();
    await settle();
    app.last().resolve(200);
    await slow;
    xhr.respond(200);
    client.resumeSessionReplay();
    await settle();
    replay.capture(meta(Date.now()), full(Date.now()));
    await advance(5000);

    expect(payloads(replays, "$network").map((p) => p.url)).toEqual(["https://api.example.com/v1/before"]);
  });

  it("a request still in flight when its client stops is never recorded by the client that replaces it", async () => {
    link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const first = await makeClient();
    const pending = globalThis.fetch("https://api.example.com/v1/slow");
    const xhr = openXhr("GET", "https://api.example.com/v1/slow-xhr");
    first.client.stop();

    const replay = link();
    const { replays } = await makeClient();
    replay.capture(meta(Date.now()), full(Date.now()));
    app.calls[0].resolve(200);
    await pending;
    xhr.respond(200);
    console.warn("after the restart");
    await advance(5000);

    expect(replays.length).toBeGreaterThan(0);
    expect(customs(replays, "$network")).toEqual([]);
    expect(payloads(replays, "$console").map((p) => p.message)).toEqual(["after the restart"]);
  });

  it("records nothing while the app is in the background, and records again back in the foreground", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const appState = fakeAppState();
    const { replays } = await makeClient({ appState });
    replay.capture(meta(T0), full(T0));
    console.warn("foreground");
    appState.emit("inactive");
    await settle();
    console.warn("inactive, still on screen");
    const inFlight = globalThis.fetch("https://api.example.com/started-in-foreground");

    appState.emit("background");
    await settle();
    console.warn("background");
    openXhr("GET", "https://api.example.com/background").respond(200);
    app.last().resolve(200);
    await inFlight;
    await advance(10_000);

    appState.emit("active");
    await settle();
    console.warn("back");
    await advance(5000);
    expect(payloads(replays, "$console").map((p) => p.message)).toEqual([
      "foreground",
      "inactive, still on screen",
      "back",
    ]);
    expect(payloads(replays, "$network")).toEqual([]);
  });

  it("records nothing after optOutTracking()", async () => {
    const replay = link();
    const { client, replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    await advance(5000);
    client.optOutTracking();
    console.warn("opted out");
    await advance(10_000);
    expect(customs(replays, "$console")).toEqual([]);
  });
});

describe("error draw", () => {
  it("keeps network and console lines in the buffer and sends them with the error window", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { client, replays } = await makeClient({ sessionReplay: { onErrorSampleRate: 1 } });
    replay.capture(meta(T0), full(T0));
    vi.setSystemTime(T0 + 1000);
    console.warn("about to fail");
    const request = globalThis.fetch("https://api.example.com/v1/pay");
    vi.setSystemTime(T0 + 1200);
    app.last().resolve(502);
    await request;
    await advance(5000);
    expect(replays).toHaveLength(0);

    client.captureException(new Error("payment failed"));
    await settle();
    expect(replays).toHaveLength(1);
    expect(replays[0].body.mode).toBe("error");
    expect(replays[0].body.events.map((e) => [e.type, (e.data as { tag?: string } | undefined)?.tag])).toEqual([
      [4, undefined],
      [2, undefined],
      [5, "$console"],
      [5, "$network"],
      [5, "error"],
    ]);
  });

  it("a console line counts as activity: after a send, the same screen with a new line sends again", async () => {
    const replay = link();
    const { client, replays } = await makeClient({ sessionReplay: { onErrorSampleRate: 1 } });
    replay.capture(meta(T0), full(T0, "home"));
    console.warn("first");
    await advance(5000);
    client.captureException(new Error("one"));
    await settle();
    expect(replays).toHaveLength(1);

    // The checkout after the send: the same screen, which alone would not send again.
    replay.capture(meta(T0 + 5000), full(T0 + 5000, "home"));
    await advance(1000);
    console.warn("second");
    await advance(5000);
    client.captureException(new Error("two"));
    await settle();
    await advance(6000);
    expect(replays).toHaveLength(2);
    expect(payloads([replays[1]], "$console").map((p) => p.message)).toEqual(["second"]);
  });
});

describe("merged with the native events", () => {
  it("error draw: a line from before a checkout stays in the segment it was written in and is cut away with it", async () => {
    const replay = link();
    const { client, replays } = await makeClient({ sessionReplay: { onErrorSampleRate: 1 } });
    replay.capture(meta(T0), full(T0, "home"));
    await advance(31_000);
    console.warn("old screen");
    // The checkout's snapshot comes in the same drain as both lines.
    replay.capture(meta(T0 + 32_000), full(T0 + 32_000, "cart"));
    await advance(3000);
    console.warn("new screen");
    await advance(1000);
    await advance(30_000);

    client.captureException(new Error("boom"));
    await settle();
    expect(replays).toHaveLength(1);
    const events = replays[0].body.events;
    expect(events.slice(0, 3)).toEqual([meta(T0 + 32_000), full(T0 + 32_000, "cart"), console$("new screen", T0 + 34_000)]);
    expect(events.map(tagOf).filter(Boolean)).toEqual(["$console", "error"]);
  });

  it("session draw: lines go between the native events by time, never between a Meta and its FullSnapshot", async () => {
    const replay = link();
    const { replays } = await makeClient();
    vi.setSystemTime(T0 + 1000);
    console.warn("with the meta");
    vi.setSystemTime(T0 + 1500);
    console.warn("between touches");
    vi.setSystemTime(T0 + 3000);
    console.warn("last");
    replay.capture(meta(T0 + 1000), full(T0 + 1000), touch(T0 + 1200), touch(T0 + 2000));
    await advance(5000);

    expect(replays.flatMap((r) => r.body.events)).toEqual([
      meta(T0 + 1000),
      full(T0 + 1000),
      console$("with the meta", T0 + 1000),
      touch(T0 + 1200),
      console$("between touches", T0 + 1500),
      touch(T0 + 2000),
      console$("last", T0 + 3000),
    ]);
  });

  it("session draw: a native batch with no JS event inside its time span is sent as native code wrote it", async () => {
    const replay = link();
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    await advance(5000);
    const before = replays.length;

    const asWritten = `[ ${JSON.stringify(touch(T0 + 6000))} , ${JSON.stringify(touch(T0 + 6200))} ]`;
    vi.setSystemTime(T0 + 5900);
    console.warn("before the batch");
    vi.setSystemTime(T0 + 6500);
    console.warn("after the batch");
    replay.captureRaw(asWritten);
    await advance(5000);

    const sent = replays.slice(before);
    expect(sent.flatMap((r) => r.body.events)).toEqual([
      console$("before the batch", T0 + 5900),
      touch(T0 + 6000),
      touch(T0 + 6200),
      console$("after the batch", T0 + 6500),
    ]);
    expect(sent.map((r) => r.raw).join("")).toContain(asWritten.slice(1, -1).trim());
  });

  it("session draw with a minimum duration: JS events are held with the recording and sent when it is long enough", async () => {
    const replay = link();
    const storage = new FakeStorage();
    storage.store.set(
      replayConfigKey("proj_test"),
      JSON.stringify({ fetchedAt: T0 - 600_000, config: { sampleRate: 1, minDurationMs: 10_000 } }),
    );
    const { replays } = await makeClient({ storage, sessionReplay: { sampleRate: 0, remoteConfig: true } });
    replay.capture(meta(T0), full(T0));
    vi.setSystemTime(T0 + 1000);
    console.warn("first");
    await advance(5000);
    vi.setSystemTime(T0 + 6000);
    console.warn("second");
    await advance(5000);
    expect(replays).toHaveLength(0);

    replay.capture(touch(T0 + 10_500));
    await advance(5000);
    expect(replays.map((r) => r.body.seq)).toEqual([0]);
    expect(replays[0].body.events).toEqual([
      meta(T0),
      full(T0),
      console$("first", T0 + 1000),
      console$("second", T0 + 6000),
      touch(T0 + 10_500),
    ]);
  });

  it("session draw: while a too-large snapshot suppresses mutations, a later drain's mutations before its new snapshot stay dropped", async () => {
    const replay = link();
    const { replays } = await makeClient();
    const huge: RrEvent = { type: 2, timestamp: T0, data: { wireframes: [{ base64: "b".repeat(1_000_000) }] } };
    replay.capture(meta(T0), huge);
    await advance(5000);
    const before = replays.length;

    vi.setSystemTime(T0 + 6000);
    console.warn("before the new snapshot");
    replay.capture(touch(T0 + 5500));
    replay.capture(meta(T0 + 7000), full(T0 + 7000), touch(T0 + 7500));
    await advance(5000);

    const sent = replays.slice(before).flatMap((r) => r.body.events);
    expect(sent).toEqual([
      console$("before the new snapshot", T0 + 6000),
      meta(T0 + 7000),
      full(T0 + 7000),
      touch(T0 + 7500),
    ]);
  });

  it("session draw: when a snapshot is too large to send, the drain's JS events go like its other non-mutation events, its mutations do not", async () => {
    const replay = link();
    const app = appNetwork();
    globalThis.fetch = app.fetch as unknown as typeof fetch;
    const { replays } = await makeClient();
    replay.capture(meta(T0), full(T0));
    await advance(5000);
    const before = replays.length;
    const checkouts = replay.mod.replayCheckout.mock.calls.length;

    const huge: RrEvent = { type: 2, timestamp: T0 + 6000, data: { wireframes: [{ base64: "b".repeat(1_000_000) }] } };
    const keyboard: RrEvent = { type: 5, timestamp: T0 + 6150, data: { tag: "keyboard", payload: { open: false } } };
    vi.setSystemTime(T0 + 6050);
    console.warn("on the big screen");
    const request = globalThis.fetch("https://api.example.com/v1/cart");
    vi.setSystemTime(T0 + 6200);
    app.last().resolve(200);
    await request;
    replay.capture(meta(T0 + 6000), huge, touch(T0 + 6100), keyboard);
    await advance(5000);

    const sent = replays.slice(before).flatMap((r) => r.body.events);
    expect(sent.map((e) => [e.type, tagOf(e), e.timestamp])).toEqual([
      [5, "$console", T0 + 6050],
      [5, "keyboard", T0 + 6150],
      [5, "$network", T0 + 6200],
    ]);
    expect(replay.mod.replayCheckout.mock.calls.length).toBe(checkouts + 1);
  });
});
