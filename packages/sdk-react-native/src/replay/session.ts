/**
 * The replay session (`$session_id`) of the app, persisted in the injected
 * storage under a key per project token: id, start, last activity, when the
 * app went to background, the sampling draw, the next chunk seq, and the
 * replay quota pause. A relaunch inside the same session continues it with
 * the same draw (it is never drawn again).
 *
 * Rotation (docs/SESSION-REPLAY.md "Session end", with the web SDK's
 * comparisons, strictly more than the limit):
 * - on the first foreground more than 30 min after the app went to
 *   background, or more than 24 h after the session started;
 * - on the first activity (a tracked event that is not SDK-internal) in the
 *   foreground more than 30 min after the last activity, or more than 24 h
 *   after the session started;
 * - at launch, by the same rules, against the stored record;
 * - on `reset()`, at once.
 *
 * Storage is async: until `load()` read it, the store serves a provisional
 * session minted in the constructor, adopted as the session when nothing
 * live was stored. Its sampling draw is made only then: adopting a stored
 * session never draws. Nothing is written before `load()`, so the
 * provisional session never overwrites a stored one it has not read yet; a
 * background transition seen meanwhile is kept by the adopted session.
 * Writes reach storage one at a time, newest record only; `persisted()`
 * waits until storage holds the record as it is at the call (a chunk's seq
 * is persisted before the chunk is sent) and fails after
 * {@link SEQ_WRITE_TIMEOUT_MS}, which the sender retries with backoff
 * (VEL-2215). A write that has not answered within that time no longer holds
 * the next one back; if it lands after a newer one, the current record is
 * written again, so an older record never stays last.
 *
 * A relaunch that adopts a stored session with seq > 0 moves its seq
 * {@link SEQ_RELAUNCH_MARGIN} ahead (VEL-2370): a stored seq behind the last
 * chunk sent (a write that failed or never reached storage) would otherwise
 * reuse a `(session_id, seq)` the server already holds and drops. A write
 * that fails (storage full or broken) counts as done only while every seq
 * handed out stays below the last seq storage really holds plus that
 * margin, and that seq is above 0 (a stored 0 gets no margin), or while
 * storage never held a session; else `persisted()` waits (and times out) until a write lands, so the stored
 * seq never falls more than the margin behind.
 *
 * With the project's settings (`remoteConfig`, VEL-2238) a new session may
 * be born `pending`: it has its id at once and `settle()` decides it later,
 * once. A decided session is never drawn again and keeps the minimum
 * duration it was decided with. A record written before VEL-2238 (no
 * `minDurationMs`) reads as decided with no minimum duration.
 */
import type { AsyncStorageLike } from "../types.js";
import { uuid } from "../uuid.js";
import type { ReplayDraw } from "./options.js";

export const SESSION_IDLE_MS = 30 * 60 * 1000;
export const SESSION_MAX_MS = 24 * 60 * 60 * 1000;
/** Activity is persisted at most this often (the in-memory value is exact). */
const ACTIVITY_WRITE_MS = 5000;
/** How long `persisted()` waits for storage, and a write holds the next one back. */
export const SEQ_WRITE_TIMEOUT_MS = 5000;
/**
 * How far a relaunch moves the seq of an adopted session (seq > 0), and how
 * far the seq handed out may run ahead of the stored one. Well under the
 * server's 2000 chunks per session.
 */
export const SEQ_RELAUNCH_MARGIN = 32;

export function replayStorageKey(token: string | undefined): string {
  return `cohorly:replay_session:${token ?? ""}`;
}

export interface ReplaySessionState {
  id: string;
  startedAt: number;
  lastActivity: number;
  /** When the app last went to background; null while in the foreground. */
  backgroundAt: number | null;
  draw: ReplayDraw;
  /** The next chunk seq. */
  seq: number;
  /** Session mode holds what it records until it is this long (VEL-2238); decided with the draw, absent = 0. */
  minDurationMs?: number;
}

interface StoredRecord extends ReplaySessionState {
  /** Session-mode recording is paused by the replay quota until this time (ms). */
  quotaPausedUntil?: number;
}

const DRAWS: readonly string[] = ["session", "error", "none", "pending"];

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseRecord(raw: string | null): StoredRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<StoredRecord> | null;
    if (
      typeof v !== "object" ||
      v === null ||
      typeof v.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(v.id) ||
      !finite(v.startedAt) ||
      !finite(v.lastActivity) ||
      !(v.backgroundAt === null || v.backgroundAt === undefined || finite(v.backgroundAt)) ||
      typeof v.draw !== "string" ||
      !DRAWS.includes(v.draw) ||
      !Number.isInteger(v.seq) ||
      (v.seq as number) < 0 ||
      !(v.minDurationMs === undefined || (finite(v.minDurationMs) && v.minDurationMs >= 0))
    ) {
      return null;
    }
    return {
      id: v.id,
      startedAt: v.startedAt,
      lastActivity: v.lastActivity,
      backgroundAt: v.backgroundAt ?? null,
      draw: v.draw as ReplayDraw,
      seq: v.seq as number,
      ...(finite(v.minDurationMs) && v.minDurationMs > 0 ? { minDurationMs: v.minDurationMs } : {}),
      ...(finite(v.quotaPausedUntil) ? { quotaPausedUntil: v.quotaPausedUntil } : {}),
    };
  } catch {
    return null;
  }
}

export interface SessionStoreOptions {
  storage: AsyncStorageLike;
  key: string;
  /** The sampling draw of a new session, made once per session id (`pending` leaves it to `settle()`). */
  draw: () => ReplayDraw;
  /** The minimum duration of a NEW session decided now (read right after `draw`, never for `pending`). Default 0. */
  minDurationMs?: () => number;
  now: () => number;
  /** After a rotation (not at launch), with the new session and the one it replaced. */
  onRotate?: (session: ReplaySessionState, previous: ReplaySessionState) => void;
  /** Default {@link SEQ_WRITE_TIMEOUT_MS}. */
  writeTimeoutMs?: number;
}

/** A `setItem` issued and not answered yet. */
interface PendingWrite {
  /** Issue order. */
  index: number;
  /** The record version it carries. */
  version: number;
  /** The session id and next seq that record holds. */
  id: string;
  seq: number;
  /** Unanswered past the timeout: the next write no longer waits for it. */
  expired: boolean;
  timer: ReturnType<typeof setTimeout>;
}

interface PersistWaiter {
  version: number;
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

function unref(timer: unknown): void {
  (timer as { unref?: () => void } | null)?.unref?.();
}

export class ReplaySessionStore {
  private current: ReplaySessionState;
  private quotaUntil = 0;
  private loaded = false;
  /** reset() ran before load(): the stored session is the outgoing one. */
  private rotatedBeforeLoad = false;
  private lastWrite = Number.NEGATIVE_INFINITY;
  /** Version of the record in memory, bumped by every write(). */
  private version = 0;
  /** The record of `version`, serialized (null before the first write). */
  private json: string | null = null;
  /** Version of the newest record issued to storage. */
  private issuedVersion = 0;
  /** Version storage holds for sure (answered, with nothing older left to land after it). */
  private confirmed = 0;
  private issued = 0;
  /** Issue order of the newest write answered. */
  private landed = 0;
  /** An older record landed after a newer one: the current one is written again. */
  private rewrite = false;
  private readonly inFlight = new Set<PendingWrite>();
  private readonly waiters = new Set<PersistWaiter>();
  /** The provisional session's draw is not made yet (it is, in load(), unless a stored session is adopted). */
  private undrawn = true;
  /** Next seq of sessions rotated out in this process whose chunks may still be built. */
  private readonly retired = new Map<string, number>();
  /** The session id and next seq storage holds for sure (written, or read at load). */
  private durable: { id: string; seq: number } | null = null;

  constructor(private readonly options: SessionStoreOptions) {
    // Placeholder draw: nothing reads it before load() replaces it.
    this.current = this.mint(options.now(), "none");
  }

  /**
   * Reads the stored record: a live stored session becomes the session (its
   * id, draw and seq), else the provisional one stays. Returns the
   * provisional id and the adopted one when they differ, so events stamped
   * before the read can be stamped again.
   */
  async load(before?: Promise<unknown>): Promise<{ from: string; to: string } | null> {
    const read = (async (): Promise<StoredRecord | null> => {
      try {
        return parseRecord(await this.options.storage.getItem(this.options.key));
      } catch {
        return null;
      }
    })();
    // `before` (the remote settings copy) is read alongside: the draw below may need it.
    const [stored] = await Promise.all([read, before?.catch(() => {})]);
    this.loaded = true;
    const now = this.options.now();
    if (stored?.quotaPausedUntil !== undefined) {
      this.quotaUntil = Math.max(this.quotaUntil, stored.quotaPausedUntil);
    }
    let adopted: { from: string; to: string } | null = null;
    if (stored && !this.rotatedBeforeLoad && !this.expiredAtLaunch(stored, now)) {
      const provisional = this.current;
      const { quotaPausedUntil: _quota, ...session } = stored;
      this.durable = { id: session.id, seq: session.seq };
      // The stored seq may be behind the last chunk sent: skip past it (a seq 0 session sent nothing).
      if (session.seq > 0) session.seq += SEQ_RELAUNCH_MARGIN;
      // The launch is activity in the foreground. Gone to background while
      // the record was read: that transition stands, and no activity since.
      const away = provisional.backgroundAt;
      this.current = {
        ...session,
        lastActivity:
          away === null
            ? Math.max(now, provisional.lastActivity, session.lastActivity)
            : Math.max(provisional.lastActivity, session.lastActivity),
        backgroundAt: away,
      };
      adopted = { from: provisional.id, to: this.current.id };
    } else if (this.undrawn) {
      this.decide(this.current);
    }
    this.undrawn = false;
    this.write();
    return adopted;
  }

  /**
   * Resolves once storage holds the record as it is now (or its write
   * failed); rejects when that takes more than the write timeout. Never
   * changes a seq: a caller that retries waits for the same record again.
   */
  persisted(): Promise<void> {
    const version = this.version;
    if (this.confirmed >= version) return Promise.resolve();
    // Every write sent is past its timeout (or none is left): send the current record again.
    if (!this.writing()) {
      this.rewrite = true;
      this.pumpWrites();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: PersistWaiter = {
        version,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error("replay session not persisted in time"));
        }, this.writeTimeoutMs()),
      };
      unref(waiter.timer);
      this.waiters.add(waiter);
    });
  }

  /** The current session (stamped on every event). */
  last(): ReplaySessionState {
    return this.current;
  }

  /** A tracked event: in the foreground, rotates an expired session, else moves its last activity. */
  activity(foreground: boolean): ReplaySessionState {
    if (!foreground) return this.current;
    const now = this.options.now();
    if (now - this.current.lastActivity > SESSION_IDLE_MS || now - this.current.startedAt > SESSION_MAX_MS) {
      return this.rotate();
    }
    this.noteActivity(now);
    return this.current;
  }

  /** Recorded activity (drained screen changes): moves the last activity, never rotates. */
  noteActivity(now = this.options.now()): void {
    this.current.lastActivity = Math.max(this.current.lastActivity, now);
    if (now - this.lastWrite >= ACTIVITY_WRITE_MS) this.write();
  }

  background(): void {
    if (this.current.backgroundAt !== null) return;
    this.current.backgroundAt = this.options.now();
    this.write();
  }

  /** Back in the foreground: rotates after more than 30 min in background or 24 h of session. */
  foreground(): ReplaySessionState {
    const now = this.options.now();
    const away = this.current.backgroundAt;
    if ((away !== null && now - away > SESSION_IDLE_MS) || now - this.current.startedAt > SESSION_MAX_MS) {
      return this.rotate();
    }
    this.current.backgroundAt = null;
    this.current.lastActivity = Math.max(this.current.lastActivity, now);
    this.write();
    return this.current;
  }

  /** A new session: new id, new draw, seq 0. */
  rotate(): ReplaySessionState {
    const previous = this.current;
    this.retired.set(previous.id, previous.seq);
    this.current = this.mint(this.options.now(), "none");
    this.decide(this.current);
    this.undrawn = false;
    if (!this.loaded) this.rotatedBeforeLoad = true;
    this.write();
    this.options.onRotate?.(this.current, previous);
    return this.current;
  }

  /**
   * Takes the next chunk seq of a session: the live one (its increment is
   * written now; `persisted()` waits for it) or one rotated out in this
   * process.
   */
  takeSeq(sessionId: string): number {
    if (sessionId === this.current.id) {
      const seq = this.current.seq;
      this.current.seq = seq + 1;
      this.write();
      return seq;
    }
    const seq = this.retired.get(sessionId) ?? 0;
    this.retired.set(sessionId, seq + 1);
    return seq;
  }

  /**
   * Decides the live session when it is still `pending` and still `sessionId`
   * (a pending decision settling), persisted. False when there was nothing to
   * decide: a decided session never changes.
   */
  settle(sessionId: string, draw: Exclude<ReplayDraw, "pending">, minDurationMs = 0): boolean {
    if (sessionId !== this.current.id || this.current.draw !== "pending") return false;
    this.current.draw = draw;
    if (minDurationMs > 0) this.current.minDurationMs = minDurationMs;
    else delete this.current.minDurationMs;
    this.write();
    return true;
  }

  quotaPausedUntil(): number {
    return this.quotaUntil;
  }

  /** Session-mode recording is paused until `until` (ms), persisted across launches and rotations. */
  pauseQuota(until: number): void {
    this.quotaUntil = Math.max(this.quotaUntil, until);
    this.write();
  }

  private expiredAtLaunch(session: StoredRecord, now: number): boolean {
    // Killed in the background: idle since it went there; in the foreground: since its last activity.
    const idleSince = session.backgroundAt ?? session.lastActivity;
    return now - idleSince > SESSION_IDLE_MS || now - session.startedAt > SESSION_MAX_MS;
  }

  /** The draw (and minimum duration) of a new session, made once. */
  private decide(session: ReplaySessionState): void {
    session.draw = this.options.draw();
    const minDurationMs = session.draw === "pending" ? 0 : (this.options.minDurationMs?.() ?? 0);
    if (minDurationMs > 0) session.minDurationMs = minDurationMs;
    else delete session.minDurationMs;
  }

  private mint(now: number, draw: ReplayDraw): ReplaySessionState {
    return { id: uuid(), startedAt: now, lastActivity: now, backgroundAt: null, draw, seq: 0 };
  }

  private write(): void {
    // Before load() the stored record is unread: writing would replace it unseen.
    if (!this.loaded) return;
    this.lastWrite = this.options.now();
    const record: StoredRecord = {
      ...this.current,
      ...(this.quotaUntil > 0 ? { quotaPausedUntil: this.quotaUntil } : {}),
    };
    this.version += 1;
    this.json = JSON.stringify(record);
    this.pumpWrites();
  }

  private writeTimeoutMs(): number {
    return this.options.writeTimeoutMs ?? SEQ_WRITE_TIMEOUT_MS;
  }

  /** A write is in flight and within its timeout. */
  private writing(): boolean {
    for (const pending of this.inFlight) if (!pending.expired) return true;
    return false;
  }

  /** Sends the current record when it is not sent yet (or must be again) and no live write is in flight. */
  private pumpWrites(): void {
    const json = this.json;
    if (json === null || this.writing()) return;
    const { id, seq } = this.current;
    if (this.version <= this.issuedVersion && !this.rewrite) return;
    this.rewrite = false;
    this.issuedVersion = this.version;
    this.issued += 1;
    const pending: PendingWrite = {
      index: this.issued,
      version: this.version,
      id,
      seq,
      expired: false,
      timer: setTimeout(() => {
        pending.expired = true;
        // No longer counted as in flight; answered() still sees it land.
        this.inFlight.delete(pending);
        // Someone waits for a record storage has not confirmed: try again now.
        if (this.waiters.size > 0 && this.confirmed < this.version) this.rewrite = true;
        this.pumpWrites();
      }, this.writeTimeoutMs()),
    };
    unref(pending.timer);
    this.inFlight.add(pending);
    Promise.resolve()
      .then(() => this.options.storage.setItem(this.options.key, json))
      .then(
        () => this.answered(pending, true),
        () => this.answered(pending, false),
      );
  }

  /**
   * A failed write of `pending` leaves nothing a relaunch could collide
   * with: storage never held a session (a relaunch starts a new one), or it
   * holds this session with a seq above 0 and at most the margin behind (a
   * stored 0 gets no margin at relaunch). Storage holding another session
   * (rotated out) qualifies while the seqs taken for it since meet the same
   * rule.
   */
  private withinMargin(pending: PendingWrite): boolean {
    const stored = this.durable;
    if (stored === null) return true;
    if (stored.id !== pending.id) {
      // Storage holds a session rotated out: only its own chunks taken since could collide.
      const next = this.retired.get(stored.id) ?? stored.seq;
      return next === stored.seq || (stored.seq > 0 && next - stored.seq <= SEQ_RELAUNCH_MARGIN);
    }
    if (pending.seq === stored.seq) return true;
    return stored.seq > 0 && pending.seq - stored.seq <= SEQ_RELAUNCH_MARGIN;
  }

  private answered(pending: PendingWrite, ok: boolean): void {
    clearTimeout(pending.timer);
    this.inFlight.delete(pending);
    if (!ok) {
      // Storage full or broken: storage still holds what it held. Counts as
      // done (the in-memory session goes on) only within the margin; else
      // the waiters time out and the sender's retry writes again.
      if (pending.index > this.landed && this.withinMargin(pending)) this.confirmed = Math.max(this.confirmed, pending.version);
      this.pumpWrites();
      this.resolveWaiters();
      return;
    }
    if (pending.index < this.landed) {
      this.durable = { id: pending.id, seq: pending.seq };
      // Landed after a newer record (it had timed out): storage holds this older one now.
      this.confirmed = Math.min(this.confirmed, pending.version);
      this.rewrite = true;
    } else {
      // Anything that landed before it is overwritten, and older writes still out are past their timeout.
      this.landed = pending.index;
      this.confirmed = pending.version;
      this.durable = { id: pending.id, seq: pending.seq };
      this.rewrite = false;
    }
    this.pumpWrites();
    this.resolveWaiters();
  }

  private resolveWaiters(): void {
    for (const waiter of this.waiters) {
      if (this.confirmed < waiter.version) continue;
      clearTimeout(waiter.timer);
      this.waiters.delete(waiter);
      waiter.resolve();
    }
  }
}
