/**
 * report_progress: a child tells its parent what it is doing, without a result.
 * Covers the child tool, the coordinator (widget line, steer without a turn)
 * and a nested subagent forwarding the update one hop up.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { harness, waitFor } from "./harness.ts";
import { PROGRESS_MAX_CHARS, createProgressCoalescer, encodeProgress, labelProgress, parseProgressFrame } from "../pi-extension/subagents/progress.ts";


const statusFrame = (statusText: string) => ({ type: "extension_ui_request", method: "setStatus", statusKey: "subagent-progress", statusText });

describe("progress encoding", () => {
  it("round-trips a message and flattens whitespace", () => {
    assert.equal(parseProgressFrame(statusFrame(encodeProgress("reading\n  the   schema"))), "reading the schema");
  });

  it("cuts a long message", () => {
    const message = parseProgressFrame(statusFrame(encodeProgress("x".repeat(PROGRESS_MAX_CHARS * 2))));
    assert.equal(message?.length, PROGRESS_MAX_CHARS);
  });

  it("strips terminal escapes and control characters on the parent side", () => {
    const hostile = "a\x1b[31mred\x1b[0m \x1b]0;owned\x07b\x1b]52;c;ZGF0YQ==\x1b\\c\x00\x08d\x9be";
    assert.equal(parseProgressFrame(statusFrame(JSON.stringify({ n: 1, message: hostile }))), "ared bcde");
  });

  it("caps the length even when the child skipped encodeProgress", () => {
    const message = parseProgressFrame(statusFrame(JSON.stringify({ message: "y".repeat(100_000) })));
    assert.equal(message?.length, PROGRESS_MAX_CHARS);
  });

  it("two equal messages give two different status texts", () => {
    assert.notEqual(encodeProgress("same"), encodeProgress("same"));
  });

  it("ignores other frames, other status keys and malformed text", () => {
    assert.equal(parseProgressFrame({ type: "agent_end" }), undefined);
    assert.equal(parseProgressFrame({ ...statusFrame("1"), statusKey: "subagent-children" }), undefined);
    assert.equal(parseProgressFrame(statusFrame("not json")), undefined);
    assert.equal(parseProgressFrame(statusFrame(JSON.stringify({ message: "" }))), undefined);
  });

  it("labels a forwarded update with the child's name", () => {
    assert.equal(labelProgress("planner", "step 2"), "planner: step 2");
  });
});

describe("progress coalescing", () => {
  it("emits the first update at once and only the latest of a burst afterwards", async () => {
    const seen: string[] = [];
    const coalescer = createProgressCoalescer(80, (_key, message) => seen.push(message));
    for (const m of ["one", "two", "three", "four"]) {
      coalescer.push("run", m);
    }
    assert.deepEqual(seen, ["one"]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(seen, ["one", "four"]);
    coalescer.push("other", "separate child");
    assert.deepEqual(seen.at(-1), "separate child");
  });

  it("clear drops a pending update", async () => {
    const seen: string[] = [];
    const coalescer = createProgressCoalescer(50, (_key, message) => seen.push(message));
    coalescer.push("run", "a");
    coalescer.push("run", "b");
    coalescer.clear();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(seen, ["a"]);
  });
});

describe("the child's report_progress tool", () => {
  it("is registered, sends a progress status and returns at once", async () => {
    const { default: childExtension } = await import("../pi-extension/subagents/subagent-done.ts");
    const tools = new Map<string, any>();
    childExtension({
      on() {},
      registerShortcut() {},
      registerTool: (tool: any) => tools.set(tool.name, tool),
      getAllTools: () => [],
      getActiveTools: () => [],
    } as any);

    const tool = tools.get("report_progress");
    assert.ok(tool, "tool registered");
    const statuses: Array<{ key: string; text: string }> = [];
    const ctx = { ui: { setStatus: (key: string, text: string) => statuses.push({ key, text }) } };
    const result = await tool.execute("c1", { message: "indexed 40 files" }, undefined, undefined, ctx);

    assert.equal(statuses.length, 1);
    assert.equal(statuses[0]?.key, "subagent-progress");
    assert.equal(parseProgressFrame(statusFrame(statuses[0]?.text ?? "")), "indexed 40 files");
    assert.match(result.content[0].text, /sent/i);
  });
});

describe("a coordinator receiving progress", () => {
  const h = harness(false);
  before(() => h.start());
  after(() => h.stop());

  it("steers a notification that does not start a turn, before the result", async () => {
    await h.spawn("worker-a", "PROGRESS job");
    const note = await waitFor(() => h.sent.find((m) => m.message.customType === "subagent_progress"), "progress notification");
    assert.match(note.message.content, /worker-a/);
    assert.match(note.message.content, /halfway there/);
    assert.match(note.message.content, /untrusted/i, "labelled as child text");
    assert.match(note.message.content, /: "halfway there"$/, "the child's words are quoted");
    assert.equal(note.options.triggerTurn, false);
    assert.equal(note.options.deliverAs, "steer");

    await waitFor(() => h.resultFor("worker-a"), "result");
    assert.equal(h.resultFor("worker-a")?.options.triggerTurn, true, "the final result still wakes the coordinator");
    assert.equal(h.sent.filter((m) => m.message.customType === "subagent_progress").length, 1);
  });

  it("the widget shows the latest note under the row for a while, then drops it", () => {
    const row = (progress: { message: string; at: number } | undefined) => ({
      id: "r1",
      name: "w",
      task: "t",
      startTime: Date.now(),
      sessionFile: "/x",
      interactive: false,
      rpc: {},
      progress,
    });
    const make = (progress: { message: string; at: number } | undefined) => {
      const { createStatusState } = h.api().statusApi;
      return { ...row(progress), statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }) };
    };
    const fresh = h.api().renderSubagentWidgetLines([make({ message: "halfway there", at: Date.now() })], 80);
    assert.ok(fresh.some((line: string) => line.includes("↳ halfway there")));
    const stale = h.api().renderSubagentWidgetLines([make({ message: "halfway there", at: Date.now() - 10 * 60_000 })], 80);
    assert.ok(!stale.some((line: string) => line.includes("halfway there")));
  });
});

describe("a nested subagent receiving progress", () => {
  const h = harness(true);
  before(() => h.start());
  after(() => h.stop());

  it("forwards it up with the child's name and sends nothing to its own conversation", async () => {
    await h.spawn("planner-p", "PROGRESS job");
    const forwarded = await waitFor(() => h.statuses.find((s) => s.key === "subagent-progress"), "forwarded status");
    assert.equal(parseProgressFrame(statusFrame(forwarded.text)), "planner-p: halfway there");
    await waitFor(() => h.resultFor("planner-p"), "result");
    assert.equal(h.sent.filter((m) => m.message.customType === "subagent_progress").length, 0);
  });
});
