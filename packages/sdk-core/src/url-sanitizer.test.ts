import { describe, expect, it, vi } from "vitest";
import { urlSanitizer } from "./url-sanitizer.js";

describe("urlSanitizer", () => {
  it("leaves the URL unchanged without a hook", () => {
    const warn = vi.fn();
    expect(urlSanitizer(undefined, warn)("https://a.test/u/42")).toBe("https://a.test/u/42");
    expect(urlSanitizer("nope", warn)("https://a.test/u/42")).toBe("https://a.test/u/42");
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns what the hook returns", () => {
    const sanitize = urlSanitizer((u: string) => u.replace(/\/\d+/, "/:id"));
    expect(sanitize("https://a.test/u/42")).toBe("https://a.test/u/:id");
  });

  it("yields an empty string, never the original URL, when the hook throws", () => {
    const warn = vi.fn();
    const sanitize = urlSanitizer(() => {
      throw new Error("boom");
    }, warn);
    expect(sanitize("https://a.test/u/42")).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([[42], [undefined], [null], [{ url: "x" }]])(
    "yields an empty string when the hook returns %p",
    (value) => {
      const warn = vi.fn();
      const sanitize = urlSanitizer(() => value, warn);
      expect(sanitize("https://a.test/u/42")).toBe("");
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it("does not need a warn callback", () => {
    expect(urlSanitizer(() => 1)("https://a.test")).toBe("");
  });
});
