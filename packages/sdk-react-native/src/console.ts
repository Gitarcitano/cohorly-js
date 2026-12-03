/**
 * The one place the React Native SDK wraps `console.log|info|warn|error`
 * (session replay `$console` lines, VEL-2229), the web SDK's
 * `observeConsole` (`@cohorly/web` console.ts). A method is wrapped with the
 * first observer of its level and restored with the last one. Only raw
 * `(level, args)` are dispatched: formatting, scrubbing and limits belong to
 * the observer (`consoleRecorder` from `@cohorly/core`).
 *
 * The wrapper always calls the original with the same `this` and arguments
 * and returns its result, whatever the observers do (LogBox hooks
 * `console.error` in development). A console call made while observers run
 * (the SDK's own logging) is passed to the original but never dispatched again.
 */
import type { ConsoleLevel } from "@cohorly/core";
import { patchMethod, safely } from "./network.js";

export type { ConsoleLevel };

export const CONSOLE_LEVELS: readonly ConsoleLevel[] = ["log", "info", "warn", "error"];

export interface ConsoleObserver {
  /** The methods this observer wants; read once, when it subscribes. */
  levels: readonly ConsoleLevel[];
  /** Called before the original, with the arguments as the app passed them (never mutate them). */
  call(level: ConsoleLevel, args: readonly unknown[]): void;
}

const observers: Record<ConsoleLevel, Set<ConsoleObserver>> = {
  log: new Set(),
  info: new Set(),
  warn: new Set(),
  error: new Set(),
};
const installed: Partial<Record<ConsoleLevel, () => void>> = {};
let dispatching = false;

function isLevel(value: unknown): value is ConsoleLevel {
  return (CONSOLE_LEVELS as readonly unknown[]).includes(value);
}

function dispatch(level: ConsoleLevel, args: readonly unknown[]): void {
  dispatching = true;
  try {
    for (const observer of [...observers[level]]) {
      if (observers[level].has(observer)) safely(() => observer.call(level, args));
    }
  } finally {
    dispatching = false;
  }
}

/** Null when the method cannot be replaced (a frozen console): that level is not observed. */
function install(level: ConsoleLevel): (() => void) | null {
  let active = true;
  let patched: ReturnType<typeof patchMethod>;
  try {
    patched = patchMethod(console, level, (original) =>
      function patchedConsole(this: unknown, ...args: unknown[]) {
        if (active && !dispatching) dispatch(level, args);
        return original.apply(this, args);
      },
    );
  } catch {
    return null;
  }
  if (!patched) return null;
  const { restore } = patched;
  return () => {
    active = false;
    restore();
  };
}

/** Subscribes an observer to its levels and returns its unsubscribe. */
export function observeConsole(observer: ConsoleObserver): () => void {
  if (typeof console === "undefined") return () => {};
  const levels = [...new Set(observer.levels)].filter(isLevel);
  for (const level of levels) {
    observers[level].add(observer);
    if (!installed[level]) {
      const uninstall = install(level);
      if (uninstall) installed[level] = uninstall;
    }
  }
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    for (const level of levels) {
      observers[level].delete(observer);
      const uninstall = installed[level];
      if (observers[level].size === 0 && uninstall) {
        delete installed[level];
        safely(uninstall);
      }
    }
  };
}
