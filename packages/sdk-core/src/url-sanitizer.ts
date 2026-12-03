/**
 * The app's `sanitizeUrl` hook (VEL-2470/VEL-2473), as a pure function so each
 * SDK applies it the same way. Same semantics as `@cohorly/web`: no hook (or
 * a non-function) leaves the URL unchanged; a hook that throws or returns a
 * non-string yields "" - the original URL is never the fallback.
 */
export type UrlSanitizerFn = (url: string) => string;

export function urlSanitizer(
  fn: unknown,
  warn?: (...args: unknown[]) => void,
): (url: string) => string {
  if (typeof fn !== "function") return (url) => url;
  const hook = fn as UrlSanitizerFn;
  return (url) => {
    try {
      const out = hook(url);
      if (typeof out === "string") return out;
      warn?.("sanitizeUrl returned a non-string, the URL is sent empty");
    } catch (err) {
      warn?.("sanitizeUrl threw, the URL is sent empty", err);
    }
    return "";
  };
}
