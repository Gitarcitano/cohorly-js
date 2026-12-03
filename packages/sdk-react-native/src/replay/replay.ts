/**
 * Session replay in React Native (VEL-2153, docs/SESSION-REPLAY.md
 * "Mobile"). The native module captures; this controller owns the session
 * (`$session_id`, the sampling draw, rotation), pulls what native code
 * captured, and either uploads it (`session` draw) or keeps it in the error
 * buffer until the SDK captures an exception (`error` draw). A `none` draw
 * stamps `$session_id` and never starts the recorder.
 *
 * - Every native call runs on one promise chain, so a drain, a checkout and
 *   a start never interleave. A call that rejects turns recording off for
 *   this process; events and `$session_id` keep flowing.
 * - Drains: every 5 s while recording, when the app leaves the foreground,
 *   and on an exception.
 * - A rotation drains what the outgoing recording captured into its own
 *   session, under the distinct id it had when it rotated (reset() rotates
 *   before it replaces the identity), sends an error send it still owed,
 *   then the recorder continues from a full snapshot for the new session (or
 *   stops on a `none` draw). A new recording drops what it drains until a
 *   Meta + FullSnapshot.
 * - A snapshot too large to send (session upload or error send) drops it and
 *   every IncrementalSnapshot after it until a snapshot that fits, and asks
 *   native code for the same snapshot smaller (VEL-2215): one shrink level
 *   more per dropped snapshot, up to {@link MAX_SHRINK_LEVEL}, kept for the
 *   rest of the recording (a later screen that would fit at level 0 still
 *   costs no dropped snapshot). Past the last level nothing more is asked
 *   (one development warning per recording); the next checkout or screen
 *   change may fit; one plain checkout per CHECKOUT_EVERY_MS mends a chain
 *   a mutation too large broke. A native module without `shrink` gets a checkout.
 * - Error mode with `shrink` below its last level (VEL-2361) judges each
 *   snapshot as it is buffered: one too large to send never enters the error
 *   buffer (nor its events up to the next Meta) and the smaller one is asked
 *   at once, so the first exception finds a snapshot that fits. An exception
 *   that still finds none waits for the smaller snapshot and goes with it.
 * - The replay quota pause (persisted) records a `session` draw like an
 *   `error` one until it ends, whatever `onErrorSampleRate` is; when it ends
 *   the buffer is sent first (mode `error`, no error marker), then session
 *   recording goes on from a new snapshot, like the web SDK.
 * - Error sends: at most one every 5 s per session; the window and the
 *   closing Custom `error` event take the exception's time.
 * - `optOut()` and `stop()` end it: the recorder stops, the outbox and the
 *   error buffer are dropped, and nothing is stamped or sent again. Opting
 *   back in does not restart it (the web SDK's rule); the next `init()` does.
 * - With `remoteConfig` (VEL-2238, remote-config.ts) the project's saved
 *   fields win over the code's for NEW sessions. The stored copy is read with
 *   the session record in `load()` (storage only, never the network). A new
 *   session born without a fresh copy is `pending`: it has its id at once,
 *   the native recorder is not started for it, and it is decided by the
 *   answer, the failure (expired copy, else the code) or 3 s, whichever comes
 *   first. One request at most is in flight; it starts in `start()` without a
 *   fresh copy, and when a session is born with the copy expired.
 * - Minimum duration (a session-mode recording of a session that has sent
 *   nothing yet): what it drains stays in memory, with no seq taken, until
 *   the recording is `minDurationMs` long (last event minus first) or holds
 *   more than {@link MIN_DURATION_HOLD_MAX_BYTES}; then everything goes in
 *   order and nothing is held again. A recording that ends shorter sends
 *   nothing. Error mode never holds.
 * - JS Custom events (VEL-2229, js-events.ts): `$network` and `$console`
 *   from the app's JS are accepted only while a recording of the current
 *   session runs (not paused, not closed), queued on that recording and
 *   handed over at each drain merged by timestamp into the native events
 *   (never between a Meta and its FullSnapshot), by the same path (session
 *   upload with its hold and size rules, or the error buffer, where they
 *   count as activity and fall in the segment of their time). Those older
 *   than the recording's first Meta + FullSnapshot are dropped. The
 *   console's pending `dropped` line is written into a recording before it
 *   ends (pause, rotation, mode change).
 */
import type { AsyncStorageLike } from "../types.js";
import type { ChunkMode, Unit } from "./chunks.js";
import {
  admitUnits,
  batchUnits,
  CUSTOM,
  eventType,
  eventUnits,
  FULL_SNAPSHOT,
  headerBytes,
  MAX_CHUNK_BYTES,
  META,
  packUnits,
} from "./chunks.js";
import { CHECKOUT_EVERY_MS, ERROR_SEND_GAP_MS, ErrorBuffer } from "./error-buffer.js";
import { type JsEventsRecorder, recordJsEvents } from "./js-events.js";
import type { NativeReplay } from "./native.js";
import { MAX_SHRINK_LEVEL, resolveNativeReplay, warnReplayUnavailable, warnSnapshotTooLarge } from "./native.js";
import type { ReplayDraw, ReplaySettings, SessionReplayOptions } from "./options.js";
import { drawSession, effectiveSettings, replaySettings } from "./options.js";
import type { StoredReplayConfig } from "./remote-config.js";
import { fetchReplayConfig, isFresh, REPLAY_CONFIG_TIMEOUT_MS, readReplayConfig } from "./remote-config.js";
import { MAX_OUTBOX_BYTES, ReplaySender } from "./sender.js";
import type { ReplaySessionState } from "./session.js";
import { ReplaySessionStore, replayStorageKey } from "./session.js";

export const DRAIN_INTERVAL_MS = 5000;
/**
 * A recording held by its minimum duration is sent anyway past this much
 * (UTF-8 bytes of its events): half the outbox, as on the web, so the release
 * never overflows the outbox and loses its first snapshot.
 */
export const MIN_DURATION_HOLD_MAX_BYTES = MAX_OUTBOX_BYTES / 2;
/**
 * SDK-internal events: stamped with the current session, never count as
 * activity, so they never rotate it (neither the 30 min nor the 24 h rule),
 * the web SDK's rule plus the mobile `$ae_session`.
 */
const INTERNAL_EVENTS = new Set(["$metric", "$feature_flag_called", "$exception", "$ae_session"]);
/** Distinct ids remembered for sessions rotated out (their late chunks). */
const RETIRED_IDENTITIES = 16;

/**
 * The native recorder is one per process, shared by every controller (a
 * repeated `init()` replaces the client while the old one may still be
 * starting). Each start takes the next number; a controller only stops the
 * recording when its own start is still the latest, so a late continuation
 * of a replaced client never stops its replacement's recording.
 */
let nativeStarts = 0;

export interface ReplayHost {
  apiHost: string;
  token: string | undefined;
  storage: AsyncStorageLike;
  /** The client's fetch, read on every send. */
  fetch: () => typeof fetch | undefined;
  maxRetryDelayMs: number;
  distinctId: () => string;
  /** After every rotation, so the native crash config carries the new `$session_id`. */
  onRotate: () => void;
  /** The app's `sanitizeUrl` for `$network` URLs (built with `urlSanitizer`); absent = unchanged. */
  sanitizeUrl?: (url: string) => string;
  random?: () => number;
}

/** What the native recorder captures for now. */
interface Recording {
  sessionId: string;
  mode: ChunkMode;
  /** Started or switched: what it drains is dropped until a Meta + FullSnapshot. */
  awaitSnapshot: boolean;
  /** A snapshot too large was dropped: IncrementalSnapshots wait for one that fits. */
  suppress: boolean;
  /** Session mode waiting for its minimum duration: what it drained, not sent yet (null: it flows). */
  held: HeldRecording | null;
  /** The native shrink level of its captures (0: as recorded); never lowered within the recording. */
  shrink: number;
  /** The snapshot-too-large warning was given for this recording. */
  shrinkWarned: boolean;
  /** When the last request (or the arrival at the last level) was made once no shrink level was left. */
  floorAt: number;
  /** Error mode: a smaller snapshot was asked for and none was buffered since (it is also the checkout). */
  smallerAsked: boolean;
  /** JS Custom events (`$network`, `$console`) added since the last drain. */
  js: JsEvent[];
}

interface JsEvent {
  json: string;
  at: number;
}

/** JS Custom events kept between two drains; more are dropped until the next drain. */
export const MAX_JS_EVENTS_PER_DRAIN = 1000;

interface HeldRecording {
  minDurationMs: number;
  units: Unit[];
  bytes: number;
  /** Timestamps of the first and the latest event drained. */
  first?: number;
  last?: number;
}

function unitTimestamps(unit: Unit): number[] {
  try {
    const events = JSON.parse(`[${unit.json}]`) as unknown[];
    return events
      .map((event) => (event as { timestamp?: unknown } | null)?.timestamp)
      .filter((at): at is number => typeof at === "number" && Number.isFinite(at));
  } catch {
    return [];
  }
}

function unref(timer: unknown): void {
  (timer as { unref?: () => void } | null)?.unref?.();
}

export class ReplayController {
  readonly store: ReplaySessionStore;
  private readonly sender: ReplaySender;
  private readonly buffer = new ErrorBuffer(() => Date.now());
  private started = false;
  /** optOut() or stop(): nothing is stamped, recorded or sent any more. */
  private closed = false;
  /** 404 on /replay, a native refusal or failure: no recording in this process. */
  private recordingOff = false;
  /** What the app last asked (pauseSessionReplay); separate from the quota pause. Guards repeated calls. */
  private appPaused = false;
  /** The pause `apply()` sees: it moves on the serial chain, so a queued pause still stops the recorder when a resume follows at once. */
  private appliedPaused = false;
  /** When the app asked to pause: the recorder is only stopped later, so what it captured after this is never sent. */
  private pauseCutoff: number | null = null;
  private nativeOn = false;
  /** `nativeStarts` of this controller's start (0: none). */
  private startTicket = 0;
  private recording: Recording | null = null;
  private chain: Promise<void> = Promise.resolve();
  private drainTimer: ReturnType<typeof setInterval> | null = null;
  private checkoutTimer: ReturnType<typeof setInterval> | null = null;
  /** An error send waiting out the 5 s gap of its session; `at` is its latest exception. */
  private errorSend: { sessionId: string; at: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** When the last error send of a session was queued (the gap is per session). */
  private lastErrorSend: { sessionId: string; at: number } | null = null;
  /** An exception of a session whose buffer has no snapshot yet: sent with its first one. */
  private pendingError: { sessionId: string; at: number } | null = null;
  /** The distinct id of each session rotated out, as it was when it rotated. */
  private readonly retiredIdentity = new Map<string, string>();
  private foreground: boolean;
  /** The app went to the background (not just `inactive`: on iOS the app is still on screen then). */
  private inBackground: boolean;
  private batches = 0;
  private readonly random: () => number;
  /** The remote settings copy as last read or fetched (remoteConfig only). */
  private copy: StoredReplayConfig | null = null;
  /** The settings request in flight (at most one). */
  private configRequest: Promise<void> | null = null;
  /** The 3 s a pending session waits for the settings. */
  private settingsWait: ReturnType<typeof setTimeout> | null = null;
  /** When that wait ends (Date.now() ms): an answer handled later never decides the session, whatever runs first. */
  private settingsDeadline: number | null = null;
  /** The minimum duration of the session just drawn (read by the store right after the draw). */
  private drawnMinDuration = 0;
  /** The JS network and console observers (null: none). */
  private jsEvents: JsEventsRecorder | null = null;
  /** A recording that is ending and takes the console's last `dropped` line ({@link flushJsInto}). */
  private flushingInto: Recording | null = null;

  constructor(
    private readonly settings: ReplaySettings,
    private readonly native: NativeReplay,
    private readonly host: ReplayHost,
    appState?: string,
  ) {
    const random = host.random ?? Math.random;
    this.random = random;
    this.foreground = appState === undefined || appState === "active";
    this.inBackground = appState === "background";
    this.store = new ReplaySessionStore({
      storage: host.storage,
      key: replayStorageKey(host.token),
      draw: (): ReplayDraw => this.drawNew(),
      minDurationMs: () => this.drawnMinDuration,
      now: () => Date.now(),
      onRotate: (session, previous) => {
        // Before anything else: chunks of the outgoing session built later keep its identity.
        this.retiredIdentity.set(previous.id, host.distinctId());
        // The outgoing recording still takes the console's pending dropped line.
        if (this.active() && !this.appPaused && this.recording?.sessionId === previous.id) {
          this.flushJsInto(this.recording);
        }
        while (this.retiredIdentity.size > RETIRED_IDENTITIES) {
          this.retiredIdentity.delete(this.retiredIdentity.keys().next().value as string);
        }
        host.onRotate();
        if (session.draw === "pending") {
          if (this.active()) this.waitForSettings();
        } else {
          this.clearSettingsWait();
        }
        if (this.active()) void this.run(() => this.apply());
      },
    });
    // Launched in the background: the session's idle clock runs from now.
    if (appState === "background") this.store.background();
    this.sender = new ReplaySender({
      apiHost: host.apiHost,
      token: host.token,
      fetch: host.fetch,
      maxRetryDelayMs: host.maxRetryDelayMs,
      random,
      nextSeq: (sessionId) => this.store.takeSeq(sessionId),
      beforeSend: () => this.store.persisted(),
      onQuotaExceeded: (retryAfterMs) => {
        this.store.pauseQuota(Date.now() + retryAfterMs);
        if (this.active()) void this.run(() => this.apply());
      },
      onGone: () => this.turnOff(),
      onDropped: (chunk) => {
        // Later session-mode chunks would replay against a screen the player never saw.
        if (chunk.mode === "session" && this.recording?.mode === "session" && this.nativeOn) {
          void this.run(() => this.native.checkout());
        }
      },
    });
  }

  /**
   * Reads the persisted session (see ReplaySessionStore.load()) and, with
   * `remoteConfig`, the stored settings copy alongside it, so the first
   * session is drawn once with what is known. Storage only, never the network.
   */
  async load(): Promise<{ from: string; to: string } | null> {
    const token = this.host.token;
    const copy =
      this.settings.remoteConfig && token
        ? readReplayConfig(this.host.storage, token, () => Date.now()).then((stored) => {
            this.takeCopy(stored);
          })
        : undefined;
    const adopted = await this.store.load(copy);
    // A stored session left pending (the app was killed while it waited): a fresh copy, or the
    // code when the project's settings are no longer read, decides it now.
    if (!this.settings.remoteConfig || isFresh(this.copy, Date.now())) this.settlePending();
    return adopted;
  }

  /** Starts recording per the session's draw (after the client knows it is not opted out). */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    if (this.recordingOff) return;
    this.drainTimer = setInterval(() => void this.run(() => this.tick()), DRAIN_INTERVAL_MS);
    unref(this.drainTimer);
    this.checkoutTimer = setInterval(() => void this.run(() => this.checkoutIfDirty()), CHECKOUT_EVERY_MS);
    unref(this.checkoutTimer);
    if (this.settings.remoteConfig && !isFresh(this.copy, Date.now())) this.requestSettings();
    if (this.store.last().draw === "pending") this.waitForSettings();
    // After the client read its transport (constructor): the SDK's own fetch never goes through this.
    this.jsEvents = recordJsEvents(
      {
        network: this.settings.network,
        console: this.settings.console,
        apiHost: this.host.apiHost,
        sanitizeUrl: this.host.sanitizeUrl,
      },
      {
        recording: () => this.jsRecording() !== null,
        session: () => this.jsRecording()?.sessionId ?? null,
        add: (tag: string, payload: unknown) => this.addCustom(tag, payload),
      },
    );
    void this.run(() => this.apply());
  }

  /**
   * The recording a JS Custom event written now belongs to: a live recording
   * of the current session with the app not in the background (the native
   * recorder captures nothing there; `inactive` still counts, the app is on
   * screen), else null.
   */
  private jsRecording(): Recording | null {
    if (this.flushingInto) return this.flushingInto;
    const rec = this.recording;
    if (!rec || !this.active() || this.appPaused || this.inBackground) return null;
    return rec.sessionId === this.store.last().id ? rec : null;
  }

  /** Queues a Custom event on the live recording, stamped now; dropped without one. */
  private addCustom(tag: string, payload: unknown): void {
    const rec = this.jsRecording();
    if (!rec || rec.js.length >= MAX_JS_EVENTS_PER_DRAIN) return;
    const at = Date.now();
    rec.js.push({ json: JSON.stringify({ type: CUSTOM, timestamp: at, data: { tag, payload } }), at });
  }

  /** Writes the console's pending `dropped` line into `rec`, which is ending (it is drained next). */
  private flushJsInto(rec: Recording | null): void {
    if (!rec || !this.jsEvents || this.flushingInto) return;
    this.flushingInto = rec;
    try {
      this.jsEvents.flush();
    } finally {
      this.flushingInto = null;
    }
  }

  /** `$session_id` for an event built now; a tracked event in the foreground is activity. */
  eventProperties(event: string): Record<string, unknown> {
    if (this.closed) return {};
    const session = INTERNAL_EVENTS.has(event) ? this.store.last() : this.store.activity(this.foreground);
    return { $session_id: session.id };
  }

  /** The session stamped on an exception captured now. */
  sessionId(): string | undefined {
    return this.closed ? undefined : this.store.last().id;
  }

  /**
   * The SDK recorded an exception (accepted by `beforeSendException`) whose
   * final properties carry `sessionId`, captured at `at` (ms). Drains,
   * then: an `error` recording of that session sends its buffer (at most one
   * send every 5 s per session; `fatal` sends at once and past the backoff,
   * without waiting for anything); a `session` recording only sends what it
   * drained.
   */
  onException(sessionId: string | undefined, fatal = false, at: number = Date.now()): void {
    if (!this.active() || sessionId === undefined) return;
    void this.run(async () => {
      const rec = this.recording;
      if (!rec) return;
      await this.drainInto(rec);
      if (!this.active() || this.recording !== rec) return;
      if (rec.mode === "error") {
        if (fatal && sessionId === rec.sessionId) {
          const owed = this.takeErrorSend(rec.sessionId);
          await this.sendErrorBuffer(rec, Math.max(at, owed ?? at), true);
        } else {
          await this.handleError(sessionId, at);
        }
      }
      if (fatal) this.sender.flushNow();
    });
  }

  onAppState(state: string): void {
    if (this.closed) return;
    if (state === "active") {
      const was = this.foreground;
      this.foreground = true;
      this.inBackground = false;
      // May rotate (more than 30 min in background, or 24 h of session).
      if (!was) this.store.foreground();
      return;
    }
    if (state !== "background" && state !== "inactive") return;
    this.foreground = false;
    if (state === "background") {
      this.inBackground = true;
      this.store.background();
    }
    if (!this.active()) return;
    void this.run(async () => {
      if (this.recording) await this.drainInto(this.recording);
      this.sender.pump();
    });
  }

  /** reset(): a new session at once (call it while the outgoing identity is still current). */
  reset(): void {
    if (!this.closed) this.store.rotate();
  }

  /** optOutTracking(): stops the recorder, drops what is queued or buffered, sends nothing again. */
  optOut(): void {
    this.close();
  }

  /** The client is replaced (a later init()) or stopped. */
  stop(): void {
    this.close();
  }

  /**
   * pauseSessionReplay() (VEL-2247): the recorder stops (what it captured goes
   * to its session first, the error buffer is dropped) and stays stopped, in
   * the same session, until resumeSessionReplay(). Events are not affected.
   * Memory only; no effect once closed or when recording is off.
   */
  pauseRecording(): void {
    if (this.closed || this.recordingOff || this.appPaused) return;
    // Before the pause: the recording drained next still takes it.
    this.flushJsInto(this.jsRecording());
    this.appPaused = true;
    this.pauseCutoff = Date.now();
    this.queueAppPause(true);
  }

  /** resumeSessionReplay(): records again as the session's draw and the quota dictate, from a full snapshot. */
  resumeRecording(): void {
    if (this.closed || this.recordingOff || !this.appPaused) return;
    this.appPaused = false;
    this.queueAppPause(false);
  }

  private queueAppPause(paused: boolean): void {
    const settle = () => {
      this.appliedPaused = paused;
      // A pause asked again meanwhile keeps its cutoff.
      if (!paused && !this.appPaused) this.pauseCutoff = null;
    };
    if (!this.active()) {
      settle();
      return;
    }
    void this.run(async () => {
      this.appliedPaused = paused;
      await this.apply();
      settle();
    });
  }

  /** Drops what the recorder captured after the app asked to pause. */
  private beforePauseCutoff(batches: string[]): string[] {
    const cutoff = this.pauseCutoff;
    if (cutoff === null) return batches;
    const kept: string[] = [];
    for (const batch of batches) {
      let events: unknown;
      try {
        events = JSON.parse(batch);
      } catch {
        kept.push(batch);
        continue;
      }
      if (!Array.isArray(events)) {
        kept.push(batch);
        continue;
      }
      const before = events.filter((e) => {
        const at = (e as { timestamp?: unknown } | null)?.timestamp;
        return typeof at !== "number" || at <= cutoff;
      });
      if (before.length === events.length) kept.push(batch);
      else if (before.length > 0) kept.push(JSON.stringify(before));
    }
    return kept;
  }

  private active(): boolean {
    return this.started && !this.closed && !this.recordingOff;
  }

  /** Runs `op` after every earlier one; a native rejection turns recording off. */
  private run(op: () => Promise<void>): Promise<void> {
    const next = this.chain
      .then(async () => {
        if (this.active()) await op();
      })
      .catch(() => this.turnOff());
    this.chain = next;
    return next;
  }

  /** The draw of a new session: the code's, or with `remoteConfig` the fresh copy's, else `pending`. */
  private drawNew(): ReplayDraw {
    this.drawnMinDuration = 0;
    if (!this.settings.remoteConfig) return drawSession(this.settings, this.random);
    if (!isFresh(this.copy, Date.now())) {
      // Born with the copy expired (or unknown before load): read it again, decided later.
      if (this.started) this.requestSettings();
      return "pending";
    }
    const effective = effectiveSettings(this.settings, this.copy?.config ?? null);
    this.drawnMinDuration = effective.minDurationMs;
    return drawSession(effective, this.random);
  }

  /** Keeps the newer of the copy in memory and `stored`. */
  private takeCopy(stored: StoredReplayConfig | null): void {
    if (stored && (!this.copy || stored.fetchedAt >= this.copy.fetchedAt)) this.copy = stored;
  }

  /** One request for the project's settings at a time; its outcome decides a pending session. */
  private requestSettings(): void {
    const token = this.host.token;
    if (this.configRequest || this.closed || !token) return;
    this.configRequest = fetchReplayConfig({
      apiHost: this.host.apiHost,
      token,
      storage: this.host.storage,
      fetch: this.host.fetch(),
      now: () => Date.now(),
      onAnswer: (answer) => this.takeSettings(answer),
      persist: () => !this.closed,
    }).then((answer) => {
      this.configRequest = null;
      // The failure: the expired copy, else the code.
      if (!answer) this.takeSettings(null);
    });
  }

  /** The request's outcome: decides a pending session still within its 3 s, then refreshes the copy. */
  private takeSettings(answer: StoredReplayConfig | null): void {
    if (this.closed) return;
    // Past the 3 s (a suspended app, a busy JS thread): decided as the wait would have, without it.
    if (this.settingsDeadline !== null && Date.now() >= this.settingsDeadline) this.settlePending();
    this.takeCopy(answer);
    this.settlePending();
  }

  /** The live pending session waits at most 3 s from now, then is decided with what is known. */
  private waitForSettings(): void {
    this.clearSettingsWait();
    const sessionId = this.store.last().id;
    this.settingsDeadline = Date.now() + REPLAY_CONFIG_TIMEOUT_MS;
    this.settingsWait = setTimeout(() => {
      this.settingsWait = null;
      if (this.store.last().id === sessionId) this.settlePending();
    }, REPLAY_CONFIG_TIMEOUT_MS);
    unref(this.settingsWait);
  }

  private clearSettingsWait(): void {
    if (this.settingsWait) clearTimeout(this.settingsWait);
    this.settingsWait = null;
    this.settingsDeadline = null;
  }

  /** Decides the live session when it is still pending, with the copy in memory (fresh or expired) else the code. */
  private settlePending(): void {
    if (this.closed) return;
    const session = this.store.last();
    if (session.draw !== "pending") return;
    this.clearSettingsWait();
    const effective = effectiveSettings(this.settings, this.copy?.config ?? null);
    if (!this.store.settle(session.id, drawSession(effective, this.random), effective.minDurationMs)) return;
    if (this.active()) void this.run(() => this.apply());
  }

  private effectiveMode(session: ReplaySessionState): ChunkMode | null {
    // The app's pause comes before the quota's: the quota pause records in error mode, this one stops.
    if (this.appliedPaused) return null;
    if (session.draw === "none" || session.draw === "pending") return null;
    if (session.draw === "session" && Date.now() < this.store.quotaPausedUntil()) return "error";
    return session.draw;
  }

  /** The distinct id chunks of `sessionId` carry: the one it rotated out with, else the current one. */
  private identityOf(sessionId: string): string {
    return this.retiredIdentity.get(sessionId) ?? this.host.distinctId();
  }

  /** Cancels the scheduled error send of `sessionId`; returns its exception time. */
  private takeErrorSend(sessionId: string): number | undefined {
    const pending = this.errorSend;
    if (!pending || pending.sessionId !== sessionId) return undefined;
    clearTimeout(pending.timer);
    this.errorSend = null;
    return pending.at;
  }

  /** Brings the native recorder in line with the current session and its mode. */
  private async apply(): Promise<void> {
    const session = this.store.last();
    const mode = this.effectiveMode(session);
    const rec = this.recording;
    if (rec && (rec.sessionId !== session.id || rec.mode !== mode)) {
      // What was captured so far belongs to the recording that ends here.
      if (!this.appliedPaused) this.flushJsInto(rec);
      await this.drainInto(rec);
      if (!this.active()) return;
      if (rec.mode === "error") {
        // An error send it owes goes now, under its own session; so does the
        // buffer when the same session moves on to session mode (the end of
        // a quota pause), as on the web.
        const owed = this.takeErrorSend(rec.sessionId);
        if (owed !== undefined || (rec.sessionId === session.id && mode === "session")) {
          await this.sendErrorBuffer(rec, owed, false, false);
          if (!this.active()) return;
        }
      }
      this.buffer.clear();
      // An exception waits only for a snapshot of its own session still in error mode.
      if (this.pendingError?.sessionId !== session.id || mode !== "error") this.pendingError = null;
    }
    if (mode === null) {
      this.recording = null;
      if (this.nativeOn) {
        this.nativeOn = false;
        if (this.startTicket === nativeStarts) await this.native.stop();
      }
      return;
    }
    if (!this.nativeOn) {
      this.startTicket = ++nativeStarts;
      const ok = await this.native.start(
        JSON.stringify({ mode: this.settings.mode, maskAllImages: this.settings.maskAllImages }),
      );
      if (!this.active()) {
        // Opted out (or stopped) while it was starting.
        if (ok) this.stopNative();
        return;
      }
      if (!ok) {
        this.turnOff();
        return;
      }
      this.nativeOn = true;
      this.recording = this.newRecording(session, mode);
      this.buffer.clear();
      return;
    }
    if (rec?.sessionId !== session.id || rec?.mode !== mode) {
      // The new recording starts from a full snapshot; anything drained before it is the old screen.
      this.recording = this.newRecording(session, mode);
      // It starts at shrink level 0, like a native start: the shrink request also asks for the snapshot.
      if (rec && rec.shrink > 0 && this.native.shrink) await this.native.shrink(0);
      else await this.native.checkout();
    }
  }

  /** A session-mode recording of a session that has sent nothing yet holds until its minimum duration. */
  private newRecording(session: ReplaySessionState, mode: ChunkMode): Recording {
    const min =
      this.settings.remoteConfig && mode === "session" && session.seq === 0 ? (session.minDurationMs ?? 0) : 0;
    return {
      sessionId: session.id,
      mode,
      awaitSnapshot: true,
      suppress: false,
      held: min > 0 ? { minDurationMs: min, units: [], bytes: 0 } : null,
      shrink: 0,
      shrinkWarned: false,
      floorAt: 0,
      smallerAsked: false,
      js: [],
    };
  }

  private async tick(): Promise<void> {
    await this.apply();
    if (this.active() && this.recording) await this.drainInto(this.recording);
  }

  private async checkoutIfDirty(): Promise<void> {
    const rec = this.recording;
    if (rec?.mode !== "error") return;
    await this.drainInto(rec);
    if (this.active() && this.recording === rec && this.buffer.dirtySinceCheckout) {
      this.buffer.dirtySinceCheckout = false;
      await this.native.checkout();
    }
  }

  /** Pulls what native code captured and hands it to `rec`'s session and mode. */
  private async drainInto(rec: Recording): Promise<void> {
    const drained = this.beforePauseCutoff(await this.native.drain());
    if (!this.active()) return;
    const js = rec.js.splice(0);
    if (drained.length === 0 && js.length === 0) return;
    if (drained.length > 0 && this.foreground) this.store.noteActivity();
    const awaited = rec.awaitSnapshot;
    const batches = this.withJsEvents(this.fromSnapshot(rec, drained), js, rec, awaited);
    if (batches.length === 0) return;
    if (rec.mode === "session") {
      // Paused by the quota: what it captured meanwhile would be refused too.
      if (Date.now() < this.store.quotaPausedUntil()) return;
      await this.enqueueSession(rec, batches);
    } else {
      await this.bufferBatches(rec, batches);
    }
  }

  /**
   * The native batches of a drain with its JS events merged in by
   * timestamp (the native batches unchanged without any): an event goes
   * after every native event not newer than it and never between a Meta and
   * its FullSnapshot, so each lands in the error buffer segment of its time.
   * Each native batch stays a batch of its own (admitUnits judges a batch
   * holding a snapshot as one unit, so merging them would let the mutations
   * before a new snapshot through while suppressed). JS events between two
   * native batches, or after the last, go as a batch of their own; only a
   * native batch with a JS event inside its time span is rebuilt, the others
   * go on as the strings native code wrote (screenshots are large). None
   * before the recording's first snapshot; in the drain that found it
   * (`opening`: the batches start at its Meta), only those from the Meta on.
   */
  private withJsEvents(batches: string[], js: JsEvent[], rec: Recording, opening: boolean): string[] {
    if (js.length === 0 || rec.awaitSnapshot) return batches;
    const timestamp = (event: unknown) => {
      const at = (event as { timestamp?: unknown } | null)?.timestamp;
      return typeof at === "number" && Number.isFinite(at) ? at : undefined;
    };
    const natives = batches.map((raw) => {
      try {
        const events: unknown = JSON.parse(raw);
        return { raw, events: Array.isArray(events) ? events : null };
      } catch {
        // Unreadable: passed on as is, downstream skips it.
        return { raw, events: null };
      }
    });
    const firstEvents = natives.find((batch) => batch.events?.length)?.events;
    const from = (opening ? timestamp(firstEvents?.[0]) : undefined) ?? Number.NEGATIVE_INFINITY;
    const kept = js.filter((event) => event.at >= from).sort((x, y) => x.at - y.at);
    if (kept.length === 0) return batches;
    const out: string[] = [];
    let next = 0;
    const takeBefore = (limit: number) => {
      const taken: string[] = [];
      while (next < kept.length && kept[next].at < limit) taken.push(kept[next++].json);
      if (taken.length > 0) out.push(`[${taken.join(",")}]`);
    };
    let previous: unknown;
    for (const { raw, events } of natives) {
      if (!events || events.length === 0) {
        out.push(raw);
        continue;
      }
      const times = events.map(timestamp).filter((at): at is number => at !== undefined);
      // A Meta closing the previous batch and its FullSnapshot opening this one stay together.
      const splitSnapshot = eventType(previous) === META && eventType(events[0]) === FULL_SNAPSHOT;
      if (times.length > 0 && !splitSnapshot) takeBefore(times[0]);
      const last = times.length > 0 ? times[times.length - 1] : Number.NEGATIVE_INFINITY;
      if (next >= kept.length || kept[next].at >= last) {
        out.push(raw);
      } else {
        const rebuilt: string[] = [];
        for (const event of events) {
          const at = timestamp(event);
          const snapshotOfMeta = eventType(previous) === META && eventType(event) === FULL_SNAPSHOT;
          if (at !== undefined && !snapshotOfMeta) {
            while (next < kept.length && kept[next].at < at) rebuilt.push(kept[next++].json);
          }
          rebuilt.push(JSON.stringify(event));
          previous = event;
        }
        out.push(`[${rebuilt.join(",")}]`);
      }
      previous = events[events.length - 1];
    }
    takeBefore(Number.POSITIVE_INFINITY);
    return out;
  }

  /** A recording waiting for its first snapshot drops every event before a Meta + FullSnapshot. */
  private fromSnapshot(rec: Recording, batches: string[]): string[] {
    if (!rec.awaitSnapshot) return batches;
    for (let b = 0; b < batches.length; b += 1) {
      let events: unknown;
      try {
        events = JSON.parse(batches[b]);
      } catch {
        continue;
      }
      if (!Array.isArray(events)) continue;
      const at = events.findIndex((e, i) => eventType(e) === META && eventType(events[i + 1]) === FULL_SNAPSHOT);
      if (at < 0) continue;
      rec.awaitSnapshot = false;
      const first = at === 0 ? batches[b] : JSON.stringify(events.slice(at));
      return [first, ...batches.slice(b + 1)];
    }
    return [];
  }

  private async enqueueSession(rec: Recording, batches: string[]): Promise<void> {
    const { sessionId } = rec;
    const distinctId = this.identityOf(sessionId);
    const budget = MAX_CHUNK_BYTES - headerBytes(sessionId, distinctId, "session");
    const units: Unit[] = [];
    const held = rec.held;
    for (const batch of batches) {
      const parsed = batchUnits(batch, budget);
      if (!parsed) continue;
      units.push(...parsed.units);
    }
    const admitted = admitUnits(units, budget, rec.suppress);
    rec.suppress = admitted.suppress;
    // Groups enqueued in order. While held, units join the hold one at a time: the hold is released
    // (and enqueued on its own) as soon as it is long enough or past the cap, so a large drain never
    // piles on top of it and gets its first chunk evicted by the sender's bound.
    const groups: Unit[][] = [];
    if (held) {
      let rest: Unit[] | null = null;
      for (const unit of admitted.kept) {
        if (rest) {
          rest.push(unit);
          continue;
        }
        held.units.push(unit);
        held.bytes += unit.bytes;
        // Only what is sent counts toward the duration: a dropped event never releases the hold.
        for (const at of unitTimestamps(unit)) {
          held.first ??= at;
          held.last = Math.max(held.last ?? at, at);
        }
        const long = held.first !== undefined && held.last !== undefined && held.last - held.first >= held.minDurationMs;
        if (long || held.bytes > MIN_DURATION_HOLD_MAX_BYTES) {
          // Long enough (or too much to keep): everything goes, in order, and nothing is held again.
          groups.push(held.units);
          rec.held = null;
          rest = [];
        }
      }
      if (rest?.length) groups.push(rest);
      if (groups.length === 0) {
        if (admitted.droppedSnapshot && admitted.suppress && this.recording === rec) await this.requestSmallerSnapshot(rec);
        return;
      }
    } else {
      groups.push(admitted.kept);
    }
    for (const group of groups) {
      const { parts } = packUnits(group, budget);
      this.sender.enqueue(
        parts.map((eventsJson) => this.sender.chunk({ sessionId, distinctId, mode: "session", eventsJson })),
      );
    }
    // A snapshot too large to ever send: the next one makes the rest playable again.
    if (admitted.droppedSnapshot && admitted.suppress && this.recording === rec) await this.requestSmallerSnapshot(rec);
  }

  /**
   * A snapshot of `rec` was dropped as too large to send: asks native code
   * for one at the next shrink level (sticky for the recording). At the last
   * level nothing is asked, so a screen that never fits never loops; without
   * `shrink` it is a checkout, as before.
   */
  private async requestSmallerSnapshot(rec: Recording): Promise<void> {
    if (!this.native.shrink) {
      await this.native.checkout();
      return;
    }
    if (rec.shrink >= MAX_SHRINK_LEVEL) {
      if (!rec.shrinkWarned) {
        rec.shrinkWarned = true;
        warnSnapshotTooLarge();
      }
      // No loop: at most one plain checkout per CHECKOUT_EVERY_MS, so a chain broken by a
      // mutation too large (not a snapshot) is mended, and a screen that never fits stays quiet.
      const now = Date.now();
      if (rec.floorAt > 0 && now - rec.floorAt >= CHECKOUT_EVERY_MS) {
        rec.floorAt = now;
        await this.native.checkout();
      }
      return;
    }
    rec.shrink += 1;
    if (rec.shrink >= MAX_SHRINK_LEVEL) rec.floorAt = Date.now();
    await this.native.shrink(rec.shrink);
  }

  /** A smaller snapshot of `rec` can still be asked for (so one will come). */
  private canShrink(rec: Recording): boolean {
    return this.native.shrink !== undefined && rec.shrink < MAX_SHRINK_LEVEL;
  }

  private async bufferBatches(rec: Recording, batches: string[]): Promise<void> {
    let needCheckout = false;
    // Without a smaller snapshot to ask for, a snapshot too large is buffered as before (no loop).
    const judge = this.canShrink(rec);
    const budget = judge ? MAX_CHUNK_BYTES - headerBytes(rec.sessionId, this.identityOf(rec.sessionId), "error") : 0;
    let tooLarge = false;
    for (const batch of batches) {
      let events: unknown;
      try {
        events = JSON.parse(batch);
      } catch {
        continue;
      }
      if (!Array.isArray(events)) continue;
      for (const event of events) {
        if (typeof event !== "object" || event === null) continue;
        const json = JSON.stringify(event);
        if (eventType(event) === FULL_SNAPSHOT) {
          if (judge && !this.snapshotFits(json, budget)) {
            this.buffer.dropSnapshot();
            tooLarge = true;
            continue;
          }
          // A later snapshot that fits in the same drain asks for nothing.
          tooLarge = false;
          rec.smallerAsked = false;
        }
        if (this.buffer.push(event as { type?: unknown; timestamp?: unknown }, json)) {
          needCheckout = true;
        }
      }
    }
    // The smaller snapshot is also the checkout.
    if (tooLarge && this.recording === rec) {
      rec.smallerAsked = true;
      await this.requestSmallerSnapshot(rec);
    } else if (needCheckout) await this.native.checkout();
    const pending = this.pendingError;
    if (pending?.sessionId === rec.sessionId && this.buffer.hasSnapshot()) {
      this.pendingError = null;
      await this.handleError(rec.sessionId, pending.at);
    }
  }

  /** Whether a FullSnapshot (with the Meta buffered just before it) fits one error chunk, as admitUnits judges it. */
  private snapshotFits(json: string, budget: number): boolean {
    const before = this.buffer.newest();
    const [unit] =
      before?.type === META ? eventUnits([before.json, json], [META, FULL_SNAPSHOT]) : eventUnits([json], [FULL_SNAPSHOT]);
    return unit.bytes + 2 <= budget;
  }

  private async handleError(sessionId: string, at: number): Promise<void> {
    const rec = this.recording;
    if (rec?.mode !== "error") return;
    if (sessionId !== rec.sessionId) {
      // The live session, whose recording has not switched yet: sent with its first snapshot.
      const live = this.store.last();
      if (live.id === sessionId && this.effectiveMode(live) === "error") this.pendingError = { sessionId, at };
      return;
    }
    if (this.errorSend?.sessionId === sessionId) {
      // A send is scheduled and will include this error.
      this.errorSend.at = Math.max(this.errorSend.at, at);
      return;
    }
    const last = this.lastErrorSend?.sessionId === sessionId ? this.lastErrorSend.at : Number.NEGATIVE_INFINITY;
    const wait = last + ERROR_SEND_GAP_MS - Date.now();
    if (wait > 0) {
      const timer = setTimeout(() => void this.run(() => this.sendScheduledError(sessionId)), wait);
      this.errorSend = { sessionId, at, timer };
      return;
    }
    await this.sendErrorBuffer(rec, at, false);
  }

  private async sendScheduledError(sessionId: string): Promise<void> {
    const at = this.takeErrorSend(sessionId);
    const rec = this.recording;
    // Rotated meanwhile: apply() already sent it under its session.
    if (at === undefined || !rec || rec.mode !== "error" || rec.sessionId !== sessionId) return;
    await this.drainInto(rec);
    if (this.active() && this.recording === rec) await this.sendErrorBuffer(rec, at, false);
  }

  /**
   * Queues `rec`'s buffered window as `mode: "error"` chunks. With `errorAt`
   * (an exception's time) the window is cut there and closed by a Custom
   * `error` event at that time; without it (leaving a quota pause) it is cut
   * now, with no marker. Nothing goes without a FullSnapshot that fits.
   * `keepBuffering`: a checkout follows, for the next error.
   */
  private async sendErrorBuffer(
    rec: Recording,
    errorAt: number | undefined,
    fatal: boolean,
    keepBuffering = true,
  ): Promise<void> {
    if (rec.mode !== "error") return;
    const cut = this.buffer.cut(errorAt ?? Date.now());
    if (cut.kind === "nothing") return;
    if (cut.kind === "need-snapshot") {
      if (errorAt !== undefined && keepBuffering) {
        this.pendingError = { sessionId: rec.sessionId, at: errorAt };
        // A smaller snapshot already on its way is the one it waits for.
        if (!rec.smallerAsked) await this.native.checkout();
      }
      return;
    }
    const { sessionId } = rec;
    const distinctId = this.identityOf(sessionId);
    const budget = MAX_CHUNK_BYTES - headerBytes(sessionId, distinctId, "error");
    const { kept } = admitUnits(
      eventUnits(
        cut.events.map((e) => e.json),
        cut.events.map((e) => e.type),
      ),
      budget,
      false,
    );
    if (!kept.some((u) => u.hasSnapshot)) {
      // Every snapshot was too large: a marker alone would replay nothing.
      if (keepBuffering) {
        // The smaller snapshot asked for now takes the exception with it (even with the same data as the
        // one dropped); none comes past the last level, where nothing waits, as before.
        if (this.canShrink(rec)) {
          if (errorAt !== undefined) this.pendingError = { sessionId, at: errorAt };
          rec.smallerAsked = true;
          this.buffer.unsent();
        }
        await this.requestSmallerSnapshot(rec);
      }
      return;
    }
    this.lastErrorSend = { sessionId, at: Date.now() };
    const marker =
      errorAt === undefined
        ? []
        : eventUnits([JSON.stringify({ type: CUSTOM, timestamp: errorAt, data: { tag: "error", payload: {} } })], [CUSTOM]);
    const { parts } = packUnits([...kept, ...marker], budget);
    this.batches += 1;
    const batch = this.batches;
    this.sender.enqueue(
      parts.map((eventsJson) => this.sender.chunk({ sessionId, distinctId, mode: "error", eventsJson, batch })),
    );
    if (fatal) this.sender.flushNow();
    // Keep buffering for the next error, from a new snapshot.
    if (keepBuffering) await this.native.checkout();
  }

  private clearTimers(): void {
    this.clearSettingsWait();
    if (this.drainTimer) clearInterval(this.drainTimer);
    if (this.checkoutTimer) clearInterval(this.checkoutTimer);
    if (this.errorSend) clearTimeout(this.errorSend.timer);
    this.drainTimer = null;
    this.checkoutTimer = null;
    this.errorSend = null;
  }

  /** No recording in this process; queued chunks still go (unless the sender itself stopped). */
  private turnOff(): void {
    if (this.recordingOff) return;
    this.recordingOff = true;
    this.unobserveJs();
    this.clearTimers();
    this.recording = null;
    this.pendingError = null;
    this.buffer.clear();
    if (this.nativeOn) {
      this.nativeOn = false;
      this.stopNative();
    }
  }

  private unobserveJs(): void {
    const recorder = this.jsEvents;
    this.jsEvents = null;
    recorder?.stop();
  }

  /** Stops the native recording unless a later controller has started its own since. */
  private stopNative(): void {
    if (this.startTicket === nativeStarts) void this.native.stop().catch(() => {});
  }

  private close(): void {
    if (this.closed) return;
    const wasOn = this.nativeOn;
    this.closed = true;
    this.unobserveJs();
    this.clearTimers();
    this.recording = null;
    this.pendingError = null;
    this.nativeOn = false;
    this.buffer.clear();
    this.sender.shutdown();
    if (wasOn) this.stopNative();
  }
}

/**
 * The controller for these options, or null when replay is off: no option,
 * both rates 0, or the native module missing (one development warning).
 * `NativeModules.CohorlyReactNativeReplay` is read only when replay is on.
 */
export function createReplay(
  options: SessionReplayOptions | undefined,
  // biome-ignore lint/suspicious/noExplicitAny: untyped `react-native` module.
  rn: any,
  host: ReplayHost,
  appState?: string,
): ReplayController | null {
  const settings = replaySettings(options, host.token);
  if (!settings) return null;
  const native = resolveNativeReplay(rn);
  if (!native) {
    warnReplayUnavailable();
    return null;
  }
  return new ReplayController(settings, native, host, appState);
}
