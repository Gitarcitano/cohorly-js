/**
 * Attribute masking and URL sanitizing of session replay (VEL-2470,
 * docs/SESSION-REPLAY.md section 5). rrweb 2.2 masks text and input values
 * but has no hook for attributes, so `data-text="Fulano"` or `title="Fulano"`
 * on a masked element would leave the page as written. This is an rrweb
 * record plugin: its `eventProcessor` runs inside rrweb's emit, before the
 * SDK's `emit` in the recording frame and before the `postMessage` to the
 * parent in a relaying iframe, so both paths leave masked.
 *
 * Inside an element matching the mask selector (the same one rrweb gets as
 * `maskTextSelector`), on the element itself and every descendant:
 * - `data-*`, `title`, `alt`, `aria-label`, `aria-description`,
 *   `placeholder`, `value` and the app's `maskAttributes` are masked like
 *   rrweb masks text (every non-space character becomes `*`, same length);
 * - `href`, `src`, `srcset`, `xlink:href`, `rr_src` (where rrweb 2.2.2
 *   moves the `src` of an iframe whose document it cannot read),
 *   `background` and the `data` of an `<object>` lose their query and
 *   fragment (another scheme than http(s) keeps only `mailto:`, `tel:`...),
 *   then go through `sanitizeUrl`;
 * - every URL of the CSS (see `cleanCss`) of the inline `style` (string or
 *   rrweb's diff object) and of a `<style>`/`<link>` sheet (`_cssText`, the
 *   `<style>` text) is cut the same way; the rest of the CSS is kept byte for
 *   byte.
 * Outside, those URLs go through `sanitizeUrl` only when the app set one, and
 * so do the URLs of the CSS rrweb sends as its own events (StyleSheetRule,
 * StyleDeclaration, AdoptedStyleSheet; cut too when the sheet's owner node is
 * masked). `data:` and `blob:` URLs are never cut, only passed to
 * `sanitizeUrl` when there is one; a local reference (`#icon-user` in an SVG
 * `<use>`, `url(#clip)`) is never touched. `class`, `id`, the text of
 * `style` and rrweb's other `rr_*` are never masked.
 *
 * It walks the FullSnapshot tree and a Mutation's `adds[].node` subtrees
 * (the masked state flows from parent to child, one `closest()` per added
 * root) and checks `attributes[]` entries against the live node. The walk up
 * from a live node crosses shadow roots and, for a same-origin iframe, goes
 * from its document to the `<iframe>` element in the parent, so a later
 * mutation inside a frame under a masked container is masked too. A removed
 * attribute (`null`) stays `null`.
 *
 * Cross-origin iframes (VEL-2152) relay events about nodes the parent's
 * mirror does not know. The plugin leaves every such remote node as it came:
 * an add under a parent the mirror does not know or under an `<iframe>` whose
 * document is unreadable (a cross-origin frame's snapshot), a text, attribute
 * or CSS event whose `id` the mirror does not know. A frame outside every
 * mask so arrives byte for byte as its own SDK sent it. A frame inside one is
 * masked before rrweb sees the message, by the bridge (iframes.ts) with
 * `relayedFrameMasker` below, so the mask never depends on what else rrweb
 * emits in the same dispatch.
 *
 * The serialized objects are rewritten in place, and they are not private to
 * the event: rrweb 2.2.2 keeps each serialized node of a FullSnapshot or an
 * add in its mirror (`mirror.add(n, serializedNode)`), and a Mutation's
 * `attributes[].attributes` is the map of the mutation buffer, which rrweb
 * resets before calling emit. Rewriting is safe in this version because
 * rrweb never reads those attributes back from the mirror afterwards (only
 * `id` and whether a node is there). Revisit on an rrweb upgrade before
 * copying the tree, which would double the cost of every snapshot.
 */
import { absoluteWithoutQuery } from "../network.js";
import { hasUrlSanitizer, sanitizeUrl } from "../url.js";

export const MASK_ATTRIBUTES_PLUGIN = "cohorly/mask-attributes";

/** Masked inside a masked element whatever the app adds. A trailing `*` is a prefix. */
export const DEFAULT_MASKED_ATTRIBUTES: readonly string[] = [
  "data-*",
  "title",
  "alt",
  "aria-label",
  "aria-description",
  "placeholder",
  "value",
];

/** Never masked, even when listed: layout and styling depend on them. */
const NEVER_MASKED = new Set(["class", "id", "style"]);
const URL_ATTRIBUTES = new Set(["href", "src", "xlink:href", "rr_src", "action", "formaction", "poster", "cite"]);
const SRCSET = "srcset";
/** `#icon-user` of an SVG `<use>`: a plain id. A hash route (`#/users/8f2c`) is a URL and is not one. */
const LOCAL_REFERENCE = /^\s*#[\w.:-]*\s*$/;

/** Elements whose text is code, never masked as text: CSS (URLs cleaned) and scripts (left alone). */
const RAW_TEXT_TAGS = new Set(["style", "script"]);

// rrweb-snapshot NodeType and rrweb EventType / IncrementalSource.
const ELEMENT_NODE = 2;
const TEXT_NODE = 3;
const FULL_SNAPSHOT = 2;
const INCREMENTAL = 3;
const MUTATION = 0;
const INPUT = 5;
const STYLE_SHEET_RULE = 8;
const STYLE_DECLARATION = 13;
const ADOPTED_STYLE_SHEET = 15;
const CSS_SOURCES = new Set([STYLE_SHEET_RULE, STYLE_DECLARATION, ADOPTED_STYLE_SHEET]);

interface SerializedNode {
  type: number;
  id?: number;
  tagName?: string;
  attributes?: Record<string, unknown>;
  textContent?: string;
  isStyle?: boolean;
  childNodes?: SerializedNode[];
}

interface MutationData {
  source?: number;
  adds?: { parentId?: number; node?: SerializedNode }[];
  removes?: { id?: number }[];
  texts?: { id?: number; value?: string | null }[];
  attributes?: { id?: number; attributes?: Record<string, unknown> }[];
}

/** StyleSheetRule (`adds[].rule`, `replace`, `replaceSync`), StyleDeclaration (`set.value`) and AdoptedStyleSheet (`styles[].rules[].rule`). */
interface CssData {
  source?: number;
  id?: number;
  adds?: { rule?: string }[];
  replace?: string;
  replaceSync?: string;
  set?: { value?: string | null };
  styles?: { rules?: { rule?: string }[] }[];
}

interface RrwebEventLike {
  type: number;
  data?: unknown;
}

interface NodeMirror {
  getNode(id: number): Node | null;
}

export interface MaskAttributesPlugin {
  name: string;
  options: Record<string, never>;
  getMirror(mirrors: { nodeMirror: NodeMirror }): void;
  eventProcessor<T>(event: T): T;
}

/** Like rrweb's default `maskTextFn`: same length, spaces kept. */
export function maskValue(value: string): string {
  return value.replace(/\S/g, "*");
}

/** Lower-case names and prefixes from the defaults plus the app's list (non-strings and blanks ignored). */
export function attributeMatcher(extra: unknown): (name: string) => boolean {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  const items = [...DEFAULT_MASKED_ATTRIBUTES, ...(Array.isArray(extra) ? extra : [])];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const name = item.trim().toLowerCase();
    if (name === "" || name === "*") continue;
    if (name.endsWith("*")) prefixes.push(name.slice(0, -1));
    else exact.add(name);
  }
  return (name) => {
    const lower = name.toLowerCase();
    if (NEVER_MASKED.has(lower) || lower.startsWith("rr_")) return false;
    return exact.has(lower) || prefixes.some((prefix) => lower.startsWith(prefix));
  };
}

/** The `<iframe>` holding `doc` in the parent, or null (top frame, cross-origin parent). */
function frameElementOf(doc: Node): Element | null {
  try {
    return (doc as Document).defaultView?.frameElement ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether `node` is inside (or is) an element matching `selector`, across
 * shadow roots and up through same-origin iframes. Throws on a selector the
 * DOM rejects: the caller picks which way to fail.
 */
export function insideSelector(node: Node | null, selector: string): boolean {
  let current: Node | null = node;
  while (current) {
    const el = current.nodeType === 1 ? (current as Element) : current.parentElement;
    if (el?.closest(selector)) return true;
    const root = current.getRootNode?.() as (Node & { host?: Element }) | undefined;
    if (!root) return false;
    if (root.host) current = root.host;
    else if (root.nodeType === 9) current = frameElementOf(root);
    else return false;
  }
  return false;
}

/** `insideSelector`, false on an invalid selector (it was validated upstream; never throws here). */
export function insideMask(node: Node | null, selector: string): boolean {
  try {
    return insideSelector(node, selector);
  } catch {
    return false;
  }
}

function isMaskedElement(node: Node | null, selector: string): boolean {
  if (!node || node.nodeType !== 1) return false;
  try {
    return (node as Element).matches(selector);
  } catch {
    return false;
  }
}

/**
 * A URL inside a masked element: http(s) and relative ones without query and
 * fragment; any other scheme keeps only the scheme (the rest of `mailto:`,
 * `tel:` is the personal data itself).
 */
function cutUrl(url: string): string {
  const scheme = /^\s*([a-z][a-z\d+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") return `${scheme}:`;
  return absoluteWithoutQuery(url) ?? url.split(/[?#]/)[0];
}

/** One URL: cut when masked, then the app's `sanitizeUrl`. data: and blob: are never cut. */
function cleanUrl(url: string, masked: boolean): string {
  if (/^\s*(data|blob):/i.test(url)) return hasUrlSanitizer() ? sanitizeUrl(url) : url;
  const base = masked ? cutUrl(url) : url;
  return hasUrlSanitizer() ? sanitizeUrl(base) : base;
}

/**
 * `srcset` candidates, read without a lookbehind (Safari before 16.4 fails to
 * parse one, which would drop the whole chunk): a URL runs to the next
 * whitespace, a comma that ends it separates candidates, otherwise the
 * descriptor runs to the next comma.
 */
function srcsetCandidates(value: string): { url: string; descriptor: string }[] {
  const out: { url: string; descriptor: string }[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i])) i++;
    let end = i;
    while (end < value.length && !/\s/.test(value[end])) end++;
    let url = value.slice(i, end);
    i = end;
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      const comma = value.indexOf(",", i);
      descriptor = value.slice(i, comma === -1 ? value.length : comma).trim();
      i = comma === -1 ? value.length : comma + 1;
    }
    if (url) out.push({ url, descriptor });
  }
  return out;
}

function cleanSrcset(value: string, masked: boolean): string {
  const out: string[] = [];
  for (const { url, descriptor } of srcsetCandidates(value)) {
    const cleaned = cleanUrl(url, masked);
    if (cleaned) out.push(descriptor ? `${cleaned} ${descriptor}` : cleaned);
  }
  return out.join(", ");
}

// ---------------------------------------------------------------------------
// CSS

/** A character that continues a CSS identifier (so `my-url(` is not `url(`). */
function isIdentChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return /[\w\\-]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

const CSS_SPACE = /[ \t\n\r\f]/;

/**
 * CSS escapes decoded (CSS Syntax 4.3.7): `\` + 1 to 6 hex digits + one
 * optional whitespace is that code point (0, a surrogate or past U+10FFFF is
 * U+FFFD), `\` + a line break is a line continuation (gone), `\` + anything
 * else is that character, a trailing `\` is dropped.
 */
export function cssUnescape(raw: string): string {
  if (!raw.includes("\\")) return raw;
  return raw.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([\s\S])|$)/g,
    (_match, hex?: string, newline?: string, char?: string) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        const invalid = code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff;
        return String.fromCodePoint(invalid ? 0xfffd : code);
      }
      if (newline !== undefined) return "";
      return char ?? "";
    },
  );
}

/**
 * A value as a double-quoted CSS string that always parses back to it: `\`
 * and `"` escaped, line breaks as `\a ` (the space ends the hex escape, so a
 * following hex digit stays itself).
 */
export function cssString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r\n|[\r\n\f]/g, "\\a ");
  return `"${escaped}"`;
}

/** End (exclusive) of the string token opening at `start` (a quote); unterminated at a line break or the end. */
function stringEnd(css: string, start: number): { end: number; closed: boolean } {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    const ch = css[i];
    if (ch === quote) return { end: i + 1, closed: true };
    if (ch === "\n" || ch === "\r" || ch === "\f") return { end: i, closed: false };
    i += ch === "\\" ? 2 : 1;
  }
  return { end: css.length, closed: false };
}

function skipSpace(css: string, i: number): number {
  while (i < css.length && CSS_SPACE.test(css[i])) i++;
  return i;
}

/** One URL found by the scanner: `[start, end)` of the text to replace and how to write it back. */
interface CssUrl {
  start: number;
  end: number;
  /** The URL as CSS reads it (escapes decoded). */
  value: string;
  write: (cleaned: string) => string;
}

/**
 * The URLs of a CSS string: `url(...)` (any case, quoted or not, only as a
 * function: not after an identifier character) and the string of `@import
 * "..."`. Comments and every other string are skipped, so a `url(` inside
 * `content: '...'` or `/* ... *\/` is text, never a URL.
 */
function cssUrls(css: string): CssUrl[] {
  const out: CssUrl[] = [];
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === "/" && css[i + 1] === "*") {
      const close = css.indexOf("*/", i + 2);
      i = close === -1 ? css.length : close + 2;
      continue;
    }
    if (ch === "\\") {
      i += 2; // an escaped character is never the start of a token
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = stringEnd(css, i).end;
      continue;
    }
    if (ch === "@" && css.slice(i + 1, i + 7).toLowerCase() === "import" && !isIdentChar(css[i + 7])) {
      let j = i + 7;
      // Whitespace and comments between the keyword and its string.
      for (;;) {
        j = skipSpace(css, j);
        if (css[j] === "/" && css[j + 1] === "*") {
          const close = css.indexOf("*/", j + 2);
          j = close === -1 ? css.length : close + 2;
        } else break;
      }
      if (css[j] === '"' || css[j] === "'") {
        const { end, closed } = stringEnd(css, j);
        const raw = css.slice(j + 1, closed ? end - 1 : end);
        out.push({ start: j, end, value: cssUnescape(raw), write: (cleaned) => cssString(cleaned) });
        i = end;
      } else {
        i = j; // `@import url(...)`: the url( is found next
      }
      continue;
    }
    if ((ch === "u" || ch === "U") && css.slice(i, i + 4).toLowerCase() === "url(" && !isIdentChar(css[i - 1])) {
      const start = i;
      let j = skipSpace(css, i + 4);
      if (css[j] === '"' || css[j] === "'") {
        const { end, closed } = stringEnd(css, j);
        const raw = css.slice(j + 1, closed ? end - 1 : end);
        const after = skipSpace(css, end);
        if (css[after] === ")") {
          out.push({ start, end: after + 1, value: cssUnescape(raw), write: (cleaned) => `url(${cssString(cleaned)})` });
          i = after + 1;
        } else {
          // Not a well-formed url(): the string alone, so the rest stays as written.
          out.push({ start: j, end, value: cssUnescape(raw), write: (cleaned) => cssString(cleaned) });
          i = end;
        }
        continue;
      }
      while (j < css.length && css[j] !== ")") j += css[j] === "\\" ? 2 : 1;
      const raw = css.slice(skipSpace(css, i + 4), Math.min(j, css.length)).replace(/[ \t\n\r\f]+$/, "");
      const end = Math.min(j + 1, css.length);
      out.push({ start, end, value: cssUnescape(raw), write: (cleaned) => `url(${cssString(cleaned)})` });
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

const MAY_HAVE_URL = /url\(|@import/i;

/**
 * Every URL of a CSS string through `cleanUrl`, the rest byte for byte (the
 * layout is the same). An unchanged URL keeps its original bytes, a changed
 * one comes back as a double-quoted string (`url("")` when emptied).
 * `url(#id)` and an empty `url()` are never touched. The value reaches
 * `sanitizeUrl` with its CSS escapes decoded.
 *
 * Covered: `url()` and `@import` strings. Not covered: URLs in a bare string
 * of `image-set()`, `src: local()`... and an escaped function name
 * (`u\72 l(`), which the CSSOM never writes back (rrweb's sheet text and
 * events come from it), only an inline `style` attribute written that way.
 */
export function cleanCss(css: string, masked: boolean): string {
  if (!MAY_HAVE_URL.test(css)) return css;
  let out = "";
  let last = 0;
  for (const url of cssUrls(css)) {
    if (url.value.trim() === "" || LOCAL_REFERENCE.test(url.value)) continue;
    const cleaned = cleanUrl(url.value, masked);
    if (cleaned === url.value) continue;
    out += css.slice(last, url.start) + url.write(cleaned);
    last = url.end;
  }
  return last === 0 ? css : out + css.slice(last);
}

/** rrweb 2.2's `style` attribute mutation: a diff object, `{ prop: value | [value, priority] | false }`. */
function cleanStyleDiff(diff: Record<string, unknown>, masked: boolean): void {
  for (const prop of Object.keys(diff)) {
    const value = diff[prop];
    if (typeof value === "string") diff[prop] = cleanCss(value, masked);
    else if (Array.isArray(value) && typeof value[0] === "string") value[0] = cleanCss(value[0], masked);
  }
}

// ---------------------------------------------------------------------------
// Serialized nodes

/**
 * The attributes of one element. `tag` is its tag (`data` is a URL only on an
 * `<object>`); `shouldMask` which text attributes are masked when `masked`.
 */
function rewriteAttributes(
  attributes: Record<string, unknown>,
  masked: boolean,
  tag: string | undefined,
  shouldMask: (name: string) => boolean,
): void {
  const urls = masked || hasUrlSanitizer();
  for (const name of Object.keys(attributes)) {
    const value = attributes[name];
    const lower = name.toLowerCase();
    if (lower === "style" || lower === "_csstext") {
      if (!urls) continue;
      if (typeof value === "string") attributes[name] = cleanCss(value, masked);
      else if (lower === "style" && typeof value === "object" && value !== null) {
        cleanStyleDiff(value as Record<string, unknown>, masked);
      }
      continue;
    }
    if (typeof value !== "string") continue; // null (removed), a boolean
    const isUrl = URL_ATTRIBUTES.has(lower) || lower === "background" || (lower === "data" && tag === "object");
    if (isUrl && LOCAL_REFERENCE.test(value)) continue;
    if (urls && isUrl) attributes[name] = cleanUrl(value, masked);
    else if (urls && lower === SRCSET) attributes[name] = cleanSrcset(value, masked);
    else if (masked && shouldMask(lower)) attributes[name] = maskValue(value);
  }
}

function tagName(node: SerializedNode): string | undefined {
  return typeof node.tagName === "string" ? node.tagName.toLowerCase() : undefined;
}

interface WalkOptions {
  /** An ancestor of the root is masked. */
  inherited: boolean;
  /** Tag of the root's parent element (a text node right under `<style>`). */
  parentTag: string | undefined;
  shouldMask: (name: string) => boolean;
  /** Whether an element starts a masked subtree by itself. */
  startsMask: (node: SerializedNode) => boolean;
  /** A relayed frame's subtree: its text is masked (rrweb did not use the parent's selector there) and its ids remembered. */
  frame?: FrameState;
  /** Only remember the frame's ids, change nothing (a frame outside every mask). */
  collectOnly?: boolean;
}

/** Walks a serialized subtree, iteratively (a deep page must not overflow the stack). */
function walk(root: SerializedNode, options: WalkOptions): void {
  const { frame, collectOnly = false } = options;
  const stack: [SerializedNode, boolean, string | undefined][] = [[root, options.inherited, options.parentTag]];
  while (stack.length > 0) {
    const [current, parentMasked, parent] = stack.pop() as [SerializedNode, boolean, string | undefined];
    let masked = parentMasked;
    let tag: string | undefined;
    if (current.type === ELEMENT_NODE) {
      tag = tagName(current);
      if (frame && typeof current.id === "number" && tag && (RAW_TEXT_TAGS.has(tag) || tag === "object")) {
        frame.elements.set(current.id, tag);
      }
      if (!masked) masked = options.startsMask(current);
      if (current.attributes && !collectOnly) rewriteAttributes(current.attributes, masked, tag, options.shouldMask);
    } else if (current.type === TEXT_NODE && typeof current.textContent === "string") {
      const rawTag = current.isStyle === true ? "style" : parent !== undefined && RAW_TEXT_TAGS.has(parent) ? parent : undefined;
      if (frame && rawTag && typeof current.id === "number") frame.rawTexts.set(current.id, rawTag);
      if (!collectOnly && rawTag === "style") {
        if (masked || hasUrlSanitizer()) current.textContent = cleanCss(current.textContent, masked);
      } else if (!collectOnly && rawTag === undefined && frame && masked) {
        current.textContent = maskValue(current.textContent);
      }
    }
    if (Array.isArray(current.childNodes)) {
      for (const child of current.childNodes) stack.push([child, masked, tag]);
    }
  }
}

/** The URLs of rrweb's CSS events (rules, declarations, adopted sheets), each through `clean`. */
function cleanCssEvent(data: CssData, clean: (value: string) => string): void {
  if (data.source === STYLE_SHEET_RULE) {
    for (const add of data.adds ?? []) {
      if (typeof add.rule === "string") add.rule = clean(add.rule);
    }
    // CSSStyleSheet.replace() / replaceSync() send the whole sheet text.
    if (typeof data.replace === "string") data.replace = clean(data.replace);
    if (typeof data.replaceSync === "string") data.replaceSync = clean(data.replaceSync);
  } else if (data.source === STYLE_DECLARATION) {
    if (typeof data.set?.value === "string") data.set.value = clean(data.set.value);
  } else {
    for (const style of data.styles ?? []) {
      for (const rule of style.rules ?? []) {
        if (typeof rule.rule === "string") rule.rule = clean(rule.rule);
      }
    }
  }
}

export interface MaskAttributesOptions {
  /** The effective mask selector, already validated (the one rrweb gets as `maskTextSelector`). */
  maskSelector: string;
  /** `sessionReplay.maskAttributes`. */
  maskAttributes?: unknown;
}

/** Whether `node` is an `<iframe>` whose document this window cannot read (cross-origin, sandboxed). */
function isOpaqueFrame(node: Node | null): boolean {
  if (!node || node.nodeName !== "IFRAME") return false;
  try {
    return (node as HTMLIFrameElement).contentDocument === null;
  } catch {
    return true;
  }
}

/** A new plugin per record() call: it keeps that recorder's mirror. */
export function maskAttributesPlugin(options: MaskAttributesOptions): MaskAttributesPlugin {
  const selector = options.maskSelector;
  const shouldMask = attributeMatcher(options.maskAttributes);
  let mirror: NodeMirror | null = null;

  const node = (id: unknown): Node | null => {
    if (typeof id !== "number" || !mirror) return null;
    try {
      return mirror.getNode(id);
    } catch {
      return null;
    }
  };

  const tagOf = (live: Node | null): string | undefined =>
    live?.nodeType === 1 ? live.nodeName.toLowerCase() : undefined;

  const startsMask = (serialized: SerializedNode) => isMaskedElement(node(serialized.id), selector);

  const mutation = (data: MutationData) => {
    for (const add of data.adds ?? []) {
      if (!add.node) continue;
      const parent = node(add.parentId);
      // A node of a cross-origin frame: as the frame sent it (masked by the bridge when its <iframe> is).
      if (!parent || isOpaqueFrame(parent)) continue;
      walk(add.node, { inherited: insideMask(parent, selector), parentTag: tagOf(parent), shouldMask, startsMask });
    }
    for (const change of data.texts ?? []) {
      if (typeof change.value !== "string" || change.value === "") continue;
      // A <style> whose text changed: its URLs like any other CSS. Cheap test first.
      if (!MAY_HAVE_URL.test(change.value)) continue;
      const live = node(change.id);
      // An SVG <style> has a lower-case nodeName.
      if (live?.parentNode?.nodeName.toLowerCase() !== "style") continue;
      const masked = insideMask(live, selector);
      if (masked || hasUrlSanitizer()) change.value = cleanCss(change.value, masked);
    }
    for (const change of data.attributes ?? []) {
      if (!change.attributes) continue;
      const live = node(change.id);
      if (!live) continue;
      rewriteAttributes(change.attributes, insideMask(live, selector), tagOf(live), shouldMask);
    }
  };

  const css = (data: CssData) => {
    // An owner node the mirror does not know is a frame's: as sent. No `id` at
    // all is a constructed sheet known only by its `styleId` (a frame's ones too).
    let owner: Node | null = null;
    if (typeof data.id === "number") {
      owner = node(data.id);
      if (!owner) return;
    }
    let ownerMasked: boolean | undefined;
    cleanCssEvent(data, (value) => {
      if (!MAY_HAVE_URL.test(value)) return value;
      if (ownerMasked === undefined) ownerMasked = owner !== null && insideMask(owner, selector);
      return ownerMasked || hasUrlSanitizer() ? cleanCss(value, ownerMasked) : value;
    });
  };

  const process = (event: RrwebEventLike) => {
    if (event.type === FULL_SNAPSHOT) {
      const root = (event.data as { node?: SerializedNode } | undefined)?.node;
      if (root) walk(root, { inherited: false, parentTag: undefined, shouldMask, startsMask });
      return;
    }
    if (event.type !== INCREMENTAL) return;
    const data = event.data as { source?: number } | undefined;
    if (data?.source === MUTATION) mutation(data as MutationData);
    else if (CSS_SOURCES.has(data?.source as number)) css(data as CssData);
  };

  return {
    name: MASK_ATTRIBUTES_PLUGIN,
    options: {},
    getMirror({ nodeMirror }) {
      mirror = nodeMirror;
    },
    eventProcessor<T>(event: T): T {
      if (typeof event === "object" && event !== null) process(event as unknown as RrwebEventLike);
      return event;
    },
  };
}

// ---------------------------------------------------------------------------
// Relayed frames (iframes.ts)

/**
 * What the parent remembers of one cross-origin frame, by the frame's own
 * node ids: the tag of its `<style>`, `<script>` and `<object>` elements and
 * the raw-text parent of the text nodes under the first two. Filled from every
 * event the frame relays, masked or not (its container can become masked
 * later), and rebuilt from each FullSnapshot of the frame (which resends the
 * whole tree), so it never outgrows the frame's current page; a removed node
 * leaves.
 */
interface FrameState {
  elements: Map<number, string>;
  rawTexts: Map<number, string>;
}

const newFrameState = (): FrameState => ({ elements: new Map(), rawTexts: new Map() });

/**
 * For the bridge: masks an event a cross-origin `<iframe>` relays, in place,
 * before rrweb reads the message, when that `<iframe>` is inside the mask
 * (decided on each message, so a container masked later masks what follows
 * with no new snapshot). Masked, whatever the child's own SDK did: every text
 * node and text change like rrweb masks text, attributes by the rules above
 * with URLs cut, `Input` values, and the URLs of its CSS cut. The code of a
 * `<style>` keeps its rules (URLs cut) and a `<script>`'s is left; a text
 * change of a node the parent never saw is masked (fail closed), and so is a
 * `data` attribute of an element not known to be an `<object>`.
 */
export function relayedFrameMasker(
  options: MaskAttributesOptions,
): (frame: HTMLIFrameElement, event: unknown) => void {
  const selector = options.maskSelector;
  const textAttributes = attributeMatcher(options.maskAttributes);
  const frames = new WeakMap<HTMLIFrameElement, FrameState>();

  return (frame, event) => {
    if (typeof event !== "object" || event === null) return;
    const { type, data } = event as RrwebEventLike;
    let state = frames.get(frame);
    if (!state || type === FULL_SNAPSHOT) {
      state = newFrameState();
      frames.set(frame, state);
    }
    const masked = insideMask(frame, selector);
    const frameState = state;
    const walkOptions = (parentTag: string | undefined): WalkOptions => ({
      inherited: masked,
      parentTag,
      shouldMask: textAttributes,
      startsMask: () => false,
      frame: frameState,
      collectOnly: !masked,
    });

    if (type === FULL_SNAPSHOT) {
      const root = (data as { node?: SerializedNode } | undefined)?.node;
      if (root) walk(root, walkOptions(undefined));
      return;
    }
    if (type !== INCREMENTAL || typeof data !== "object" || data === null) return;
    const source = (data as { source?: number }).source;

    if (source === MUTATION) {
      const mutation = data as MutationData;
      for (const removed of mutation.removes ?? []) {
        if (typeof removed.id !== "number") continue;
        state.elements.delete(removed.id);
        state.rawTexts.delete(removed.id);
      }
      for (const add of mutation.adds ?? []) {
        if (add.node) walk(add.node, walkOptions(typeof add.parentId === "number" ? state.elements.get(add.parentId) : undefined));
      }
      if (!masked) return;
      for (const change of mutation.texts ?? []) {
        if (typeof change.value !== "string" || change.value === "") continue;
        const raw = typeof change.id === "number" ? state.rawTexts.get(change.id) : undefined;
        if (raw === "style") change.value = cleanCss(change.value, true);
        else if (raw === undefined) change.value = maskValue(change.value);
      }
      for (const change of mutation.attributes ?? []) {
        if (!change.attributes) continue;
        const tag = typeof change.id === "number" ? state.elements.get(change.id) : undefined;
        const shouldMask = tag === "object" ? textAttributes : (name: string) => name === "data" || textAttributes(name);
        rewriteAttributes(change.attributes, true, tag, shouldMask);
      }
      return;
    }
    if (!masked) return;
    if (source === INPUT) {
      const input = data as { text?: unknown };
      if (typeof input.text === "string") input.text = maskValue(input.text);
    } else if (CSS_SOURCES.has(source as number)) {
      cleanCssEvent(data as CssData, (value) => cleanCss(value, true));
    }
  };
}
