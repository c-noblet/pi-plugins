/**
 * Proxy tools: ask_user_question / review_findings called in an rpc child run
 * for real in the top-level coordinator TUI.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROXY_DECLINED_TEXT,
  decodeProxyResult,
  encodeProxyRequest,
  encodeProxyResult,
  isCancelledResult,
  parseProxyRequest,
  proxyToolsFor,
  summarizeProxy,
} from "../pi-extension/subagents/proxy.ts";
import { describeProxyState, prepareProxyArguments, registerProxyTools } from "../pi-extension/subagents/proxy-tools.ts";
import { answerFromText, questionText, toPendingInput } from "../pi-extension/subagents/inputs.ts";

const FAKE_CHILD = join(dirname(fileURLToPath(import.meta.url)), "integration", "fake-rpc-child.mjs");
const PARAMS = {
  questions: [
    { question: "Which   db?\n keep", header: "DB", options: [{ label: "pg", description: "d", preview: "```sql\nselect 1\n```" }, { label: "sqlite", description: "e" }] },
    { question: "Which cache?", header: "Cache", options: [{ label: "redis", description: "d" }, { label: "none", description: "e" }] },
  ],
};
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

describe("proxy envelope", () => {
  it("round-trips params unmodified and ignores other dialogs", () => {
    const { title, prefill } = encodeProxyRequest("ask_user_question", PARAMS);
    assert.match(title, /ask_user_question/);
    assert.deepEqual(parseProxyRequest({ method: "editor", prefill }), { tool: "ask_user_question", params: PARAMS });
    assert.equal(parseProxyRequest({ method: "input", prefill }), undefined);
    assert.equal(parseProxyRequest({ method: "editor", prefill: "{}" }), undefined);
    assert.equal(parseProxyRequest({ method: "editor", prefill: undefined }), undefined);
    assert.equal(parseProxyRequest({ method: "editor", prefill: '{"piProxyTool":1,"tool":"bash","params":{}}' }), undefined);
  });

  it("proxyToolsFor picks the proxied names out of an allowlist; unrestricted gets none", () => {
    assert.deepEqual(proxyToolsFor("read,ask_user_question, review_findings,bash"), ["ask_user_question", "review_findings"]);
    assert.deepEqual(proxyToolsFor(null), []);
  });

  it("result codec and cancelled detection", () => {
    const result = { content: [{ type: "text", text: "ok" }], details: { cancelled: false }, isError: false };
    assert.deepEqual(decodeProxyResult(encodeProxyResult(result)), result);
    assert.deepEqual(decodeProxyResult("plain").content, [{ type: "text", text: "plain" }]);
    assert.equal(isCancelledResult({ cancelled: true }), true);
    assert.equal(isCancelledResult({ answers: [] }), false);
    assert.equal(isCancelledResult({ status: "cancelled" }), true);
    assert.equal(isCancelledResult({ status: "submitted" }), false);
    assert.equal(isCancelledResult(undefined), false);
  });

  it("summaries and the pending input text keep the chain label", () => {
    assert.match(summarizeProxy({ tool: "ask_user_question", params: PARAMS }), /Which {3}db\?\n keep \| Which cache\?/);
    assert.equal(summarizeProxy({ tool: "review_findings", params: { title: "MR !4", findings: [{}, {}] } }), "review_findings: MR !4");
    assert.equal(summarizeProxy({ tool: "my_tool", params: { x: 1 } }), "my_tool", "no labels: just the name");
    const { title, prefill } = encodeProxyRequest("review_findings", { title: "T", findings: [{}] });
    const input = toPendingInput({ id: "d", method: "editor", title: `[a via b]\n${title}`, prefill }, { runId: "r", name: "b" }, 1);
    assert.equal(questionText(input), "[a via b]\nreview_findings: T");
    const answer = answerFromText(input, "anything");
    assert.equal(answer.ok, false);
    assert.match(answer.ok ? "" : answer.error, /\/answer b/);
  });
});

describe("child proxy tools", () => {
  function setup(registry: Array<{ name: string; description: string; promptGuidelines?: string[]; parameters: unknown }>) {
    const registered = new Map<string, any>();
    let onStart: ((e: any, c: any) => void) | undefined;
    const warnings: Array<{ message: string; ui: unknown }> = [];
    const notified: string[] = [];
    const pi = {
      on: (event: string, handler: any) => event === "session_start" && (onStart = handler),
      getAllTools: () => registry,
      getActiveTools: () => ["read"],
      setActiveTools: () => {},
      registerTool: (tool: any) => registered.set(tool.name, tool),
    };
    registerProxyTools(pi as any, ["ask_user_question", "review_findings"], { log() {}, warn: (message, ui) => warnings.push({ message, ui }) });
    return { registered, warnings, notified, start: () => onStart!({}, { ui: { notify: (m: string) => notified.push(m) } }) };
  }
  const SCHEMA = { type: "object", properties: { findings: { type: "array" } } };

  it("re-registers a loaded tool with the registry's description, guidelines and schema, and proxies execute", async () => {
    const h = setup([{ name: "review_findings", description: "REAL desc", promptGuidelines: ["g"], parameters: SCHEMA }]);
    h.start();
    const tool = h.registered.get("review_findings");
    assert.equal(tool.description, "REAL desc");
    assert.deepEqual(tool.promptGuidelines, ["g"]);
    assert.equal(tool.parameters, SCHEMA);

    const calls: any[] = [];
    const params = { scope: "local", findings: [{ id: "F1" }] };
    const ctx = { ui: { editor: async (title: string, prefill: string) => (calls.push({ title, prefill }), encodeProxyResult({ content: [{ type: "text", text: "decided" }], details: { status: "submitted" } })) } };
    const out = await tool.execute("id", params, undefined, undefined, ctx);
    assert.deepEqual(parseProxyRequest({ method: "editor", prefill: calls[0].prefill }), { tool: "review_findings", params });
    assert.equal(out.content[0].text, "decided");
    assert.deepEqual(out.details, { status: "submitted" });

    const declined = await tool.execute("id", params, undefined, undefined, { ui: { editor: async () => undefined } });
    assert.equal(declined.content[0].text, PROXY_DECLINED_TEXT);
  });

  it("a requested tool that is not loaded is never silent: warning with the notify channel, and a stub that tells the model", async () => {
    const h = setup([{ name: "review_findings", description: "d", parameters: SCHEMA }]);
    h.start();
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0].message, /ask_user_question was requested but its extension is not loaded/);
    assert.ok(h.warnings[0].ui, "the parent is told through ctx.ui");
    const stub = h.registered.get("ask_user_question");
    const out = await stub.execute("id", {}, undefined, undefined, {});
    assert.match(out.content[0].text, /ask_user_question is not available in this session/);
  });

  it("logs one line at session_start naming the registered and missing proxy tools", () => {
    const logs: string[] = [];
    const registered = new Map<string, any>();
    let activeNames = ["read"];
    let onStart: any;
    const pi = {
      on: (_e: string, h: any) => (onStart = h),
      getAllTools: () => [{ name: "review_findings", description: "d", parameters: {} }],
      getActiveTools: () => activeNames,
      setActiveTools: (names: string[]) => (activeNames = names),
      registerTool: (t: any) => registered.set(t.name, t),
    };
    registerProxyTools(pi as any, ["ask_user_question", "review_findings"], { log: (m) => logs.push(m), warn() {} }, "ask_user_question,review_findings");
    onStart({}, { ui: { notify() {} } });
    assert.deepEqual(logs, ['proxy tools registered: [review_findings] / active: [review_findings] / missing: [ask_user_question] (PI_SUBAGENT_PROXY_TOOLS="ask_user_question,review_findings")']);
  });

  it("a registered proxy tool that is not in the active set is activated, and the log says so", () => {
    const logs: string[] = [];
    let active = ["read"];
    let onStart: any;
    const pi = {
      on: (_e: string, h: any) => (onStart = h),
      getAllTools: () => [{ name: "ask_user_question", description: "d", parameters: {} }],
      getActiveTools: () => active,
      setActiveTools: (names: string[]) => (active = names),
      registerTool() {},
    };
    registerProxyTools(pi as any, ["ask_user_question"], { log: (m) => logs.push(m), warn() {} }, "ask_user_question");
    onStart({}, { ui: { notify() {} } });
    assert.deepEqual(active, ["read", "ask_user_question"]);
    assert.match(logs[0], /registered: \[ask_user_question\] \/ active: \[ask_user_question\] \/ missing: \[\]/);
  });

  it("a coordinator that never sent PI_SUBAGENT_PROXY_TOOLS (older extension in memory) is named in the log and told to the parent", () => {
    const logs: string[] = [];
    const notified: string[] = [];
    let onStart: any;
    const pi = { on: (_e: string, h: any) => (onStart = h), getAllTools: () => [], getActiveTools: () => [], setActiveTools() {}, registerTool() {} };
    registerProxyTools(pi as any, [], { log: (m) => logs.push(m), warn() {} }, undefined);
    onStart({}, { ui: { notify: (m: string) => notified.push(m) } });
    assert.match(logs[0], /registered: \[\] \/ active: \[\] \/ missing: \[\] \(PI_SUBAGENT_PROXY_TOOLS=unset\)\. The coordinator did not send it: it runs an older interactive-subagents/);
    assert.match(logs[0], /Restart the coordinator pi/);
    assert.deepEqual(notified, [logs[0]]);
    assert.doesNotMatch(describeProxyState([], [], [], ""), /older/);
  });

  it("the real subagent-done.ts of an rpc child logs that line even when no proxy tool was requested", async () => {
    const saved = { b: process.env.PI_SUBAGENT_BACKEND, p: process.env.PI_SUBAGENT_PROXY_TOOLS, s: process.env.PI_SUBAGENT_SESSION };
    delete process.env.PI_SUBAGENT_PROXY_TOOLS;
    process.env.PI_SUBAGENT_SESSION = join(tmpdir(), "proxy-done-session.jsonl");
    const handlers: any[] = [];
    const written: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: string) => (written.push(String(chunk)), true);
    try {
      const { default: subagentDone } = await import("../pi-extension/subagents/subagent-done.ts");
      subagentDone({ on: (e: string, h: any) => e === "session_start" && handlers.push(h), registerTool() {}, registerShortcut() {}, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {} } as any);
      for (const h of handlers) h({}, { ui: { notify() {}, setWidget() {}, setStatus() {} }, sessionManager: { getSessionFile: () => "x" } });
    } finally {
      (process.stderr as any).write = realWrite;
      for (const [k, v] of Object.entries({ PI_SUBAGENT_BACKEND: saved.b, PI_SUBAGENT_PROXY_TOOLS: saved.p, PI_SUBAGENT_SESSION: saved.s })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    assert.ok(written.some((line) => line.includes("proxy tools registered: [] / active: [] / missing: [] (PI_SUBAGENT_PROXY_TOOLS=unset)")), written.join("|"));
  });

  it("repairs JSON-in-a-string arguments like the real tools do", () => {
    const q = { question: "Q", header: "H", options: [{ label: "a", description: "d" }, { label: "b", description: "e" }] };
    const double = { questions: JSON.stringify([JSON.stringify({ ...q, options: JSON.stringify(q.options) })]) };
    assert.deepEqual(prepareProxyArguments(double), { questions: [q] });
    assert.deepEqual(prepareProxyArguments({ findings: JSON.stringify([{ id: "F1" }]) }), { findings: [{ id: "F1" }] });
    assert.equal(prepareProxyArguments("x"), "x");
  });
});

let extensionModule: any;

describe("proxied tool calls reach the top-level TUI (fake rpc child)", () => {
  const root = mkdtempSync(join(tmpdir(), "proxy-"));
  const saved: Record<string, string | undefined> = {};
  const sent: any[] = [];
  const events: Array<{ channel: string; data: any }> = [];
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(e: any, c: any) => unknown>>();
  const notices: string[] = [];
  /** Real-tool runs requested by the coordinator; each waits for the test to finish it. */
  const imports: string[] = [];
  const realCtxSeen: any[] = [];
  const runs: Array<{ name: string; args: any; signal?: AbortSignal; finish: (outcome: any) => void }> = [];
  // Fake of the real extension files: default export registers the real tool, whose execute waits for the test.
  const realExtension = (name: string) => ({
    default: (pi: any) =>
      pi.registerTool({
        name,
        execute: async (_id: string, args: unknown, signal: AbortSignal | undefined, _u: unknown, toolCtx: any) => {
          realCtxSeen.push(toolCtx);
          const outcome: any = await new Promise((resolve) => runs.push({ name, args, signal, finish: resolve }));
          return { ...(outcome.result ?? {}), isError: outcome.isError };
        },
      }),
  });
  const installImporter = () =>
    extensionModule.__test__.setRealToolImporter(async (path: string) => {
      imports.push(path);
      if (path.includes("rpiv-ask-user-question")) return realExtension("ask_user_question");
      if (path.includes("review-findings")) return realExtension("review_findings");
      throw new Error(`cannot import ${path}`);
    });
  let ctx: any;
  let childLog: string;

  const setEnv = (name: string, value: string | undefined) => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  const resultFor = (name: string) => sent.find((m) => m.customType === "subagent_result" && m.details.name === name);
  const spawn = (name: string, task: string, agent = "asker") =>
    tools.get("subagent").execute("c", { agent, name, task }, undefined, undefined, ctx);
  const submitted = (text: string) => ({ result: { content: [{ type: "text", text }], details: { answers: [text] } }, isError: false });

  before(async () => {
    const bin = join(root, "bin");
    const globalDir = join(root, "global");
    const sessions = join(root, "sessions");
    for (const d of [bin, join(globalDir, "agents"), sessions, join(root, "project")]) mkdirSync(d, { recursive: true });
    childLog = join(root, "child.jsonl");
    writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CHILD}" "$@"\n`);
    chmodSync(join(bin, "pi"), 0o755);
    writeFileSync(join(globalDir, "agents", "asker.md"), "---\nname: asker\ndescription: s\ntools: read, ask_user_question, review_findings\nauto-exit: true\n---\n\nAsker.\n");
    for (const rel of ["npm/node_modules/@juicesharp/rpiv-ask-user-question/index.ts", "extensions/review-findings/index.ts"]) {
      mkdirSync(dirname(join(globalDir, rel)), { recursive: true });
      writeFileSync(join(globalDir, rel), "export default function () {}\n");
    }
    writeFileSync(join(sessions, "parent.jsonl"), `${JSON.stringify({ type: "session", id: "parent-1", version: 3 })}\n`);
    for (const n of ["PI_SUBAGENT_ALLOWED", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_AUTO_EXIT", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AUTO_ANSWER"]) setEnv(n, undefined);
    setEnv("PI_SUBAGENT_AUTO_ANSWER", "0");
    setEnv("PI_CODING_AGENT_DIR", globalDir);
    setEnv("PATH", `${bin}:${process.env.PATH}`);
    setEnv("FAKE_RPC_LOG", childLog);
    setEnv("FAKE_PROXY_PARAMS", JSON.stringify(PARAMS));

    extensionModule = await import("../pi-extension/subagents/index.ts");
    const extension = extensionModule.default;
    extension({
      on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      registerMessageRenderer() {},
      registerShortcut() {},
      sendUserMessage() {},
      sendMessage: (message: any) => sent.push(message),
      getAllTools: () => [],
      getActiveTools: () => ["read", "ask_user_question"],
      setActiveTools() {},
      events: { emit: (channel: string, data: any) => events.push({ channel, data }), on: () => () => undefined },
    } as any);
    ctx = {
      cwd: join(root, "project"),
      hasUI: true,
      mode: "tui",
      ui: { notify: (m: string) => notices.push(m), setWidget() {}, setStatus() {}, select: async () => undefined, confirm: async () => false, input: async () => undefined, editor: async () => undefined },
      sessionManager: { getSessionFile: () => join(sessions, "parent.jsonl"), getSessionId: () => "parent-1", getSessionDir: () => sessions },
      // The real tools are NOT reachable through executeTool (ask_user_question is model-only in real pi).
      executeTool: async () => ({ result: { content: [{ type: "text", text: "Tool x not found" }] }, isError: true }),
    };
    installImporter();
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

  it("the child is launched with the proxy tools named in its env and still has them allowed", async () => {
    await spawn("l1", "PROXY look");
    const start = await waitFor(() => (existsSync(childLog) ? readFileSync(childLog, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.argv), "child start");
    assert.equal(start.env.PI_SUBAGENT_PROXY_TOOLS, "ask_user_question,review_findings");
    assert.match(start.argv.join(" "), /--tools read,ask_user_question,review_findings/);
    const logDir = join(root, "sessions", "artifacts", "parent-1", "subagent-logs");
    const logName = (await waitFor(() => existsSync(logDir) && readdirSync(logDir).find((f) => f.startsWith("l1-")), "launch log"));
    const launchLine = readFileSync(join(logDir, logName), "utf8").split("\n")[0];
    assert.match(launchLine, /^\[subagent launch\] l1 PI_SUBAGENT_PROXY_TOOLS="ask_user_question,review_findings" argv: --session /);
    assert.match(launchLine, /--tools read,ask_user_question,review_findings/);
    const argv = start.argv.join(" ");
    assert.match(argv, /-e \S*rpiv-ask-user-question\/index\.ts/, "the real ask_user_question extension is loaded by the child");
    assert.match(argv, /-e \S*review-findings\/index\.ts/, "the real review_findings extension is loaded by the child");
    // leave the question pending; the next test answers it
  });

  it("needs_input announces the proxied call; /answer runs the real tool with unmodified params and returns its result", async () => {
    const event = (await waitFor(() => events.find((e) => e.channel === "subagent:needs_input" && e.data.name === "l1"), "l1 needs_input")).data;
    assert.match(event.question, /ask_user_question: Which {3}db\?\n keep \| Which cache\?/);
    assert.equal(runs.length, 0, "nothing opens by itself with auto-answer off");

    const handler = commands.get("answer").handler("l1", ctx);
    const run = await waitFor(() => runs[0], "real tool run");
    assert.equal(run.name, "ask_user_question");
    assert.deepEqual(run.args, PARAMS);
    run.finish(submitted("pg+redis"));
    await handler;
    await waitFor(() => resultFor("l1"), "l1 result");
    const text: string = resultFor("l1").content;
    assert.match(text, /proxy: \{"content":\[\{"type":"text","text":"pg\+redis"\}\]/);
  });

  it("Esc inside the real UI (cancelled result) keeps the question pending", async () => {
    runs.length = 0;
    await spawn("esc", "PROXY esc");
    await waitFor(() => events.some((e) => e.channel === "subagent:needs_input" && e.data.name === "esc"), "needs_input");
    const handler = commands.get("answer").handler("esc", ctx);
    (await waitFor(() => runs[0], "run")).finish({ result: { content: [{ type: "text", text: "declined" }], details: { cancelled: true } }, isError: false });
    await handler;
    await tick(200);
    assert.equal(resultFor("esc"), undefined);
    const read = await tools.get("subagent_answer").execute("c", { name: "esc" });
    assert.match(read.content[0].text, /ask_user_question: Which/);
    const blocked = await tools.get("subagent_answer").execute("c", { name: "esc", answer: "x" });
    assert.equal(blocked.details.error, "invalid answer");
  });

  it("/answer --decline gives the child its declined outcome", async () => {
    await commands.get("answer").handler("--decline esc", ctx);
    await waitFor(() => resultFor("esc"), "esc result");
    assert.match(resultFor("esc").content, /proxy: \(declined\)/);
  });

  it("two proxied calls from two children queue in arrival order", async () => {
    runs.length = 0;
    await spawn("o1", "PROXY one");
    await waitFor(() => events.some((e) => e.data.name === "o1" && e.channel === "subagent:needs_input"), "o1");
    await spawn("o2", "PROXY two");
    await waitFor(() => events.some((e) => e.data.name === "o2" && e.channel === "subagent:needs_input"), "o2");

    const picks: string[][] = [];
    const picker = { ...ctx, ui: { ...ctx.ui, select: async (_t: string, labels: string[]) => (picks.push(labels), labels[0]) } };
    const first = commands.get("answer").handler("", picker);
    const r1 = await waitFor(() => runs[0], "first run");
    assert.match(picks[0][0], /^1\. o1 — /);
    assert.match(picks[0][1], /^2\. o2 — /);
    r1.finish(submitted("A"));
    await first;
    const second = commands.get("answer").handler("o2", ctx);
    (await waitFor(() => runs[1], "second run")).finish(submitted("B"));
    await second;
    await waitFor(() => resultFor("o1") && resultFor("o2"), "both");
    assert.match(resultFor("o1").content, /"text":"A"/);
    assert.match(resultFor("o2").content, /"text":"B"/);
  });

  it("the real tool's own execute runs with the coordinator ctx; no walker, no dialogs of our own (ask_user_question is model-only)", async () => {
    runs.length = 0;
    setEnv("FAKE_PROXY_PARAMS", JSON.stringify(PARAMS));
    await spawn("mo", "PROXY model-only");
    await waitFor(() => events.some((e) => e.data.name === "mo" && e.channel === "subagent:needs_input"), "mo");
    const shown: string[] = [];
    const dialogCtx = { ...ctx, ui: { ...ctx.ui, select: async (title: string) => (shown.push(title), undefined) } };
    const handler = commands.get("answer").handler("mo", dialogCtx);
    const run = await waitFor(() => runs[0], "real execute");
    assert.equal(run.name, "ask_user_question");
    assert.deepEqual(run.args, PARAMS);
    assert.equal(realCtxSeen.at(-1), dialogCtx, "the real tool gets the coordinator's own ctx (its ui.custom in a TUI)");
    assert.ok(imports.some((p) => p.includes("rpiv-ask-user-question")), "the real extension file was loaded");
    run.finish({ result: { content: [{ type: "text", text: "User has answered your questions: \"Q\"=\"A (Recommended)\"." }], details: { answers: [] } }, isError: false });
    await handler;
    await waitFor(() => resultFor("mo"), "mo result");
    assert.deepEqual(shown, [], "nothing but the real tool opened a dialog");
    assert.match(resultFor("mo").content, /A \(Recommended\)/);
    const log = readFileSync(join(root, "sessions", "artifacts", "parent-1", "subagent-logs", readdirSync(join(root, "sessions", "artifacts", "parent-1", "subagent-logs")).find((f) => f.startsWith("mo-"))!), "utf8");
    assert.match(log, /\[proxy ui\] ask_user_question: real tool execute in the coordinator \(ctx\.mode=tui\)/);
  });

  it("a tool that cannot be loaded fails loudly to the child and the human: no silent fallback", async () => {
    runs.length = 0;
    extensionModule.__test__.setRealToolImporter(async () => {
      throw new Error("jiti blew up");
    });
    setEnv("FAKE_PROXY_PARAMS", JSON.stringify(PARAMS));
    notices.length = 0;
    await spawn("bad", "PROXY not-loadable");
    await waitFor(() => events.some((e) => e.data.name === "bad" && e.channel === "subagent:needs_input"), "bad");
    const shown: string[] = [];
    await commands.get("answer").handler("bad", { ...ctx, ui: { ...ctx.ui, select: async (t: string) => (shown.push(t), undefined) } });
    await waitFor(() => resultFor("bad"), "bad result");
    assert.match(resultFor("bad").content, /ask_user_question could not be opened in the coordinator: jiti blew up/);
    assert.ok(notices.some((n) => /could not be opened in the coordinator: jiti blew up/.test(n)));
    assert.deepEqual(shown, []);
    assert.equal(runs.length, 0);
    installImporter();
  });

  it("a spawn launches `pi --mode rpc`, and a leftover PI_SUBAGENT_BACKEND=ghostty is ignored", async () => {
    const before = process.env.PI_SUBAGENT_BACKEND;
    process.env.PI_SUBAGENT_BACKEND = "ghostty";
    try {
      const starts = () => (existsSync(childLog) ? readFileSync(childLog, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.argv);
      const count = starts().length;
      await spawn("dflt", "PROXY default-backend");
      const start = await waitFor(() => starts()[count], "child start with default backend");
      assert.equal(start.argv[0], "--mode");
      assert.equal(start.argv[1], "rpc");
      await waitFor(() => events.some((e) => e.data.name === "dflt" && e.channel === "subagent:needs_input"), "dflt needs_input");
      await commands.get("answer").handler("--decline dflt", ctx);
    } finally {
      if (before === undefined) delete process.env.PI_SUBAGENT_BACKEND;
      else process.env.PI_SUBAGENT_BACKEND = before;
    }
  });

  it("review_findings is proxied the same way", async () => {
    runs.length = 0;
    setEnv("FAKE_PROXY_PARAMS", JSON.stringify({ scope: "local", findings: [{ id: "F1" }] }));
    await spawn("rv", "PROXY REVIEW");
    await waitFor(() => events.some((e) => e.data.name === "rv" && e.channel === "subagent:needs_input"), "rv");
    const handler = commands.get("answer").handler("rv", ctx);
    const run = await waitFor(() => runs[0], "run");
    assert.equal(run.name, "review_findings");
    assert.deepEqual(run.args, { scope: "local", findings: [{ id: "F1" }] });
    run.finish({ result: { content: [{ type: "text", text: "F1: fix" }], details: { status: "submitted" } }, isError: false });
    await handler;
    await waitFor(() => resultFor("rv"), "rv result");
  });

  it("answering through another path dismisses the open real UI", async () => {
    runs.length = 0;
    setEnv("PI_SUBAGENT_AUTO_ANSWER", "1");
    await spawn("auto", "PROXY auto");
    const run = await waitFor(() => runs[0], "auto-opened run");
    assert.equal(run.name, "ask_user_question");
    await commands.get("answer").handler("--decline auto", ctx);
    assert.equal(run.signal?.aborted, true);
    run.finish(submitted("late"));
    await waitFor(() => resultFor("auto"), "auto result");
    assert.match(resultFor("auto").content, /\(declined\)/);
    setEnv("PI_SUBAGENT_AUTO_ANSWER", "0");
  });
});
