/**
 * report_progress: a child tells its parent what it is doing, without a result.
 * Covers the child tool, the coordinator (widget line, steer without a turn)
 * and a nested subagent forwarding the update one hop up.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PROGRESS_MAX_CHARS, encodeProgress, labelProgress, parseProgressFrame } from "../pi-extension/subagents/progress.ts";

const FAKE_CHILD = join(dirname(fileURLToPath(import.meta.url)), "integration", "fake-rpc-child.mjs");

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const statusFrame = (statusText: string) => ({ type: "extension_ui_request", method: "setStatus", statusKey: "subagent-progress", statusText });

describe("progress encoding", () => {
  it("round-trips a message and flattens whitespace", () => {
    assert.equal(parseProgressFrame(statusFrame(encodeProgress("reading\n  the   schema"))), "reading the schema");
  });

  it("cuts a long message", () => {
    const message = parseProgressFrame(statusFrame(encodeProgress("x".repeat(PROGRESS_MAX_CHARS * 2))));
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

/** A coordinator (or a nested subagent when `nested`) over the fake child. */
function harness(nested: boolean) {
  const root = mkdtempSync(join(tmpdir(), "progress-"));
  const saved: Record<string, string | undefined> = {};
  const sent: Array<{ message: any; options: any }> = [];
  const statuses: Array<{ key: string; text: string }> = [];
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(e: any, c: any) => unknown>>();
  let ctx: any;
  let testApi: any;

  const setEnv = (name: string, value: string | undefined) => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  async function start() {
    const bin = join(root, "bin");
    const globalDir = join(root, "global");
    const sessions = join(root, "sessions");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(globalDir, "agents"), { recursive: true });
    mkdirSync(sessions, { recursive: true });
    mkdirSync(join(root, "project"), { recursive: true });
    writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CHILD}" "$@"\n`);
    chmodSync(join(bin, "pi"), 0o755);
    writeFileSync(join(globalDir, "agents", "scout.md"), "---\nname: scout\ndescription: s\ntools: read\nauto-exit: true\n---\n\nScout.\n");
    writeFileSync(join(sessions, "parent.jsonl"), `${JSON.stringify({ type: "session", id: "parent-1", version: 3 })}\n`);

    for (const name of ["PI_SUBAGENT_ALLOWED", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_AUTO_EXIT"]) setEnv(name, undefined);
    setEnv("PI_SUBAGENT_NAME", nested ? "goal-p" : undefined);
    setEnv("PI_CODING_AGENT_DIR", globalDir);
    setEnv("PATH", `${bin}:${process.env.PATH}`);

    const { default: extension, __test__ } = await import("../pi-extension/subagents/index.ts");
    testApi = __test__;
    extension({
      on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand() {},
      registerMessageRenderer() {},
      registerShortcut() {},
      sendUserMessage() {},
      sendMessage: (message: any, options: any) => sent.push({ message, options }),
      getAllTools: () => [],
      events: { emit() {}, on: () => () => undefined },
    } as any);
    ctx = {
      cwd: join(root, "project"),
      hasUI: false,
      mode: nested ? "rpc" : "tui",
      ui: { notify() {}, setWidget() {}, setStatus: (key: string, text: string) => statuses.push({ key, text }) },
      sessionManager: {
        getSessionFile: () => join(sessions, "parent.jsonl"),
        getSessionId: () => "parent-1",
        getSessionDir: () => sessions,
      },
    };
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
  }

  async function stop() {
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }

  const spawn = (name: string, task: string) =>
    tools.get("subagent").execute("c", { agent: "scout", name, task }, undefined, undefined, ctx);
  const resultFor = (name: string) => sent.find((m) => m.message.customType === "subagent_result" && m.message.details.name === name);

  return { start, stop, spawn, resultFor, sent, statuses, api: () => testApi };
}

describe("a coordinator receiving progress", () => {
  const h = harness(false);
  before(() => h.start());
  after(() => h.stop());

  it("steers a notification that does not start a turn, before the result", async () => {
    await h.spawn("worker-a", "PROGRESS job");
    const note = await waitFor(() => h.sent.find((m) => m.message.customType === "subagent_progress"), "progress notification");
    assert.match(note.message.content, /worker-a/);
    assert.match(note.message.content, /halfway there/);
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
