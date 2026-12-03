import type { CohorlyTransport, FlagsFetcher } from "@cohorly/core";
import { parseRetryAfterMs, TransportError } from "@cohorly/core";

/**
 * Every request the browser SDK makes is a CORS simple request (VEL-2470):
 * a JSON body sent as `text/plain`, no custom header, so a cross-origin
 * apiHost never costs a preflight. The server parses the body as JSON
 * whatever the content type.
 */
export const PLAIN_TEXT_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/plain;charset=UTF-8",
};

/** `fetchTransport` of @cohorly/core, as a simple request. */
export const webTransport: CohorlyTransport = async (url, body) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { ...PLAIN_TEXT_HEADERS },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new TransportError(
      res.status,
      parseRetryAfterMs(res.headers.get("retry-after")),
      `cohorly: request to ${url} failed with status ${res.status}`,
    );
  }
};

/** `fetchFlagsFetcher` of @cohorly/core, as a simple request: undefined on any failure. */
export const webFlagsFetcher: FlagsFetcher = async (url, body) => {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { ...PLAIN_TEXT_HEADERS },
      body: JSON.stringify(body),
    });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
};
