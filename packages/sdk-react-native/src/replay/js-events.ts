/**
 * The JS-side Custom events of a React Native recording (VEL-2229,
 * docs/SESSION-REPLAY.md section 2): `$network` for each `fetch` and
 * `XMLHttpRequest` the app's JS makes, `$console` for its
 * `console.log|info|warn|error`. Same shapes and rules as the web SDK;
 * requests made by native code and native logs are not seen here.
 */
import type { ConsolePayload } from "@cohorly/core";
import { CONSOLE_TAG, consoleRecorder } from "@cohorly/core";
import { CONSOLE_LEVELS, observeConsole } from "../console.js";
import { observeNetwork, sdkRequestMatcher, withoutQuery } from "../network.js";

export const NETWORK_TAG = "$network";
export { CONSOLE_TAG };

/** Prefixes of the SDK's own console lines: `Cohorly: ...` here, `[cohorly]` for `debug` warnings. */
export const RN_SDK_PREFIXES = ["Cohorly:", "[cohorly]"];

export interface NetworkPayload {
  method: string;
  url: string;
  status: number;
  duration_ms: number;
}

export interface JsEventsSink {
  /** Whether an event written now lands in a recording. */
  recording(): boolean;
  /** The session the recording writes to, or null without one. */
  session(): string | null;
  add(tag: typeof NETWORK_TAG, payload: NetworkPayload): void;
  add(tag: typeof CONSOLE_TAG, payload: ConsolePayload): void;
}

export interface JsEventsOptions {
  network: boolean;
  console: boolean;
  apiHost: string;
  /** The app's `sanitizeUrl` (built with `urlSanitizer`); absent = URLs unchanged. */
  sanitizeUrl?: (url: string) => string;
}

const HTTP = /^https?:\/\//i;

export interface JsEventsRecorder {
  /**
   * Writes the console's pending `dropped` line now, through the sink (which
   * must still say the recording is live): call it before a recording ends,
   * or the line waits for a window that closes after it.
   */
  flush(): void;
  /** Unsubscribes; idempotent. */
  stop(): void;
}

/** Subscribes what `options` turns on; nothing is wrapped for what is off. */
export function recordJsEvents(options: JsEventsOptions, sink: JsEventsSink): JsEventsRecorder {
  const offs: (() => void)[] = [];
  let flush = () => {};
  if (options.network) {
    const isSdkRequest = sdkRequestMatcher(options.apiHost);
    const sanitize = options.sanitizeUrl ?? ((url: string) => url);
    offs.push(
      observeNetwork({
        xhr: true,
        wants: (url) => sink.recording() && HTTP.test(url) && !isSdkRequest(url),
        // A request belongs to the session it started in: one that ends after reset() or a rotation is dropped.
        start: () => sink.session(),
        done: (request, startedIn) => {
          if (!sink.recording() || sink.session() !== startedIn) return;
          sink.add(NETWORK_TAG, {
            method: request.method,
            url: sanitize(withoutQuery(request.url)),
            status: request.status ?? 0,
            duration_ms: request.durationMs,
          });
        },
      }),
    );
  }
  if (options.console) {
    const lines = consoleRecorder({
      recording: () => sink.recording(),
      session: () => sink.session(),
      add: (payload) => sink.add(CONSOLE_TAG, payload),
      sdkPrefixes: RN_SDK_PREFIXES,
    });
    const unobserve = observeConsole({ levels: CONSOLE_LEVELS, call: lines.line });
    flush = () => lines.flush();
    offs.push(() => {
      unobserve();
      lines.stop();
    });
  }
  let done = false;
  return {
    flush: () => {
      if (!done) flush();
    },
    stop: () => {
      if (done) return;
      done = true;
      for (const off of offs) off();
    },
  };
}
