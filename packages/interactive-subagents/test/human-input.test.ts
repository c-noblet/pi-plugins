/**
 * Human-input pieces of the rpc backend: the pending-input queue, the
 * needs_input status, the child-side ask tool and the parked-questions
 * badge. The end-to-end flow (fake rpc child, /answer, subagent_answer) is in
 * rpc.test.ts.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerFromText,
  createInputQueue,
  describeInput,
  oneLine,
  questionText,
  toNeedsInputEvent,
  toPendingInput,
  type PendingInput,
} from "../pi-extension/subagents/inputs.ts";
import {
  classifyStatus,
  createStatusState,
  formatStatusLine,
  setPendingInputLabel,
  observeStatus,
} from "../pi-extension/subagents/status.ts";
import subagentDone, {
} from "../pi-extension/subagents/subagent-done.ts";
import parkedQuestions from "../../parked-questions/index.ts";

function pending(partial: Partial<PendingInput> & Pick<PendingInput, "id" | "name">): PendingInput {
  return {
    runId: "run-1",
    method: "select",
    title: "Pick",
    options: ["a", "b"],
    askedAt: 1,
    ...partial,
  };
}

describe("input queue", () => {
  it("lists oldest first and filters by name", () => {
    const queue = createInputQueue();
    queue.add(pending({ id: "2", name: "b", askedAt: 20 }));
    queue.add(pending({ id: "1", name: "a", askedAt: 10 }));
    queue.add(pending({ id: "3", name: "a", askedAt: 30 }));
    assert.deepEqual(queue.list().map((i) => i.id), ["1", "2", "3"]);
    assert.deepEqual(queue.forName("a").map((i) => i.id), ["1", "3"]);
  });

  it("remove returns the entry once; clearRun drops one run's inputs only", () => {
    const queue = createInputQueue();
    queue.add(pending({ id: "1", name: "a", runId: "r1" }));
    queue.add(pending({ id: "2", name: "a", runId: "r1" }));
    queue.add(pending({ id: "3", name: "b", runId: "r2" }));
    assert.equal(queue.remove("1")?.id, "1");
    assert.equal(queue.remove("1"), undefined);
    assert.deepEqual(queue.clearRun("r1").map((i) => i.id), ["2"]);
    assert.deepEqual(queue.list().map((i) => i.id), ["3"]);
  });
});

describe("pending input text", () => {
  it("keeps title, message and options exactly as the child sent them", () => {
    const dialog = {
      id: "d",
      method: "confirm" as const,
      title: "Proceed?\n  (two spaces)",
      message: "Details\nmore",
    };
    const input = toPendingInput(dialog, { runId: "r", name: "n" }, 5);
    assert.equal(questionText(input), "Proceed?\n  (two spaces)\n\nDetails\nmore");
    assert.equal(toNeedsInputEvent(input).question, questionText(input));

    const select = pending({ id: "s", name: "n", title: "T", options: ["x\ny", " z "] });
    assert.deepEqual(toNeedsInputEvent(select).options, ["x\ny", " z "]);
    assert.match(describeInput(select), /1\. x\ny\n {2}2\.  z /);
  });

  it("oneLine collapses whitespace and cuts with an ellipsis", () => {
    assert.equal(oneLine("a\n  b   c", 20), "a b c");
    assert.equal(oneLine("abcdefghij", 5), "abcd…");
  });
});

describe("answerFromText", () => {
  it("select: accepts only an offered option verbatim", () => {
    const input = pending({ id: "1", name: "n", options: ["alpha", "beta"] });
    assert.deepEqual(answerFromText(input, "beta"), { ok: true, answer: { value: "beta" } });
    const wrong = answerFromText(input, "gamma");
    assert.equal(wrong.ok, false);
    assert.match(wrong.ok ? "" : wrong.error, /"alpha", "beta"/);
  });

  it("confirm: refused in code, the model may not answer it", () => {
    const input = pending({ id: "1", name: "n", method: "confirm" });
    for (const text of ["yes", "no", "maybe"]) {
      const result = answerFromText(input, text);
      assert.equal(result.ok, false);
      assert.match(result.ok ? "" : result.error, /belongs to the user.*\/answer n/);
    }
  });

  it("select worded as a permission decision is refused, a plain one is not", () => {
    const permission = pending({ id: "2", name: "n", method: "select", title: "Allow this command to run?", options: ["Allow", "Deny"] });
    assert.equal(answerFromText(permission, "Allow").ok, false);
    const plain = pending({ id: "3", name: "n", method: "select", title: "Which color?", options: ["red", "blue"] });
    assert.deepEqual(answerFromText(plain, "red"), { ok: true, answer: { value: "red" } });
    const input = pending({ id: "4", name: "n", method: "input", title: "Dangerous: type the project name" });
    assert.equal(answerFromText(input, "x").ok, false);
  });

  it("input and editor take any text unchanged", () => {
    for (const method of ["input", "editor"] as const) {
      const input = pending({ id: "1", name: "n", method });
      assert.deepEqual(answerFromText(input, "  free\ntext "), { ok: true, answer: { value: "  free\ntext " } });
    }
  });
});

describe("needs_input status", () => {
  const start = 1_000;
  const now = start + 5 * 60_000;

  it("is reported instead of stalled while a question is pending, with the label", () => {
    const state = setPendingInputLabel(createStatusState({ source: "pi", startTimeMs: start }), "Which database?");
    const snapshot = classifyStatus(state, now);
    assert.equal(snapshot.kind, "needs_input");
    assert.equal(snapshot.statusLabel, "Which database?");
    assert.match(formatStatusLine("worker", snapshot), /needs input: Which database\?/);
  });

  it("survives activity observations and clears when the label is removed", () => {
    let state = setPendingInputLabel(createStatusState({ source: "pi", startTimeMs: start }), "Q");
    state = observeStatus(state, { snapshot: "present", updatedAt: now - 1, sequence: 1, phase: "waiting" }, now);
    assert.equal(classifyStatus(state, now).kind, "needs_input");
    state = setPendingInputLabel(state, null);
    assert.equal(classifyStatus(state, now).kind, "waiting");
  });
});

// ── child side ──

describe("subagent-done.ts on the rpc backend", () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;

  function setEnv(name: string, value: string | undefined) {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "human-input-"));
    setEnv("PI_SUBAGENT_SESSION", join(dir, "session.jsonl"));
    setEnv("PI_SUBAGENT_AUTO_EXIT", "1");
    setEnv("PI_SUBAGENT_ACTIVITY_FILE", undefined);
    setEnv("PI_SUBAGENT_ID", undefined);
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function load() {
    const tools = new Map<string, any>();
    const handlers = new Map<string, (event: any, ctx: any) => unknown>();
    subagentDone({
      on: (event: string, handler: (event: any, ctx: any) => unknown) => {
        const previous = handlers.get(event);
        handlers.set(event, previous ? (e, c) => (previous(e, c), handler(e, c)) : handler);
      },
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerShortcut() {},
      getAllTools: () => [...tools.values()],
      getActiveTools: () => [...tools.keys()],
    } as any);
    return { tools, handlers };
  }

  it("a child registers no ask tool of its own (ask_question, ask_user are gone); the proxy supplies ask_user_question", () => {
    assert.deepEqual([...load().tools.keys()], ["report_progress"], "only the non-blocking progress tool");
  });

  it("the child logs the tool names it really has", () => {
    const { handlers } = load();
    const lines: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string) => (lines.push(String(chunk)), true)) as never;
    try {
      handlers.get("session_start")!({}, { ui: { setWidget() {}, setStatus() {}, notify() {} }, sessionManager: { getEntries: () => [] } });
    } finally {
      process.stderr.write = write;
    }
    const line = lines.find((l) => l.startsWith("child tools:"));
    assert.match(line ?? "", /^child tools: active \[.*\] \/ registered \[.*\]$/m);
    assert.doesNotMatch(line ?? "", /ask_question|ask_user\b/);
  });

  it("agent_end does not call shutdown (the parent ends the run)", () => {
    const { handlers } = load();
    let shutdowns = 0;
    handlers.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "stop" }] }, { shutdown: () => shutdowns++ });
    assert.equal(shutdowns, 0);
    assert.equal(existsSync(`${process.env.PI_SUBAGENT_SESSION}.exit`), false);
  });
});

// ── parked-questions badge for rpc questions ──

describe("parked-questions with live rpc questions", () => {
  const savedPath = process.env.PATH;
  const emptyBin = mkdtempSync(join(tmpdir(), "no-notify-"));

  afterEach(() => {
    process.env.PATH = savedPath;
  });

  function setup() {
    // No notify-send on PATH: the extension must not pop a real desktop notification in a test.
    process.env.PATH = emptyBin;
    const bus = new Map<string, Array<(data: unknown) => void>>();
    const handlers = new Map<string, (event: any, ctx: any) => unknown>();
    const commands = new Map<string, any>();
    parkedQuestions({
      on: (event: string, handler: (event: any, ctx: any) => unknown) => handlers.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      events: {
        on(channel: string, handler: (data: unknown) => void) {
          bus.set(channel, [...(bus.get(channel) ?? []), handler]);
          return () => undefined;
        },
        emit(channel: string, data: unknown) {
          for (const handler of bus.get(channel) ?? []) handler(data);
        },
      },
    } as any);

    const statuses: Array<string | undefined> = [];
    const notices: string[] = [];
    const ctx = {
      cwd: "/work/project",
      ui: {
        setStatus: (_key: string, text: string | undefined) => statuses.push(text),
        notify: (message: string) => notices.push(message),
      },
    };
    return { bus, handlers, commands, statuses, notices, ctx, emit: (channel: string, data: unknown) => (bus.get(channel) ?? []).forEach((h) => h(data)) };
  }

  it("badges a live question, lists its full text and options, and clears when resolved", async () => {
    const t = setup();
    await t.handlers.get("session_start")!({}, t.ctx);
    const question = "Which database?\n  keep spacing";

    t.emit("subagent:needs_input", { id: "d1", name: "worker", question, options: ["pg\nsql", "sqlite"], kind: "select", askedAt: 5 });
    assert.equal(t.statuses.at(-1), "⚠ 1 parked question — worker");

    await t.commands.get("parked").handler("", t.ctx);
    const listing = t.notices.at(-1)!;
    assert.ok(listing.includes(`• worker: ${question}`), listing);
    assert.ok(listing.includes("    1. pg\nsql"), listing);
    assert.ok(listing.includes("    2. sqlite"), listing);
    assert.match(listing, /\/answer/);

    t.emit("subagent:input_resolved", { id: "d1", name: "worker" });
    assert.equal(t.statuses.at(-1), undefined);
  });

  it("two questions from one subagent are counted twice under one name", async () => {
    const t = setup();
    await t.handlers.get("session_start")!({}, t.ctx);
    t.emit("subagent:needs_input", { id: "d1", name: "worker", question: "Q1", askedAt: 1 });
    t.emit("subagent:needs_input", { id: "d2", name: "worker", question: "Q2", askedAt: 2 });
    assert.equal(t.statuses.at(-1), "⚠ 2 parked questions — worker");
    t.emit("subagent:input_resolved", { id: "d1", name: "worker" });
    assert.equal(t.statuses.at(-1), "⚠ 1 parked question — worker");
  });

  it("ignores malformed events", async () => {
    const t = setup();
    await t.handlers.get("session_start")!({}, t.ctx);
    t.emit("subagent:needs_input", null);
    t.emit("subagent:needs_input", { name: "x" });
    t.emit("subagent:input_resolved", {});
    assert.equal(t.statuses.at(-1), undefined);
  });
});
