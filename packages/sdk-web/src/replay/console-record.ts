/**
 * Session replay `$console` lines (VEL-2144): the formatting, scrub and
 * per-minute limit live in `@cohorly/core` (shared with React Native,
 * VEL-2229). This module stays the replay's lazy-chunk entry for them.
 */
export type { ConsoleDroppedLine, ConsoleLine, ConsolePayload, ConsoleRecorder, ConsoleSink } from "@cohorly/core";
export {
  ARRAY_MARKER,
  CIRCULAR_MARKER,
  CONSOLE_LINES_PER_WINDOW,
  CONSOLE_TAG,
  CONSOLE_WINDOW_MS,
  consoleRecorder,
  formatConsoleMessage,
  MAX_CONSOLE_DEPTH,
  MAX_CONSOLE_KEYS,
  MAX_CONSOLE_MESSAGE_CHARS,
  MAX_CONSOLE_NODES,
  OBJECT_MARKER,
  UNSERIALIZABLE_MARKER,
} from "@cohorly/core";
