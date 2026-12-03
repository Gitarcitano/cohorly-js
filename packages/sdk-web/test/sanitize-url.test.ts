import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Breadcrumb, CohorlyWebOptions, TrackedEvent } from "../src/index.js";
import { cohorly, init } from "../src/index.js";
import { clearAllCookies } from "./cookies.js";

// VEL-2470: `sanitizeUrl` on every URL the SDK sends with events, and the
// browser SDK's requests as CORS simple requests.
const API_HOST = "https://ingest.example.com";
const usersToId = (url: string) => url.replace(/\/users\/[^/?#]+/, "/users/:id");

type Props = Record<string, unknown>;

function queued(): { event: string; properties: Props }[] {
  return JSON.parse(window.localStorage.getItem("cohorly_queue") ?? "[]");
}

function lastQueued(name: string): Props | undefined {
  return queued()
    .filter((e) => e.event === name)
    .at(-1)?.properties;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sanitizeUrl (VEL-2470)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  function start(options: Partial<CohorlyWebOptions> = {}) {
    init({ apiHost: API_HOST, token: "tok-web", loadFeatureFlags: false, flushIntervalMs: 0, ...options });
  }

  beforeEach(() => {
    window.localStorage.clear();
    clearAllCookies();
    fetchMock = vi.fn(async (input: unknown) =>
      String(input).includes("/fail") ? new Response("{}", { status: 500 }) : new Response('{"status":1}'),
    );
    vi.stubGlobal("fetch", fetchMock);
    history.replaceState({}, "", "/admin/users/u-123?tab=orders");
    Object.defineProperty(document, "referrer", {
      value: "https://crm.example.com/users/u-77?ref=mail",
      configurable: true,
    });
  });

  afterEach(() => {
    init({ apiHost: API_HOST, loadFeatureFlags: false, flushIntervalMs: 0 });
    delete (document as { referrer?: string }).referrer;
    history.replaceState({}, "", "/");
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("rewrites $current_url, the pageview's URL parts, the referrers and autocapture's $el_href", () => {
    document.body.innerHTML = '<a id="row" href="/admin/users/u-555">Row</a>';
    start({ sanitizeUrl: usersToId, trackPageviews: true, autocapture: true });
    cohorly.track("Opened Profile");
    document.getElementById("row")?.click();

    const pageview = lastQueued("$mp_web_page_view");
    expect(pageview).toMatchObject({
      $current_url: `${location.origin}/admin/users/:id?tab=orders`,
      current_domain: location.hostname,
      current_url_path: "/admin/users/:id",
      current_url_search: "?tab=orders",
      $referrer: "https://crm.example.com/users/:id?ref=mail",
      $referring_domain: "crm.example.com",
      $initial_referrer: "https://crm.example.com/users/:id?ref=mail",
    });
    expect(lastQueued("Opened Profile")?.$current_url).toBe(`${location.origin}/admin/users/:id?tab=orders`);
    expect(lastQueued("$mp_click")?.$el_href).toBe("/admin/users/:id");
    const everything = JSON.stringify(queued());
    for (const id of ["u-123", "u-77", "u-555"]) expect(everything).not.toContain(id);
  });

  it("rewrites the URLs of navigation and failed-request breadcrumbs", async () => {
    history.replaceState({}, "", "/home");
    const seen: TrackedEvent[] = [];
    start({
      sanitizeUrl: usersToId,
      captureExceptions: true,
      beforeSendException: (evt) => {
        seen.push(evt);
        return evt;
      },
    });
    history.pushState({}, "", "/admin/users/u-456");
    await window.fetch("/api/users/u-456/fail?x=1");
    await settle();
    cohorly.captureException(new Error("boom"));

    const crumbs = seen[0].properties.$exception_breadcrumbs as Breadcrumb[];
    const json = JSON.stringify(crumbs);
    expect(json).toContain("/home -> /admin/users/:id");
    expect(json).toContain("GET /api/users/:id/fail 500");
    expect(json).not.toContain("u-456");
    expect(seen[0].properties.$current_url).toBe(`${location.origin}/admin/users/:id`);
  });

  it("a sanitizeUrl that throws sends empty URLs, never the original, and the SDK keeps working", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    document.body.innerHTML = '<a id="row" href="/admin/users/u-555">Row</a>';
    start({
      debug: true,
      sanitizeUrl: () => {
        throw new Error("bad sanitizer");
      },
      trackPageviews: true,
      autocapture: true,
    });
    cohorly.track("Opened Profile");
    document.getElementById("row")?.click();

    expect(lastQueued("$mp_web_page_view")).toMatchObject({
      $current_url: "",
      current_domain: "",
      current_url_path: "",
      current_url_search: "",
    });
    expect(lastQueued("Opened Profile")?.$current_url).toBe("");
    expect(lastQueued("Opened Profile")?.$referrer).toBeUndefined();
    expect(lastQueued("$mp_click")?.$el_href).toBeUndefined();
    const everything = JSON.stringify(queued());
    for (const id of ["u-123", "u-77", "u-555"]) expect(everything).not.toContain(id);
    expect(warn.mock.calls.some((args) => String(args[1]).includes("sanitizeUrl threw"))).toBe(true);
  });

  it("a sanitizeUrl that returns \"\" or a non-string empties the URL the same way", () => {
    for (const sanitizeUrl of [() => "", () => 42 as unknown as string]) {
      window.localStorage.clear();
      clearAllCookies();
      start({ sanitizeUrl, trackPageviews: true });
      cohorly.track("Opened Profile");
      expect(lastQueued("$mp_web_page_view")).toMatchObject({ $current_url: "", current_url_path: "" });
      expect(lastQueued("Opened Profile")?.$current_url).toBe("");
      expect(JSON.stringify(queued())).not.toContain("u-123");
    }
  });

  it("a first-touch referrer persisted by an earlier version goes through sanitizeUrl when sent", () => {
    window.localStorage.setItem(
      "cohorly_first_touch",
      JSON.stringify({
        $initial_referrer: "https://old.example.com/users/u-31?x=1",
        $initial_referring_domain: "old.example.com",
      }),
    );
    start({ sanitizeUrl: (url) => usersToId(url).replace("old.example.com", "partner.example") });
    cohorly.track("Opened Profile");
    expect(lastQueued("Opened Profile")).toMatchObject({
      $initial_referrer: "https://partner.example/users/:id?x=1",
      $initial_referring_domain: "partner.example",
    });
    expect(JSON.stringify(queued())).not.toContain("u-31");
    // The persisted blob is not rewritten.
    expect(window.localStorage.getItem("cohorly_first_touch")).toContain("u-31");
  });

  it("a first touch stored with the hook set is sent as stored, so a hook that is not idempotent runs once", () => {
    const wrap = (url: string) => `<${url}>`;
    start({ sanitizeUrl: wrap });
    cohorly.track("Opened Profile");
    const expected = "<https://crm.example.com/users/u-77?ref=mail>";
    expect(lastQueued("Opened Profile")).toMatchObject({ $referrer: expected, $initial_referrer: expected });
    expect(JSON.parse(window.localStorage.getItem("cohorly_first_touch") ?? "{}").$initial_referrer).toBe(expected);
  });

  it("a referrer the hook emptied is stored as empty, not as $direct, while no referrer stays $direct", () => {
    start({ sanitizeUrl: () => "" });
    cohorly.track("Opened Profile");
    expect(lastQueued("Opened Profile")).toMatchObject({ $initial_referrer: "", $initial_referring_domain: "" });

    window.localStorage.clear();

    clearAllCookies();
    Object.defineProperty(document, "referrer", { value: "", configurable: true });
    start({ sanitizeUrl: () => "" });
    cohorly.track("Opened Profile");
    expect(lastQueued("Opened Profile")).toMatchObject({
      $initial_referrer: "$direct",
      $initial_referring_domain: "$direct",
    });
  });

  it("a legacy first touch the hook empties is sent empty with no domain, not as $direct", () => {
    window.localStorage.setItem(
      "cohorly_first_touch",
      JSON.stringify({
        $initial_referrer: "https://old.example.com/users/u-31?x=1",
        $initial_referring_domain: "old.example.com",
      }),
    );
    start({ sanitizeUrl: () => "" });
    cohorly.track("Opened Profile");
    expect(lastQueued("Opened Profile")).toMatchObject({ $initial_referrer: "", $initial_referring_domain: "" });
  });

  it("a persisted $direct first touch stays $direct with sanitizeUrl", () => {
    window.localStorage.setItem(
      "cohorly_first_touch",
      JSON.stringify({ $initial_referrer: "$direct", $initial_referring_domain: "$direct" }),
    );
    start({ sanitizeUrl: () => "" });
    cohorly.track("Opened Profile");
    expect(lastQueued("Opened Profile")).toMatchObject({
      $initial_referrer: "$direct",
      $initial_referring_domain: "$direct",
    });
  });

  it("stack frame URLs, from a thrown Error and from window.onerror, go through sanitizeUrl", async () => {
    const seen: TrackedEvent[] = [];
    start({
      sanitizeUrl: usersToId,
      captureExceptions: true,
      beforeSendException: (evt) => {
        seen.push(evt);
        return evt;
      },
    });
    const script = `${location.origin}/admin/users/u-123/assets/app.js`;
    const error = new Error("manual boom");
    error.stack = `Error: manual boom\n    at render (${script}:10:5)\n    at main (${script}:20:7)`;
    cohorly.captureException(error);
    window.dispatchEvent(
      new ErrorEvent("error", { message: "Script error.", filename: `${script}?v=2`, lineno: 3, colno: 4 }),
    );
    await settle();

    expect(seen.length).toBe(2);
    type Frame = { filename?: string; abs_path?: string };
    const frames = seen.flatMap(
      (evt) =>
        (evt.properties.$exception_list as { stacktrace?: { frames: Frame[] } }[])[0].stacktrace?.frames ?? [],
    );
    expect(frames.length).toBe(3);
    for (const frame of frames) {
      expect(frame.filename).toMatch(/\/admin\/users\/:id\/assets\/app\.js/);
      expect(frame.abs_path).toBe(frame.filename);
    }
    expect(JSON.stringify(seen.map((e) => e.properties.$exception_list))).not.toContain("u-123");
  });

  it("without sanitizeUrl, URLs are sent as before", () => {
    start({ trackPageviews: true });
    expect(lastQueued("$mp_web_page_view")).toMatchObject({
      $current_url: location.href,
      current_url_path: "/admin/users/u-123",
      $referrer: "https://crm.example.com/users/u-77?ref=mail",
    });
  });
});

describe("simple requests (VEL-2470)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    clearAllCookies();
    fetchMock = vi.fn(async (input: unknown) =>
      String(input).includes("/flags/evaluate")
        ? new Response(JSON.stringify({ flags: {} }))
        : new Response('{"status":1}'),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    init({ apiHost: API_HOST, loadFeatureFlags: false, flushIntervalMs: 0 });
    vi.unstubAllGlobals();
  });

  it("/track, /engage, /alias and /flags/evaluate go as text/plain with no custom header, the token in the body", async () => {
    init({ apiHost: API_HOST, token: "tok-web", flushIntervalMs: 0 });
    cohorly.track("Signed Up");
    await cohorly.people.set({ plan: "pro" });
    // A fresh install is anonymous, so identify() posts /alias.
    await cohorly.identify("user-1");
    await cohorly.reloadFeatureFlags();
    await cohorly.flush();

    const sdkCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith(API_HOST));
    const bodyOf = (path: string) => {
      const call = sdkCalls.find(([url]) => new URL(String(url)).pathname === path);
      return call ? JSON.parse((call[1] as { body: string }).body) : undefined;
    };
    const paths = sdkCalls.map(([url]) => new URL(String(url)).pathname);
    expect(paths).toEqual(expect.arrayContaining(["/track", "/engage", "/alias", "/flags/evaluate"]));
    for (const [url, req] of sdkCalls) {
      const { headers, body } = req as { headers: Record<string, string>; body: string };
      expect(headers).toEqual({ "content-type": "text/plain;charset=UTF-8" });
      expect(new URL(String(url)).search).toBe("");
      // Still a JSON body: the server parses it whatever the content type.
      expect(() => JSON.parse(body)).not.toThrow();
    }

    const tracked = bodyOf("/track") as { event: string; properties: Props }[];
    expect(tracked.find((e) => e.event === "Signed Up")?.properties.token).toBe("tok-web");
    expect(tracked.every((e) => e.properties.token === "tok-web")).toBe(true);
    expect(bodyOf("/alias")).toMatchObject({ distinct_id: "user-1", token: "tok-web" });
  });
});
