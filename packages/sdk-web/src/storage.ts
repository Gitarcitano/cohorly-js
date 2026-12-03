import type { CohorlyStorage } from "@cohorly/core";

// In-memory fallback used during SSR (no window) or if localStorage throws
// (privacy mode / quota exceeded).
const memory = new Map<string, string>();

function hasLocalStorage(): boolean {
  try {
    return typeof window !== "undefined" && !!window.localStorage;
  } catch {
    return false;
  }
}

export const localStorageAdapter: CohorlyStorage = {
  get(key) {
    if (!hasLocalStorage()) return memory.get(key) ?? null;
    try {
      return window.localStorage.getItem(key);
    } catch {
      return memory.get(key) ?? null;
    }
  },
  set(key, value) {
    if (!hasLocalStorage()) {
      memory.set(key, value);
      return;
    }
    try {
      window.localStorage.setItem(key, value);
    } catch {
      memory.set(key, value);
    }
  },
  remove(key) {
    if (!hasLocalStorage()) {
      memory.delete(key);
      return;
    }
    try {
      window.localStorage.removeItem(key);
    } catch {
      memory.delete(key);
    }
  },
};

const sessionMemory = new Map<string, string>();

function hasSessionStorage(): boolean {
  try {
    return typeof window !== "undefined" && !!window.sessionStorage;
  } catch {
    return false;
  }
}

/** Per-tab storage (survives a reload, not shared with other tabs); memory fallback like localStorageAdapter. */
export const sessionStorageAdapter: CohorlyStorage = {
  get(key) {
    if (!hasSessionStorage()) return sessionMemory.get(key) ?? null;
    try {
      return window.sessionStorage.getItem(key);
    } catch {
      return sessionMemory.get(key) ?? null;
    }
  },
  set(key, value) {
    if (!hasSessionStorage()) {
      sessionMemory.set(key, value);
      return;
    }
    try {
      window.sessionStorage.setItem(key, value);
    } catch {
      sessionMemory.set(key, value);
    }
  },
  remove(key) {
    if (!hasSessionStorage()) {
      sessionMemory.delete(key);
      return;
    }
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      sessionMemory.delete(key);
    }
  },
};

/** Where the web SDK keeps the identity (see `createWebStorage`). */
export type WebPersistenceMode = "localStorage" | "localStorage+cookie" | "cookie";

/** The identity keys mirrored into the identity cookie. Nothing else ever is. */
export const IDENTITY_KEYS = [
  "cohorly_distinct_id",
  "cohorly_device_id",
  "cohorly_anonymous",
  "cohorly_opt_out",
  "cohorly_reset_at",
  "cohorly_identified_at",
  "cohorly_first_touch",
] as const;
type IdentityKey = (typeof IDENTITY_KEYS)[number];
type IdentityState = Partial<Record<IdentityKey, string>>;

/** Default prefix of the first-party cookie carrying the identity keys. */
export const IDENTITY_COOKIE = "cohorly_id";
/** Serialized cookie size (URL-encoded) past which `cohorly_first_touch` is left out. */
export const MAX_IDENTITY_COOKIE_BYTES = 2048;
/** Probe cookie written while looking for the widest domain the browser accepts. */
const TLD_PROBE = "__chl_tld_test";
/** Shape accepted for a device id handed over by a server (`initialDeviceId`, proxy cookie). */
export const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
/** RFC 6265 cookie-name token. */
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
/** A cookie domain attribute value with no separator, whitespace or control character. */
function isValidCookieAttr(value: string): boolean {
  if (value.length < 1 || value.length > 255 || /[;,\s]/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export interface WebStorageOptions {
  /** Default `"localStorage+cookie"`. */
  persistence?: WebPersistenceMode;
  /** Share the cookie across subdomains (Domain=.example.com). Default true. */
  crossSubdomainCookie?: boolean;
  /** Explicit cookie domain; wins over the probe of `crossSubdomainCookie`. */
  cookieDomain?: string;
  /** Explicit cookie name; wins over per-token scoping (`cohorly_id_<hash>`). */
  cookieName?: string;
  /** Project token used to isolate the identity cookie per project. */
  token?: string;
  /** `Secure` attribute. Default: set when the page is served over https. */
  secureCookie?: boolean;
  /** Cookie lifetime in days. Default 365. */
  cookieExpirationDays?: number;
  /**
   * Device id to start with when neither localStorage nor the cookie holds an
   * identity (for example read server-side by `readCohorlyDeviceId`). Ignored
   * when an identity already exists or when it does not match
   * `/^[A-Za-z0-9._:-]{1,128}$/`.
   */
  initialDeviceId?: string;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Resolves the identity cookie name: explicit `cookieName`, else per-project
 * `cohorly_id_<8-hex>` when `token` is set (hashed so the token never leaks into
 * the cookie name), else `"cohorly_id"`.
 */
export function identityCookieName(
  opts: { cookieName?: string; token?: string } = {},
): string {
  if (opts.cookieName !== undefined) {
    if (!COOKIE_NAME_PATTERN.test(opts.cookieName)) {
      throw new Error(`[cohorly] invalid cookieName: ${JSON.stringify(opts.cookieName)}`);
    }
    return opts.cookieName;
  }
  if (typeof opts.token === "string" && opts.token.length > 0) {
    return `${IDENTITY_COOKIE}_${fnv1aHex(opts.token)}`;
  }
  return IDENTITY_COOKIE;
}

function hasDocument(): boolean {
  try {
    return typeof document !== "undefined" && typeof document.cookie === "string";
  } catch {
    return false;
  }
}

function readCookie(name: string): string | null {
  if (!hasDocument()) return null;
  let raw: string;
  try {
    raw = document.cookie;
  } catch {
    return null;
  }
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return null;
}

function writeCookie(name: string, value: string, attributes: string): void {
  if (!hasDocument()) return;
  try {
    document.cookie = `${name}=${value}${attributes}`;
  } catch {
    /* cookies disabled: localStorage still holds the identity */
  }
}

function isIpOrLocal(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.includes(":") || host.startsWith("[")) return true; // IPv6
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4
  return !host.includes("."); // single label
}

/**
 * The widest domain the browser lets this page set a cookie on, as
 * `.example.com`, found by writing a probe cookie on each suffix from the
 * shortest (two labels) up and deleting it at once. `undefined` (a host-only
 * cookie) for localhost, IP addresses, single-label hosts, or when no suffix
 * is accepted.
 */
export function resolveCookieDomain(hostname?: string): string | undefined {
  let host = hostname;
  if (host === undefined) {
    try {
      host = typeof window !== "undefined" ? window.location.hostname : undefined;
    } catch {
      host = undefined;
    }
  }
  if (!host || !hasDocument()) return undefined;
  host = host.toLowerCase().replace(/\.$/, "");
  if (isIpOrLocal(host)) return undefined;
  const labels = host.split(".");
  for (let n = 2; n <= labels.length; n++) {
    const candidate = labels.slice(labels.length - n).join(".");
    const attrs = `; Path=/; Domain=.${candidate}`;
    writeCookie(TLD_PROBE, "1", attrs);
    const accepted = readCookie(TLD_PROBE) === "1";
    writeCookie(TLD_PROBE, "", `${attrs}; Max-Age=0`);
    if (accepted) return `.${candidate}`;
  }
  return undefined;
}

function parseIdentityCookie(raw: string | null): IdentityState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const out: IdentityState = {};
  for (const key of IDENTITY_KEYS) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") out[key] = value;
  }
  return out.cohorly_distinct_id ? out : null;
}

/**
 * Serializes the identity for the cookie, leaving `cohorly_first_touch` out
 * when the encoded value would pass `MAX_IDENTITY_COOKIE_BYTES`, so the
 * identity keys always fit.
 */
export function serializeIdentityCookie(state: IdentityState): string {
  const pick = (withFirstTouch: boolean) => {
    const out: IdentityState = {};
    for (const key of IDENTITY_KEYS) {
      if (key === "cohorly_first_touch" && !withFirstTouch) continue;
      if (state[key] !== undefined) out[key] = state[key];
    }
    return encodeURIComponent(JSON.stringify(out));
  };
  const full = pick(true);
  return full.length <= MAX_IDENTITY_COOKIE_BYTES ? full : pick(false);
}

function readLocalIdentity(): IdentityState {
  const out: IdentityState = {};
  for (const key of IDENTITY_KEYS) {
    const value = localStorageAdapter.get(key);
    if (value !== null && value !== "") out[key] = value;
  }
  return out;
}

const isIdentified = (s: IdentityState) => s.cohorly_anonymous === "0";

function parseTs(value: string | undefined): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function maxTs(a: string | undefined, b: string | undefined): string | undefined {
  const na = parseTs(a);
  const nb = parseTs(b);
  if (na === 0 && nb === 0) return undefined;
  return na >= nb ? a : b;
}

/**
 * Picks the identity when localStorage and the cookie disagree:
 * - a newer logout (`cohorly_reset_at` > the other side's `cohorly_identified_at`)
 *   beats a stale identified session across subdomains;
 * - otherwise an identified side beats an anonymous one;
 * - both identified: localStorage wins (the session running here is never clobbered);
 * - both anonymous: the cookie wins unless localStorage carries a newer reset;
 * - opt-out on either side wins on both;
 * - the loser's first touch fills in when the winner has none.
 */
export function reconcileIdentity(
  local: IdentityState,
  cookie: IdentityState | null,
): IdentityState {
  if (!cookie) return { ...local };
  if (!local.cohorly_distinct_id) {
    const out: IdentityState = { ...cookie };
    if (!out.cohorly_first_touch && local.cohorly_first_touch) {
      out.cohorly_first_touch = local.cohorly_first_touch;
    }
    if (local.cohorly_opt_out === "1") out.cohorly_opt_out = "1";
    return out;
  }
  let winner: IdentityState;
  let loser: IdentityState;
  const same =
    local.cohorly_distinct_id === cookie.cohorly_distinct_id &&
    (local.cohorly_device_id ?? cookie.cohorly_device_id) ===
      (cookie.cohorly_device_id ?? local.cohorly_device_id);
  if (same) {
    winner = { ...cookie, ...local };
    loser = cookie;
  } else if (isIdentified(local) !== isIdentified(cookie)) {
    const [identified, anonymous] = isIdentified(local) ? [local, cookie] : [cookie, local];
    const resetBeatsLogin =
      parseTs(anonymous.cohorly_reset_at) > parseTs(identified.cohorly_identified_at) &&
      parseTs(anonymous.cohorly_reset_at) >= parseTs(identified.cohorly_reset_at);
    [winner, loser] = resetBeatsLogin ? [anonymous, identified] : [identified, anonymous];
  } else if (isIdentified(local)) {
    [winner, loser] = [local, cookie];
  } else {
    const localResetNewer = parseTs(local.cohorly_reset_at) > parseTs(cookie.cohorly_reset_at);
    [winner, loser] = localResetNewer ? [local, cookie] : [cookie, local];
  }
  const out: IdentityState = {
    cohorly_distinct_id: winner.cohorly_distinct_id,
  };
  if (winner.cohorly_device_id) out.cohorly_device_id = winner.cohorly_device_id;
  if (winner.cohorly_anonymous) out.cohorly_anonymous = winner.cohorly_anonymous;
  const resetAt = same
    ? maxTs(local.cohorly_reset_at, cookie.cohorly_reset_at)
    : winner.cohorly_reset_at;
  const identifiedAt = same
    ? maxTs(local.cohorly_identified_at, cookie.cohorly_identified_at)
    : winner.cohorly_identified_at;
  if (resetAt) out.cohorly_reset_at = resetAt;
  if (identifiedAt) out.cohorly_identified_at = identifiedAt;
  const firstTouch = winner.cohorly_first_touch ?? loser.cohorly_first_touch;
  if (firstTouch) out.cohorly_first_touch = firstTouch;
  if (local.cohorly_opt_out === "1" || cookie.cohorly_opt_out === "1") out.cohorly_opt_out = "1";
  return out;
}

function isIdentityKey(key: string): key is IdentityKey {
  return (IDENTITY_KEYS as readonly string[]).includes(key);
}

/**
 * The web SDK's storage. `"localStorage"` is `localStorageAdapter` untouched
 * (no cookie is ever read or written). `"localStorage+cookie"` (default) and
 * `"cookie"` also keep the identity keys in a first-party cookie (scoped by
 * project token or `cookieName`), shared across subdomains, reconciled with
 * localStorage on creation (`reconcileIdentity`) and written back to both.
 * Queues, flags, super properties and timed events stay in localStorage only.
 * In `"cookie"` mode the identity keys live in the cookie only: identity keys an
 * older install left in localStorage are adopted once and no longer updated.
 */
export function createWebStorage(opts: WebStorageOptions = {}): CohorlyStorage {
  const mode = opts.persistence ?? "localStorage+cookie";
  if (mode === "localStorage") {
    if (
      !localStorageAdapter.get("cohorly_distinct_id") &&
      opts.initialDeviceId !== undefined &&
      DEVICE_ID_PATTERN.test(opts.initialDeviceId)
    ) {
      localStorageAdapter.set("cohorly_distinct_id", opts.initialDeviceId);
      localStorageAdapter.set("cohorly_device_id", opts.initialDeviceId);
      localStorageAdapter.set("cohorly_anonymous", "1");
    }
    return localStorageAdapter;
  }

  if (opts.cookieDomain !== undefined && !isValidCookieAttr(opts.cookieDomain)) {
    throw new Error("[cohorly] invalid cookieDomain");
  }
  const cookieName = identityCookieName(opts);
  const days = opts.cookieExpirationDays ?? 365;
  const domain =
    opts.cookieDomain ??
    (opts.crossSubdomainCookie === false ? undefined : resolveCookieDomain());
  let secure = opts.secureCookie;
  if (secure === undefined) {
    try {
      secure = typeof window !== "undefined" && window.location.protocol === "https:";
    } catch {
      secure = false;
    }
  }
  const attributes = (maxAge: number) =>
    `; Path=/; SameSite=Lax; Max-Age=${maxAge}${domain ? `; Domain=${domain}` : ""}${secure ? "; Secure" : ""}`;

  const local = readLocalIdentity();
  const cookie = parseIdentityCookie(readCookie(cookieName));
  let state = reconcileIdentity(local, cookie);
  if (
    !state.cohorly_distinct_id &&
    opts.initialDeviceId !== undefined &&
    DEVICE_ID_PATTERN.test(opts.initialDeviceId)
  ) {
    state = {
      ...state,
      cohorly_distinct_id: opts.initialDeviceId,
      cohorly_device_id: opts.initialDeviceId,
      cohorly_anonymous: "1",
    };
  }

  const persistCookie = () => {
    if (!state.cohorly_distinct_id) return;
    writeCookie(cookieName, serializeIdentityCookie(state), attributes(Math.round(days * 86400)));
  };

  const writeLocal = mode === "localStorage+cookie";
  // Write the reconciled identity back to both stores.
  for (const key of writeLocal ? IDENTITY_KEYS : []) {
    const value = state[key];
    if (value === undefined) {
      if (local[key] !== undefined) localStorageAdapter.remove(key);
    } else if (local[key] !== value) {
      localStorageAdapter.set(key, value);
    }
  }
  persistCookie();
  // In "cookie" mode, remove legacy localStorage identity keys once the cookie
  // is confirmed persisted so stale localStorage entries never win again on reload.
  if (mode === "cookie" && parseIdentityCookie(readCookie(cookieName)) !== null) {
    for (const key of IDENTITY_KEYS) {
      if (local[key] !== undefined) localStorageAdapter.remove(key);
    }
  }

  return {
    get(key) {
      if (!isIdentityKey(key)) return localStorageAdapter.get(key);
      return state[key] ?? null;
    },
    set(key, value) {
      if (!isIdentityKey(key)) {
        localStorageAdapter.set(key, value);
        return;
      }
      state = { ...state, [key]: value };
      if (writeLocal) localStorageAdapter.set(key, value);
      persistCookie();
    },
    remove(key) {
      if (!isIdentityKey(key)) {
        localStorageAdapter.remove(key);
        return;
      }
      const next = { ...state };
      delete next[key];
      state = next;
      if (writeLocal) localStorageAdapter.remove(key);
      persistCookie();
    },
  };
}
