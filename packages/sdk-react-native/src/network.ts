/**
 * The one place the React Native SDK wraps `fetch` and
 * `XMLHttpRequest.prototype.open`/`send`, the web SDK's `observeNetwork`
 * (`@cohorly/web` network.ts) without headers or bodies. Exception
 * breadcrumbs (`captureExceptions`, fetch only) and session replay
 * `$network` events (VEL-2229, fetch and XHR) both subscribe here, so each
 * function is wrapped once whatever is enabled: the fetch wrapper comes with
 * the first observer and goes with the last one, the XHR wrappers come with
 * the first observer that asks for XHR and go with the last such one. A
 * wrapped call always settles exactly like the original.
 *
 * React Native's global `fetch` is the whatwg-fetch polyfill, built on
 * `XMLHttpRequest`: an XHR opened while the original fetch runs (its promise
 * executor is synchronous) belongs to that fetch and is never reported on
 * its own, so a fetch is one request, not two.
 */

/** One finished request. */
export interface ObservedRequest {
  kind: "fetch" | "xhr";
  /** Upper-case method. */
  method: string;
  /** The URL as the app passed it (may carry a query: observers strip it). */
  url: string;
  /** Undefined for a failed request, or a response without a numeric status. */
  status: number | undefined;
  /** A network error or a timeout (a rejected fetch, an XHR `error`/`timeout`), never a response. */
  failed: boolean;
  durationMs: number;
}

export interface NetworkObserver {
  /** Also observe `XMLHttpRequest` (read once, when it subscribes). Default: fetch only. */
  xhr?: boolean;
  /** Whether this observer wants the request; asked once, when it starts. */
  wants(url: string): boolean;
  /** Read once when a wanted request starts and handed back to `done` with it. */
  start?(): unknown;
  /** Called once per wanted request that completed or failed (never for an XHR abort). */
  done(request: ObservedRequest, started: unknown): void;
}

interface Target {
  observer: NetworkObserver;
  started: unknown;
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

interface XhrLike {
  status?: unknown;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

/**
 * Replaces `target[key]` with a wrapper and returns its restore. Restoring
 * only puts the original back while the wrapper is still the installed
 * function: something that wrapped it afterwards keeps working, and our
 * (by then inert) layer just passes through.
 */
export function patchMethod(
  target: object,
  key: string,
  wrap: (original: AnyFunction) => AnyFunction,
): { restore: () => void; original: AnyFunction; wrapped: AnyFunction } | null {
  const host = target as Record<string, unknown>;
  const original = host[key];
  if (typeof original !== "function") return null;
  const wrapped = wrap(original as AnyFunction);
  host[key] = wrapped;
  return {
    original: original as AnyFunction,
    wrapped,
    restore: () => {
      if (host[key] === wrapped) host[key] = original;
    },
  };
}

/** The SDK's handlers must never throw into the app. */
export function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // swallowed on purpose: a failure here must not break the app
  }
}

/**
 * The URL without query, fragment or `user:password@` credentials, like the
 * web SDK's `origin + pathname`. String slicing, not `new URL()`: React
 * Native's URL polyfill has no `pathname` on older versions.
 */
export function withoutQuery(url: string): string {
  return url.split(/[?#]/)[0].replace(/^([a-z][a-z\d+.-]*:\/\/)[^/]*@/i, "$1");
}

/** Paths under apiHost the SDK itself calls (breadcrumbs and `$network` both skip them). */
export const SDK_ENDPOINTS = ["/track", "/engage", "/alias", "/flags/evaluate", "/replay", "/replay/config"];

/** Whether a URL is one of the SDK's own requests to `apiHost`: only its endpoints, the app may use the same host. */
export function sdkRequestMatcher(apiHost: string): (url: string) => boolean {
  const base = withoutQuery(apiHost).replace(/\/+$/, "");
  return (url) => {
    const stripped = withoutQuery(url);
    return SDK_ENDPOINTS.some((endpoint) => stripped === `${base}${endpoint}`);
  };
}

/** A URL string, a Request (`url`) or a URL object (`href`). */
function requestUrl(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  const candidate = input as { url?: unknown; href?: unknown } | null;
  const url = candidate?.url ?? candidate?.href;
  return typeof url === "string" ? url : undefined;
}

function requestMethod(input: unknown, init: unknown): string {
  const fromInit = (init as { method?: unknown } | null | undefined)?.method;
  const fromRequest = (input as { method?: unknown } | null | undefined)?.method;
  const method =
    typeof fromInit === "string"
      ? fromInit
      : typeof fromRequest === "string"
        ? fromRequest
        : "GET";
  return method.toUpperCase();
}

const now = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

function elapsed(startedAt: number): number {
  return Math.max(0, Math.round(now() - startedAt));
}

const observers = new Set<NetworkObserver>();
let fetchInstall: { uninstall: () => void; original: AnyFunction; wrapped: AnyFunction } | null = null;
let xhrUninstall: (() => void) | null = null;
/** How many calls to the original fetch are running right now (synchronously). */
let fetchDepth = 0;
/**
 * How many calls of the SDK's own transport ({@link unwrappedFetch}) are
 * running right now (synchronously). Neither wrapper reports what starts
 * meanwhile: React Native's fetch opens an XHR, and a client whose apiHost is
 * not an observer's would otherwise land in that observer's recording.
 */
let sdkDepth = 0;

function interested(url: string, kind: "fetch" | "xhr"): Target[] {
  const out: Target[] = [];
  for (const observer of observers) {
    if (kind === "xhr" && observer.xhr !== true) continue;
    try {
      if (observer.wants(url)) out.push({ observer, started: observer.start?.() });
    } catch {
      // an observer that throws does not get the request
    }
  }
  return out;
}

function report(targets: Target[], request: ObservedRequest): void {
  for (const { observer, started } of targets) {
    // One that unsubscribed while the request was in flight is skipped.
    if (observers.has(observer)) safely(() => observer.done(request, started));
  }
}

function hasXhrObserver(): boolean {
  for (const observer of observers) if (observer.xhr === true) return true;
  return false;
}

/**
 * Subscribes an observer and returns its unsubscribe. The wrappers are
 * installed by the first subscriber that needs them and removed by the last.
 */
export function observeNetwork(observer: NetworkObserver): () => void {
  observers.add(observer);
  if (!fetchInstall) fetchInstall = installFetch();
  if (observer.xhr === true && !xhrUninstall) xhrUninstall = installXhr();
  return () => {
    if (!observers.delete(observer)) return;
    if (xhrUninstall && !hasXhrObserver()) {
      const off = xhrUninstall;
      xhrUninstall = null;
      safely(off);
    }
    if (fetchInstall && observers.size === 0) {
      const off = fetchInstall.uninstall;
      fetchInstall = null;
      safely(off);
    }
  };
}

/**
 * `globalThis.fetch` without our wrapper, for the client's transport: a
 * wrapper some earlier client left installed never carries the SDK's own
 * requests, and nothing the call starts synchronously (the XHR of React
 * Native's polyfilled fetch, a wrapper installed above ours) is observed.
 */
export function unwrappedFetch(): typeof fetch | undefined {
  const current = (globalThis as { fetch?: unknown }).fetch;
  const fn = fetchInstall && current === fetchInstall.wrapped ? fetchInstall.original : current;
  if (typeof fn !== "function") return undefined;
  const original = fn as (...args: unknown[]) => unknown;
  return function sdkFetch(...args: unknown[]) {
    sdkDepth += 1;
    try {
      return original(...args);
    } finally {
      sdkDepth -= 1;
    }
  } as typeof fetch;
}

function installFetch(): { uninstall: () => void; original: AnyFunction; wrapped: AnyFunction } | null {
  let active = true;
  const patched = patchMethod(globalThis, "fetch", (original) =>
    function patchedFetch(this: unknown, ...args: unknown[]) {
      const startedAt = now();
      const own = sdkDepth > 0;
      let result: unknown;
      fetchDepth += 1;
      try {
        result = original.apply(this, args);
      } finally {
        fetchDepth -= 1;
      }
      if (!active || own) return result;
      let url: string | undefined;
      let method = "GET";
      let targets: Target[] = [];
      try {
        url = requestUrl(args[0]);
        if (url === undefined) return result;
        targets = interested(url, "fetch");
        if (targets.length === 0) return result;
        method = requestMethod(args[0], args[1]);
      } catch {
        return result;
      }
      const pending = result as Promise<{ status?: unknown }> | undefined;
      if (typeof pending?.then !== "function") return result;
      const shownUrl = url;
      const finish = (status: number | undefined, failed: boolean) =>
        safely(() => {
          if (active)
            report(targets, { kind: "fetch", method, url: shownUrl, status, failed, durationMs: elapsed(startedAt) });
        });
      // Settles exactly like the original: same response, same rejection.
      return pending.then(
        (response) => {
          const status = response?.status;
          finish(typeof status === "number" ? status : undefined, false);
          return response;
        },
        (err: unknown) => {
          finish(undefined, true);
          throw err;
        },
      );
    },
  );
  if (!patched) return null;
  return {
    original: patched.original,
    wrapped: patched.wrapped,
    uninstall: () => {
      active = false;
      patched.restore();
    },
  };
}

interface OpenedXhr {
  method: string;
  url: string;
  targets: Target[];
  /** Removes the listeners of a request already sent. */
  detach?: () => void;
}

function installXhr(): (() => void) | null {
  const Xhr = (globalThis as { XMLHttpRequest?: { prototype?: object } }).XMLHttpRequest;
  const proto = Xhr?.prototype;
  if (!proto) return null;
  let active = true;
  const opened = new WeakMap<object, OpenedXhr>();
  const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

  const open = patchMethod(proto, "open", (original) =>
    function patchedOpen(this: unknown, ...args: unknown[]) {
      const result = original.apply(this, args);
      if (active && isObject(this)) {
        safely(() => {
          // open() resets a request in flight: the previous one is not reported.
          opened.get(this)?.detach?.();
          opened.delete(this);
          // The XHR of a polyfilled fetch(): reported once, by the fetch wrapper
          // (or never, for the SDK's own transport).
          if (fetchDepth > 0 || sdkDepth > 0) return;
          const target = args[1];
          if (target === undefined || target === null) return;
          const url = String(target);
          const targets = interested(url, "xhr");
          if (targets.length === 0) return;
          opened.set(this, { method: String(args[0] ?? "GET").toUpperCase(), url, targets });
        });
      }
      return result;
    },
  );

  const send = patchMethod(proto, "send", (original) =>
    function patchedSend(this: unknown, ...args: unknown[]) {
      if (active && isObject(this)) {
        const xhr = this as XhrLike;
        safely(() => {
          const entry = opened.get(xhr);
          if (!entry || entry.detach) return;
          entry.detach = watch(xhr, entry, () => opened.delete(xhr));
        });
      }
      return original.apply(this, args);
    },
  );

  /** Listeners, never onload/onreadystatechange, so the app's own handlers are untouched. */
  const watch = (xhr: XhrLike, entry: OpenedXhr, finished: () => void): (() => void) | undefined => {
    if (typeof xhr.addEventListener !== "function") return undefined;
    const startedAt = now();
    const types = ["load", "error", "timeout", "abort"] as const;
    const listeners = new Map<string, () => void>();
    const detach = () => {
      for (const [type, listener] of listeners) safely(() => xhr.removeEventListener?.(type, listener));
      listeners.clear();
    };
    const settle = (outcome: (typeof types)[number]) =>
      safely(() => {
        detach();
        finished();
        if (!active || outcome === "abort") return;
        const status = outcome === "load" && typeof xhr.status === "number" ? xhr.status : undefined;
        report(entry.targets, {
          kind: "xhr",
          method: entry.method,
          url: entry.url,
          status,
          failed: outcome !== "load",
          durationMs: elapsed(startedAt),
        });
      });
    for (const type of types) {
      const listener = () => settle(type);
      listeners.set(type, listener);
      xhr.addEventListener(type, listener);
    }
    return detach;
  };

  return () => {
    active = false;
    open?.restore();
    send?.restore();
  };
}
