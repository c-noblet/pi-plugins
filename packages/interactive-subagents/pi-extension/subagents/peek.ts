/**
 * Widget peek: expand a row of the "Subagents" box in place to see a live
 * excerpt of that child's session, with keyboard (and, where pi routes them,
 * mouse) navigation.
 *
 * This file holds the pure parts: the feed built from rpc events, the session
 * file tail parser, the excerpt builder and the key state machine. Rendering
 * and wiring to pi are in index.ts.
 *
 * Key handling never swallows input while the box is not focused: `handleKey`
 * returns `consume: false` unless `state.focused`.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import type { PendingInput } from "./inputs.ts";
import { describeInput } from "./inputs.ts";
import type { RpcFrame } from "./rpc.ts";

/** Height of one expanded row (config `peekLines` / PI_SUBAGENT_PEEK_LINES overrides it). */
export const PEEK_ROW_LINES = 16;
/** Lines over all expanded rows together. */
export const PEEK_TOTAL_LINES = 32;
/** An expanded row is never squeezed below this many lines. */
export const PEEK_MIN_ROW_LINES = 4;
/** Thinking blocks show this many trailing lines unless expanded with `t`. */
export const THINKING_COLLAPSED_LINES = 3;
/** Tool results show at most this many lines. */
const RESULT_PREVIEW_LINES = 2;
/** User/steer messages show at most this many lines. */
const USER_MAX_LINES = 3;
/** Entries kept per feed. */
const FEED_CAPACITY = 400;
const TAIL_BYTES = 256 * 1024;
const TOOL_ARGS_MAX = 60;
const MIN_TEXT_WIDTH = 10;
const DIM = "\x1b[2m";
const UNDIM = "\x1b[22m";
export const PEEK_LINES_ENV_VAR = "PI_SUBAGENT_PEEK_LINES";
export const DEFAULT_PEEK_KEY = "ctrl+alt+w";
export const PEEK_KEY_ENV_VAR = "PI_SUBAGENT_PEEK_KEY";

export const CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "../..", "config.json");

export function readConfigValue(path: string, key: string): unknown {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

/** The shortcut that focuses the box: env, then config.json `peekKey`, then the default. */
export function resolvePeekKey(
  env: Record<string, string | undefined> = process.env,
  configPath: string = CONFIG_PATH,
): string {
  const fromEnv = env[PEEK_KEY_ENV_VAR]?.trim();
  if (fromEnv) return fromEnv;
  const fromConfig = readConfigValue(configPath, "peekKey");
  return typeof fromConfig === "string" && fromConfig.trim() ? fromConfig.trim() : DEFAULT_PEEK_KEY;
}

/** Height of one expanded row: env, then config.json `peekLines`, then 16. */
export function resolvePeekLines(
  env: Record<string, string | undefined> = process.env,
  configPath: string = CONFIG_PATH,
): number {
  const raw = env[PEEK_LINES_ENV_VAR]?.trim() || readConfigValue(configPath, "peekLines");
  const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(parsed) && parsed >= PEEK_MIN_ROW_LINES ? Math.floor(parsed) : PEEK_ROW_LINES;
}

// ── Transcript model ──

export interface ToolEntry {
  kind: "tool";
  id: string;
  name: string;
  args: unknown;
  result?: string;
  error?: boolean;
}
export type Entry =
  | { kind: "user"; text: string }
  | { kind: "text"; text: string }
  /** `text === ""` on a finished block: the provider returned the block without its content. */
  | { kind: "thinking"; text: string; live?: boolean }
  | ToolEntry;

const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Text safe to put in the box: tabs to spaces, no control characters (they would break the border). */
function clean(text: string): string {
  return text.replace(/\r/g, "").replace(/\t/g, "  ").replace(CONTROL_CHARS, "");
}

const oneLine = (text: string) => clean(text).replace(/\s+/g, " ").trim();

/** `name key=value …` cut to a short single line. */
export function formatToolCall(name: string, args: unknown): string {
  let detail = "";
  if (args && typeof args === "object") {
    detail = Object.entries(args as Record<string, unknown>)
      .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
      .join(" ");
  }
  const text = oneLine(detail);
  const cut = text.length > TOOL_ARGS_MAX ? `${text.slice(0, TOOL_ARGS_MAX - 1)}…` : text;
  return cut ? `tool ${name} ${cut}` : `tool ${name}`; // plain text; renderTool dims the leading word
}

/** Plain text of a message content (string, or an array of text blocks). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as any).type === "text" ? String((block as any).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

/** The entries of one finished message (user or assistant). Other roles give none. */
export function entriesFromMessage(message: any): Entry[] {
  if (!message || typeof message !== "object") return [];
  if (message.role === "user") {
    const text = textOf(message.content).trim();
    return text ? [{ kind: "user", text }] : [];
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  const out: Entry[] = [];
  for (const block of message.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) out.push({ kind: "text", text: block.text });
    else if (block?.type === "thinking") out.push({ kind: "thinking", text: typeof block.thinking === "string" ? block.thinking : "" });
    else if (block?.type === "toolCall") out.push({ kind: "tool", id: String(block.id ?? ""), name: String(block.name ?? "tool"), args: block.arguments });
  }
  return out;
}

function setResult(tool: ToolEntry, content: unknown, error: unknown) {
  tool.result = textOf(content);
  tool.error = error === true;
}

// ── Live feed from the rpc event stream ──

export interface PeekFeed {
  ingest(frame: RpcFrame): void;
  /** Finished entries plus the assistant message still streaming. */
  entries(): Entry[];
}

export function createPeekFeed(): PeekFeed {
  const done: Entry[] = [];
  const tools = new Map<string, ToolEntry>();
  let live = new Map<number, Entry>();

  const push = (entry: Entry) => {
    done.push(entry);
    if (entry.kind === "tool" && entry.id) tools.set(entry.id, entry);
    if (done.length > FEED_CAPACITY) {
      for (const dropped of done.splice(0, done.length - FEED_CAPACITY)) if (dropped.kind === "tool") tools.delete(dropped.id);
    }
  };
  const toolFor = (id: string, name: string, args: unknown): ToolEntry => {
    const known = tools.get(id);
    if (known) {
      // Some providers send the call block without its arguments; the execution event has them.
      const empty = known.args === undefined || known.args === null || (typeof known.args === "object" && Object.keys(known.args as object).length === 0);
      if (empty && args !== undefined) known.args = args;
      return known;
    }
    const entry: ToolEntry = { kind: "tool", id, name, args };
    push(entry);
    return entry;
  };
  const stream = (event: { type?: string; delta?: string; contentIndex?: number }) => {
    const index = event.contentIndex ?? 0;
    const current = live.get(index);
    const delta = typeof event.delta === "string" ? event.delta : "";
    if (event.type === "text_start") live.set(index, { kind: "text", text: "" });
    else if (event.type === "thinking_start") live.set(index, { kind: "thinking", text: "", live: true });
    else if (event.type === "text_delta") {
      if (current?.kind === "text") current.text += delta;
      else live.set(index, { kind: "text", text: delta });
    } else if (event.type === "thinking_delta") {
      if (current?.kind === "thinking") current.text += delta;
      else live.set(index, { kind: "thinking", text: delta, live: true });
    }
  };

  return {
    ingest(frame) {
      const message = frame.message as any;
      if (frame.type === "message_start" && message?.role === "assistant") live = new Map();
      else if (frame.type === "message_update") stream((frame.assistantMessageEvent ?? {}) as never);
      else if (frame.type === "message_end") {
        if (message?.role === "assistant") live = new Map();
        for (const entry of entriesFromMessage(message)) push(entry);
        if (message?.role === "toolResult" && tools.has(String(message.toolCallId))) setResult(tools.get(String(message.toolCallId))!, message.content, message.isError);
      } else if (frame.type === "agent_end") live = new Map();
      else if (frame.type === "tool_execution_start") toolFor(String(frame.toolCallId ?? ""), String(frame.toolName ?? "tool"), frame.args);
      else if (frame.type === "tool_execution_end") {
        const result = frame.result as { content?: unknown } | undefined;
        setResult(toolFor(String(frame.toolCallId ?? ""), String(frame.toolName ?? "tool"), undefined), result?.content, frame.isError);
      }
    },
    entries: () => [...done, ...[...live.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry)],
  };
}

// ── Session file (children without an event stream) ──

/** Entries from JSONL session text: user/steer messages, assistant text, thinking, tool calls with their results. */
export function entriesFromSession(jsonl: string): Entry[] {
  const out: Entry[] = [];
  const tools = new Map<string, ToolEntry>();
  for (const raw of jsonl.split("\n")) {
    let entry: any;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    const message = entry?.type === "message" ? entry.message : undefined;
    if (message?.role === "toolResult") {
      const tool = tools.get(String(message.toolCallId));
      if (tool) setResult(tool, message.content, message.isError);
      continue;
    }
    for (const item of entriesFromMessage(message)) {
      out.push(item);
      if (item.kind === "tool") tools.set(item.id, item);
    }
  }
  return out;
}

/** Last `bytes` of a file as text, without the first (possibly cut) line. */
export function readTail(path: string, bytes = TAIL_BYTES): string {
  if (!existsSync(path)) return "";
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

// ── Rendering ──

export interface RenderOptions {
  width: number;
  /** Show whole thinking blocks instead of their last lines. */
  fullThinking?: boolean;
}

/** Wrap text to `width`, one entry per visual line; blank lines are dropped. */
function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of clean(text).split("\n")) {
    if (paragraph.trim() === "") continue;
    out.push(...wrapTextWithAnsi(paragraph.trimEnd(), Math.max(MIN_TEXT_WIDTH, width)));
  }
  return out;
}

const indent = (lines: string[], first: string, rest: string) => lines.map((line, i) => `${i === 0 ? first : rest}${line}`);
const dim = (line: string) => `${DIM}${line}${UNDIM}`;
/** Dim the leading label word of a line (`tool`, `result:`, `you`, ...), leave the rest as is. */
const label = (word: string, rest: string) => `${dim(word)}${rest}`;

function renderThinking(entry: Extract<Entry, { kind: "thinking" }>, opts: RenderOptions): string[] {
  if (entry.text.trim() === "") return [dim(entry.live ? "thinking..." : "thinking (hidden by provider)")];
  const lines = wrap(entry.text, opts.width - 2);
  const hidden = opts.fullThinking ? 0 : Math.max(0, lines.length - THINKING_COLLAPSED_LINES);
  const shown = hidden > 0 ? lines.slice(-THINKING_COLLAPSED_LINES) : lines;
  const header = hidden > 0 ? `thinking, ${hidden} earlier lines hidden (t)` : "thinking";
  return [dim(header), ...shown.map((line) => dim(`  ${line}`))];
}

function renderTool(entry: ToolEntry, opts: RenderOptions): string[] {
  const call = formatToolCall(entry.name, entry.args);
  const head = label("tool", truncateToWidth(call, Math.max(MIN_TEXT_WIDTH, opts.width)).slice("tool".length));
  if (entry.result === undefined) return [head];
  const preview = entry.result
    .split("\n")
    .map(oneLine)
    .filter(Boolean)
    .slice(0, RESULT_PREVIEW_LINES)
    .map((line) => {
      const room = Math.max(MIN_TEXT_WIDTH, opts.width - 11);
      return `  ${label(entry.error ? "error:" : "result:", ` ${line.length > room ? `${line.slice(0, room - 1)}…` : line}`)}`;
    });
  return [head, ...(preview.length > 0 ? preview : [`  ${label(entry.error ? "error:" : "result:", entry.error ? " failed" : " (no output)")}`])];
}

/** The whole transcript as wrapped lines, in order. */
export function renderEntries(entries: Entry[], opts: RenderOptions): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.kind === "user") {
      const lines = wrap(entry.text, opts.width - 4);
      const shown = lines.length > USER_MAX_LINES ? [...lines.slice(0, USER_MAX_LINES - 1), `${lines[USER_MAX_LINES - 1]} …`] : lines;
      out.push(...indent(shown, entry.text.startsWith("steer:") ? "" : `${dim("you")} `, entry.text.startsWith("steer:") ? "" : "    "));
    } else if (entry.kind === "text") out.push(...wrap(entry.text, opts.width));
    else if (entry.kind === "thinking") out.push(...renderThinking(entry, opts));
    else out.push(...renderTool(entry, opts));
  }
  return out;
}

/** The pending question with its options, as the last lines of the transcript. */
export function questionLines(pending: PendingInput[], width: number): string[] {
  if (pending.length === 0) return [];
  const lines = describeInput(pending[0]).split("\n");
  return lines.flatMap((line, i) => indent(wrap(line, width - 9).length > 0 ? wrap(line, width - 9) : [""], i === 0 ? `${dim("question")} ` : "         ", "         "));
}

// ── View: height, scroll, follow ──

export interface PeekView {
  /** First visible line while not following. */
  top: number;
  /** Stick to the newest line. */
  follow: boolean;
  /** Show whole thinking blocks. */
  thinking: boolean;
}

export interface Metrics {
  total: number;
  height: number;
}

export function createView(): PeekView {
  return { top: 0, follow: true, thinking: false };
}

/** Rows get `rowLines` each, squeezed to share `total` among the expanded rows, never below the minimum. */
export function rowHeight(expandedCount: number, rowLines = PEEK_ROW_LINES, total = PEEK_TOTAL_LINES): number {
  if (expandedCount <= 1) return Math.min(rowLines, total);
  return Math.max(PEEK_MIN_ROW_LINES, Math.min(rowLines, Math.floor(total / expandedCount)));
}

/** The lines to show: the tail when following, else the window starting at `view.top`. */
export function sliceView(lines: string[], view: PeekView, height: number): { shown: string[]; top: number } {
  const max = Math.max(0, lines.length - height);
  const top = view.follow ? max : Math.min(Math.max(0, view.top), max);
  return { shown: lines.slice(top, top + height), top };
}

/** Move the window by `delta` lines (negative = up). Scrolling up stops following; reaching the end resumes it. */
export function scrollBy(view: PeekView, delta: number, metrics: Metrics): void {
  const max = Math.max(0, metrics.total - metrics.height);
  const base = view.follow ? max : Math.min(view.top, max);
  const top = Math.min(Math.max(0, base + delta), max);
  view.top = top;
  view.follow = top >= max;
}

// ── Keys ──

export interface PeekState {
  focused: boolean;
  cursor: number;
  expanded: Set<string>;
  views: Map<string, PeekView>;
  /** Filled by the render: lines and height of each expanded row, for scroll keys. */
  metrics: Map<string, Metrics>;
}

export type PeekAction = { type: "reply"; id: string } | { type: "answer"; id: string } | { type: "changed" };

export interface KeyResult {
  consume: boolean;
  action?: PeekAction;
}

export function createPeekState(): PeekState {
  return { focused: false, cursor: 0, expanded: new Set(), views: new Map(), metrics: new Map() };
}

export function viewFor(state: PeekState, id: string): PeekView {
  let view = state.views.get(id);
  if (!view) {
    view = createView();
    state.views.set(id, view);
  }
  return view;
}

const CHANGED: KeyResult = { consume: true, action: { type: "changed" } };

/** Scroll, follow and thinking keys of the expanded row under the cursor. */
function handleViewKey(state: PeekState, id: string, data: string): KeyResult | undefined {
  const view = viewFor(state, id);
  const metrics = state.metrics.get(id) ?? { total: 0, height: PEEK_ROW_LINES };
  const page = Math.max(1, metrics.height - 1);
  if (data === "j") scrollBy(view, 1, metrics);
  else if (data === "k") scrollBy(view, -1, metrics);
  else if (matchesKey(data, "pageDown")) scrollBy(view, page, metrics);
  else if (matchesKey(data, "pageUp")) scrollBy(view, -page, metrics);
  else if (matchesKey(data, "home")) scrollBy(view, -metrics.total, metrics);
  else if (matchesKey(data, "end") || data === "G") scrollBy(view, metrics.total, metrics);
  else if (data === "f") {
    if (view.follow) {
      view.top = Math.max(0, metrics.total - metrics.height);
      view.follow = false;
    } else scrollBy(view, metrics.total, metrics);
  } else if (data === "t") view.thinking = !view.thinking;
  else return undefined;
  return CHANGED;
}

/**
 * Handle raw terminal input. Unfocused: never consumes. Focused: up/down move
 * between rows, Enter expands/collapses; on an expanded row j/k and PageUp/
 * PageDown scroll, End/G jump to the newest line, `f` toggles following, `t`
 * shows whole thinking blocks, `r` replies, `a` answers a pending question.
 * Esc (or the focus shortcut handled by the caller) leaves. Every other key is
 * swallowed while focused so it does not type into the editor behind the box;
 * Ctrl+C always passes through.
 */
export function handleKey(state: PeekState, data: string, rowIds: string[]): KeyResult {
  if (!state.focused) return { consume: false };
  if (matchesKey(data, "ctrl+c")) return { consume: false };
  state.cursor = Math.min(Math.max(0, state.cursor), Math.max(0, rowIds.length - 1));

  if (matchesKey(data, "escape")) {
    state.focused = false;
    return CHANGED;
  }
  if (matchesKey(data, "up") || matchesKey(data, "down")) {
    const next = state.cursor + (matchesKey(data, "up") ? -1 : 1);
    state.cursor = Math.min(Math.max(0, next), Math.max(0, rowIds.length - 1));
    return CHANGED;
  }
  const id = rowIds[state.cursor];
  if (id === undefined) return { consume: true };
  if (matchesKey(data, "enter")) {
    toggleRow(state, id);
    return CHANGED;
  }
  if (!state.expanded.has(id)) return { consume: true };
  if (data === "r") return { consume: true, action: { type: "reply", id } };
  if (data === "a") return { consume: true, action: { type: "answer", id } };
  return handleViewKey(state, id, data) ?? { consume: true };
}

export function toggleRow(state: PeekState, id: string): void {
  if (state.expanded.has(id)) state.expanded.delete(id);
  else state.expanded.add(id);
}

/** Drop expanded ids and views of vanished rows and clamp the cursor. */
export function pruneState(state: PeekState, rowIds: string[]): void {
  for (const id of [...state.expanded]) if (!rowIds.includes(id)) state.expanded.delete(id);
  for (const id of [...state.views.keys()]) if (!rowIds.includes(id)) state.views.delete(id);
  for (const id of [...state.metrics.keys()]) if (!rowIds.includes(id)) state.metrics.delete(id);
  state.cursor = Math.min(state.cursor, Math.max(0, rowIds.length - 1));
  if (rowIds.length === 0) state.focused = false;
}
