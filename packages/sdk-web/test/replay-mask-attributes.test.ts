import { record } from "@rrweb/record";
import { gunzipSync, strFromU8 } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cohorly, init } from "../src/index.js";
import { cleanCss, maskAttributesPlugin, relayedFrameMasker } from "../src/replay/mask-attributes.js";
import type { IframeRelay } from "../src/replay/relay.js";
import { startIframeRelay } from "../src/replay/relay.js";
import { recordOptions } from "../src/replay/replay.js";
import type { SessionReplayOptions } from "../src/replay/session.js";
import { setUrlSanitizer } from "../src/url.js";
import { clearAllCookies } from "./cookies.js";

// VEL-2470: attributes inside a masked element, and URLs, with the real
// @rrweb/record on jsdom (the plugin runs inside rrweb's emit).

interface SNode {
  type: number;
  id: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  childNodes?: SNode[];
}

interface RrEvent {
  type: number;
  data: {
    node?: SNode;
    source?: number;
    href?: string;
    adds?: { parentId: number; node: SNode }[];
    attributes?: { id: number; attributes: Record<string, unknown> }[];
  };
}

const usersToId = (url: string) => url.replace(/\/users\/[^/?#]+/, "/users/:id");

const FIXTURE = `
  <span data-cohorly-mask data-text="Fulano" title="Fulano" class="x" id="y" style="color: red;" tooltip="Fulano" x-name="Fulano">Fulano</span>
  <span id="public" data-text="Visible" title="Visible title">Public</span>
  <div id="box" class="pii" data-user="u-123" aria-label="Fulano de Tal">
    <a id="inside" href="https://app.example.com/admin/users/u-123?email=fulano%40example.com#tab">Profile</a>
    <a id="mail" href="mailto:fulano@example.com">Mail</a>
    <img id="avatar" src="https://cdn.example.com/avatars/u-123.png?sig=abc" srcset="https://cdn.example.com/a/u-123.png?x=1 1x, https://cdn.example.com/a/u-123@2x.png?x=1 2x">
    <form id="pay" action="https://pay.example.com/users/u-123/charge?card=4111"><button id="go" formaction="https://pay.example.com/users/u-123/retry?x=1">Go</button></form>
    <video id="clip" poster="https://cdn.example.com/posters/u-123.png?s=1"></video>
    <blockquote id="quote" cite="https://app.example.com/users/u-123?q=1">q</blockquote>
    <img id="tight" srcset="https://cdn.example.com/t/u-123.png?x=1 1x,https://cdn.example.com/t/u-123@2x.png?x=1 2x,https://cdn.example.com/t/u-123@3x.png?x=1, https://cdn.example.com/t/u-123@4x.png?x=1 4x">
    <svg id="icons"><use id="use-hash" href="#/users/u-123/orders"/><use id="use-href" href="#icon-user"/><use id="use-xlink" xlink:href="#icon-x"/></svg>
  </div>
  <a id="outside" href="https://app.example.com/admin/users/u-9?tab=1">Other</a>
`;

/** The serialized element whose `id` attribute is `id`, in a FullSnapshot tree. */
function byIdAttr(root: SNode | undefined, id: string): SNode | undefined {
  const stack = root ? [root] : [];
  while (stack.length > 0) {
    const node = stack.pop() as SNode;
    if (node.attributes?.id === id) return node;
    stack.push(...(node.childNodes ?? []));
  }
  return undefined;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("attribute masking with the real rrweb (VEL-2470)", () => {
  let events: RrEvent[];
  let stop: (() => void) | undefined;

  function start(options: SessionReplayOptions = {}) {
    stop = record({
      ...recordOptions({ maskTextSelector: ".pii", ...options }),
      emit: (event: unknown) => events.push(event as RrEvent),
    } as never);
  }

  const snapshot = () => events.find((e) => e.type === 2)?.data.node;
  const mutations = () => events.filter((e) => e.type === 3 && e.data.source === 0);
  const mirrorId = (el: Element) => record.mirror.getId(el);

  beforeEach(() => {
    events = [];
    document.body.innerHTML = FIXTURE;
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    setUrlSanitizer(undefined);
    document.body.innerHTML = "";
  });

  it("the initial snapshot masks text attributes inside a masked element and keeps class, id and style", () => {
    start();
    const tree = snapshot();
    const masked = byIdAttr(tree, "y");
    expect(masked?.attributes).toMatchObject({
      "data-text": "******",
      title: "******",
      class: "x",
      id: "y",
      style: "color: red;",
      "data-cohorly-mask": "",
    });
    // Not in the default list: kept unless maskAttributes names them.
    expect(masked?.attributes?.tooltip).toBe("Fulano");

    const pii = byIdAttr(tree, "inside");
    expect(pii?.attributes?.href).toBe("https://app.example.com/admin/users/u-123");
    expect(byIdAttr(tree, "mail")?.attributes?.href).toBe("mailto:");
    expect(JSON.stringify(tree)).not.toContain("fulano");
    expect(byIdAttr(tree, "box")?.attributes).toMatchObject({
      class: "pii",
      "data-user": "*****",
      "aria-label": "****** ** ***",
    });

    const img = byIdAttr(tree, "avatar");
    expect(img?.attributes?.src).toBe("https://cdn.example.com/avatars/u-123.png");
    expect(img?.attributes?.srcset).toBe(
      "https://cdn.example.com/a/u-123.png 1x, https://cdn.example.com/a/u-123@2x.png 2x",
    );

    expect(byIdAttr(tree, "pay")?.attributes?.action).toBe("https://pay.example.com/users/u-123/charge");
    expect(byIdAttr(tree, "go")?.attributes?.formaction).toBe("https://pay.example.com/users/u-123/retry");
    expect(byIdAttr(tree, "clip")?.attributes?.poster).toBe("https://cdn.example.com/posters/u-123.png");
    expect(byIdAttr(tree, "quote")?.attributes?.cite).toBe("https://app.example.com/users/u-123");
    expect(byIdAttr(tree, "tight")?.attributes?.srcset).toBe(
      "https://cdn.example.com/t/u-123.png 1x, https://cdn.example.com/t/u-123@2x.png 2x, https://cdn.example.com/t/u-123@3x.png, https://cdn.example.com/t/u-123@4x.png 4x",
    );

    // Outside every masked element nothing changes.
    expect(byIdAttr(tree, "public")?.attributes).toMatchObject({ "data-text": "Visible", title: "Visible title" });
    expect(byIdAttr(tree, "outside")?.attributes?.href).toBe("https://app.example.com/admin/users/u-9?tab=1");
  });

  it("local SVG references (#id) are never cut, masked or passed to sanitizeUrl", () => {
    const seen: string[] = [];
    setUrlSanitizer((url: string) => {
      seen.push(url);
      return usersToId(url);
    });
    start();
    const tree = snapshot();
    expect(byIdAttr(tree, "use-href")?.attributes?.href).toBe("#icon-user");
    expect(byIdAttr(tree, "use-xlink")?.attributes?.["xlink:href"]).toBe("#icon-x");
    expect(byIdAttr(tree, "use-hash")?.attributes?.href).not.toContain("u-123");
    expect(seen.filter((url) => url.startsWith("#icon"))).toEqual([]);
  });

  it("data: and blob: URLs are never cut but go through sanitizeUrl, which may empty them", async () => {
    const box = document.getElementById("box") as HTMLElement;
    box.insertAdjacentHTML(
      "beforeend",
      '<img id="data-img" src="data:image/png;base64,AAAA?x=1"><img id="blob-img" src="blob:https://app.example.com/0b1c?x=1">',
    );
    start();
    let tree = snapshot();
    expect(byIdAttr(tree, "data-img")?.attributes?.src).toBe("data:image/png;base64,AAAA?x=1");
    expect(byIdAttr(tree, "blob-img")?.attributes?.src).toBe("blob:https://app.example.com/0b1c?x=1");
    stop?.();
    events = [];

    setUrlSanitizer(() => "");
    start();
    tree = snapshot();
    expect(byIdAttr(tree, "data-img")?.attributes?.src).toBe("");
    expect(byIdAttr(tree, "blob-img")?.attributes?.src).toBe("");
    const later = document.createElement("img");
    later.setAttribute("src", "blob:https://app.example.com/9f9f");
    document.getElementById("public")?.appendChild(later);
    await settle();
    expect(mutations().flatMap((e) => e.data.adds ?? []).find((a) => a.node.id === mirrorId(later))?.node.attributes?.src).toBe("");
  });

  it("an iframe whose document rrweb cannot read keeps its URL in rr_src, which is cleaned like src", async () => {
    const box = document.getElementById("box") as HTMLElement;
    const inside = document.createElement("iframe");
    inside.id = "frame-in";
    inside.src = "https://widgets.example.com/users/u-700/embed?token=abc#x";
    const outside = document.createElement("iframe");
    outside.id = "frame-out";
    outside.src = "https://widgets.example.com/users/u-9/embed?token=def";
    for (const frame of [inside, outside]) {
      Object.defineProperty(frame, "contentDocument", { get: () => null, configurable: true });
    }
    box.appendChild(inside);
    document.body.appendChild(outside);
    setUrlSanitizer(usersToId);
    start();

    const tree = snapshot();
    expect(byIdAttr(tree, "frame-in")?.attributes).toMatchObject({ rr_src: "https://widgets.example.com/users/:id/embed" });
    expect(byIdAttr(tree, "frame-out")?.attributes).toMatchObject({
      rr_src: "https://widgets.example.com/users/:id/embed?token=def",
    });

    inside.src = "https://widgets.example.com/users/u-456/embed?token=ghi";
    await settle();
    const change = mutations()
      .flatMap((e) => e.data.attributes ?? [])
      .find((c) => c.id === mirrorId(inside));
    expect(change?.attributes.rr_src).toBe("https://widgets.example.com/users/:id/embed");
    const sent = JSON.stringify(events);
    for (const secret of ["u-700", "u-456", "u-9", "token=abc", "token=ghi"]) expect(sent).not.toContain(secret);
  });

  it("without sanitizeUrl, rr_src inside a masked element still loses its query", () => {
    const frame = document.createElement("iframe");
    frame.id = "frame-in";
    frame.src = "https://widgets.example.com/embed/u-123?token=abc";
    Object.defineProperty(frame, "contentDocument", { get: () => null, configurable: true });
    document.getElementById("box")?.appendChild(frame);
    start();
    expect(byIdAttr(snapshot(), "frame-in")?.attributes?.rr_src).toBe("https://widgets.example.com/embed/u-123");
  });

  it("a later change inside a same-origin iframe under a masked element is masked too", async () => {
    const frame = document.createElement("iframe");
    frame.id = "same-origin";
    document.getElementById("box")?.appendChild(frame);
    const inner = frame.contentDocument as Document;
    inner.body.innerHTML = '<span id="inner" title="Cicrano">x</span>';
    start();
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 3 && (e.data as { isAttachIframe?: boolean }).isAttachIframe)).toBe(true),
    );

    const span = inner.getElementById("inner") as HTMLElement;
    span.setAttribute("title", "Beltrano");
    span.setAttribute("data-user", "u-321");
    await settle();
    const change = mutations()
      .flatMap((e) => e.data.attributes ?? [])
      .find((c) => c.id === mirrorId(span));
    expect(change?.attributes).toMatchObject({ title: "********", "data-user": "*****" });
    // The page fixture carries "Fulano" in unmasked `tooltip`/`x-name` on purpose: only the iframe's values are checked.
    const sent = JSON.stringify(events);
    for (const secret of ["Cicrano", "Beltrano", "u-321"]) expect(sent).not.toContain(secret);
  });

  it("maskAttributes adds names and prefixes on top of the defaults, never class/id/style", () => {
    start({ maskAttributes: ["TOOLTIP", "x-*", "class", "id", "style"] });
    const masked = byIdAttr(snapshot(), "y");
    expect(masked?.attributes).toMatchObject({
      tooltip: "******",
      "x-name": "******",
      "data-text": "******",
      class: "x",
      id: "y",
      style: "color: red;",
    });
    expect(JSON.stringify(events)).not.toContain("Fulano");
  });

  it("later mutations are masked inside, a removed attribute stays null, and outside stays intact", async () => {
    start();
    const span = document.getElementById("y") as HTMLElement;
    const pub = document.getElementById("public") as HTMLElement;
    span.setAttribute("data-text", "Beltrano");
    span.removeAttribute("title");
    pub.setAttribute("title", "Still visible");
    const added = document.createElement("b");
    added.setAttribute("title", "Ciclano");
    added.setAttribute("data-id", "u-555");
    span.appendChild(added);
    const link = document.createElement("a");
    link.setAttribute("href", "https://app.example.com/admin/users/u-777?email=x%40y.z");
    document.querySelector(".pii")?.appendChild(link);
    await settle();

    const sent = JSON.stringify(mutations());
    for (const secret of ["Beltrano", "Ciclano", "u-555", "u-777?", "x%40y.z"]) expect(sent).not.toContain(secret);

    const changes = mutations().flatMap((e) => e.data.attributes ?? []);
    const spanChange = changes.find((c) => c.id === mirrorId(span));
    expect(spanChange?.attributes["data-text"]).toBe("********");
    expect(spanChange?.attributes.title).toBeNull();
    expect(changes.find((c) => c.id === mirrorId(pub))?.attributes.title).toBe("Still visible");

    const adds = mutations().flatMap((e) => e.data.adds ?? []);
    expect(adds.find((a) => a.node.id === mirrorId(added))?.node.attributes).toMatchObject({
      title: "*******",
      "data-id": "*****",
    });
    expect(adds.find((a) => a.node.id === mirrorId(link))?.node.attributes?.href).toBe(
      "https://app.example.com/admin/users/u-777",
    );
  });

  it("an element that becomes masked later has its own attributes masked from then on", async () => {
    start();
    const pub = document.getElementById("public") as HTMLElement;
    pub.setAttribute("data-cohorly-mask", "");
    pub.setAttribute("data-text", "Now private");
    await settle();
    const change = mutations()
      .flatMap((e) => e.data.attributes ?? [])
      .find((c) => c.id === mirrorId(pub));
    expect(change?.attributes["data-text"]).toBe("*** *******");
  });

  it("a real style change inside a mask, by setAttribute and by el.style, leaves with its URLs cut (VEL-2473)", async () => {
    start();
    const box = document.getElementById("box") as HTMLElement;
    box.setAttribute("style", "color: red; background-image: url('https://cdn.example.com/bg/u-123.png?sig=first')");
    await settle();
    box.style.backgroundImage = "url(https://cdn.example.com/bg/u-456.png?sig=second)";
    await settle();

    const styles = mutations()
      .flatMap((e) => e.data.attributes ?? [])
      .filter((c) => c.id === mirrorId(box) && "style" in c.attributes)
      .map((c) => JSON.stringify(c.attributes.style));
    expect(styles.length).toBeGreaterThanOrEqual(2);
    const sent = styles.join("\n");
    expect(sent).toContain("bg/u-123.png");
    expect(sent).toContain("bg/u-456.png");
    expect(sent).not.toContain("sig=");
  });

  it("with sanitizeUrl, href and src go through it everywhere; inside a mask after the query is cut", () => {
    setUrlSanitizer(usersToId);
    start();
    const tree = snapshot();
    expect(byIdAttr(tree, "inside")?.attributes?.href).toBe("https://app.example.com/admin/users/:id");
    expect(byIdAttr(tree, "outside")?.attributes?.href).toBe("https://app.example.com/admin/users/:id?tab=1");
    expect(byIdAttr(tree, "avatar")?.attributes?.src).toBe("https://cdn.example.com/avatars/u-123.png");
  });

  it("a sanitizeUrl that throws or returns a non-string empties the URL, never sends the original", () => {
    setUrlSanitizer(() => {
      throw new Error("boom");
    });
    start();
    const tree = snapshot();
    expect(byIdAttr(tree, "inside")?.attributes?.href).toBe("");
    expect(byIdAttr(tree, "outside")?.attributes?.href).toBe("");
    expect(byIdAttr(tree, "avatar")?.attributes?.srcset).toBe("");
    stop?.();
    events = [];

    setUrlSanitizer(() => 42);
    start();
    expect(byIdAttr(snapshot(), "outside")?.attributes?.href).toBe("");
    expect(JSON.stringify(events)).not.toContain("u-9");
  });

  it("an invalid maskTextSelector of the app falls back to [data-cohorly-mask] for rrweb and the plugin alike", () => {
    const log = vi.fn();
    expect(recordOptions({ maskTextSelector: "[[nope" }, { log }).maskTextSelector).toBe("[data-cohorly-mask]");
    expect(log).toHaveBeenCalledTimes(1);

    start({ maskTextSelector: "[[nope" });
    const masked = byIdAttr(snapshot(), "y");
    expect(masked?.attributes).toMatchObject({ "data-text": "******", title: "******" });
    expect(JSON.stringify(masked?.childNodes)).not.toContain("Fulano");
  });

  it("an attribute change on a node the mirror does not know (relayed by an iframe) is left as it came", () => {
    const plugin = (recordOptions({}).plugins as { eventProcessor: (e: unknown) => unknown; getMirror: (m: unknown) => void }[])[0];
    plugin.getMirror({ nodeMirror: { getNode: () => null } });
    const event = { type: 3, data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 999, attributes: { title: "kept" } }] } };
    plugin.eventProcessor(event);
    expect(event.data.attributes[0].attributes.title).toBe("kept");
  });
});

describe("iframe relay applies the frame's own options (VEL-2470)", () => {
  let relay: IframeRelay | null = null;

  afterEach(() => {
    relay?.dispose();
    relay = null;
    setUrlSanitizer(undefined);
    document.body.innerHTML = "";
  });

  it("the child records with its maskAttributes, mask selector and sanitizeUrl, so what it posts is already masked", async () => {
    document.body.innerHTML = `<iframe id="parent"></iframe>
      <div class="secret" data-name="Fulano" tooltip="Fulano"><a id="l" href="https://pay.example.com/users/u-1?card=4111">x</a></div>
      <a id="o" href="https://pay.example.com/users/u-2">y</a>`;
    const parent = (document.getElementById("parent") as HTMLIFrameElement).contentWindow as Window;
    setUrlSanitizer(usersToId);
    const record = vi.fn((_options: Record<string, unknown>) => () => {});
    relay = startIframeRelay({
      options: { maskTextSelector: ".secret", maskAttributes: ["tooltip"] },
      origins: ["https://shop.example.com"],
      load: async () => ({ recordOptions, loadRecorder: async () => ({ record }) }),
      suspend: () => {},
      resume: () => {},
      log: () => {},
      parent,
      parentIsCrossOrigin: () => true,
    });
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://shop.example.com",
        source: parent,
        data: { source: "cohorly-replay", v: 1, op: "snapshot" },
      }),
    );
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(1));

    const options = record.mock.calls[0][0];
    expect(options.maskTextSelector).toBe("[data-cohorly-mask], .secret");
    const [plugin] = options.plugins as { eventProcessor: (e: unknown) => unknown; getMirror: (m: unknown) => void }[];
    const container = document.querySelector(".secret") as Element;
    const inner = document.getElementById("l") as Element;
    const outer = document.getElementById("o") as Element;
    const nodes = new Map<number, Node>([
      [2, container],
      [3, inner],
      [4, outer],
    ]);
    plugin.getMirror({ nodeMirror: { getNode: (id: number) => nodes.get(id) ?? null } });
    const event = {
      type: 2,
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2,
              id: 2,
              tagName: "div",
              attributes: { class: "secret", "data-name": "Fulano", tooltip: "Fulano" },
              childNodes: [{ type: 2, id: 3, tagName: "a", attributes: { href: "https://pay.example.com/users/u-1?card=4111" }, childNodes: [] }],
            },
            { type: 2, id: 4, tagName: "a", attributes: { href: "https://pay.example.com/users/u-2" }, childNodes: [] },
          ],
        },
      },
    };
    plugin.eventProcessor(event);
    const json = JSON.stringify(event);
    for (const secret of ["Fulano", "u-1", "u-2", "4111"]) expect(json).not.toContain(secret);
    expect(json).toContain('"class":"secret"');
    expect(json).toContain("https://pay.example.com/users/:id");
  });
});

describe("the SDK's replay with sanitizeUrl and masked attributes (VEL-2470)", () => {
  const API_HOST = "https://ingest.example.com";
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    clearAllCookies();
    window.sessionStorage.clear();
    vi.stubGlobal("CompressionStream", undefined);
    fetchMock = vi.fn(async () => new Response('{"status":1}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    history.replaceState({}, "", "/admin/users/u-123?email=fulano%40example.com");
    document.body.innerHTML = '<p>Public</p><span data-cohorly-mask data-text="Fulano" title="Fulano">Fulano</span>';
  });

  afterEach(() => {
    cohorly.optOutTracking();
    init({ apiHost: API_HOST, loadFeatureFlags: false, flushIntervalMs: 0 });
    vi.unstubAllGlobals();
    history.replaceState({}, "", "/");
    document.body.innerHTML = "";
  });

  const replayRequests = () =>
    fetchMock.mock.calls.filter(
      ([url]) => String(url).startsWith(`${API_HOST}/replay`) && !String(url).includes("/replay/config"),
    );
  const replayBodies = () =>
    replayRequests().map(([, req]) => {
      const { body } = req as { body: string | Uint8Array };
      return typeof body === "string" ? body : strFromU8(gunzipSync(body));
    });

  async function flushReplay(after = 0) {
    await vi.waitFor(
      () => {
        window.dispatchEvent(new Event("pagehide"));
        expect(replayBodies().length).toBeGreaterThan(after);
      },
      { timeout: 5000, interval: 50 },
    );
  }

  it("the page URL and $network URLs go through sanitizeUrl after the query is cut; masked attributes never leave", async () => {
    init({
      apiHost: API_HOST,
      token: "tok",
      loadFeatureFlags: false,
      flushIntervalMs: 0,
      sanitizeUrl: usersToId,
      sessionReplay: { sampleRate: 1 },
    });
    await flushReplay();
    const before = replayBodies().length;
    await window.fetch("https://api.example.com/users/u-123/orders?page=2");
    await flushReplay(before);

    const sent = replayBodies().join("\n");
    const events = replayBodies().flatMap((b) => (JSON.parse(b) as { events: RrEvent[] }).events);
    const meta = events.find((e) => e.type === 4);
    expect(meta?.data.href).toBe(`${location.origin}/admin/users/:id`);
    expect(sent).toContain("https://api.example.com/users/:id/orders");
    for (const secret of ["u-123", "fulano", "Fulano", "page=2"]) expect(sent).not.toContain(secret);
  });

  it("a sanitizeUrl that returns \"\" leaves the page URL empty and the recording going", async () => {
    init({
      apiHost: API_HOST,
      token: "tok",
      loadFeatureFlags: false,
      flushIntervalMs: 0,
      sanitizeUrl: () => "",
      sessionReplay: { sampleRate: 1 },
    });
    await flushReplay();
    const events = replayBodies().flatMap((b) => (JSON.parse(b) as { events: RrEvent[] }).events);
    expect(events.find((e) => e.type === 4)?.data.href).toBe("");
    expect(events.some((e) => e.type === 2)).toBe(true);
    expect(replayBodies().join("\n")).not.toContain("u-123");
  });
});

const idsOut = (url: string) => url.replace(/u-\d+/g, ":id");

describe("object[data], background and inline style URLs with the real rrweb (VEL-2473)", () => {
  let events: RrEvent[];
  let stop: (() => void) | undefined;

  const URL_FIXTURE = `
    <div class="pii">
      <object id="obj" data="https://cdn.example.com/docs/u-123.pdf?sig=abc"></object>
      <span id="not-object" data="https://cdn.example.com/docs/u-123.pdf?sig=abc"></span>
      <div id="bg" background="https://cdn.example.com/bg/u-123.png?sig=abc" style="color: red; background-image: url('https://cdn.example.com/bg/u-123.png?sig=abc'); margin: 0px;"></div>
    </div>
    <object id="obj-out" data="https://cdn.example.com/docs/u-9.pdf?sig=def"></object>
    <div id="bg-out" background="https://cdn.example.com/bg/u-9.png?sig=def" style="background: url(https://cdn.example.com/bg/u-9.png?sig=def) no-repeat;"></div>
  `;

  function start() {
    stop = record({
      ...recordOptions({ maskTextSelector: ".pii" }),
      emit: (event: unknown) => events.push(event as RrEvent),
    } as never);
  }

  const snapshot = () => events.find((e) => e.type === 2)?.data.node;
  const mutations = () => events.filter((e) => e.type === 3 && e.data.source === 0);

  beforeEach(() => {
    events = [];
    document.body.innerHTML = URL_FIXTURE;
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    setUrlSanitizer(undefined);
    document.body.innerHTML = "";
  });

  it("inside a mask they lose query and fragment, the rest of the style byte for byte; outside without a hook nothing changes", () => {
    start();
    const tree = snapshot();
    expect(byIdAttr(tree, "obj")?.attributes?.data).toBe("https://cdn.example.com/docs/u-123.pdf");
    expect(byIdAttr(tree, "bg")?.attributes).toMatchObject({
      background: "https://cdn.example.com/bg/u-123.png",
      style: 'color: red; background-image: url("https://cdn.example.com/bg/u-123.png"); margin: 0px;',
    });
    // `data` is a URL only on an <object>, and is not a text attribute either.
    expect(byIdAttr(tree, "not-object")?.attributes?.data).toBe("https://cdn.example.com/docs/u-123.pdf?sig=abc");

    expect(byIdAttr(tree, "obj-out")?.attributes?.data).toBe("https://cdn.example.com/docs/u-9.pdf?sig=def");
    expect(byIdAttr(tree, "bg-out")?.attributes).toMatchObject({
      background: "https://cdn.example.com/bg/u-9.png?sig=def",
      style: "background: url(https://cdn.example.com/bg/u-9.png?sig=def) no-repeat;",
    });
  });

  it("later adds and attribute changes inside a mask are cut the same way", async () => {
    start();
    const obj = document.getElementById("obj") as HTMLElement;
    const bg = document.getElementById("bg") as HTMLElement;
    obj.setAttribute("data", "https://cdn.example.com/docs/u-456.pdf?sig=ghi");
    bg.setAttribute("background", "https://cdn.example.com/bg/u-456.png?sig=ghi");
    const added = document.createElement("object");
    added.setAttribute("data", "https://cdn.example.com/docs/u-789.pdf?sig=jkl");
    document.querySelector(".pii")?.appendChild(added);
    await settle();

    const changes = mutations().flatMap((e) => e.data.attributes ?? []);
    expect(changes.find((c) => c.id === record.mirror.getId(obj))?.attributes.data).toBe(
      "https://cdn.example.com/docs/u-456.pdf",
    );
    expect(changes.find((c) => c.id === record.mirror.getId(bg))?.attributes.background).toBe(
      "https://cdn.example.com/bg/u-456.png",
    );
    const add = mutations()
      .flatMap((e) => e.data.adds ?? [])
      .find((a) => a.node.id === record.mirror.getId(added));
    expect(add?.node.attributes?.data).toBe("https://cdn.example.com/docs/u-789.pdf");
    expect(JSON.stringify(mutations())).not.toContain("sig=");
  });

  it("with sanitizeUrl outside a mask they go through it as written", () => {
    setUrlSanitizer(idsOut);
    start();
    const tree = snapshot();
    expect(byIdAttr(tree, "obj-out")?.attributes?.data).toBe("https://cdn.example.com/docs/:id.pdf?sig=def");
    expect(byIdAttr(tree, "bg-out")?.attributes).toMatchObject({
      background: "https://cdn.example.com/bg/:id.png?sig=def",
      style: 'background: url("https://cdn.example.com/bg/:id.png?sig=def") no-repeat;',
    });
  });

  it("a sanitizeUrl that throws empties them (url(\"\") in CSS), never the original", () => {
    setUrlSanitizer(() => {
      throw new Error("boom");
    });
    start();
    const tree = snapshot();
    expect(byIdAttr(tree, "obj-out")?.attributes?.data).toBe("");
    expect(byIdAttr(tree, "bg-out")?.attributes).toMatchObject({
      background: "",
      style: 'background: url("") no-repeat;',
    });
    expect(byIdAttr(tree, "bg")?.attributes?.style).toBe('color: red; background-image: url(""); margin: 0px;');
  });
});

describe("CSS URLs outside the style attribute (VEL-2473)", () => {
  const CSS =
    '@import "https://fonts.example.com/u-1.css?k=1"; .a{background:url(https://cdn.example.com/u-2.png?s=1)} ' +
    ".b{background:url( 'https://cdn.example.com/u-3.png' )} .c{mask:url(#clip)} " +
    '.d{background:url("data:image/svg+xml;utf8,<svg/>?x")} .e{background-image:image-set("https://cdn.example.com/u-4.png" 1x)}';

  let nodes: Map<number, Node>;

  function plugin() {
    const p = maskAttributesPlugin({ maskSelector: "[data-cohorly-mask], .pii" });
    p.getMirror({ nodeMirror: { getNode: (id: number) => nodes.get(id) ?? null } });
    return p;
  }

  beforeEach(() => {
    document.body.innerHTML = '<style id="s-out"></style><div class="pii"><style id="s-in">x</style></div>';
    nodes = new Map<number, Node>([
      [1, document.getElementById("s-out") as Node],
      [2, document.getElementById("s-in") as Node],
      [3, (document.getElementById("s-in") as Node).firstChild as Node],
      [4, document.querySelector(".pii") as Node],
      [9, document],
    ]);
  });

  afterEach(() => {
    setUrlSanitizer(undefined);
    document.body.innerHTML = "";
  });

  const sheets = (css: string) => ({
    type: 2,
    data: {
      node: {
        type: 0,
        id: 9,
        childNodes: [
          { type: 2, id: 1, tagName: "style", attributes: { _cssText: css }, childNodes: [] },
          {
            type: 2,
            id: 4,
            tagName: "div",
            attributes: { class: "pii" },
            childNodes: [{ type: 2, id: 2, tagName: "style", attributes: {}, childNodes: [{ type: 3, id: 3, textContent: css }] }],
          },
        ],
      },
    },
  });

  it("with sanitizeUrl every url() and @import string goes through it; the rest, url(#id) and image-set strings stay byte for byte", () => {
    const seen: string[] = [];
    setUrlSanitizer((url: string) => {
      seen.push(url);
      return idsOut(url);
    });
    const event = sheets(CSS);
    plugin().eventProcessor(event);
    const [outside, box] = event.data.node.childNodes;
    const inside = box.childNodes[0];
    expect(outside.attributes._cssText).toBe(
      '@import "https://fonts.example.com/:id.css?k=1"; .a{background:url("https://cdn.example.com/:id.png?s=1")} ' +
        '.b{background:url("https://cdn.example.com/:id.png")} .c{mask:url(#clip)} ' +
        '.d{background:url("data:image/svg+xml;utf8,<svg/>?x")} .e{background-image:image-set("https://cdn.example.com/u-4.png" 1x)}',
    );
    expect(seen).toContain("data:image/svg+xml;utf8,<svg/>?x");
    expect(seen.some((url) => url.includes("#clip"))).toBe(false);
    // A <style> inside a mask: cut, then the hook; its text is CSS, never masked as text.
    expect(inside.childNodes[0].textContent).toContain('.a{background:url("https://cdn.example.com/:id.png")}');
    expect(inside.childNodes[0].textContent).toContain('@import "https://fonts.example.com/:id.css"');
    expect(inside.childNodes[0].textContent).toContain('url("data:image/svg+xml;utf8,<svg/>?x")');
  });

  it("without a hook a sheet outside a mask is untouched, one inside is cut (data: never)", () => {
    const event = sheets(CSS);
    plugin().eventProcessor(event);
    const [outside, box] = event.data.node.childNodes;
    const inside = box.childNodes[0];
    expect(outside.attributes._cssText).toBe(CSS);
    const text = inside.childNodes[0].textContent as string;
    expect(text).toContain('.a{background:url("https://cdn.example.com/u-2.png")}');
    expect(text).toContain("data:image/svg+xml;utf8,<svg/>?x");
    expect(text).not.toContain("k=1");
  });

  it("rrweb's own CSS events go through sanitizeUrl with a hook and stay intact without one", () => {
    const events = () => [
      { type: 3, data: { source: 8, id: 1, adds: [{ rule: ".a{background:url(https://cdn.example.com/u-1.png?s=1)}" }] } },
      { type: 3, data: { source: 13, id: 1, index: [0], set: { property: "background", value: "url('https://cdn.example.com/u-2.png?s=2')", priority: "" } } },
      { type: 3, data: { source: 15, id: 9, styleIds: [1], styles: [{ styleId: 1, rules: [{ rule: ".b{background:url(https://cdn.example.com/u-3.png)}" }] }] } },
    ];
    const plain = events();
    for (const event of plain) plugin().eventProcessor(event);
    expect(plain).toEqual(events());

    setUrlSanitizer(idsOut);
    const sanitized = events();
    const p = plugin();
    for (const event of sanitized) p.eventProcessor(event);
    expect(JSON.stringify(sanitized)).not.toMatch(/u-\d/);
    expect((sanitized[0].data as { adds: { rule: string }[] }).adds[0].rule).toBe(
      '.a{background:url("https://cdn.example.com/:id.png?s=1")}',
    );
    expect((sanitized[1].data as { set: { value: string } }).set.value).toBe('url("https://cdn.example.com/:id.png?s=2")');
  });

  it("CSSStyleSheet.replace() and replaceSync() sheet texts go through sanitizeUrl, and stay intact without a hook", () => {
    const events = () => [
      { type: 3, data: { source: 8, id: 1, replace: ".a{background:url(https://cdn.example.com/u-1.png?s=1)}" } },
      { type: 3, data: { source: 8, styleId: 4, replaceSync: ".b{background:url(https://cdn.example.com/u-2.png?s=2)}" } },
    ];
    const plain = events();
    for (const event of plain) plugin().eventProcessor(event);
    expect(plain).toEqual(events());

    setUrlSanitizer(idsOut);
    const sanitized = events();
    const p = plugin();
    for (const event of sanitized) p.eventProcessor(event);
    expect(JSON.stringify(sanitized)).not.toMatch(/u-\d/);
    expect((sanitized[0].data as { replace: string }).replace).toBe('.a{background:url("https://cdn.example.com/:id.png?s=1")}');
    expect((sanitized[1].data as { replaceSync: string }).replaceSync).toBe('.b{background:url("https://cdn.example.com/:id.png?s=2")}');
  });

  it("a rule of a <style> inside a mask is cut even without a hook", () => {
    const event = { type: 3, data: { source: 8, id: 2, adds: [{ rule: ".a{background:url(https://cdn.example.com/u-1.png?s=1)}" }] } };
    plugin().eventProcessor(event);
    expect(event.data.adds[0].rule).toBe('.a{background:url("https://cdn.example.com/u-1.png")}');
  });

  it("a text change of an SVG <style> inside a mask is cut like an HTML one", () => {
    const svgStyle = document.createElementNS("http://www.w3.org/2000/svg", "style");
    svgStyle.textContent = "x";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.appendChild(svgStyle);
    (document.querySelector(".pii") as Element).appendChild(svg);
    nodes.set(20, svgStyle.firstChild as Node);
    const event = {
      type: 3,
      data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 20, value: ".a{background:url(https://cdn.example.com/u-1.png?s=1)}" }] },
    };
    plugin().eventProcessor(event);
    expect(event.data.texts[0].value).toBe('.a{background:url("https://cdn.example.com/u-1.png")}');
  });

  it("a text change of a <style> inside a mask is cut, never masked as text", () => {
    const event = {
      type: 3,
      data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 3, value: ".a{color:red;background:url(https://cdn.example.com/u-1.png?s=1)}" }] },
    };
    plugin().eventProcessor(event);
    expect(event.data.texts[0].value).toBe('.a{color:red;background:url("https://cdn.example.com/u-1.png")}');
  });

  it("an inline style sent as rrweb's diff object has its string values and [value, priority] cleaned", () => {
    const style = () => ({
      "background-image": "url(https://cdn.example.com/u-1.png?s=1)",
      background: ["url('https://cdn.example.com/u-1.png?s=1') no-repeat", "important"],
      color: "red",
      mask: false,
    });
    const event = {
      type: 3,
      data: {
        source: 0,
        adds: [],
        removes: [],
        texts: [],
        attributes: [
          { id: 2, attributes: { style: style() } },
          { id: 1, attributes: { style: style() } },
        ],
      },
    };
    plugin().eventProcessor(event);
    expect(event.data.attributes[0].attributes.style).toEqual({
      "background-image": 'url("https://cdn.example.com/u-1.png")',
      background: ['url("https://cdn.example.com/u-1.png") no-repeat', "important"],
      color: "red",
      mask: false,
    });
    expect(event.data.attributes[1].attributes.style).toEqual(style());
  });
});


describe("the CSS scanner (VEL-2473)", () => {
  afterEach(() => setUrlSanitizer(undefined));

  /** The URLs of `css` as the scanner hands them to sanitizeUrl (escapes decoded), the CSS left as it is. */
  const urlsOf = (css: string): string[] => {
    const seen: string[] = [];
    setUrlSanitizer((url: string) => {
      seen.push(url);
      return url;
    });
    cleanCss(css, false);
    setUrlSanitizer(undefined);
    return seen;
  };

  it("finds url( in any case, only as a function", () => {
    expect(cleanCss(".a{background:URL(https://cdn.example.com/u-1.png?s=1)} .b{mask:Url( 'https://cdn.example.com/u-2.png?s=2' )}", true)).toBe(
      '.a{background:url("https://cdn.example.com/u-1.png")} .b{mask:url("https://cdn.example.com/u-2.png")}',
    );
    const notAFunction = ".a{background:my-url(https://cdn.example.com/u-1.png?s=1)} .b{--x:_url(https://cdn.example.com/u-2.png?s=2)}";
    expect(cleanCss(notAFunction, true)).toBe(notAFunction);
  });

  it("decodes CSS escapes before cutting, so an escaped ? is cut like one", () => {
    const css =
      ".a{background:url(https://cdn.example.com/a.png\\3f name=Fulano)} " +
      '.b{background:url("https://cdn.example.com/b.png\\00003Fname=Fulano")} ' +
      ".c{background:url(https://cdn.example.com/c.png\\?name=Fulano)}";
    const out = cleanCss(css, true);
    expect(out).toBe(
      '.a{background:url("https://cdn.example.com/a.png")} .b{background:url("https://cdn.example.com/b.png")} ' +
        '.c{background:url("https://cdn.example.com/c.png")}',
    );
    expect(urlsOf(css)).toEqual([
      "https://cdn.example.com/a.png?name=Fulano",
      "https://cdn.example.com/b.png?name=Fulano",
      "https://cdn.example.com/c.png?name=Fulano",
    ]);
  });

  it("leaves strings that are not a URL and comments as written, url( inside them included", () => {
    setUrlSanitizer(() => "https://sanitized.example.com/");
    const css =
      ".a::before{content:'url(https://cdn.example.com/a.png?name=Fulano)'} " +
      '.b::after{content:"@import \\"https://x.example.com/?name=Fulano\\""} ' +
      "/* .c{background:url(https://cdn.example.com/c.png?name=Fulano)} */ .d{color:red}";
    expect(cleanCss(css, true)).toBe(css);
  });

  it("keeps url(#id), an empty url() and an unchanged URL byte for byte; @import strings and url() both handled", () => {
    const untouched = ".a{mask:url(#clip)} .b{background:url()} .c{background:url(  'https://cdn.example.com/c.png'  )}";
    expect(cleanCss(untouched, true)).toBe(untouched);
    expect(cleanCss("@import 'https://f.example.com/a.css?k=1' screen; @import url(https://f.example.com/b.css?k=2);", true)).toBe(
      '@import "https://f.example.com/a.css" screen; @import url("https://f.example.com/b.css");',
    );
  });

  it("writes whatever the hook returns as a CSS string that parses back to it", () => {
    for (const returned of ['a"b\\', "line\nbreak", "\\\"", "x\\a b"]) {
      setUrlSanitizer(() => returned);
      const out = cleanCss(".a{background:url(https://cdn.example.com/a.png)}  .z{color:red}", false);
      expect(out.endsWith(")}  .z{color:red}")).toBe(true);
      expect(out).not.toMatch(/[\n\r]/);
      expect(urlsOf(out)).toEqual([returned]);
    }
  });
});

describe("a masked container around a cross-origin <iframe> (VEL-2473)", () => {
  const SELECTOR = "[data-cohorly-mask], .pii";
  const frame = (id: string) => document.getElementById(id) as HTMLIFrameElement;

  /** A frame's FullSnapshot as its rrweb sends it, in the frame's own ids. */
  const snapshot = () => ({
    type: 2,
    data: {
      node: {
        type: 0,
        id: 1,
        childNodes: [
          {
            type: 2,
            id: 2,
            tagName: "html",
            attributes: {},
            childNodes: [
              {
                type: 2,
                id: 3,
                tagName: "style",
                attributes: {},
                childNodes: [{ type: 3, id: 4, textContent: ".a{color:red;background:url(https://cdn.example.com/u-1.png?s=1)}" }],
              },
              { type: 2, id: 5, tagName: "script", attributes: {}, childNodes: [{ type: 3, id: 6, textContent: "SCRIPT_CODE" }] },
              {
                type: 2,
                id: 7,
                tagName: "p",
                attributes: { title: "Fulano", class: "name", style: "background:url(https://cdn.example.com/u-7.png?s=7)" },
                childNodes: [{ type: 3, id: 8, textContent: "Fulano de Tal" }],
              },
              { type: 2, id: 9, tagName: "object", attributes: { data: "https://cdn.example.com/u-2.pdf?s=2" }, childNodes: [] },
            ],
          },
        ],
      },
    },
  });

  /** Later events of the frame, by the same ids. */
  const later = () => ({
    type: 3,
    data: {
      source: 0,
      removes: [] as { parentId: number; id: number }[],
      adds: [
        { parentId: 7, nextId: null, node: { type: 3, id: 10, textContent: "Novo nome" } },
        { parentId: 3, nextId: null, node: { type: 3, id: 11, textContent: ".n{background:url(https://cdn.example.com/u-9.png?s=9)}" } },
      ],
      texts: [
        { id: 8, value: "Beltrano" },
        { id: 4, value: ".b{color:blue;background:url('https://cdn.example.com/u-3.png?s=3')}" },
        { id: 6, value: "SCRIPT_CODE_2" },
        { id: 999, value: "Desconhecido" },
      ],
      attributes: [
        { id: 7, attributes: { title: "Ciclano", href: "https://app.example.com/users/u-4?x=1" } },
        { id: 9, attributes: { data: "https://cdn.example.com/u-5.pdf?s=5" } },
        { id: 998, attributes: { data: "https://cdn.example.com/u-6.pdf?s=6" } },
      ],
    },
  });
  const input = () => ({ type: 3, data: { source: 5, id: 12, text: "4111 1111", isChecked: false } });
  const rule = () => ({ type: 3, data: { source: 8, id: 3, adds: [{ rule: ".r{background:url(https://cdn.example.com/u-8.png?s=8)}", index: 0 }] } });

  beforeEach(() => {
    document.body.innerHTML = '<div class="pii"><iframe id="in"></iframe></div><iframe id="out"></iframe>';
  });

  afterEach(() => {
    setUrlSanitizer(undefined);
    document.body.innerHTML = "";
  });

  it("masks a frame inside the mask: snapshot, text and attribute changes, adds, inputs and CSS; style keeps its rules, script its code", () => {
    const mask = relayedFrameMasker({ maskSelector: SELECTOR });
    const full = snapshot();
    const change = later();
    const typed = input();
    const css = rule();
    for (const event of [full, change, typed, css]) mask(frame("in"), event);

    const [style, script, p, object] = full.data.node.childNodes[0].childNodes;
    expect(style.childNodes[0].textContent).toBe('.a{color:red;background:url("https://cdn.example.com/u-1.png")}');
    expect(script.childNodes[0].textContent).toBe("SCRIPT_CODE");
    expect(p.attributes).toEqual({ title: "******", class: "name", style: 'background:url("https://cdn.example.com/u-7.png")' });
    expect(p.childNodes[0].textContent).toBe("****** ** ***");
    expect(object.attributes).toEqual({ data: "https://cdn.example.com/u-2.pdf" });

    expect(change.data.adds[0].node.textContent).toBe("**** ****");
    expect(change.data.adds[1].node.textContent).toBe('.n{background:url("https://cdn.example.com/u-9.png")}');
    expect(change.data.texts).toEqual([
      { id: 8, value: "********" },
      { id: 4, value: '.b{color:blue;background:url("https://cdn.example.com/u-3.png")}' },
      { id: 6, value: "SCRIPT_CODE_2" },
      // Never seen by the parent: masked.
      { id: 999, value: "************" },
    ]);
    expect(change.data.attributes[0].attributes).toEqual({ title: "*******", href: "https://app.example.com/users/u-4" });
    expect(change.data.attributes[1].attributes).toEqual({ data: "https://cdn.example.com/u-5.pdf" });
    // Not known to be an <object>: masked as text.
    expect(change.data.attributes[2].attributes.data).not.toContain("u-6");
    expect(typed.data.text).toBe("**** ****");
    expect(css.data.adds[0].rule).toBe('.r{background:url("https://cdn.example.com/u-8.png")}');
  });

  it("leaves a frame outside every mask byte for byte, even with the parent's sanitizeUrl", () => {
    setUrlSanitizer((url: string) => url.replace(/u-\d+/g, ":id"));
    const mask = relayedFrameMasker({ maskSelector: SELECTOR });
    const events = [snapshot(), later(), input(), rule()];
    for (const event of events) mask(frame("out"), event);
    expect(events).toEqual([snapshot(), later(), input(), rule()]);
  });

  it("a container masked later masks what follows, with what it learnt while unmasked", () => {
    const mask = relayedFrameMasker({ maskSelector: SELECTOR });
    mask(frame("out"), snapshot());
    const before = later();
    mask(frame("out"), before);
    expect(before).toEqual(later());

    frame("out").setAttribute("data-cohorly-mask", "");
    const after = later();
    mask(frame("out"), after);
    expect(after.data.texts.map((t) => t.value)).toEqual([
      "********",
      '.b{color:blue;background:url("https://cdn.example.com/u-3.png")}',
      "SCRIPT_CODE_2",
      "************",
    ]);
  });

  it("forgets the frame's ids at its next snapshot and at a remove: an old <style> text id reused for plain text is masked", () => {
    const mask = relayedFrameMasker({ maskSelector: SELECTOR });
    mask(frame("in"), snapshot());
    // A new page in the frame: id 4 is now the text of a <p>.
    mask(frame("in"), {
      type: 2,
      data: { node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: "p", attributes: {}, childNodes: [{ type: 3, id: 4, textContent: "x" }] }] } },
    });
    const reused = { type: 3, data: { source: 0, removes: [], adds: [], attributes: [], texts: [{ id: 4, value: "url(Fulano)" }] } };
    mask(frame("in"), reused);
    expect(reused.data.texts[0].value).toBe("***********");

    mask(frame("in"), snapshot());
    const removed = {
      type: 3,
      data: { source: 0, removes: [{ parentId: 3, id: 4 }], adds: [], attributes: [], texts: [{ id: 4, value: "Fulano" }] },
    };
    mask(frame("in"), removed);
    expect(removed.data.texts[0].value).toBe("******");
  });

  it("follows the container across a shadow root", () => {
    document.body.innerHTML = '<div data-cohorly-mask id="host"></div>';
    const root = (document.getElementById("host") as HTMLElement).attachShadow({ mode: "open" });
    root.innerHTML = '<iframe id="shadowed"></iframe>';
    const event = later();
    relayedFrameMasker({ maskSelector: SELECTOR })(root.getElementById("shadowed") as HTMLIFrameElement, event);
    expect(event.data.texts[0].value).toBe("********");
  });
});

describe("the attribute plugin leaves a cross-origin frame's nodes alone (VEL-2473)", () => {
  let nodes: Map<number, Node>;

  function plugin() {
    const p = maskAttributesPlugin({ maskSelector: "[data-cohorly-mask], .pii" });
    p.getMirror({ nodeMirror: { getNode: (id: number) => nodes.get(id) ?? null } });
    return p;
  }

  beforeEach(() => {
    document.body.innerHTML = '<div class="pii"><iframe id="opaque"></iframe><a id="link"></a></div>';
    const opaque = document.getElementById("opaque") as HTMLIFrameElement;
    // jsdom's about:blank is readable; a cross-origin frame's document is not.
    Object.defineProperty(opaque, "contentDocument", { value: null });
    nodes = new Map<number, Node>([
      [10, opaque],
      [11, document.getElementById("link") as Node],
    ]);
    setUrlSanitizer((url: string) => url.replace(/u-\d+/g, ":id"));
  });

  afterEach(() => {
    setUrlSanitizer(undefined);
    document.body.innerHTML = "";
  });

  it("an attach under an unreadable <iframe>, adds under unknown parents, and changes or CSS of unknown ids keep what was sent", () => {
    const remote = () => [
      {
        type: 3,
        data: {
          source: 0,
          isAttachIframe: true,
          removes: [],
          texts: [],
          attributes: [],
          adds: [
            {
              parentId: 10,
              node: { type: 0, id: 100, childNodes: [{ type: 2, id: 101, tagName: "a", attributes: { title: "Fulano", href: "https://x.example.com/u-1?q=1" }, childNodes: [] }] },
            },
          ],
        },
      },
      {
        type: 3,
        data: {
          source: 0,
          removes: [],
          adds: [{ parentId: 101, node: { type: 2, id: 102, tagName: "img", attributes: { src: "https://x.example.com/u-2.png?q=2" }, childNodes: [] } }],
          texts: [{ id: 103, value: "@import 'https://x.example.com/u-3.css?q=3';" }],
          attributes: [{ id: 101, attributes: { href: "https://x.example.com/u-4?q=4", style: "background:url(https://x.example.com/u-5.png)" } }],
        },
      },
      { type: 3, data: { source: 8, id: 104, adds: [{ rule: ".a{background:url(https://x.example.com/u-6.png)}" }] } },
      { type: 3, data: { source: 5, id: 105, text: "Fulano" } },
    ];
    const p = plugin();
    const events = remote();
    for (const event of events) p.eventProcessor(event);
    expect(events).toEqual(remote());

    // The parent's own node in the same mask: cut and sanitized as always.
    const own = { type: 3, data: { source: 0, removes: [], adds: [], texts: [], attributes: [{ id: 11, attributes: { href: "https://x.example.com/u-7?q=7" } }] } };
    p.eventProcessor(own);
    expect(own.data.attributes[0].attributes.href).toBe("https://x.example.com/:id");
  });
});
