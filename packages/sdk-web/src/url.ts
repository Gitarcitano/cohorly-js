/**
 * The app's `sanitizeUrl` (VEL-2470): one hook for every URL the SDK sends,
 * on events and in session replay. Set by init(); a module-level value like
 * the client itself, so the replay chunk and an iframe relay read the
 * frame's own hook.
 *
 * A hook that throws or returns a non-string yields "": the original URL is
 * never the fallback.
 */
export type UrlSanitizer = (url: string) => string;

let sanitizer: UrlSanitizer | null = null;
let warn: ((...args: unknown[]) => void) | null = null;

export function setUrlSanitizer(
  fn: unknown,
  log?: (...args: unknown[]) => void,
): void {
  sanitizer = typeof fn === "function" ? (fn as UrlSanitizer) : null;
  warn = log ?? null;
}

/** Whether the app set `sanitizeUrl` (replay rewrites every href/src only then). */
export function hasUrlSanitizer(): boolean {
  return sanitizer !== null;
}

/** `url` through the app's hook; unchanged without one. */
export function sanitizeUrl(url: string): string {
  if (!sanitizer) return url;
  try {
    const out = sanitizer(url);
    if (typeof out === "string") return out;
    warn?.("sanitizeUrl returned a non-string, the URL is sent empty");
  } catch (err) {
    warn?.("sanitizeUrl threw, the URL is sent empty", err);
  }
  return "";
}

/** `new URL()` that never throws ("" and garbage give null). */
export function parseUrl(url: string, base?: string): URL | null {
  if (url === "") return null;
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}
