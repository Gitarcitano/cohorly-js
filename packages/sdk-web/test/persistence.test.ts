import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CohorlyWebOptions } from "../src/index.js";
import { cohorly, init } from "../src/index.js";
import {
  createWebStorage,
  IDENTITY_COOKIE,
  MAX_IDENTITY_COOKIE_BYTES,
  reconcileIdentity,
  resolveCookieDomain,
  serializeIdentityCookie,
} from "../src/storage.js";
import { clearAllCookies } from "./cookies.js";

const API_HOST = "https://app.example.com/api/cohorly";

function start(options: Partial<CohorlyWebOptions> = {}) {
  return init({ apiHost: API_HOST, loadFeatureFlags: false, flushIntervalMs: 0, ...options });
}

function readIdentityCookie(): Record<string, string> | null {
  for (const part of document.cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === IDENTITY_COOKIE) return JSON.parse(decodeURIComponent(rest.join("=")));
  }
  return null;
}

function setIdentityCookie(state: Record<string, string>) {
  document.cookie = `${IDENTITY_COOKIE}=${encodeURIComponent(JSON.stringify(state))}; Path=/`;
}

function seedLocal(state: Record<string, string>) {
  for (const [k, v] of Object.entries(state)) window.localStorage.setItem(k, v);
}

/** Records every string written to document.cookie while still writing it. */
function spyCookieWrites() {
  const proto = Object.getPrototypeOf(document);
  const desc = Object.getOwnPropertyDescriptor(proto, "cookie") as PropertyDescriptor;
  const writes: string[] = [];
  let reads = 0;
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get() {
      reads++;
      return desc.get?.call(document);
    },
    set(value: string) {
      writes.push(value);
      desc.set?.call(document, value);
    },
  });
  return {
    writes,
    reads: () => reads,
    restore: () => {
      delete (document as unknown as { cookie?: string }).cookie;
    },
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  window.localStorage.clear();
  clearAllCookies();
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  clearAllCookies();
});

describe("C1 default persistence and migration", () => {
  it("defaults to localStorage+cookie: a fresh visitor gets the cookie with the 5 identity keys only", () => {
    start({ superProperties: { plan: "pro" } });
    cohorly.track("Viewed");
    cohorly.timeEvent("Later");
    const cookie = readIdentityCookie();
    expect(cookie).not.toBeNull();
    expect(cookie?.cohorly_distinct_id).toBe(cohorly.getDistinctId());
    expect(cookie?.cohorly_device_id).toBe(cohorly.getDeviceId());
    expect(cookie?.cohorly_anonymous).toBe("1");
    for (const key of Object.keys(cookie ?? {})) {
      expect([
        "cohorly_distinct_id",
        "cohorly_device_id",
        "cohorly_anonymous",
        "cohorly_opt_out",
        "cohorly_first_touch",
      ]).toContain(key);
    }
    // Operational keys stay in localStorage.
    expect(window.localStorage.getItem("cohorly_queue")).not.toBeNull();
    expect(window.localStorage.getItem("cohorly_super_props")).not.toBeNull();
    expect(document.cookie).not.toContain("cohorly_queue");
    expect(document.cookie).not.toContain("cohorly_super_props");
    expect(document.cookie).not.toContain("cohorly_timed_events");
    expect(document.cookie).not.toContain("chl_flags");
    expect(document.cookie).not.toContain("cohorly_exception_queue");
  });

  it("an existing localStorage-only install keeps the exact same ids and mirrors them into the cookie", () => {
    const firstTouch = JSON.stringify({ $initial_referrer: "$direct" });
    seedLocal({
      cohorly_distinct_id: "user-7",
      cohorly_device_id: "dev-legacy",
      cohorly_anonymous: "0",
      cohorly_first_touch: firstTouch,
    });
    start();
    expect(cohorly.getDistinctId()).toBe("user-7");
    expect(cohorly.getDeviceId()).toBe("dev-legacy");
    expect(cohorly.isAnonymous()).toBe(false);
    const cookie = readIdentityCookie();
    expect(cookie).toMatchObject({
      cohorly_distinct_id: "user-7",
      cohorly_device_id: "dev-legacy",
      cohorly_anonymous: "0",
      cohorly_first_touch: firstTouch,
    });
  });

  it("same under persistence: cookie", () => {
    seedLocal({ cohorly_distinct_id: "anon-1", cohorly_device_id: "anon-1", cohorly_anonymous: "1" });
    start({ persistence: "cookie" });
    expect(cohorly.getDistinctId()).toBe("anon-1");
    expect(cohorly.getDeviceId()).toBe("anon-1");
    expect(readIdentityCookie()?.cohorly_distinct_id).toBe("anon-1");
  });

  it("a visitor arriving on a subdomain with only the cookie adopts every key into localStorage", () => {
    const firstTouch = JSON.stringify({ $initial_referrer: "https://news.example.org/" });
    setIdentityCookie({
      cohorly_distinct_id: "anon-from-www",
      cohorly_device_id: "anon-from-www",
      cohorly_anonymous: "1",
      cohorly_opt_out: "1",
      cohorly_first_touch: firstTouch,
    });
    start();
    expect(cohorly.getDistinctId()).toBe("anon-from-www");
    expect(cohorly.getDeviceId()).toBe("anon-from-www");
    expect(cohorly.hasOptedOutTracking()).toBe(true);
    expect(window.localStorage.getItem("cohorly_distinct_id")).toBe("anon-from-www");
    expect(window.localStorage.getItem("cohorly_device_id")).toBe("anon-from-www");
    expect(window.localStorage.getItem("cohorly_anonymous")).toBe("1");
    expect(window.localStorage.getItem("cohorly_opt_out")).toBe("1");
    expect(window.localStorage.getItem("cohorly_first_touch")).toBe(firstTouch);
  });

  it("identify() and reset() keep both stores in step", async () => {
    start();
    await cohorly.identify("user-9");
    expect(readIdentityCookie()).toMatchObject({ cohorly_distinct_id: "user-9", cohorly_anonymous: "0" });
    cohorly.reset();
    expect(readIdentityCookie()?.cohorly_distinct_id).toBe(cohorly.getDistinctId());
    expect(readIdentityCookie()?.cohorly_device_id).toBe(cohorly.getDeviceId());
    expect(window.localStorage.getItem("cohorly_distinct_id")).toBe(cohorly.getDistinctId());
  });
});

describe("C2 conflict resolution", () => {
  it("an identified localStorage is never overwritten by an anonymous cookie", () => {
    seedLocal({ cohorly_distinct_id: "user-1", cohorly_device_id: "dev-a", cohorly_anonymous: "0" });
    setIdentityCookie({ cohorly_distinct_id: "anon-b", cohorly_device_id: "anon-b", cohorly_anonymous: "1" });
    start();
    expect(cohorly.getDistinctId()).toBe("user-1");
    expect(cohorly.getDeviceId()).toBe("dev-a");
    expect(readIdentityCookie()).toMatchObject({ cohorly_distinct_id: "user-1", cohorly_device_id: "dev-a" });
  });

  it("an identified cookie takes precedence over an anonymous localStorage", () => {
    seedLocal({ cohorly_distinct_id: "anon-a", cohorly_device_id: "anon-a", cohorly_anonymous: "1" });
    setIdentityCookie({ cohorly_distinct_id: "user-2", cohorly_device_id: "dev-b", cohorly_anonymous: "0" });
    start();
    expect(cohorly.getDistinctId()).toBe("user-2");
    expect(cohorly.getDeviceId()).toBe("dev-b");
    expect(cohorly.isAnonymous()).toBe(false);
    expect(window.localStorage.getItem("cohorly_distinct_id")).toBe("user-2");
    expect(window.localStorage.getItem("cohorly_anonymous")).toBe("0");
  });

  it("both identified and different: localStorage wins and is written back to the cookie", () => {
    seedLocal({ cohorly_distinct_id: "user-local", cohorly_device_id: "dev-l", cohorly_anonymous: "0" });
    setIdentityCookie({ cohorly_distinct_id: "user-cookie", cohorly_device_id: "dev-c", cohorly_anonymous: "0" });
    start();
    expect(cohorly.getDistinctId()).toBe("user-local");
    expect(readIdentityCookie()?.cohorly_distinct_id).toBe("user-local");
  });

  it("both anonymous and different: the cookie wins and is written back to localStorage", () => {
    seedLocal({ cohorly_distinct_id: "anon-local", cohorly_device_id: "anon-local", cohorly_anonymous: "1" });
    setIdentityCookie({ cohorly_distinct_id: "anon-cookie", cohorly_device_id: "anon-cookie", cohorly_anonymous: "1" });
    start();
    expect(cohorly.getDistinctId()).toBe("anon-cookie");
    expect(window.localStorage.getItem("cohorly_distinct_id")).toBe("anon-cookie");
    expect(window.localStorage.getItem("cohorly_device_id")).toBe("anon-cookie");
  });

  it("opt-out on either side wins on both", () => {
    seedLocal({ cohorly_distinct_id: "user-1", cohorly_anonymous: "0", cohorly_device_id: "d", cohorly_opt_out: "1" });
    setIdentityCookie({ cohorly_distinct_id: "user-1", cohorly_anonymous: "0", cohorly_device_id: "d" });
    start();
    expect(cohorly.hasOptedOutTracking()).toBe(true);
    expect(readIdentityCookie()?.cohorly_opt_out).toBe("1");

    window.localStorage.clear();
    clearAllCookies();
    seedLocal({ cohorly_distinct_id: "user-1", cohorly_anonymous: "0", cohorly_device_id: "d" });
    setIdentityCookie({ cohorly_distinct_id: "anon-x", cohorly_anonymous: "1", cohorly_device_id: "anon-x", cohorly_opt_out: "1" });
    start();
    expect(cohorly.getDistinctId()).toBe("user-1");
    expect(cohorly.hasOptedOutTracking()).toBe(true);
    expect(window.localStorage.getItem("cohorly_opt_out")).toBe("1");
  });

  it("reconcileIdentity keeps the loser's first touch when the winner has none", () => {
    const out = reconcileIdentity(
      { cohorly_distinct_id: "user-1", cohorly_anonymous: "0" },
      { cohorly_distinct_id: "anon", cohorly_anonymous: "1", cohorly_first_touch: "{}" },
    );
    expect(out).toEqual({ cohorly_distinct_id: "user-1", cohorly_anonymous: "0", cohorly_first_touch: "{}" });
  });

  it("drops cohorly_first_touch from the cookie past 2048 bytes, never the identity keys", () => {
    const huge = JSON.stringify({ $initial_referrer: `https://example.org/${"x".repeat(3000)}` });
    const serialized = serializeIdentityCookie({
      cohorly_distinct_id: "user-1",
      cohorly_device_id: "dev-1",
      cohorly_anonymous: "0",
      cohorly_first_touch: huge,
    });
    expect(serialized.length).toBeLessThanOrEqual(MAX_IDENTITY_COOKIE_BYTES);
    expect(JSON.parse(decodeURIComponent(serialized))).toEqual({
      cohorly_distinct_id: "user-1",
      cohorly_device_id: "dev-1",
      cohorly_anonymous: "0",
    });

    seedLocal({ cohorly_distinct_id: "user-1", cohorly_device_id: "dev-1", cohorly_anonymous: "0", cohorly_first_touch: huge });
    start();
    expect(readIdentityCookie()).toEqual({
      cohorly_distinct_id: "user-1",
      cohorly_device_id: "dev-1",
      cohorly_anonymous: "0",
    });
    // localStorage still keeps the full first touch.
    expect(window.localStorage.getItem("cohorly_first_touch")).toBe(huge);
  });
});

describe("C3 localStorage-only, domain resolution, initialDeviceId", () => {
  it("persistence: localStorage never reads nor writes document.cookie", () => {
    setIdentityCookie({ cohorly_distinct_id: "anon-cookie", cohorly_anonymous: "1" });
    const spy = spyCookieWrites();
    try {
      start({ persistence: "localStorage" });
      cohorly.track("x");
      cohorly.reset();
      expect(spy.writes).toEqual([]);
      expect(spy.reads()).toBe(0);
      expect(cohorly.getDistinctId()).not.toBe("anon-cookie");
    } finally {
      spy.restore();
    }
  });

  it("resolveCookieDomain returns undefined for localhost, IPs and single-label hosts", () => {
    expect(resolveCookieDomain("localhost")).toBeUndefined();
    expect(resolveCookieDomain("app.localhost")).toBeUndefined();
    expect(resolveCookieDomain("127.0.0.1")).toBeUndefined();
    expect(resolveCookieDomain("[::1]")).toBeUndefined();
    expect(resolveCookieDomain("::1")).toBeUndefined();
    expect(resolveCookieDomain("intranet")).toBeUndefined();
  });

  it("resolveCookieDomain probes the shortest accepted suffix and removes the probe", () => {
    // A browser that refuses public suffixes (`co.uk`) and accepts the registrable domain.
    const jar = new Map<string, string>();
    const writes: string[] = [];
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      set(value: string) {
        writes.push(value);
        const [pair, ...attrs] = value.split(";").map((p) => p.trim());
        const [name, val] = pair.split("=");
        const domain = attrs.find((a) => a.toLowerCase().startsWith("domain="))?.slice(7);
        if (domain === ".co.uk") return;
        if (attrs.some((a) => a.toLowerCase() === "max-age=0")) jar.delete(name);
        else jar.set(name, val);
      },
    });
    try {
      expect(resolveCookieDomain("app.shop.example.co.uk")).toBe(".example.co.uk");
      expect(jar.has("__chl_tld_test")).toBe(false);
      expect(writes.some((w) => w.includes("Domain=.co.uk"))).toBe(true);
      expect(writes.filter((w) => w.includes("Max-Age=0")).length).toBeGreaterThan(0);
    } finally {
      delete (document as unknown as { cookie?: string }).cookie;
    }
  });

  it("crossSubdomainCookie: false omits Domain; an explicit cookieDomain is used as is", () => {
    const spy = spyCookieWrites();
    try {
      const s1 = createWebStorage({ crossSubdomainCookie: false, secureCookie: true });
      s1.set("cohorly_distinct_id", "d-1");
      const write = spy.writes.find((w) => w.startsWith(`${IDENTITY_COOKIE}=`)) ?? "";
      expect(write).not.toContain("Domain=");
      expect(write).toContain("Path=/");
      expect(write).toContain("SameSite=Lax");
      expect(write).toContain("Secure");
      expect(write).toContain(`Max-Age=${365 * 86400}`);
      spy.writes.length = 0;
      const s2 = createWebStorage({ cookieDomain: ".example.com", secureCookie: false, cookieExpirationDays: 30 });
      s2.set("cohorly_distinct_id", "d-2");
      const second = spy.writes.find((w) => w.startsWith(`${IDENTITY_COOKIE}=`)) ?? "";
      expect(second).toContain("Domain=.example.com");
      expect(second).not.toContain("Secure");
      expect(second).toContain(`Max-Age=${30 * 86400}`);
    } finally {
      spy.restore();
    }
  });

  it("initialDeviceId is adopted only when no identity exists anywhere", () => {
    start({ initialDeviceId: "srv-device-1" });
    expect(cohorly.getDistinctId()).toBe("srv-device-1");
    expect(cohorly.getDeviceId()).toBe("srv-device-1");
    expect(cohorly.isAnonymous()).toBe(true);

    window.localStorage.clear();
    clearAllCookies();
    seedLocal({ cohorly_distinct_id: "anon-l", cohorly_device_id: "anon-l", cohorly_anonymous: "1" });
    start({ initialDeviceId: "srv-device-2" });
    expect(cohorly.getDeviceId()).toBe("anon-l");

    window.localStorage.clear();
    clearAllCookies();
    setIdentityCookie({ cohorly_distinct_id: "anon-c", cohorly_device_id: "anon-c", cohorly_anonymous: "1" });
    start({ initialDeviceId: "srv-device-3" });
    expect(cohorly.getDeviceId()).toBe("anon-c");

    window.localStorage.clear();
    clearAllCookies();
    start({ initialDeviceId: "bad value;" });
    expect(cohorly.getDeviceId()).not.toBe("bad value;");
  });
});

describe("C5 getDeviceId and syncDeviceCookie", () => {
  const resetCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/device/reset"));

  it("syncDeviceCookie: reset() posts the new device id, optOutTracking() posts clear", async () => {
    start({ syncDeviceCookie: true });
    cohorly.reset();
    expect(resetCalls()).toHaveLength(1);
    const [url, req] = resetCalls()[0];
    expect(url).toBe(`${API_HOST}/device/reset`);
    expect(JSON.parse((req as { body: string }).body)).toEqual({ device_id: cohorly.getDeviceId() });

    cohorly.optOutTracking();
    expect(resetCalls()).toHaveLength(2);
    expect(JSON.parse((resetCalls()[1][1] as { body: string }).body)).toEqual({ clear: true });
  });

  it("a failing /device/reset never throws", () => {
    fetchMock.mockImplementation(() => {
      throw new Error("boom");
    });
    start({ syncDeviceCookie: true });
    expect(() => cohorly.reset()).not.toThrow();
    fetchMock.mockImplementation(async () => {
      throw new Error("offline");
    });
    expect(() => cohorly.optOutTracking()).not.toThrow();
  });

  it("without syncDeviceCookie, /device/reset is never called", () => {
    start();
    cohorly.reset();
    cohorly.optOutTracking();
    expect(resetCalls()).toHaveLength(0);
    start({ syncDeviceCookie: false });
    cohorly.reset();
    expect(resetCalls()).toHaveLength(0);
  });

  it("syncDeviceCookie holds post-reset track/alias calls until /device/reset finishes", async () => {
    let resolveReset!: (value: Response) => void;
    const order: string[] = [];
    fetchMock.mockImplementation((url) => {
      const target = String(url);
      if (target.endsWith("/device/reset")) {
        order.push("reset-start");
        return new Promise<Response>((resolve) => {
          resolveReset = (res) => {
            order.push("reset-done");
            resolve(res);
          };
        });
      }
      if (target.endsWith("/track")) order.push("track");
      else if (target.endsWith("/alias")) order.push("alias");
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    start({ syncDeviceCookie: true });
    await cohorly.flush();
    order.length = 0;

    cohorly.reset();
    const newId = cohorly.getDeviceId();
    cohorly.track("Post Reset");
    const flushing = cohorly.flush();
    await Promise.resolve();
    expect(order).toEqual(["reset-start"]);

    resolveReset(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await flushing;
    expect(order).toEqual(["reset-start", "reset-done", "track"]);
    const trackCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith("/track") &&
        typeof (init as { body?: string })?.body === "string" &&
        (init as { body: string }).body.includes("Post Reset"),
    );
    expect(trackCall).toBeDefined();
    expect(JSON.parse((trackCall?.[1] as { body: string }).body)[0].properties.distinct_id).toBe(newId);
  });
});

describe("C1/C2 review regressions: cross-subdomain logout, per-token isolation, localStorage initialDeviceId", () => {
  it("cross-subdomain reset_at invalidates a stale local identified session instead of restoring it", () => {
    // Subdomain A identified alice at t=100, then Subdomain B already had alice in localStorage.
    // Subdomain A logs out (reset at t=200), putting anonymous dev-new + reset_at=200 in cookie.
    setIdentityCookie({
      cohorly_distinct_id: "dev-new",
      cohorly_device_id: "dev-new",
      cohorly_anonymous: "1",
      cohorly_reset_at: "200",
    });
    seedLocal({
      cohorly_distinct_id: "alice",
      cohorly_device_id: "dev-old",
      cohorly_anonymous: "0",
      cohorly_identified_at: "100",
    });

    start();
    expect(cohorly.getDistinctId()).toBe("dev-new");
    expect(cohorly.getDeviceId()).toBe("dev-new");
    expect(readIdentityCookie()?.cohorly_distinct_id).toBe("dev-new");

    // A later identify on the same origin sets a newer cohorly_identified_at > reset_at and wins again.
    vi.spyOn(Date, "now").mockReturnValue(500);
    cohorly.identify("bob");
    expect(readIdentityCookie()?.cohorly_distinct_id).toBe("bob");
    expect(readIdentityCookie()?.cohorly_identified_at).toBe("500");
    vi.restoreAllMocks();
  });

  it("isolates identity cookies per token and honors explicit cookieName + validates domains/names", () => {
    start({ token: "proj-alpha" });
    const alphaDev = cohorly.getDeviceId();
    cohorly.identify("alice");
    expect(document.cookie).toContain("cohorly_id_");
    expect(readIdentityCookie()).toBeNull();

    window.localStorage.clear();
    start({ token: "proj-beta" });
    expect(cohorly.getDeviceId()).not.toBe(alphaDev);
    expect(cohorly.getDistinctId()).toBe(cohorly.getDeviceId());

    window.localStorage.clear();
    clearAllCookies();
    start({ token: "proj-beta", cookieName: "custom_coh_id" });
    expect(document.cookie).toContain("custom_coh_id=");

    expect(() => createWebStorage({ mode: "localStorage+cookie", cookieName: "bad;name" })).toThrow();
    expect(() => createWebStorage({ mode: "localStorage+cookie", cookieDomain: "evil.com;Secure" })).toThrow();
  });

  it("localStorage-only mode adopts initialDeviceId cleanly with 0 cookie reads or writes", () => {
    const spy = (() => {
      const desc = Object.getOwnPropertyDescriptor(Document.prototype, "cookie")!;
      let count = 0;
      Object.defineProperty(document, "cookie", {
        configurable: true,
        get() {
          count += 1;
          return desc.get?.call(this) ?? "";
        },
        set(v: string) {
          count += 1;
          desc.set?.call(this, v);
        },
      });
      return {
        readsAndWrites: () => count,
        restore: () => {
          delete (document as unknown as { cookie?: string }).cookie;
        },
      };
    })();
    try {
      start({ persistence: "localStorage", initialDeviceId: "srv-dev-9" });
      expect(cohorly.getDeviceId()).toBe("srv-dev-9");
      expect(cohorly.getDistinctId()).toBe("srv-dev-9");
      cohorly.identify("user-9");
      cohorly.reset();
      expect(spy.readsAndWrites()).toBe(0);
    } finally {
      spy.restore();
    }
  });

  it('persistence: "cookie" clears legacy localStorage identity keys so subsequent identify/reset sticks', () => {
    seedLocal({
      cohorly_distinct_id: "alice",
      cohorly_device_id: "dev-alice",
      cohorly_anonymous: "0",
      cohorly_identified_at: "100",
    });

    start({ persistence: "cookie" });
    expect(cohorly.getDistinctId()).toBe("alice");
    expect(window.localStorage.getItem("cohorly_distinct_id")).toBeNull();
    expect(window.localStorage.getItem("cohorly_device_id")).toBeNull();

    cohorly.identify("bob");
    start({ persistence: "cookie" });
    expect(cohorly.getDistinctId()).toBe("bob");

    cohorly.reset();
    const anonAfterReset = cohorly.getDistinctId();
    expect(anonAfterReset).not.toBe("alice");
    expect(anonAfterReset).not.toBe("bob");
    start({ persistence: "cookie" });
    expect(cohorly.getDistinctId()).toBe(anonAfterReset);
  });
});
