import { afterEach, describe, expect, it, vi } from "vitest";
import { createCohorlyProxy, readCohorlyDeviceId } from "../src/server.js";

function fetchMock(body: unknown = { flags: {} }) {
  const mock = vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

function post(path: string, body: unknown) {
  return new Request(`https://app.example.com${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createCohorlyProxy", () => {
  it("omits Origin upstream when the browser sends none", async () => {
    const mock = fetchMock();
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });
    await POST(post("/api/cohorly/track", {}));
    expect(mock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.not.objectContaining({ origin: expect.anything() }),
    }));
  });

  it.each(["track", "engage", "alias", "flags/evaluate", "replay"])("forwards Origin for %s", async (route) => {
    const mock = fetchMock();
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });
    const request = post(`/api/cohorly/${route}`, {});
    request.headers.set("origin", "https://app.example.com");
    await POST(request);
    expect(mock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ origin: "https://app.example.com" }),
    }));
  });

  it("forwards /flags/evaluate upstream, matching the two-segment path", async () => {
    const mock = fetchMock({ flags: { banner: { enabled: true } } });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });

    const res = await POST(
      post("/api/cohorly/flags/evaluate", { distinct_id: "u1" }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ flags: { banner: { enabled: true } } });
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe("http://localhost:4000/flags/evaluate");
    expect(JSON.parse(init.body)).toEqual({ distinct_id: "u1" });
  });

  it("injects the server-side token into a forwarded flag evaluation", async () => {
    const mock = fetchMock();
    const { POST } = createCohorlyProxy({
      apiHost: "http://localhost:4000",
      token: "tok-srv",
    });

    await POST(post("/api/cohorly/flags/evaluate", { distinct_id: "u1" }));

    expect(JSON.parse(mock.mock.calls[0][1].body)).toEqual({
      distinct_id: "u1",
      token: "tok-srv",
    });
  });

  it("still forwards single-segment ingestion paths", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });

    await POST(post("/api/cohorly/track", [{ event: "e", properties: {} }]));
    expect(mock.mock.calls[0][0]).toBe("http://localhost:4000/track");
  });

  it("404s an unknown path, and a bare `evaluate` without its `flags` prefix", async () => {
    fetchMock();
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });

    expect((await POST(post("/api/cohorly/nope", {}))).status).toBe(404);
    expect((await POST(post("/api/cohorly/evaluate", {}))).status).toBe(404);
  });

  it("forwards a /replay chunk as untouched bytes with its encoding, token and query", async () => {
    const mock = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 0, error: "replay quota exceeded" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "120" },
        }),
    );
    vi.stubGlobal("fetch", mock);
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });
    // Not valid UTF-8: a text() round trip would corrupt it.
    const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe, 0x80, 0x00]);

    const res = await POST(
      new Request("https://app.example.com/api/cohorly/replay?token=tok-q&compression=gzip&x=1", {
        method: "POST",
        headers: {
          "content-type": "text/plain;charset=UTF-8",
          "content-encoding": "gzip",
          "x-cohorly-token": "tok-h",
          cookie: "session=secret",
        },
        body: gzip,
      }),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("120");
    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:4000/replay?token=tok-q&compression=gzip");
    expect(init.headers).toEqual({
      "content-type": "text/plain;charset=UTF-8",
      "content-encoding": "gzip",
      "x-cohorly-token": "tok-h",
    });
    expect(new Uint8Array(init.body as ArrayBuffer)).toEqual(gzip);
  });

  it("sends the server-side token as the /replay header, never in the query", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", token: "tok-srv" });

    await POST(
      new Request("https://app.example.com/api/cohorly/replay?token=tok-client", {
        method: "POST",
        body: '{"events":[]}',
      }),
    );

    const [url, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:4000/replay");
    expect((init.headers as Record<string, string>)["x-cohorly-token"]).toBe("tok-srv");
  });
});

function postWith(path: string, body: unknown, headers: Record<string, string> = {}, origin = "https://app.example.com") {
  return new Request(`${origin}${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers,
  });
}

function upstreamBody(mock: ReturnType<typeof vi.fn>, call = 0) {
  return JSON.parse((mock.mock.calls[call] as unknown as [string, RequestInit])[1].body as string);
}

describe("deviceCookie off (default)", () => {
  it("never sends Set-Cookie and 404s the /device routes", async () => {
    fetchMock({ status: 1 });
    const { GET, POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });

    const res = await POST(
      postWith("/api/cohorly/track", [{ event: "e", properties: { distinct_id: "d1", $device_id: "d1" } }]),
    );
    expect(res.headers.get("set-cookie")).toBeNull();
    expect((await GET(new Request("https://app.example.com/api/cohorly/device"))).status).toBe(404);
    expect((await POST(postWith("/api/cohorly/device/reset", { device_id: "x" }))).status).toBe(404);
    expect((await POST(postWith("/api/cohorly/device/reset", { clear: true }))).status).toBe(404);
  });

  it("leaves track bodies untouched even with a cookie", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000" });
    const events = [{ event: "e", properties: { distinct_id: "anon-new", $device_id: "anon-new" } }];
    await POST(postWith("/api/cohorly/track", events, { cookie: "cohorly_device_id=old-dev" }));
    expect(upstreamBody(mock)).toEqual(events);
  });
});

describe("deviceCookie on", () => {
  it("sets an HttpOnly; SameSite=Lax; Path=/ cookie from the first valid $device_id, Secure on https", async () => {
    fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const res = await POST(
      postWith("/api/cohorly/track", [
        { event: "a", properties: { distinct_id: "x", $device_id: "bad value; Domain=evil" } },
        { event: "b", properties: { distinct_id: "dev-1", $device_id: "dev-1" } },
      ]),
    );
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("cohorly_device_id=dev-1");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Max-Age=31536000");
    expect(cookie).toContain("Secure");
    expect(cookie).not.toContain("evil");
  });

  it("omits Secure on http unless configured, and honours custom options", async () => {
    fetchMock({ status: 1 });
    const plain = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const r1 = await plain.POST(
      postWith("/api/cohorly/track", { event: "a", properties: { distinct_id: "d", $device_id: "d" } }, {}, "http://localhost:3000"),
    );
    expect(r1.headers.get("set-cookie")).not.toContain("Secure");

    const custom = createCohorlyProxy({
      apiHost: "http://localhost:4000",
      deviceCookie: { name: "my_dev", secure: true, domain: ".example.com", maxAgeSeconds: 60, sameSite: "strict" },
    });
    const r2 = await custom.POST(
      postWith("/api/cohorly/track", { event: "a", properties: { distinct_id: "d", $device_id: "d" } }, {}, "http://localhost:3000"),
    );
    const c = r2.headers.get("set-cookie") ?? "";
    expect(c).toContain("my_dev=d");
    expect(c).toContain("Secure");
    expect(c).toContain("Domain=.example.com");
    expect(c).toContain("Max-Age=60");
    expect(c).toContain("SameSite=Strict");
  });

  it("rejects unsafe cookie names and domains at creation", () => {
    expect(() => createCohorlyProxy({ deviceCookie: { name: "a;b" } })).toThrow();
    expect(() => createCohorlyProxy({ deviceCookie: { name: "a b" } })).toThrow();
    expect(() => createCohorlyProxy({ deviceCookie: { domain: ".x.com\r\nSet-Cookie: y=1" } })).toThrow();
    expect(() => createCohorlyProxy({ deviceCookie: { domain: "x.com; HttpOnly" } })).toThrow();
  });

  it("never sets the cookie when no $device_id is valid", async () => {
    fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const res = await POST(
      postWith("/api/cohorly/track", [
        { event: "a", properties: { distinct_id: "x", $device_id: "a".repeat(129) } },
        { event: "b", properties: { distinct_id: "y", $device_id: "has space" } },
      ]),
    );
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("only sets the cookie on a 2xx upstream answer", async () => {
    const mock = vi.fn(async () => new Response('{"status":0}', { status: 429, headers: { "retry-after": "3" } }));
    vi.stubGlobal("fetch", mock);
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const res = await POST(
      postWith("/api/cohorly/track", { event: "a", properties: { distinct_id: "d", $device_id: "d" } }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("never forwards the incoming Cookie header upstream", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    await POST(
      postWith(
        "/api/cohorly/track",
        { event: "a", properties: { distinct_id: "d", $device_id: "d" } },
        { cookie: "session=secret; cohorly_device_id=d" },
      ),
    );
    await POST(
      postWith("/api/cohorly/engage", { distinct_id: "d", $set: { a: 1 } }, { cookie: "session=secret" }),
    );
    for (const call of mock.mock.calls as unknown as [string, RequestInit][]) {
      const headers = new Headers(call[1].headers);
      expect(headers.get("cookie")).toBeNull();
    }
  });

  it("moves only explicit anonymous SDK events onto the cookie device id and avoids re-emitting Set-Cookie when cookie exists", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const res = await POST(
      postWith(
        "/api/cohorly/track",
        [
          { event: "a", properties: { distinct_id: "anon-new", $device_id: "anon-new" } },
          { event: "b", properties: { distinct_id: "anon-new" } },
          { event: "c", properties: { distinct_id: "", $device_id: "" } },
        ],
        { cookie: "cohorly_device_id=dev-old" },
      ),
    );
    expect(upstreamBody(mock)).toEqual([
      { event: "a", properties: { distinct_id: "dev-old", $device_id: "dev-old" } },
      { event: "b", properties: { distinct_id: "anon-new" } },
      { event: "c", properties: { distinct_id: "", $device_id: "" } },
    ]);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("on identified events rewrites only $device_id, never distinct_id or $user_id", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    await POST(
      postWith(
        "/api/cohorly/track",
        [
          { event: "a", properties: { distinct_id: "user-1", $user_id: "user-1", $device_id: "anon-new" } },
          { event: "b", properties: { distinct_id: "user-empty", $user_id: "", $device_id: "anon-new" } },
        ],
        { cookie: "cohorly_device_id=dev-old" },
      ),
    );
    expect(upstreamBody(mock)).toEqual([
      { event: "a", properties: { distinct_id: "user-1", $user_id: "user-1", $device_id: "dev-old" } },
      { event: "b", properties: { distinct_id: "user-empty", $user_id: "", $device_id: "anon-new" } },
    ]);
  });

  it("leaves an event whose distinct_id is neither the device nor a user alone", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const events = [{ event: "a", properties: { distinct_id: "custom", $device_id: "anon" } }];
    await POST(postWith("/api/cohorly/track", events, { cookie: "cohorly_device_id=dev-old" }));
    expect(upstreamBody(mock)).toEqual(events);
  });

  it("ignores an invalid cookie value", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const events = [{ event: "a", properties: { distinct_id: "anon", $device_id: "anon" } }];
    const res = await POST(postWith("/api/cohorly/track", events, { cookie: "cohorly_device_id=bad%20value" }));
    expect(upstreamBody(mock)).toEqual(events);
    expect(res.headers.get("set-cookie")).toContain("cohorly_device_id=anon");
  });

  it("rewrites /alias to the cookie id only for valid distinct alias/user payloads", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    await POST(postWith("/api/cohorly/alias", { alias: "anon-new", distinct_id: "user-1" }, { cookie: "cohorly_device_id=dev-old" }));
    expect(upstreamBody(mock)).toEqual({ alias: "dev-old", distinct_id: "user-1" });

    await POST(postWith("/api/cohorly/alias", { alias: "same", distinct_id: "same" }, { cookie: "cohorly_device_id=dev-old" }));
    expect(upstreamBody(mock, 1)).toEqual({ alias: "same", distinct_id: "same" });

    await POST(postWith("/api/cohorly/alias", { alias: "bad alias", distinct_id: "user-1" }, { cookie: "cohorly_device_id=dev-old" }));
    expect(upstreamBody(mock, 2)).toEqual({ alias: "bad alias", distinct_id: "user-1" });

    await POST(postWith("/api/cohorly/alias", { alias: "anon-new", distinct_id: "" }, { cookie: "cohorly_device_id=dev-old" }));
    expect(upstreamBody(mock, 3)).toEqual({ alias: "anon-new", distinct_id: "" });
  });

  it("GET /device returns the cookie id (or null) with no-store", async () => {
    fetchMock();
    const { GET } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const withCookie = await GET(
      new Request("https://app.example.com/api/cohorly/device", { headers: { cookie: "cohorly_device_id=dev-1" } }),
    );
    expect(withCookie.status).toBe(200);
    expect(withCookie.headers.get("cache-control")).toBe("no-store");
    expect(await withCookie.json()).toEqual({ device_id: "dev-1" });
    const without = await GET(new Request("https://app.example.com/api/cohorly/device"));
    expect(await without.json()).toEqual({ device_id: null });
    expect((await GET(new Request("https://app.example.com/api/cohorly/track"))).status).toBe(404);
  });

  it("POST /device/reset rotates or clears the cookie locally, never upstream", async () => {
    const mock = fetchMock();
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    const rotated = await POST(postWith("/api/cohorly/device/reset", { device_id: "dev-2" }));
    expect(rotated.status).toBe(200);
    expect(rotated.headers.get("set-cookie")).toContain("cohorly_device_id=dev-2");
    expect(rotated.headers.get("set-cookie")).toContain("HttpOnly");

    const cleared = await POST(postWith("/api/cohorly/device/reset", { clear: true }));
    expect(cleared.status).toBe(200);
    expect(cleared.headers.get("set-cookie")).toContain("Max-Age=0");

    const invalid = await POST(postWith("/api/cohorly/device/reset", { device_id: "x;Domain=evil" }));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("set-cookie")).toBeNull();

    const crossSite = await POST(
      postWith("/api/cohorly/device/reset", { device_id: "dev-3" }, { "sec-fetch-site": "cross-site" }),
    );
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("set-cookie")).toBeNull();
    expect(mock).not.toHaveBeenCalled();
  });
});

describe("deviceCookie from another site", () => {
  // What an attacker page's auto-submitted `<form method=POST
  // enctype=text/plain>` sends: a JSON body, no cookie under SameSite=Lax.
  const planted = [{ event: "e", properties: { distinct_id: "planted-1", $device_id: "planted-1" } }];
  const track = (headers: Record<string, string>) =>
    postWith("/api/cohorly/track", planted, { "content-type": "text/plain", ...headers });

  it("forwards a cross-site /track but never answers it with Set-Cookie", async () => {
    const mock = fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    for (const headers of [
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { origin: "https://evil.example" },
      { origin: "null" },
    ]) {
      const res = await POST(track(headers));
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
    expect(mock).toHaveBeenCalledTimes(4);
    expect(upstreamBody(mock)).toEqual(planted);
  });

  it("still sets the cookie for the page's own requests, sendBeacon's text/plain included", async () => {
    fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    for (const headers of [
      { "sec-fetch-site": "same-origin" },
      { origin: "https://app.example.com" },
      {},
    ]) {
      const res = await POST(track(headers));
      expect(res.headers.get("set-cookie")).toContain("cohorly_device_id=planted-1");
    }
  });

  it("does not overwrite an existing cookie from a cross-site request", async () => {
    fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    // The browser holds cohorly_device_id=legit-1 but sends no cookie cross-site.
    const res = await POST(track({ "sec-fetch-site": "cross-site", origin: "https://evil.example" }));
    expect(res.headers.get("set-cookie")).toBeNull();
    const reset = await POST(
      postWith("/api/cohorly/device/reset", { device_id: "planted-2" }, { origin: "https://evil.example" }),
    );
    expect(reset.status).toBe(403);
    expect(reset.headers.get("set-cookie")).toBeNull();
  });

  it("matches Origin against the host the browser addressed, behind a proxy", async () => {
    fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({ apiHost: "http://localhost:4000", deviceCookie: true });
    // TLS ends at the proxy: the handler sees http://internal:3000, the browser used https://app.example.com.
    const behind = (headers: Record<string, string>) =>
      postWith("/api/cohorly/track", planted, { "content-type": "text/plain", ...headers }, "http://internal:3000");
    const own = await POST(behind({ origin: "https://app.example.com", "x-forwarded-host": "app.example.com" }));
    expect(own.headers.get("set-cookie")).toContain("cohorly_device_id=planted-1");
    const other = await POST(behind({ origin: "https://evil.example", "x-forwarded-host": "app.example.com" }));
    expect(other.headers.get("set-cookie")).toBeNull();
  });

  it("lets same-site subdomains write a cookie shared through `domain`", async () => {
    fetchMock({ status: 1 });
    const { POST } = createCohorlyProxy({
      apiHost: "http://localhost:4000",
      deviceCookie: { domain: ".example.com" },
    });
    expect(
      (await POST(track({ "sec-fetch-site": "same-site", origin: "https://www.example.com" }))).headers.get(
        "set-cookie",
      ),
    ).toContain("Domain=.example.com");
    // same-site from a sibling outside `domain`, or with no Origin to tell which one: refused.
    expect(
      (await POST(track({ "sec-fetch-site": "same-site", origin: "https://evil.other.example" }))).headers.get(
        "set-cookie",
      ),
    ).toBeNull();
    expect((await POST(track({ "sec-fetch-site": "same-site" }))).headers.get("set-cookie")).toBeNull();
    expect((await POST(track({ origin: "https://www.example.com" }))).headers.get("set-cookie")).toContain(
      "cohorly_device_id=planted-1",
    );
    expect((await POST(track({ origin: "https://example.com.evil.example" }))).headers.get("set-cookie")).toBeNull();
    expect((await POST(track({ "sec-fetch-site": "cross-site" }))).headers.get("set-cookie")).toBeNull();
  });
});

describe("readCohorlyDeviceId", () => {
  it("reads from a Request, Headers or a cookie store, validating the value", () => {
    const req = new Request("https://app.example.com/", { headers: { cookie: "a=1; cohorly_device_id=dev-9" } });
    expect(readCohorlyDeviceId(req)).toBe("dev-9");
    expect(readCohorlyDeviceId(new Headers({ cookie: "cohorly_device_id=dev-8" }))).toBe("dev-8");
    expect(readCohorlyDeviceId({ get: () => ({ value: "dev-7" }) })).toBe("dev-7");
    expect(readCohorlyDeviceId({ get: () => undefined })).toBeNull();
    expect(readCohorlyDeviceId(new Headers({ cookie: "cohorly_device_id=bad%20id" }))).toBeNull();
    expect(readCohorlyDeviceId(new Headers({ cookie: "mine=dev-6" }), { name: "mine" })).toBe("dev-6");
  });
});
