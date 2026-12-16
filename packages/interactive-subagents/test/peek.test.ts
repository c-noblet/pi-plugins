/** Widget peek: transcript model, rendering, scroll/follow, keys (never swallowing when unfocused), mouse. */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@mariozechner/pi-tui";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import type { PendingInput } from "../pi-extension/subagents/inputs.ts";
import {
  DEFAULT_PEEK_KEY,
  PEEK_MIN_ROW_LINES,
  PEEK_ROW_LINES,
  PEEK_TOTAL_LINES,
  createPeekFeed,
  createPeekState,
  createView,
  entriesFromSession,
  formatToolCall,
  handleKey,
  pruneState,
  questionLines,
  readTail,
  renderEntries,
  resolvePeekKey,
  resolvePeekLines,
  rowHeight,
  scrollBy,
  sliceView,
} from "../pi-extension/subagents/peek.ts";

const api = (subagentsModule as any).__test__;
const KEY = { up: "\x1b[A", down: "\x1b[B", enter: "\r", esc: "\x1b", ctrlC: "\x03", pgUp: "\x1b[5~", pgDn: "\x1b[6~", end: "\x1b[F", home: "\x1b[H" };
const strip = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
const delta = (type: string, extra: object) => ({ type: "message_update", assistantMessageEvent: { type, ...extra } });

/** A fake rpc event stream of one turn: thinking, text, a tool call with result, a steer, more text. */
function fakeTurn(feed: ReturnType<typeof createPeekFeed>) {
  feed.ingest({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "Find the bug in parser.ts" }] } });
  feed.ingest({ type: "message_start", message: { role: "assistant", content: [] } });
  feed.ingest(delta("thinking_start", { contentIndex: 0 }));
  for (const piece of ["Line one of thinking.\n", "Line two.\n", "Line three.\n", "Line four.\n", "Line five."]) feed.ingest(delta("thinking_delta", { contentIndex: 0, delta: piece }));
  feed.ingest(delta("text_start", { contentIndex: 1 }));
  feed.ingest(delta("text_delta", { contentIndex: 1, delta: "I will read the file first." }));
}

describe("peek transcript from the rpc event stream", () => {
  it("streams text and thinking in order, live, before the message ends", () => {
    const feed = createPeekFeed();
    fakeTurn(feed);
    const kinds = feed.entries().map((e) => e.kind);
    assert.deepEqual(kinds, ["user", "thinking", "text"]);
    const lines = renderEntries(feed.entries(), { width: 60 }).map(strip);
    assert.equal(lines[0], "you Find the bug in parser.ts");
    assert.equal(lines[1], "thinking, 2 earlier lines hidden (t)");
    assert.deepEqual(lines.slice(2, 5), ["  Line three.", "  Line four.", "  Line five."]);
    assert.equal(lines[5], "I will read the file first.");
  });

  it("message_end replaces the streamed parts with the final blocks; tool call gets its result", () => {
    const feed = createPeekFeed();
    fakeTurn(feed);
    feed.ingest({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Final thinking" },
          { type: "text", text: "I will read the file first." },
          { type: "toolCall", id: "t1", name: "read", arguments: { path: "parser.ts" } },
        ],
      },
    });
    feed.ingest({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "parser.ts" } });
    feed.ingest({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: false, result: { content: [{ type: "text", text: "line a\nline b\nline c" }] } });
    feed.ingest({ type: "message_end", message: { role: "user", content: "Also mention banana" } });
    const lines = renderEntries(feed.entries(), { width: 60 }).map(strip);
    assert.deepEqual(lines, [
      "you Find the bug in parser.ts",
      "thinking",
      "  Final thinking",
      "I will read the file first.",
      "tool read path=parser.ts",
      "  result: line a",
      "  result: line b",
      "you Also mention banana",
    ]);
  });

  it("a call block without arguments gets them from the execution event", () => {
    const feed = createPeekFeed();
    feed.ingest({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "z", name: "read", arguments: {} }] } });
    feed.ingest({ type: "tool_execution_start", toolCallId: "z", toolName: "read", args: { path: "a.ts" } });
    assert.deepEqual(renderEntries(feed.entries(), { width: 60 }).map(strip), ["tool read path=a.ts"]);
  });

  it("a long call stays on one line, cut with an ellipsis, not wrapped", () => {
    const entries = [{ kind: "tool" as const, id: "l", name: "read", args: { path: "/home/user/" + "x".repeat(80) } }];
    const lines = renderEntries(entries, { width: 30 }).map(strip);
    assert.equal(lines.length, 1);
    assert.ok(visibleWidth(lines[0]) <= 30 && lines[0].includes("tool read path=/home"), lines[0]);
  });

  it("a failed tool shows its error; a call without result stays one line", () => {
    const feed = createPeekFeed();
    feed.ingest({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "false" } });
    assert.deepEqual(renderEntries(feed.entries(), { width: 60 }).map(strip), ["tool bash command=false"]);
    feed.ingest({ type: "tool_execution_end", toolCallId: "a", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "exit 1: boom" }] } });
    assert.deepEqual(renderEntries(feed.entries(), { width: 60 }).map(strip), ["tool bash command=false", "  error: exit 1: boom"]);
  });

  it("an empty thinking block is shown as hidden by the provider, not dropped", () => {
    const feed = createPeekFeed();
    feed.ingest({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "", thinkingSignature: "sig" }, { type: "text", text: "hi" }] } });
    assert.deepEqual(renderEntries(feed.entries(), { width: 60 }).map(strip), ["thinking (hidden by provider)", "hi"]);
  });

  it("thinking is dimmed, and whole when requested", () => {
    const feed = createPeekFeed();
    fakeTurn(feed);
    const dimmed = renderEntries(feed.entries(), { width: 60 })[1];
    assert.ok(dimmed.startsWith("\x1b[2m") && dimmed.endsWith("\x1b[22m"));
    const full = renderEntries(feed.entries(), { width: 60, fullThinking: true }).map(strip);
    assert.deepEqual(full.slice(1, 7), ["thinking", "  Line one of thinking.", "  Line two.", "  Line three.", "  Line four.", "  Line five."]);
  });

  it("wraps long text to the width, keeps every line within it, and strips control characters", () => {
    const entries = [{ kind: "text" as const, text: `${"word ".repeat(40)}\x1b[31mred\x07` }];
    const lines = renderEntries(entries, { width: 30 }).map(strip);
    assert.ok(lines.length > 4);
    for (const line of lines) assert.ok(visibleWidth(line) <= 30, line);
    assert.ok(!lines.join("").includes("\x1b[31m") && !lines.join("").includes("\x07"));
  });

  it("keeps a bounded history", () => {
    const feed = createPeekFeed();
    for (let i = 0; i < 700; i++) feed.ingest({ type: "tool_execution_start", toolCallId: `i${i}`, toolName: "t", args: { i } });
    assert.ok(feed.entries().length <= 400);
    assert.equal(formatToolCall("t", { i: 699 }), "tool t i=699");
  });
});

describe("peek transcript from a session file", () => {
  const entries = [
    { type: "session", id: "s" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "the task" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hmm\nokay" }, { type: "text", text: "Plan:\n\nstep one" }, { type: "toolCall", id: "c1", name: "grep", arguments: { pattern: "foo" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "text", text: "a.ts:1:foo" }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "steer: be brief" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
  ];

  it("reads user/steer messages, thinking, text, tool calls with results, in order", () => {
    const dir = mkdtempSync(join(tmpdir(), "peek-"));
    try {
      const file = join(dir, "s.jsonl");
      writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      const lines = renderEntries(entriesFromSession(readTail(file)), { width: 60 }).map(strip);
      assert.deepEqual(lines, ["you the task", "thinking", "  hmm", "  okay", "Plan:", "step one", "tool grep pattern=foo", "  result: a.ts:1:foo", "steer: be brief", "Done."]);
      const text = [...renderEntries(entriesFromSession(readTail(file)), { width: 60, fullThinking: true }), ...questionLines([{ id: "d", runId: "r", name: "w", method: "select", title: "Q?", options: ["a"], askedAt: 1 }], 60)].map(strip).join("\n");
      assert.doesNotMatch(text, /[\u2190-\u21ff\u2300-\u27bf\u{1f300}-\u{1faff}]/u, "no arrow, pictograph or emoji prefixes in the excerpt");
      assert.deepEqual(entriesFromSession(readTail(join(dir, "missing.jsonl"))), []);
      assert.equal(readTail(file, 60).includes("the task"), false, "a tail starting mid-line drops the cut line");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("question lines", () => {
  const pending: PendingInput = { id: "d", runId: "r", name: "w", method: "select", title: "Which db?", options: ["pg", "sqlite"], askedAt: 1 };
  it("shows the pending question with its options", () => {
    const lines = questionLines([pending], 60).map(strip);
    assert.equal(lines[0], "question w (select): Which db?");
    assert.deepEqual(lines.slice(1).map((l) => l.trim()), ["1. pg", "2. sqlite"]);
    assert.deepEqual(questionLines([], 60), []);
  });
});

describe("height, scroll and follow", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `l${i}`);

  it("one expanded row gets the full height; several share the cap but never go below the minimum", () => {
    assert.equal(rowHeight(1), PEEK_ROW_LINES);
    assert.equal(rowHeight(2), PEEK_TOTAL_LINES / 2);
    assert.equal(rowHeight(3), Math.floor(PEEK_TOTAL_LINES / 3));
    assert.equal(rowHeight(20), PEEK_MIN_ROW_LINES);
    assert.equal(rowHeight(1, 10), 10);
  });

  it("follows the tail by default; scrolling up stops following and keeps the window while content grows", () => {
    const view = createView();
    assert.deepEqual(sliceView(lines, view, 10).shown, lines.slice(30));
    scrollBy(view, -5, { total: 40, height: 10 });
    assert.equal(view.follow, false);
    assert.deepEqual(sliceView(lines, view, 10).shown, lines.slice(25, 35));
    const grown = [...lines, "l40", "l41"];
    assert.deepEqual(sliceView(grown, view, 10).shown, lines.slice(25, 35), "window stays put");
    scrollBy(view, 100, { total: 42, height: 10 });
    assert.equal(view.follow, true, "reaching the end resumes following");
    assert.deepEqual(sliceView(grown, view, 10).shown, grown.slice(32));
  });

  it("a short transcript never scrolls", () => {
    const view = createView();
    scrollBy(view, -3, { total: 4, height: 10 });
    assert.deepEqual(sliceView(["a", "b"], view, 10).shown, ["a", "b"]);
    assert.equal(view.follow, true);
  });
});

describe("peek keys", () => {
  const ids = ["a", "b", "c"];

  it("never consumes a key while the box is not focused", () => {
    const state = createPeekState();
    for (const key of [KEY.up, KEY.down, KEY.enter, KEY.esc, KEY.pgUp, KEY.pgDn, "r", "a", "j", "k", "t", "f", "x", KEY.ctrlC]) {
      assert.deepEqual(handleKey(state, key, ids), { consume: false });
    }
    assert.equal(state.cursor, 0);
    assert.equal(state.expanded.size, 0);
  });

  it("focused: up/down move within bounds, Enter toggles, Esc leaves", () => {
    const state = createPeekState();
    state.focused = true;
    handleKey(state, KEY.up, ids);
    assert.equal(state.cursor, 0);
    for (let i = 0; i < 3; i++) handleKey(state, KEY.down, ids);
    assert.equal(state.cursor, 2);
    assert.equal(handleKey(state, KEY.enter, ids).consume, true);
    assert.deepEqual([...state.expanded], ["c"]);
    handleKey(state, KEY.enter, ids);
    assert.equal(state.expanded.size, 0);
    assert.equal(handleKey(state, KEY.esc, ids).consume, true);
    assert.equal(state.focused, false);
    assert.deepEqual(handleKey(state, KEY.down, ids), { consume: false });
  });

  it("scroll, follow and thinking keys act on the expanded row under the cursor only", () => {
    const state = createPeekState();
    state.focused = true;
    state.metrics.set("a", { total: 50, height: 10 });
    handleKey(state, "j", ids);
    assert.equal(state.views.size, 0, "collapsed row: key swallowed, nothing changes");
    handleKey(state, KEY.enter, ids);
    handleKey(state, KEY.pgUp, ids);
    const view = state.views.get("a")!;
    assert.equal(view.follow, false);
    assert.equal(view.top, 40 - 9);
    handleKey(state, "k", ids);
    assert.equal(view.top, 30);
    handleKey(state, "j", ids);
    assert.equal(view.top, 31);
    handleKey(state, KEY.home, ids);
    assert.equal(view.top, 0);
    handleKey(state, KEY.end, ids);
    assert.equal(view.follow, true);
    handleKey(state, "f", ids);
    assert.equal(view.follow, false, "f stops following at the current window");
    assert.equal(view.top, 40);
    handleKey(state, "f", ids);
    assert.equal(view.follow, true);
    handleKey(state, "t", ids);
    assert.equal(view.thinking, true);
    assert.deepEqual(handleKey(state, "z", ids), { consume: true });
    assert.deepEqual(handleKey(state, KEY.ctrlC, ids), { consume: false });
  });

  it("reply and answer only fire on an expanded row", () => {
    const state = createPeekState();
    state.focused = true;
    assert.deepEqual(handleKey(state, "r", ids), { consume: true });
    handleKey(state, KEY.enter, ids);
    assert.deepEqual(handleKey(state, "r", ids).action, { type: "reply", id: "a" });
    assert.deepEqual(handleKey(state, "a", ids).action, { type: "answer", id: "a" });
  });

  it("pruneState drops vanished rows (expanded, views, metrics), clamps the cursor, unfocuses an empty box", () => {
    const state = createPeekState();
    state.focused = true;
    state.cursor = 2;
    state.expanded.add("c");
    state.views.set("c", createView());
    state.metrics.set("c", { total: 1, height: 1 });
    pruneState(state, ["a"]);
    assert.equal(state.cursor, 0);
    assert.equal(state.expanded.size + state.views.size + state.metrics.size, 0);
    pruneState(state, []);
    assert.equal(state.focused, false);
  });

  it("focus key and row height are configurable: env, then config.json, then defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "peek-cfg-"));
    try {
      const path = join(dir, "config.json");
      assert.equal(resolvePeekKey({}, path), DEFAULT_PEEK_KEY);
      assert.equal(resolvePeekLines({}, path), PEEK_ROW_LINES);
      writeFileSync(path, JSON.stringify({ peekKey: "ctrl+alt+k", peekLines: 12 }));
      assert.equal(resolvePeekKey({}, path), "ctrl+alt+k");
      assert.equal(resolvePeekLines({}, path), 12);
      assert.equal(resolvePeekKey({ PI_SUBAGENT_PEEK_KEY: " ctrl+alt+j " }, path), "ctrl+alt+j");
      assert.equal(resolvePeekLines({ PI_SUBAGENT_PEEK_LINES: "20" }, path), 20);
      assert.equal(resolvePeekLines({ PI_SUBAGENT_PEEK_LINES: "1" }, path), PEEK_ROW_LINES, "below the minimum falls back");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("peek in the widget", () => {
  const now = 1_000_000;
  const agent = (id: string, name: string, sessionFile = "none") => ({
    id,
    name,
    task: "",
    startTime: now - 5000,
    sessionFile,
    statusState: createStatusState({ source: "pi", startTimeMs: now - 5000 }),
  });
  let realNow: () => number;
  const reset = () => {
    api.peekState.focused = false;
    api.peekState.cursor = 0;
    api.peekState.expanded.clear();
    api.peekState.views.clear();
    api.peekState.metrics.clear();
    api.peekFeeds.clear();
    api.modelInfos.clear();
    api.peekRender.rowLines = PEEK_ROW_LINES;
  };
  beforeEach(() => {
    realNow = Date.now;
    Date.now = () => now;
    reset();
  });
  afterEach(() => {
    Date.now = realNow;
    reset();
  });
  const render = (agents: any[], width: number) => api.renderSubagentWidgetLines(agents, width, api.peekRender) as string[];

  it("stays compact and identical to the old box when nothing is expanded or focused", () => {
    const agents = [agent("a", "A"), agent("b", "B")];
    assert.deepEqual(render(agents, 60), api.renderSubagentWidgetLines(agents, 60));
    assert.equal(render(agents, 60).length, 4);
  });

  it("an expanded row shows the conversation (text, thinking, tool) live, within the width", () => {
    const agents = [agent("a", "A"), agent("b", "B")];
    api.peekState.expanded.add("a");
    const feed = createPeekFeed();
    api.peekFeeds.set("a", feed);
    fakeTurn(feed);
    feed.ingest({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Line one of thinking.\nLine two.\nLine three.\nLine four.\nLine five." }, { type: "text", text: "I will read the file first." }] } });
    feed.ingest({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "x.ts" } });
    let lines = render(agents, 60).map(strip);
    assert.match(lines[1], /^│▾/);
    const body = lines.slice(2, -2).join("\n");
    assert.match(body, /you Find the bug in parser\.ts/);
    assert.match(body, /thinking, 2 earlier lines hidden \(t\)/);
    assert.match(body, /I will read the file first\./);
    assert.match(body, /tool read path=x\.ts/);
    assert.match(lines.at(-3)!, /^│ {3}[↑↓┆] tool read path=x\.ts/);
    feed.ingest({ type: "message_start", message: { role: "assistant", content: [] } });
    feed.ingest(delta("text_delta", { contentIndex: 0, delta: "Now streaming" }));
    assert.match(render(agents, 60).map(strip).at(-3)!, /Now streaming/, "streamed text appears before its message ends");
    for (const line of render(agents, 24)) assert.ok(visibleWidth(line) <= 24, line);
  });

  it("shows the model just left of the status: (provider) id · thinking · status; narrow widths degrade it", () => {
    const agents = [agent("m", "M")];
    api.peekState.expanded.add("m");
    api.modelInfos.set("m", { model: "claude-opus-5-5", provider: "claude-bridge", thinking: "medium" });
    const lines = render(agents, 90);
    assert.match(strip(lines[1]), /M +\(claude-bridge\) claude-opus-5-5 · medium · starting… │$/);
    assert.match(lines[1], /\x1b\[2m \(claude-bridge\) claude-opus-5-5 · medium ·\x1b\[22m starting/, "dim");
    assert.match(strip(lines[2]), /┆ modèle: claude-opus-5-5 \(claude-bridge\), réflexion: medium/);
    api.peekState.expanded.clear();
    const seen: string[] = [];
    for (let width = 90; width >= 30; width--) {
      const row = strip(render(agents, width)[1]);
      assert.ok(visibleWidth(row) <= width, row);
      assert.match(row, /○ 00:05  M/, `name kept (width ${width})`);
      const form = row.includes("(claude-bridge)") ? "provider" : row.includes("· medium") ? "thinking" : row.includes("claude-opus-5-5") ? "model" : "none";
      if (seen.at(-1) !== form) seen.push(form);
    }
    assert.deepEqual(seen, ["provider", "thinking", "model", "none"]);
    api.modelInfos.set("m", { model: "claude-haiku-5-5", thinking: "off" });
    assert.match(strip(render(agents, 80)[1]), /M +claude-haiku-5-5 · starting… │$/);
  });

  it("shows nothing about the model when it is unknown", () => {
    api.modelInfos.delete("m");
    api.peekState.expanded.add("m");
    const lines = render([agent("m", "M")], 80).map(strip);
    assert.doesNotMatch(lines.join("\n"), /modèle|sonnet|·/);
    assert.match(lines[2], /no activity yet/);
  });

  it("the child's reported model replaces the requested one", () => {
    api.modelInfos.set("m", { model: "sonnet", thinking: "low" });
    api.modelInfos.set("m", { ...api.modelInfos.get("m"), model: "claude-opus-5-5", provider: "claude-bridge" });
    assert.match(strip(render([agent("m", "M")], 80)[1]), /opus-5-5 · low/);
  });

  it("scrolling with PageUp shows older lines with an up/down marker; follow resumes at the end", () => {
    const agents = [agent("a", "A")];
    api.peekState.expanded.add("a");
    const feed = createPeekFeed();
    api.peekFeeds.set("a", feed);
    for (let i = 0; i < 60; i++) feed.ingest({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `msg ${i}` }] } });
    let lines = render(agents, 50).map(strip);
    assert.equal(lines.length, 1 + 1 + PEEK_ROW_LINES + 1);
    assert.match(lines.at(-2)!, /msg 59/);
    assert.match(lines[2], /^│ {3}↑ msg 44/);
    api.runningSubagents.set("a", agents[0]);
    api.peekState.focused = true;
    api.onPeekInput(KEY.pgUp);
    lines = render(agents, 50).map(strip);
    assert.match(lines.at(-2)!, /↓ msg 44/);
    assert.ok(!lines.join("\n").includes("msg 59"));
    feed.ingest({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "msg 60" }] } });
    assert.ok(!render(agents, 50).map(strip).join("\n").includes("msg 60"), "window does not move while not following");
    api.onPeekInput(KEY.end);
    assert.match(render(agents, 50).map(strip).at(-2)!, /msg 60/);
    api.runningSubagents.delete("a");
  });

  it("the `t` key shows the whole thinking block", () => {
    const agents = [agent("a", "A")];
    api.peekState.expanded.add("a");
    api.peekState.focused = true;
    api.runningSubagents.set("a", agents[0]);
    const feed = createPeekFeed();
    api.peekFeeds.set("a", feed);
    fakeTurn(feed);
    try {
      assert.ok(!render(agents, 60).map(strip).join("\n").includes("Line one of thinking."));
      api.onPeekInput("t");
      assert.ok(render(agents, 60).map(strip).join("\n").includes("Line one of thinking."));
    } finally {
      api.runningSubagents.delete("a");
    }
  });

  it("reads a finished child from its session file, with thinking and tool result", () => {
    const dir = mkdtempSync(join(tmpdir(), "peek-w-"));
    try {
      const file = join(dir, "s.jsonl");
      const rows = [
        { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "pondering" }, { type: "text", text: "from the file" }, { type: "toolCall", id: "c", name: "ls", arguments: {} }] } },
        { type: "message", message: { role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "a b c" }] } },
      ];
      writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      api.peekState.expanded.add("a");
      const text = render([agent("a", "A", file)], 60).map(strip).join("\n");
      assert.match(text, /thinking[^\n]*\n[^\n]*pondering/);
      assert.match(text, /from the file/);
      assert.match(text, /tool ls[^\n]*\n[^\n]*result: a b c/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps the height: one row 16, two rows share the 32-line cap, many rows run out of room", () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => agent(`id${i}`, `N${i}`));
    for (const a of make(6)) {
      api.peekState.expanded.add(a.id);
      const feed = createPeekFeed();
      for (let i = 0; i < 50; i++) feed.ingest({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `m${i}` }] } });
      api.peekFeeds.set(a.id, feed);
    }
    const gutter = (rows: string[]) => rows.map(strip).filter((l) => /^│ {3}[↑↓┆] /.test(l)).length;
    const one = make(1);
    api.peekState.expanded.clear();
    api.peekState.expanded.add(one[0].id);
    assert.equal(gutter(render(one, 60)), PEEK_ROW_LINES);
    api.peekState.expanded.add("id1");
    assert.equal(gutter(render(make(2), 60)), PEEK_TOTAL_LINES);
    for (const a of make(10)) {
      api.peekState.expanded.add(a.id);
      api.peekFeeds.set(a.id, api.peekFeeds.get("id0"));
    }
    const ten = render(make(10), 60).map(strip);
    assert.ok(gutter(ten) <= PEEK_TOTAL_LINES + 10, "the no-room notices are the only extra lines");
    assert.ok(ten.some((l) => l.includes("no room")));
    assert.equal(ten.filter((l) => /^│ {3}[↑↓┆] m\d/.test(l)).length, PEEK_TOTAL_LINES);
  });

  it("the configured row height applies", () => {
    api.peekRender.rowLines = 6;
    api.peekState.expanded.add("a");
    const feed = createPeekFeed();
    for (let i = 0; i < 20; i++) feed.ingest({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `m${i}` }] } });
    api.peekFeeds.set("a", feed);
    assert.equal(render([agent("a", "A")], 60).length, 1 + 1 + 6 + 1);
  });

  it("a pending question is the last thing in the transcript", () => {
    api.peekState.expanded.add("a");
    const input: PendingInput = { id: "d", runId: "a", name: "A", method: "select", title: "Which db?", options: ["pg"], askedAt: 1 };
    const original = api.peekRender.pendingFor;
    api.peekRender.pendingFor = () => [input];
    try {
      const lines = render([agent("a", "A")], 60).map(strip);
      assert.match(lines.at(-3)!, /question A \(select\): Which db\?/);
      assert.match(lines.at(-2)!, /1\. pg/);
    } finally {
      api.peekRender.pendingFor = original;
    }
  });

  it("focus shows the cursor and the key hint in the title", () => {
    api.peekState.focused = true;
    api.peekState.cursor = 1;
    const lines = render([agent("a", "A"), agent("b", "B")], 90).map(strip);
    assert.match(lines[0], /↑↓ ⏎ j\/k PgUp\/Dn f t r a esc/);
    assert.match(lines[2], /^│›/);
    assert.match(lines[1], /^│ /);
  });

  it("the terminal input listener consumes nothing until the box is focused (real module state)", () => {
    api.runningSubagents.set("a", agent("a", "A"));
    try {
      for (const key of [KEY.up, KEY.down, KEY.enter, KEY.esc, KEY.pgUp, "j", "t", "r", "x"]) assert.equal(api.onPeekInput(key), undefined);
      api.peekState.focused = true;
      assert.deepEqual(api.onPeekInput(KEY.enter), { consume: true });
      assert.ok(api.peekState.expanded.has("a"));
      assert.deepEqual(api.onPeekInput(KEY.esc), { consume: true });
      assert.equal(api.onPeekInput(KEY.enter), undefined, "after Esc the editor gets its keys again");
    } finally {
      api.runningSubagents.delete("a");
    }
  });

  it("a left click on a row expands it; other clicks and rows are ignored", () => {
    const agents = [agent("a", "A"), agent("b", "B")];
    api.runningSubagents.set("a", agents[0]);
    api.runningSubagents.set("b", agents[1]);
    try {
      render(agents, 60);
      assert.deepEqual(api.peekRender.rowIndex, [1, 2]);
      assert.equal(api.handleWidgetMouse({ type: "click", button: "right", y: 2 }), undefined);
      assert.equal(api.handleWidgetMouse({ type: "click", button: "left", y: 0 }), undefined, "the border is not a row");
      assert.equal(api.handleWidgetMouse({ type: "wheel", button: "none", y: 2 }), undefined);
      assert.deepEqual(api.handleWidgetMouse({ type: "click", button: "left", y: 2 }), { handled: true });
      assert.ok(api.peekState.expanded.has("b"));
      api.handleWidgetMouse({ type: "click", button: "left", y: 2 });
      assert.equal(api.peekState.expanded.has("b"), false);
    } finally {
      api.runningSubagents.clear();
    }
  });
});
