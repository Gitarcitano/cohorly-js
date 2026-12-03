/** Expires every cookie visible to the page (host-only and, when set, domain cookies). */
export function clearAllCookies(): void {
  if (typeof document === "undefined") return;
  const host = typeof window !== "undefined" ? window.location.hostname : "";
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (!name) continue;
    document.cookie = `${name}=; Path=/; Max-Age=0`;
    if (host) {
      const labels = host.split(".");
      for (let n = 2; n <= labels.length; n++) {
        const domain = labels.slice(labels.length - n).join(".");
        document.cookie = `${name}=; Path=/; Domain=.${domain}; Max-Age=0`;
      }
    }
  }
}
