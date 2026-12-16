/**
 * Nested forwarding: this process plays a goal-runner (an rpc subagent
 * without a TUI). Its child is the fake rpc child; "upstream" is the scripted
 * ctx.ui, which stands for the goal-runner's own parent.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_CHILD = join(dirname(fileURLToPath(import.meta.url)), "integration", "fake-rpc-child.mjs");
const TITLE = "Which   database?\n  keep this";
const OPTIONS = ["postgres\n(default)", "sqlite", "  mysql  "];

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("a nested rpc subagent forwards its child's questions upward", () => {
  const root = mkdtempSync(join(tmpdir(), "nested-"));
  const saved: Record<string, string | undefined> = {};
  const sent: any[] = [];
  const events: Array<{ channel: string }> = [];
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(e: any, c: any) => unknown>>();
  /** Dialogs the upstream parent was asked to show, with a way to answer each. */
  const upstream: Array<{ method: string; args: any[]; answer: (value: unknown) => void }> = [];
  let ctx: any;
  let testApi: any;

  const setEnv = (name: string, value: string | undefined) => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const dialog = (method: string) => async (...args: any[]) =>
    new Promise((resolve) => upstream.push({ method, args, answer: resolve }));
  const resultFor = (name: string) => sent.find((m) => m.customType === "subagent_result" && m.details.name === name);

  before(async () => {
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
    setEnv("PI_SUBAGENT_NAME", "goal-y");
    setEnv("PI_CODING_AGENT_DIR", globalDir);
    setEnv("PATH", `${bin}:${process.env.PATH}`);
    setEnv("FAKE_ASK_TITLE", TITLE);
    setEnv("FAKE_ASK_OPTIONS", JSON.stringify(OPTIONS));

    const { default: extension, __test__ } = await import("../pi-extension/subagents/index.ts");
    testApi = __test__;
    extension({
      on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand() {},
      registerMessageRenderer() {},
      registerShortcut() {},
      sendUserMessage() {},
      sendMessage: (message: any) => sent.push(message),
      getAllTools: () => [],
      events: { emit: (channel: string) => events.push({ channel }), on: () => () => undefined },
    } as any);
    ctx = {
      cwd: join(root, "project"),
      hasUI: true,
      mode: "rpc",
      ui: {
        notify() {},
        setWidget() {},
        setStatus() {},
        select: dialog("select"),
        confirm: dialog("confirm"),
        input: dialog("input"),
        editor: dialog("editor"),
      },
      sessionManager: {
        getSessionFile: () => join(sessions, "parent.jsonl"),
        getSessionId: () => "parent-1",
        getSessionDir: () => sessions,
      },
    };
    for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
  });

  after(async () => {
    for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const spawnChild = (name: string, task: string) =>
    tools.get("subagent").execute("c", { agent: "scout", name, task }, undefined, undefined, ctx);

  it("forwards the question with a chain label, verbatim options, and returns the upstream answer", async () => {
    await spawnChild("planner-x", "ASK now");
    const first = await waitFor(() => upstream[0], "forwarded dialog");
    assert.equal(first.method, "select");
    assert.equal(first.args[0], `[planner-x via goal-y]\n${TITLE}`);
    assert.deepEqual(first.args[1], OPTIONS);
    assert.deepEqual(events, [], "not parked locally: the human is upstream");

    first.answer("sqlite");
    await waitFor(() => resultFor("planner-x"), "planner-x result");
    assert.match(resultFor("planner-x").content, /answer: sqlite/);
  });

  it("an upstream decline sends cancelled down to the child", async () => {
    upstream.length = 0;
    await spawnChild("builder", "ASK again");
    (await waitFor(() => upstream[0], "dialog")).answer(undefined);
    await waitFor(() => resultFor("builder"), "builder result");
    assert.match(resultFor("builder").content, /answer: \(cancelled\)/);
  });

  it("two questions from one child, and from two children, are forwarded in order and none is lost", async () => {
    upstream.length = 0;
    await spawnChild("rev-a", "ASK2 one");
    const a1 = await waitFor(() => upstream[0], "rev-a first");
    await spawnChild("rev-b", "ASK two");
    await waitFor(() => upstream.length >= 2, "rev-b question");
    assert.match(upstream[1].args[0], /^\[rev-b via goal-y\]/);

    a1.answer(OPTIONS[0]);
    const a2 = await waitFor(() => upstream[2], "rev-a second");
    assert.equal(a2.args[0], `[rev-a via goal-y]\n${TITLE} (second)`);
    a2.answer(OPTIONS[2]);
    upstream[1].answer(OPTIONS[1]);

    await waitFor(() => resultFor("rev-a") && resultFor("rev-b"), "both results");
    assert.match(resultFor("rev-a").content, /answer: postgres\n\(default\) \/   mysql  /);
    assert.match(resultFor("rev-b").content, /answer: sqlite/);
  });

  it("a proxied tool call is forwarded upward unchanged, with the chain label, and the result comes back", async () => {
    upstream.length = 0;
    const params = { questions: [{ question: "Q?\n  x", header: "H", options: [{ label: "a", description: "d" }] }] };
    setEnv("FAKE_PROXY_PARAMS", JSON.stringify(params));
    await spawnChild("deep", "PROXY now");
    const forwarded = await waitFor(() => upstream[0], "forwarded proxy request");
    assert.equal(forwarded.method, "editor");
    assert.equal(forwarded.args[0], "[deep via goal-y]\nask_user_question (asked by a subagent)");
    assert.deepEqual(JSON.parse(forwarded.args[1]), { piProxyTool: 1, tool: "ask_user_question", params });
    assert.equal(forwarded.args[1], JSON.stringify({ piProxyTool: 1, tool: "ask_user_question", params }));
    const reply = JSON.stringify({ content: [{ type: "text", text: "answered" }], details: {}, isError: false });
    forwarded.answer(reply);
    await waitFor(() => resultFor("deep"), "deep result");
    assert.ok(String(resultFor("deep").content).includes(`proxy: ${reply}`));
  });

  it("maps confirm, input and editor requests to the matching ui call, unmodified", async () => {
    upstream.length = 0;
    const base = { id: "d", title: "T\n x" };
    void testApi.forwardUpward("none", "kid", { ...base, method: "confirm", message: "M\nN" });
    void testApi.forwardUpward("none", "kid", { ...base, method: "input", placeholder: "ph" });
    void testApi.forwardUpward("none", "kid", { ...base, method: "editor", prefill: "a\nb" });
    await waitFor(() => upstream.length === 3, "three dialogs");
    assert.deepEqual(upstream.map((u) => u.method), ["confirm", "input", "editor"]);
    assert.deepEqual(upstream[0].args, ["[kid via goal-y]\nT\n x", "M\nN"]);
    assert.deepEqual(upstream[1].args, ["[kid via goal-y]\nT\n x", "ph"]);
    assert.deepEqual(upstream[2].args, ["[kid via goal-y]\nT\n x", "a\nb"]);
    for (const u of upstream) u.answer(undefined);
  });
});
