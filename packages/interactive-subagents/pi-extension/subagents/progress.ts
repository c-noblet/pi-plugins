/**
 * Progress updates: a child tells its parent what it is doing without ending
 * its run. Fire-and-forget, not a result.
 *
 * Transport: the child's `report_progress` tool sets a status entry
 * (`extension_ui_request` / `setStatus`) under `PROGRESS_STATUS_KEY`. rpc mode
 * emits it as a frame, so the parent reads it like the children-count status.
 * A nested subagent re-emits what it receives with its own child's name in
 * front, so the label grows one hop at a time up to the coordinator.
 */
import { PROGRESS_STATUS_KEY, type RpcFrame } from "./rpc.ts";

/** Name of the child-only tool that reports progress to the parent. */
export const PROGRESS_TOOL = "report_progress";
/** Longest progress message kept; the rest is cut. */
export const PROGRESS_MAX_CHARS = 500;
/** How long the widget shows the latest progress line under a row. */
export const PROGRESS_LINE_TTL_MS = 60_000;
/** The widget's progress line is never cut below this many characters. */
export const PROGRESS_LINE_MIN_CHARS = 10;
/** Columns the widget's progress line leaves for the border and its arrow. */
export const PROGRESS_LINE_GUTTER_CHARS = 10;

/** The coordinator steers at most one progress note per child in this interval; a burst is coalesced to its latest. */
export const PROGRESS_STEER_INTERVAL_MS = 2000;

let counter = 0;

// OSC (ESC ] ... BEL or ST), CSI (ESC [ ... final byte), any other two-byte ESC sequence.
const ESCAPE_SEQUENCES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]?/g;
// C0 (except tab, newline, which later collapse to spaces), DEL and C1 controls.
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Untrusted child text made safe to render: no escape sequences, no control characters, one line, capped. */
export function sanitizeProgressText(text: string): string {
  return text
    .replace(ESCAPE_SEQUENCES, "")
    .replace(CONTROL_CHARS, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PROGRESS_MAX_CHARS);
}

/** Status text for one update. The counter keeps two equal messages from looking like the same status. */
export function encodeProgress(message: string): string {
  counter += 1;
  return JSON.stringify({ n: counter, message: sanitizeProgressText(message) });
}

/** The message carried by a progress frame, or undefined for any other frame. */
export function parseProgressFrame(frame: RpcFrame): string | undefined {
  if (frame.type !== "extension_ui_request" || frame.method !== "setStatus" || frame.statusKey !== PROGRESS_STATUS_KEY) {
    return undefined;
  }
  if (typeof frame.statusText !== "string") {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(frame.statusText);
    const message = typeof value === "object" && value !== null ? (value as { message?: unknown }).message : undefined;
    const clean = typeof message === "string" ? sanitizeProgressText(message) : "";
    return clean !== "" ? clean : undefined;
  } catch {
    return undefined;
  }
}

/** Label a forwarded update with the child it came from: "planner: reading the schema". */
export function labelProgress(childName: string, message: string): string {
  return `${childName}: ${message}`;
}

export interface ProgressCoalescer {
  /** Emit `message` for `key` now, or hold it (replacing any held one) until the interval has passed. */
  push(key: string, message: string): void;
  /** Forget everything held and cancel the timers. */
  clear(): void;
}

/** At most one `emit` per key per `intervalMs`; updates in between collapse to the latest. */
export function createProgressCoalescer(intervalMs: number, emit: (key: string, message: string) => void): ProgressCoalescer {
  const state = new Map<string, { lastAt: number; latest?: string; timer?: ReturnType<typeof setTimeout> }>();
  return {
    push(key, message) {
      const entry = state.get(key) ?? { lastAt: 0 };
      state.set(key, entry);
      const wait = entry.lastAt + intervalMs - Date.now();
      if (wait <= 0 && entry.timer === undefined) {
        entry.lastAt = Date.now();
        emit(key, message);
        return;
      }
      entry.latest = message;
      if (entry.timer === undefined) {
        entry.timer = setTimeout(() => {
          entry.timer = undefined;
          const latest = entry.latest;
          entry.latest = undefined;
          entry.lastAt = Date.now();
          if (latest !== undefined) {
            emit(key, latest);
          }
        }, wait);
        entry.timer.unref?.();
      }
    },
    clear() {
      for (const entry of state.values()) {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
        }
      }
      state.clear();
    },
  };
}
