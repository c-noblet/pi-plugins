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

let counter = 0;

/** Status text for one update. The counter keeps two equal messages from looking like the same status. */
export function encodeProgress(message: string): string {
  counter += 1;
  return JSON.stringify({ n: counter, message: message.replace(/\s+/g, " ").trim().slice(0, PROGRESS_MAX_CHARS) });
}

/** The message carried by a progress frame, or undefined for any other frame. */
export function parseProgressFrame(frame: RpcFrame): string | undefined {
  if (frame.type !== "extension_ui_request" || frame.method !== "setStatus" || frame.statusKey !== PROGRESS_STATUS_KEY) {
    return undefined;
  }
  if (typeof frame.statusText !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(frame.statusText);
    const message = typeof value === "object" && value !== null ? (value as { message?: unknown }).message : undefined;
    return typeof message === "string" && message !== "" ? message : undefined;
  } catch {
    return undefined;
  }
}

/** Label a forwarded update with the child it came from: "planner: reading the schema". */
export function labelProgress(childName: string, message: string): string {
  return `${childName}: ${message}`;
}
