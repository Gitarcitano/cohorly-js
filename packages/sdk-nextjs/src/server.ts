/**
 * Server-side helper for proxying Cohorly ingestion requests through a
 * first-party Next.js route, so browsers call your own domain instead of
 * the Cohorly server directly (avoids ad-blockers, keeps apiHost private).
 *
 * Usage (app/api/cohorly/[...path]/route.ts):
 *
 *   export const { POST } = createCohorlyProxy({ apiHost: "https://cohorly-service.velloalabs.com" });
 *
 * Then point the client SDK's apiHost at "/api/cohorly" and it will
 * transparently forward POST /api/cohorly/track (etc.) upstream.
 *
 * Typed loosely against the platform Request/Response globals (available in
 * both Node.js Route Handlers and the Edge runtime) so this package doesn't
 * need "next" as a hard dependency.
 *
 * ## Token modes
 *
 * There are two ways to attach a project token to ingested data:
 *
 * 1. Client-side: pass `token` to `CohorlyProvider` / `init()` (from
 *    `@cohorly/react` / `@cohorly/web`). The token ships in the browser
 *    bundle and is included in every request body the client sends, which
 *    this proxy then forwards upstream unmodified.
 * 2. Server-side (this option): pass `token` here instead. The token stays
 *    out of the client bundle entirely; this proxy injects it into every
 *    forwarded /track event's properties and every /engage or /alias body
 *    before relaying the request upstream. Leave `token` unset on the
 *    client SDK when using this mode.
 */
export interface CohorlyProxyOptions {
  /**
   * Upstream Cohorly ingestion API to relay to. Defaults to the hosted
   * endpoint (`https://cohorly-service.velloalabs.com`); only set this to
   * point at a different deployment.
   */
  apiHost?: string;
  /**
   * Upstream paths allowed to be forwarded. Defaults to
   * track/engage/alias/flags/evaluate/replay. Multi-segment paths (like
   * `flags/evaluate`) are matched on their full slash-joined form.
   */
  allowedPaths?: string[];
  /**
   * Project token injected server-side into every forwarded /track event's
   * properties and every /engage, /alias or /flags/evaluate body, and sent as
   * the `X-Cohorly-Token` header of every /replay chunk. Use this to
   * keep the token out of client bundles instead of passing it to the client
   * SDK's `init`.
   */
  token?: string;
  /**
   * Opt-in first-party `HttpOnly` device cookie, so Safari's ITP (which caps
   * script-written storage at 7 days) cannot cut the device id. Off by
   * default: no `Set-Cookie` is ever sent and `/device` routes answer 404.
   * When on, `/track` sets the cookie from the first valid `$device_id`,
   * anonymous events and `/alias` reuse the cookie's id when the browser
   * lost its storage, `GET /device` reads it and `POST /device/reset`
   * rotates or clears it (`syncDeviceCookie` in `@cohorly/web`). Only a
   * request from the page's own origin (`Sec-Fetch-Site`, else `Origin`)
   * gets a `Set-Cookie`; with `domain`, also its same-site subdomains. The
   * incoming `Cookie` header is never forwarded upstream.
   */
  deviceCookie?: boolean | CohorlyDeviceCookieOptions;
}

export interface CohorlyDeviceCookieOptions {
  /** Cookie name. Default `"cohorly_device_id"`. */
  name?: string;
  /** Lifetime in seconds. Default 31536000 (365 days). */
  maxAgeSeconds?: number;
  /** `Domain` attribute, e.g. `".example.com"`. Default host-only. */
  domain?: string;
  /** Default `"/"`. */
  path?: string;
  /** Default `"lax"`. */
  sameSite?: "lax" | "strict" | "none";
  /** Default: set when the request is https. `sameSite: "none"` always sets it. */
  secure?: boolean;
}

/** Shape accepted for a device id going into the cookie (and from `/device/reset`). */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const DEFAULT_DEVICE_COOKIE_NAME = "cohorly_device_id";
const DEFAULT_DEVICE_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
/** RFC 6265 cookie-name token. */
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
/** A domain or path attribute value with no separator, whitespace or control character. */
function isValidCookieAttr(value: string): boolean {
  if (value.length < 1 || value.length > 255 || /[;,\s]/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

interface ResolvedDeviceCookie {
  name: string;
  maxAgeSeconds: number;
  domain?: string;
  path: string;
  sameSite: "lax" | "strict" | "none";
  secure?: boolean;
}

function resolveDeviceCookie(
  option: CohorlyProxyOptions["deviceCookie"],
): ResolvedDeviceCookie | null {
  if (!option) return null;
  const o = option === true ? {} : option;
  const name = o.name ?? DEFAULT_DEVICE_COOKIE_NAME;
  if (!COOKIE_NAME_PATTERN.test(name)) {
    throw new Error(`[cohorly] invalid deviceCookie.name: ${JSON.stringify(name)}`);
  }
  if (o.domain !== undefined && !isValidCookieAttr(o.domain)) {
    throw new Error("[cohorly] invalid deviceCookie.domain");
  }
  const path = o.path ?? "/";
  if (!isValidCookieAttr(path) || !path.startsWith("/")) {
    throw new Error("[cohorly] invalid deviceCookie.path");
  }
  const maxAge = o.maxAgeSeconds ?? DEFAULT_DEVICE_COOKIE_MAX_AGE;
  if (!Number.isInteger(maxAge) || maxAge < 0) {
    throw new Error("[cohorly] invalid deviceCookie.maxAgeSeconds");
  }
  const sameSite = o.sameSite ?? "lax";
  if (sameSite !== "lax" && sameSite !== "strict" && sameSite !== "none") {
    throw new Error("[cohorly] invalid deviceCookie.sameSite");
  }
  return { name, maxAgeSeconds: maxAge, domain: o.domain, path, sameSite, secure: o.secure };
}

const SAME_SITE_LABEL = { lax: "Lax", strict: "Strict", none: "None" } as const;

function serializeDeviceCookie(
  cookie: ResolvedDeviceCookie,
  value: string,
  request: Request,
  maxAge = cookie.maxAgeSeconds,
): string {
  const https = (() => {
    try {
      return new URL(request.url).protocol === "https:";
    } catch {
      return false;
    }
  })();
  const secure = cookie.sameSite === "none" || (cookie.secure ?? https);
  const parts = [
    `${cookie.name}=${value}`,
    `Path=${cookie.path}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    `SameSite=${SAME_SITE_LABEL[cookie.sameSite]}`,
  ];
  if (cookie.domain) parts.push(`Domain=${cookie.domain}`);
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Whether this request may write the device cookie. A page on another site
 * can POST here (a `<form enctype="text/plain">` parses as JSON) and, under
 * `SameSite=Lax`, that request carries no cookie, so answering it with
 * `Set-Cookie` would let the other site plant or overwrite the device id.
 *
 * - `Sec-Fetch-Site`: `same-origin` and `none` (typed URL, bookmark) may
 *   write; `cross-site` never; `same-site` (a sibling subdomain) only when
 *   the cookie has a `domain` AND the `Origin` header names a host under it
 *   (`same-site` alone does not say which subdomain sent it). A host-only
 *   cookie has no legitimate same-site writer.
 * - No `Sec-Fetch-Site` (older browsers): the `Origin` header, when sent,
 *   must name this request's own host (compared by hostname with the
 *   `X-Forwarded-Host`/`Host` the browser addressed, so a proxy that
 *   terminates TLS or rewrites the internal URL does not refuse the site
 *   itself), or a host under `domain` when set; `Origin: null` never writes.
 *   No header at all: allowed (not a browser that would send a cross-site
 *   form without either).
 */
function mayWriteDeviceCookie(request: Request, cookie: ResolvedDeviceCookie): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site === "same-origin" || site === "none") return true;
  if (site !== null && site !== "same-site") return false;
  if (site === "same-site" && cookie.domain === undefined) return false;
  const origin = request.headers.get("origin");
  if (origin === null) return site === null;
  let host: string;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (site === null && host === ownHostname(request)) return true;
  if (cookie.domain === undefined) return false;
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
}

/** The hostname the browser addressed: first `X-Forwarded-Host`, else `Host`, else the URL. */
function ownHostname(request: Request): string | undefined {
  const raw =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host")?.trim();
  try {
    return (raw ? new URL(`http://${raw}`) : new URL(request.url)).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Anything with a `get(name)` like Next's `cookies()` store. */
export interface CookieStoreLike {
  get(name: string): { value?: string } | string | undefined | null;
}

function cookieFromHeader(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let value = part.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      return undefined;
    }
    return value;
  }
  return undefined;
}

/**
 * Reads the proxy's device cookie (`deviceCookie`) on the server, e.g. to
 * pass it to the client as `initialDeviceId`. Takes a `Request`, its
 * `Headers`, or a cookie store (`await cookies()` in Next.js). Returns null
 * when absent or not a valid device id.
 */
export function readCohorlyDeviceId(
  input: Request | Headers | CookieStoreLike,
  options: { name?: string } = {},
): string | null {
  const name = options.name ?? DEFAULT_DEVICE_COOKIE_NAME;
  let value: string | undefined;
  if (typeof Request !== "undefined" && input instanceof Request) {
    value = cookieFromHeader(input.headers.get("cookie"), name);
  } else if (typeof Headers !== "undefined" && input instanceof Headers) {
    value = cookieFromHeader(input.get("cookie"), name);
  } else {
    const entry = (input as CookieStoreLike).get(name);
    value = typeof entry === "string" ? entry : (entry?.value ?? undefined);
  }
  return value !== undefined && DEVICE_ID_PATTERN.test(value) ? value : null;
}

interface RouteContext {
  params?: { path?: string[] } | Promise<{ path?: string[] }>;
}

export interface CohorlyProxyHandlers {
  POST(request: Request, context?: RouteContext): Promise<Response>;
  /** Only `GET /device` (with `deviceCookie`); everything else 404. */
  GET(request: Request, context?: RouteContext): Promise<Response>;
}

const DEFAULT_API_HOST = "https://cohorly-service.velloalabs.com";

export function createCohorlyProxy(options: CohorlyProxyOptions = {}): CohorlyProxyHandlers {
  const apiHost = (options.apiHost ?? DEFAULT_API_HOST).replace(/\/$/, "");
  const allowed = new Set(
    options.allowedPaths ?? ["track", "engage", "alias", "flags/evaluate", "replay"],
  );
  const deviceCookie = resolveDeviceCookie(options.deviceCookie);

  async function segmentsOf(request: Request, context?: RouteContext): Promise<string[]> {
    const resolvedParams = context?.params ? await context.params : undefined;
    return resolvedParams?.path ?? segmentsFromUrl(request.url);
  }

  async function GET(request: Request, context?: RouteContext): Promise<Response> {
    const segments = await segmentsOf(request, context);
    if (!deviceCookie || segments[segments.length - 1] !== "device") return notFound();
    const id = readCohorlyDeviceId(request, { name: deviceCookie.name });
    return json(200, { device_id: id }, { "cache-control": "no-store" });
  }

  async function deviceReset(request: Request, cookie: ResolvedDeviceCookie): Promise<Response> {
    // Only the page's own script may rotate the cookie.
    if (!mayWriteDeviceCookie(request, cookie)) {
      return json(403, { error: "cross-site device reset refused" });
    }
    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return json(400, { error: "invalid body" });
    }
    const b = (body ?? {}) as { device_id?: unknown; clear?: unknown };
    if (b.clear === true) {
      return json(200, { device_id: null }, {
        "cache-control": "no-store",
        "set-cookie": serializeDeviceCookie(cookie, "", request, 0),
      });
    }
    if (typeof b.device_id !== "string" || !DEVICE_ID_PATTERN.test(b.device_id)) {
      return json(400, { error: "invalid device_id" });
    }
    return json(200, { device_id: b.device_id }, {
      "cache-control": "no-store",
      "set-cookie": serializeDeviceCookie(cookie, b.device_id, request),
    });
  }

  async function POST(request: Request, context?: RouteContext): Promise<Response> {
    const segments = await segmentsOf(request, context);
    const tail2 = segments.slice(-2).join("/");
    if (tail2 === "device/reset") {
      return deviceCookie ? deviceReset(request, deviceCookie) : notFound();
    }
    // Prefer the longest trailing match, so a two-segment upstream path like
    // `flags/evaluate` wins over the bare last segment (`evaluate`).
    const target = resolveTarget(segments, allowed);

    if (!target) return notFound();

    const cookieId = deviceCookie
      ? readCohorlyDeviceId(request, { name: deviceCookie.name })
      : null;
    let setCookieFrom: string | null = null;

    let upstream: Response;
    try {
      if (target === "replay") {
        upstream = await forwardReplay(request, `${apiHost}/${target}`, options.token);
      } else {
        let body = await request.text();
        if (deviceCookie && (target === "track" || target === "alias")) {
          const rewritten = reconcileDeviceBody(body, target, cookieId);
          body = rewritten.body;
          setCookieFrom = target === "track" ? rewritten.deviceId : null;
        }
        upstream = await forwardJson(body, `${apiHost}/${target}`, target, options.token, request.headers.get("origin"));
      }
    } catch {
      return new Response(JSON.stringify({ error: "cohorly upstream unreachable" }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    }

    const text = await upstream.text();
    const headers: Record<string, string> = {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
    };
    // The SDK honors Retry-After on 429/5xx (replay quota, rate limits).
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter !== null) headers["retry-after"] = retryAfter;
    // Only attach Set-Cookie when the browser did not already present a valid
    // device cookie and upstream accepted. Skipping it when `cookieId` was set
    // prevents a slow pre-reset /track response from restoring an old id after
    // /device/reset rotated or cleared the cookie. A request another site
    // sent never gets one (`mayWriteDeviceCookie`); its event is still
    // forwarded.
    if (
      deviceCookie &&
      cookieId === null &&
      mayWriteDeviceCookie(request, deviceCookie) &&
      setCookieFrom !== null &&
      upstream.status >= 200 &&
      upstream.status < 300
    ) {
      headers["set-cookie"] = serializeDeviceCookie(deviceCookie, setCookieFrom, request);
    }
    return new Response(text, { status: upstream.status, headers });
  }

  return { GET, POST };
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extra },
  });
}

function notFound(): Response {
  return json(404, { error: "unknown cohorly proxy path" });
}

/**
 * With `deviceCookie`: when the browser carries the cookie's device id `D`,
 * anonymous `/track` events (no `$user_id`, non-empty `distinct_id` equal to
 * non-empty `$device_id` - positive evidence of an SDK-minted anonymous event,
 * never a legacy/server event lacking `$device_id`) are moved to
 * `distinct_id = $device_id = D`, and identified ones only get `$device_id = D`
 * (their `distinct_id` and `$user_id` are never touched). An `/alias` with
 * valid `DEVICE_ID_PATTERN` `alias` and non-empty string `distinct_id` where
 * `alias !== distinct_id` gets `alias = D`. Returns the device id to set the
 * cookie to when the incoming request had none, else null. A body that does
 * not parse is relayed unchanged.
 */
function reconcileDeviceBody(
  rawBody: string,
  target: "track" | "alias",
  cookieId: string | null,
): { body: string; deviceId: string | null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { body: rawBody, deviceId: null };
  }
  if (target === "alias") {
    if (!cookieId || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { body: rawBody, deviceId: null };
    }
    const alias = parsed as Record<string, unknown>;
    if (
      typeof alias.alias !== "string" ||
      typeof alias.distinct_id !== "string" ||
      !DEVICE_ID_PATTERN.test(alias.alias) ||
      alias.distinct_id.length === 0 ||
      alias.alias === alias.distinct_id ||
      alias.alias === cookieId
    ) {
      return { body: rawBody, deviceId: null };
    }
    return { body: JSON.stringify({ ...alias, alias: cookieId }), deviceId: null };
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  let firstValid: string | null = null;
  let changed = false;
  const next = items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const event = item as { properties?: Record<string, unknown> };
    const props = event.properties;
    if (!props || typeof props !== "object") return item;
    const device = props.$device_id;
    if (firstValid === null && typeof device === "string" && DEVICE_ID_PATTERN.test(device)) {
      firstValid = device;
    }
    if (!cookieId) return item;
    if (typeof props.distinct_id !== "string" || props.distinct_id.length === 0) return item;
    const identified = typeof props.$user_id === "string" && props.$user_id.length > 0;
    if (identified) {
      if (device === cookieId) return item;
      changed = true;
      return { ...event, properties: { ...props, $device_id: cookieId } };
    }
    const anonymous = typeof device === "string" && device.length > 0 && props.distinct_id === device;
    if (!anonymous) return item;
    if (props.distinct_id === cookieId && device === cookieId) return item;
    changed = true;
    return { ...event, properties: { ...props, distinct_id: cookieId, $device_id: cookieId } };
  });
  const body = changed ? JSON.stringify(Array.isArray(parsed) ? next : next[0]) : rawBody;
  return { body, deviceId: cookieId === null ? firstValid : null };
}

async function forwardJson(
  rawBody: string,
  url: string,
  target: string,
  token: string | undefined,
  origin: string | null,
): Promise<Response> {
  let body = rawBody;
  if (token) body = injectToken(body, target, token);
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(origin === null ? {} : { origin }) },
    body,
  });
}

/**
 * A session replay chunk (`@cohorly/web` sessionReplay) is forwarded as
 * bytes: it is usually gzip, so it is never decoded or rewritten here. The
 * token and compression travel as headers or, for `keepalive` sends, as the
 * `token` / `compression` query parameters; both are passed through. A
 * server-side `token` is sent as the `X-Cohorly-Token` header.
 */
async function forwardReplay(
  request: Request,
  url: string,
  token: string | undefined,
): Promise<Response> {
  const body = await request.arrayBuffer();
  const headers: Record<string, string> = {};
  for (const name of ["content-type", "content-encoding", "x-cohorly-token", "origin"]) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  if (token) headers["x-cohorly-token"] = token;
  const incoming = new URL(request.url).searchParams;
  const query = new URLSearchParams();
  for (const name of ["token", "compression"]) {
    const value = incoming.get(name);
    if (value !== null && !(name === "token" && token)) query.set(name, value);
  }
  const search = query.toString();
  return fetch(search ? `${url}?${search}` : url, { method: "POST", headers, body });
}

/**
 * Resolves the upstream path from the route's trailing segments, matching the
 * longest allowed suffix first (max 2 segments, enough for `flags/evaluate`).
 * Returns undefined when nothing matches.
 */
function resolveTarget(segments: string[], allowed: Set<string>): string | undefined {
  for (const depth of [2, 1]) {
    if (segments.length < depth) continue;
    const candidate = segments.slice(segments.length - depth).join("/");
    if (allowed.has(candidate)) return candidate;
  }
  return undefined;
}

function segmentsFromUrl(url: string): string[] {
  const { pathname } = new URL(url);
  return pathname.split("/").filter(Boolean);
}

/**
 * Injects `token` server-side into a forwarded ingestion body. `/track`
 * bodies are `{ event, properties }` (or an array of those) and get the
 * token stamped into `properties.token`; `/engage` and `/alias` bodies get a
 * top-level `token` field, each of which may also be a single object or an
 * array. Falls back to the original raw text if parsing fails, so a
 * malformed body still gets relayed upstream (and rejected there) instead of
 * throwing here.
 */
function injectToken(rawBody: string, target: string, token: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return rawBody;
  }

  const withToken = <T extends Record<string, unknown>>(item: T): T => {
    if (target === "track") {
      return {
        ...item,
        properties: { ...(item as { properties?: Record<string, unknown> }).properties, token },
      };
    }
    return { ...item, token };
  };

  const next = Array.isArray(parsed) ? parsed.map((item) => withToken(item)) : withToken(parsed as Record<string, unknown>);
  return JSON.stringify(next);
}
