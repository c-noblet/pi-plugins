/** Auto-answer: pending child questions open their dialog by themselves in the top-level TUI. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createAutoAnswer, raceAbort, resolveAutoAnswer } from "../pi-extension/subagents/auto-answer.ts";
import type { PendingInput } from "../pi-extension/subagents/inputs.ts";

const FAKE_CHILD = join(dirname(fileURLToPath(import.meta.url)), "integration", "fake-rpc-child.mjs");
const TITLE = "Which   database?\n  keep this";
const OPTIONS = ["postgres\n(default)", "sqlite", "  mysql  "];
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("resolveAutoAnswer", () => {
  const noFile = "/nonexistent/config.json";
  it("is on by default and off for 0/false/no/off", () => {
    assert.equal(resolveAutoAnswer({ env: {}, configPath: noFile }), true);
    for (const v of ["0", "false", "No", "OFF"]) assert.equal(resolveAutoAnswer({ env: { PI_SUBAGENT_AUTO_ANSWER: v }, configPath: noFile }), false);
    assert.equal(resolveAutoAnswer({ env: { PI_SUBAGENT_AUTO_ANSWER: "1" }, configPath: noFile }), true);
  });
  it("config autoAnswer:false switches it off; env wins over config", () => {
    const dir = mkdtempSync(join(tmpdir(), "aa-cfg-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ autoAnswer: false }));
    assert.equal(resolveAutoAnswer({ env: {}, configPath: path }), false);
    assert.equal(resolveAutoAnswer({ env: { PI_SUBAGENT_AUTO_ANSWER: "1" }, configPath: path }), true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("createAutoAnswer", () => {
  const input = (id: string): PendingInput => ({ id, runId: "r", name: id, method: "input", title: id, askedAt: 1 });

  function harness() {
    const queue: PendingInput[] = [];
    const asked: string[] = [];
    const submitted: Array<[string, string]> = [];
    const open = new Map<string, (answer: string | null) => void>();
    const signals = new Map<string, AbortSignal>();
    const aa = createAutoAnswer<string>({
      list: () => queue,
      enabled: () => true,
      ask: (i, signal) =>
        new Promise((resolve) => {
          asked.push(i.id);
          signals.set(i.id, signal);
          open.set(i.id, resolve);
          signal.addEventListener("abort", () => resolve(null));
        }),
      submit: (i, answer) => {
        submitted.push([i.id, answer]);
        queue.splice(queue.findIndex((q) => q.id === i.id), 1);
      },
    });
    return { queue, asked, submitted, open, signals, aa };
  }

  it("opens one dialog at a time, in arrival order, the next right after an answer", async () => {
    const h = harness();
    h.queue.push(input("a"), input("b"));
    h.aa.pump();
    h.aa.pump();
    assert.deepEqual(h.asked, ["a"]);
    h.open.get("a")!("x");
    await tick();
    assert.deepEqual(h.asked, ["a", "b"]);
    assert.deepEqual(h.submitted, [["a", "x"]]);
  });

  it("a cancelled dialog stays queued and is not reopened, later ones still open", async () => {
    const h = harness();
    h.queue.push(input("a"));
    h.aa.pump();
    h.open.get("a")!(null);
    await tick();
    h.aa.pump();
    await tick();
    assert.deepEqual(h.asked, ["a"]);
    assert.equal(h.queue.length, 1);
    h.queue.push(input("b"));
    h.aa.pump();
    assert.deepEqual(h.asked, ["a", "b"]);
  });

  it("a dialog that ignores its abort signal (editor) does not freeze the queue", async () => {
    const queue: PendingInput[] = [input("ghost"), input("next")];
    const asked: string[] = [];
    const aa = createAutoAnswer<string>({
      list: () => queue,
      enabled: () => true,
      ask: (i) => {
        asked.push(i.id);
        return new Promise(() => undefined); // never settles, never looks at the signal
      },
      submit: () => undefined,
    });
    aa.pump();
    assert.deepEqual(asked, ["ghost"]);
    queue.shift();
    aa.removed("ghost");
    await tick();
    assert.deepEqual(asked, ["ghost", "next"]);
  });

  it("raceAbort resolves null on abort and passes a normal result through", async () => {
    const controller = new AbortController();
    const hung = raceAbort(new Promise<string>(() => undefined), controller.signal);
    controller.abort();
    assert.equal(await hung, null);
    assert.equal(await raceAbort(Promise.resolve("v"), new AbortController().signal), "v");
    assert.equal(await raceAbort(Promise.resolve("v"), undefined), "v");
  });

  it("an input removed elsewhere aborts its open dialog and discards a late answer", async () => {
    const h = harness();
    h.queue.push(input("a"), input("b"));
    h.aa.pump();
    h.queue.shift();
    h.aa.removed("a");
    assert.equal(h.signals.get("a")!.aborted, true);
    await tick();
    assert.deepEqual(h.submitted, []);
    assert.deepEqual(h.asked, ["a", "b"]);
  });
});

describe("auto-answer in the top-level TUI (fake rpc child)", () => {
  const root = mkdtempSync(join(tmpdir(), "autoans-"));
  const saved: Record<string, string | undefined> = {};
  const sent: any[] = [];
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(e: any, c: any) => unknown>>();
  const shown: Array<{ method: string; args: any[]; signal?: AbortSignal; answer: (v: unknown) => void }> = [];
  const notices: Array<{ text: string; level: string }> = [];
  let ctx: any;

  const setEnv = (name: string, value: string | undefined) => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const dialog = (method: string, optsIndex: number) => (...args: any[]) =>
    new Promise((resolve) => shown.push({ method, args, signal: args[optsIndex]?.signal, answer: resolve }));
  const resultFor = (name: string) => sent.find((m) => m.customType === "subagent_result" && m.details.name === name);
  const untilPending = async (name: string) => {
    for (let i = 0; i < 400; i++) {
      if ((await tools.get("subagent_answer").execute("c", { name })).details.pending === 1) return;
      await tick(25);
    }
    throw new Error(`timed out waiting for ${name} to ask`);
  };
  const spawn = (name: string, task: string) => tools.get("subagent").execute("c", { agent: "scout", name, task }, undefined, undefined, ctx);

  before(async () => {
    const bin = join(root, "bin");
    const globalDir = join(root, "global");
    const sessions = join(root, "sessions");
    for (const d of [bin, join(globalDir, "agents"), sessions, join(root, "project")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CHILD}" "$@"\n`);
    chmodSync(join(bin, "pi"), 0o755);
    writeFileSync(join(globalDir, "agents", "webby.md"), "---\nname: webby\ndescription: w\ntools: read, web_search\nauto-exit: true\n---\n\nWeb.\n");
    writeFileSync(join(globalDir, "agents", "scout.md"), "---\nname: scout\ndescription: s\ntools: read\nauto-exit: true\n---\n\nScout.\n");
    writeFileSync(join(sessions, "parent.jsonl"), `${JSON.stringify({ type: "session", id: "parent-1", version: 3 })}\n`);
    for (const n of ["PI_SUBAGENT_ALLOWED", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AUTO_ANSWER"]) setEnv(n, undefined);
    setEnv("PI_CODING_AGENT_DIR", globalDir);
    setEnv("PATH", `${bin}:${process.env.PATH}`);
    setEnv("FAKE_ASK_TITLE", TITLE);
    setEnv("FAKE_ASK_OPTIONS", JSON.stringify(OPTIONS));

    const { default: extension } = await import("../pi-extension/subagents/index.ts");
    extension({
      on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      registerMessageRenderer() {},
      registerShortcut() {},
      sendUserMessage() {},
      sendMessage: (message: any) => sent.push(message),
      getAllTools: () => [],
      events: { emit() {}, on: () => () => undefined },
    } as any);
    ctx = {
      cwd: join(root, "project"),
      hasUI: true,
      mode: "tui",
      ui: {
        notify: (text: string, level: string) => notices.push({ text, level }),
        setWidget() {},
        setStatus() {},
        select: dialog("select", 2),
        confirm: dialog("confirm", 2),
        input: dialog("input", 2),
        editor: dialog("editor", 99),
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

  it("opens the dialog on arrival with the unmodified title and options, and answers the child", async () => {
    await spawn("p1", "ASK now");
    const d = await waitFor(() => shown[0], "auto dialog");
    assert.equal(d.method, "select");
    assert.equal(d.args[0], TITLE);
    assert.deepEqual(d.args[1].slice(0, OPTIONS.length), OPTIONS);
    d.answer(OPTIONS[1]);
    await waitFor(() => resultFor("p1"), "p1 result");
    assert.match(resultFor("p1").content, /answer: sqlite/);
  });

  it("two questions: one dialog at a time, the second opens right after the first is answered", async () => {
    shown.length = 0;
    await spawn("q1", "ASK one");
    await waitFor(() => shown.length === 1, "first dialog");
    await spawn("q2", "ASK two");
    await tick(300);
    assert.equal(shown.length, 1, "second question waits in the queue");
    shown[0].answer(OPTIONS[0]);
    await waitFor(() => shown.length === 2, "second dialog");
    shown[1].answer(OPTIONS[2]);
    await waitFor(() => resultFor("q1") && resultFor("q2"), "both results");
    assert.match(resultFor("q1").content, /answer: postgres/);
    assert.match(resultFor("q2").content, /answer:   mysql  /);
  });

  it("Esc keeps the question pending without reopening it; /answer still reaches it", async () => {
    shown.length = 0;
    await spawn("esc", "ASK esc");
    (await waitFor(() => shown[0], "dialog")).answer(undefined);
    await tick(300);
    assert.equal(shown.length, 1, "no reopen loop");
    const read = await tools.get("subagent_answer").execute("c", { name: "esc" });
    assert.match(read.content[0].text, /Which {3}database/);

    const manual = commands.get("answer").handler("esc", ctx);
    const d = await waitFor(() => shown[1], "manual dialog");
    d.answer(OPTIONS[1]);
    await manual;
    await waitFor(() => resultFor("esc"), "esc result");
  });

  it("answered elsewhere: subagent_answer closes the open dialog and the queue moves on", async () => {
    shown.length = 0;
    await spawn("w1", "ASK w1");
    await waitFor(() => shown.length === 1, "w1 dialog");
    await spawn("w2", "ASK w2");
    const ok = await tools.get("subagent_answer").execute("c", { name: "w1", answer: "sqlite" });
    assert.equal(ok.details.answered, true);
    assert.equal(shown[0].signal?.aborted, true, "open dialog was dismissed");
    shown[0].answer(OPTIONS[0]); // a late answer from the dismissed dialog must be ignored
    await waitFor(() => shown.length === 2, "w2 dialog");
    shown[1].answer(OPTIONS[1]);
    await waitFor(() => resultFor("w1") && resultFor("w2"), "results");
    assert.match(resultFor("w1").content, /answer: sqlite/);
  });

  it("/answer: if the question is answered elsewhere while its dialog is open, no second answer and no false success", async () => {
    shown.length = 0;
    notices.length = 0;
    setEnv("PI_SUBAGENT_AUTO_ANSWER", "0");
    await spawn("dbl", "ASK dbl");
    await untilPending("dbl");
    const manual = commands.get("answer").handler("dbl", ctx);
    const d = await waitFor(() => shown[0], "manual dialog");
    const ok = await tools.get("subagent_answer").execute("c", { name: "dbl", answer: "sqlite" });
    assert.equal(ok.details.answered, true);
    assert.equal(d.signal?.aborted, true, "the open dialog is dismissed");
    d.answer(OPTIONS[0]); // the late click
    await manual;
    assert.equal(notices.some((n) => /Answered "dbl"/.test(n.text)), false, JSON.stringify(notices));
    assert.equal(notices.at(-1)?.level, "warning");
    await waitFor(() => resultFor("dbl"), "dbl result");
    assert.match(resultFor("dbl").content, /answer: sqlite/, "the first answer won");
    setEnv("PI_SUBAGENT_AUTO_ANSWER", undefined);
  });

  it("subagent_answer refuses a permission-style question in code, /answer still works", async () => {
    shown.length = 0;
    setEnv("PI_SUBAGENT_AUTO_ANSWER", "0");
    setEnv("FAKE_ASK_TITLE", "Allow this command to run? rm -rf build");
    setEnv("FAKE_ASK_OPTIONS", JSON.stringify(["Allow", "Deny"]));
    await spawn("perm", "ASK perm");
    await untilPending("perm");
    const refused = await tools.get("subagent_answer").execute("c", { name: "perm", answer: "Allow" });
    assert.equal(refused.details.error, "invalid answer");
    assert.match(refused.content[0].text, /belongs to the user/);
    assert.equal((await tools.get("subagent_answer").execute("c", { name: "perm" })).details.pending, 1, "still pending");
    const manual = commands.get("answer").handler("perm", ctx);
    (await waitFor(() => shown[0], "dialog")).answer("Deny");
    await manual;
    await waitFor(() => resultFor("perm"), "perm result");
    assert.match(resultFor("perm").content, /answer: Deny/);
    setEnv("FAKE_ASK_TITLE", TITLE);
    setEnv("FAKE_ASK_OPTIONS", JSON.stringify(OPTIONS));
    setEnv("PI_SUBAGENT_AUTO_ANSWER", undefined);
  });

  it("a child never inherits the parent's PI_SUBAGENT_ALLOWED / PI_SUBAGENT_AGENT", async () => {
    const childLog = join(root, "env.jsonl");
    setEnv("FAKE_RPC_LOG", childLog);
    setEnv("PI_SUBAGENT_ALLOWED", "scout,other");
    setEnv("PI_SUBAGENT_AGENT", "parent-agent");
    await spawn("envy", "hello");
    await waitFor(() => resultFor("envy"), "envy result");
    const started = readFileSync(childLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.env);
    assert.equal(started.env.PI_SUBAGENT_ALLOWED, undefined, "a child without subagent_agents gets no spawn list");
    assert.equal(started.env.PI_SUBAGENT_AGENT, "scout", "its own agent, not the parent's");
    setEnv("PI_SUBAGENT_ALLOWED", undefined);
    setEnv("PI_SUBAGENT_AGENT", undefined);
    setEnv("FAKE_RPC_LOG", undefined);
  });

  it("a tool whose extension file is missing is reported in the child log and to the user", async () => {
    notices.length = 0;
    await tools.get("subagent").execute("c", { agent: "webby", name: "webby", task: "hi" }, undefined, undefined, ctx);
    await waitFor(() => resultFor("webby"), "webby result");
    assert.ok(notices.some((n) => n.level === "warning" && /MISSING tool extension: web_search/.test(n.text)), JSON.stringify(notices));
    const logs = join(root, "sessions", "artifacts", "parent-1", "subagent-logs");
    const log = readdirSync(logs).filter((f) => f.startsWith("webby-")).map((f) => readFileSync(join(logs, f), "utf8")).join("\n");
    assert.match(log, /\[subagent launch\] MISSING tool extension: web_search .*web-search/);
    // The same launch: private artifacts, and a task text that does not talk about a pane.
    assert.equal(statSync(join(root, "sessions", "artifacts", "parent-1")).mode & 0o777, 0o700);
    const contextDir = join(root, "sessions", "artifacts", "parent-1", "context");
    const task = readdirSync(contextDir).filter((f) => f.startsWith("webby-") && !f.includes("sysprompt")).map((f) => readFileSync(join(contextDir, f), "utf8")).join("\n");
    assert.match(task, /Complete your task autonomously/);
    assert.doesNotMatch(task, /exits the pane|before the user exits/);
  });

  it("opt-out PI_SUBAGENT_AUTO_ANSWER=0 restores /answer-only", async () => {
    shown.length = 0;
    setEnv("PI_SUBAGENT_AUTO_ANSWER", "0");
    await spawn("quiet", "ASK quiet");
    await tick(800);
    assert.equal((await tools.get("subagent_answer").execute("c", { name: "quiet" })).details.pending, 1);
    assert.equal(shown.length, 0);
    await tools.get("subagent_answer").execute("c", { name: "quiet", answer: "sqlite" });
    await waitFor(() => resultFor("quiet"), "quiet result");
    setEnv("PI_SUBAGENT_AUTO_ANSWER", undefined);
  });
});
