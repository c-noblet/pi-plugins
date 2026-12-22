/**
 * Tests for the rpc backend. No model: the child is
 * test/integration/fake-rpc-child.mjs, which speaks the `pi --mode rpc`
 * protocol.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRpcPrompts,
  createJsonlSplitter,
  forgetRpcPid,
  parseDialogRequest,
  parseFrame,
  recordRpcPid,
  rpcOutcomeToPollResult,
  spawnRpcChild,
  sweepStrayRpcChildren,
  processStartTime,
  waitForRpcRun,
  type DialogRequest,
  type RpcChild,
} from "../pi-extension/subagents/rpc.ts";
import { ignoredBackendNotice } from "../pi-extension/subagents/backend.ts";
import { classifyStatus } from "../pi-extension/subagents/status.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_CHILD = join(HERE, "integration", "fake-rpc-child.mjs");

function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `rpc-test-${label}-`));
}

function readJsonl(file: string): any[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitFor<T>(probe: () => T | undefined | false, timeoutMs = 10_000, what = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Spawn the fake child directly through spawnRpcChild. */
function spawnFake(root: string, extra: { env?: Record<string, string>; onDialog?: (d: DialogRequest) => void } = {}) {
  const log = join(root, "child.jsonl");
  const child = spawnRpcChild({
    command: process.execPath,
    args: [FAKE_CHILD],
    env: { ...process.env, FAKE_RPC_LOG: log, ...extra.env },
    logFile: join(root, "stderr.log"),
    onDialog: extra.onDialog,
  });
  return { child, log };
}

describe("createJsonlSplitter", () => {
  function collect(chunks: Array<string | Buffer>, finish = true): string[] {
    const lines: string[] = [];
    const splitter = createJsonlSplitter((line) => lines.push(line));
    for (const chunk of chunks) splitter.push(chunk);
    if (finish) splitter.end();
    return lines;
  }

  it("splits on newline and reassembles records split across chunks", () => {
    assert.deepEqual(collect(['{"a":1}\n{"b"', ':2}\n']), ['{"a":1}', '{"b":2}']);
  });

  it("does not treat U+2028 / U+2029 inside a JSON string as a record boundary", () => {
    const text = "line\u2028break\u2029here";
    const record = JSON.stringify({ type: "x", text });
    assert.ok(record.includes("\u2028"), "JSON.stringify emits the raw separator");
    assert.deepEqual(collect([`${record}\n`]), [record]);
    assert.equal(parseFrame(record)?.text, text);
  });

  it("strips a trailing carriage return", () => {
    assert.deepEqual(collect(['{"a":1}\r\n']), ['{"a":1}']);
  });

  it("reassembles a multi-byte character split across two chunks", () => {
    const bytes = Buffer.from('{"t":"é"}\n', "utf8");
    const cut = bytes.indexOf(0xc3) + 1;
    assert.deepEqual(collect([bytes.subarray(0, cut), bytes.subarray(cut)]), ['{"t":"é"}']);
  });

  it("flushes a final record without a trailing newline on end()", () => {
    assert.deepEqual(collect(['{"a":1}']), ['{"a":1}']);
    assert.deepEqual(collect(['{"a":1}'], false), []);
  });
});

describe("parseFrame", () => {
  it("returns null for blank, malformed, non-object and type-less lines", () => {
    assert.equal(parseFrame(""), null);
    assert.equal(parseFrame("not json"), null);
    assert.equal(parseFrame("[1]"), null);
    assert.equal(parseFrame('{"id":"x"}'), null);
  });

  it("returns the record with its type", () => {
    assert.deepEqual(parseFrame('{"type":"agent_start"}'), { type: "agent_start" });
  });
});

describe("parseDialogRequest", () => {
  it("copies title, message and options verbatim", () => {
    const title = "Which   one?\n  (keep the spacing)  ";
    const options = ["a\nb", "  padded  ", "émoji 🎉"];
    const frame = parseFrame(JSON.stringify({ type: "extension_ui_request", id: "u1", method: "select", title, options }));
    assert.ok(frame);
    assert.deepEqual(parseDialogRequest(frame), { id: "u1", method: "select", title, options });
  });

  it("keeps confirm message, input placeholder and editor prefill", () => {
    const confirm = parseDialogRequest(
      parseFrame('{"type":"extension_ui_request","id":"c","method":"confirm","title":"T","message":"M\\nN"}')!,
    );
    assert.equal(confirm?.message, "M\nN");
    const input = parseDialogRequest(
      parseFrame('{"type":"extension_ui_request","id":"i","method":"input","title":"T","placeholder":"p"}')!,
    );
    assert.equal(input?.placeholder, "p");
    const editor = parseDialogRequest(
      parseFrame('{"type":"extension_ui_request","id":"e","method":"editor","title":"T","prefill":"x\\ny"}')!,
    );
    assert.equal(editor?.prefill, "x\ny");
  });

  it("ignores fire-and-forget methods and other frame types", () => {
    for (const method of ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"]) {
      const frame = parseFrame(JSON.stringify({ type: "extension_ui_request", id: "n", method, message: "m" }));
      assert.equal(parseDialogRequest(frame!), null, method);
    }
    assert.equal(parseDialogRequest(parseFrame('{"type":"agent_start"}')!), null);
  });
});

describe("buildRpcPrompts", () => {
  it("artifact delivery: task first, skills after (mirrors the positional layout)", () => {
    assert.deepEqual(buildRpcPrompts({ effectiveSkills: "a, b", taskDelivery: "artifact", task: "T" }), [
      "T",
      "/skill:a",
      "/skill:b",
    ]);
  });

  it("direct delivery: skills first, task last", () => {
    assert.deepEqual(buildRpcPrompts({ effectiveSkills: "a", taskDelivery: "direct", task: "T" }), ["/skill:a", "T"]);
  });

  it("no skills: just the task", () => {
    assert.deepEqual(buildRpcPrompts({ taskDelivery: "artifact", task: "T" }), ["T"]);
  });
});

describe("ignoredBackendNotice", () => {
  const root = tempDir("backend");
  after(() => rmSync(root, { recursive: true, force: true }));

  function config(content: string): string {
    const path = join(root, `config-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(path, content);
    return path;
  }

  it("is silent without a backend setting", () => {
    assert.equal(ignoredBackendNotice({}, join(root, "missing.json")), undefined);
    assert.equal(ignoredBackendNotice({}, config('{"status":{"enabled":true}}')), undefined);
    assert.equal(ignoredBackendNotice({}, config("not json")), undefined);
  });

  it("one line saying ghostty support was removed, for the env var and for the config key", () => {
    const fromEnv = ignoredBackendNotice({ PI_SUBAGENT_BACKEND: "ghostty" }, join(root, "missing.json"));
    assert.match(fromEnv ?? "", /ghostty support was removed.*PI_SUBAGENT_BACKEND is ignored/);
    const fromConfig = ignoredBackendNotice({}, config('{"backend":"rpc"}'));
    assert.match(fromConfig ?? "", /ghostty support was removed.*"backend" key of config\.json is ignored/);
    assert.ok(!fromEnv?.includes("\n"));
  });
});

describe("rpcOutcomeToPollResult", () => {
  it("maps settled, errored and failed runs onto the watcher result", () => {
    assert.deepEqual(rpcOutcomeToPollResult({ kind: "settled" }), { reason: "done", exitCode: 0 });
    assert.deepEqual(rpcOutcomeToPollResult({ kind: "settled", errorMessage: "overloaded" }), {
      reason: "error",
      exitCode: 1,
      errorMessage: "overloaded",
    });
    assert.deepEqual(rpcOutcomeToPollResult({ kind: "failed", message: "boom" }), {
      reason: "crashed",
      exitCode: 1,
      errorMessage: "boom",
    });
  });
});

describe("spawnRpcChild with the fake child", () => {
  const root = tempDir("child");
  const children: RpcChild[] = [];
  after(async () => {
    await Promise.all(children.map((child) => child.stop()));
    rmSync(root, { recursive: true, force: true });
  });

  function fake(extra?: Parameters<typeof spawnFake>[1]) {
    const dir = mkdtempSync(join(root, "c-"));
    const spawned = spawnFake(dir, extra);
    children.push(spawned.child);
    return spawned;
  }

  it("does not end the run while the child reports running subagents of its own", async () => {
    const { child } = fake();
    const started = Date.now();
    const outcome = await child.runPrompts(["BUSY work"]);
    assert.deepEqual(outcome, { kind: "settled" });
    assert.ok(Date.now() - started >= 350, "waited for the second settle");
    assert.equal(child.hasBusyChildren(), false);
  });

  it("runs a prompt to agent_settled and reports success", async () => {
    const { child, log } = fake();
    const outcome = await child.runPrompts(["hello"]);
    assert.deepEqual(outcome, { kind: "settled" });
    assert.ok(readJsonl(log).some((entry) => entry.command?.type === "prompt" && entry.command.message === "hello"));
  });

  it("sends a batch one prompt at a time, each after the previous settled", async () => {
    const { child, log } = fake();
    await child.runPrompts(["first", "second", "third"]);
    const prompts = readJsonl(log)
      .filter((entry) => entry.command?.type === "prompt")
      .map((entry) => entry.command.message);
    assert.deepEqual(prompts, ["first", "second", "third"]);
  });

  it("reports an assistant error turn as a settled run with errorMessage", async () => {
    const { child } = fake();
    assert.deepEqual(await child.runPrompts(["FAIL please"]), { kind: "settled", errorMessage: "overloaded" });
  });

  it("surfaces a dialog verbatim and continues once it is answered", async () => {
    const seen: DialogRequest[] = [];
    const title = "Pick one\nwith a second line";
    const { child } = fake({
      env: { FAKE_ASK_TITLE: title, FAKE_ASK_OPTIONS: JSON.stringify(["one\ntwo", "three"]) },
      onDialog: (dialog) => seen.push(dialog),
    });
    const run = child.runPrompts(["ASK"]);
    const dialog = await waitFor(() => seen[0], 10_000, "dialog");
    assert.equal(dialog.title, title);
    assert.deepEqual(dialog.options, ["one\ntwo", "three"]);
    assert.equal(child.isStreaming(), true);

    child.answerDialog(dialog.id, { value: "three" });
    assert.deepEqual(await run, { kind: "settled" });
  });

  it("steer during a run is accepted without a response error, and delivered", async () => {
    const { child, log } = fake();
    const run = child.runPrompts(["SLOW work"]);
    await waitFor(() => child.isStreaming(), 5_000, "streaming");

    const response = await child.send({ type: "steer", message: "also this" });
    assert.equal(response.success, true);
    await run;

    const sent = readJsonl(log).map((entry) => entry.command).filter(Boolean);
    assert.ok(sent.some((command) => command.type === "steer" && command.message === "also this"));
  });

  it("stop() ends the process and a later send() rejects", async () => {
    const { child, log } = fake();
    await child.runPrompts(["hi"]);
    const pid = readJsonl(log)[0].pid as number;
    assert.equal(isAlive(pid), true);
    await child.stop();
    await waitFor(() => !isAlive(pid), 5_000, "process exit");
    await assert.rejects(child.send({ type: "get_state" }));
  });

  it("a process that dies mid-run fails the run with the stderr tail", async () => {
    const dir = mkdtempSync(join(root, "crash-"));
    const child = spawnRpcChild({
      command: process.execPath,
      args: ["-e", "console.error('kaput'); setTimeout(() => process.exit(3), 100); process.stdin.resume();"],
      env: process.env,
      logFile: join(dir, "stderr.log"),
    });
    const outcome = await child.runPrompts(["never answered"]);
    assert.equal(outcome.kind, "failed");
    assert.match(outcome.kind === "failed" ? outcome.message : "", /code 3/);
    assert.match(outcome.kind === "failed" ? outcome.message : "", /kaput/);
    assert.match(readFileSync(join(dir, "stderr.log"), "utf8"), /kaput/);
  });

  it("a missing binary fails the run instead of throwing", async () => {
    const dir = mkdtempSync(join(root, "enoent-"));
    const child = spawnRpcChild({
      command: join(dir, "no-such-pi"),
      args: [],
      env: process.env,
      logFile: join(dir, "stderr.log"),
    });
    const outcome = await child.runPrompts(["x"]);
    assert.equal(outcome.kind, "failed");
  });
});

describe("waitForRpcRun", () => {
  it("ticks while waiting and returns the outcome", async () => {
    let ticks = 0;
    const outcome = new Promise<{ kind: "settled" }>((resolve) => setTimeout(() => resolve({ kind: "settled" }), 130));
    const result = await waitForRpcRun(outcome, new AbortController().signal, { interval: 20, onTick: () => ticks++ });
    assert.deepEqual(result, { kind: "settled" });
    assert.ok(ticks >= 2, `expected ticks, got ${ticks}`);
  });

  it("rejects when aborted", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(waitForRpcRun(new Promise(() => undefined), controller.signal, { interval: 1000 }), /Aborted/);
  });
});

describe("stray child sweep", () => {
  const root = tempDir("sweep");
  after(() => rmSync(root, { recursive: true, force: true }));

  function spawnStray(label: string, env: Record<string, string> = {}) {
    return spawnRpcChild({
      command: process.execPath,
      args: [FAKE_CHILD, "--mode", "rpc"],
      env: { ...process.env, FAKE_IGNORE_EOF: "1", ...env },
      logFile: join(root, `${label}.log`),
    });
  }

  function writeRecord(dir: string, record: Record<string, unknown>) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${record.pid}.json`), JSON.stringify(record));
  }

  async function deadPid(): Promise<number> {
    const proc = spawn(process.execPath, ["-e", ""]);
    const pid = proc.pid!;
    await new Promise((resolve) => proc.on("close", resolve));
    return pid;
  }

  it("kills the child of a coordinator that was kill -9'ed, from another session", async () => {
    const dir = join(root, "crash");
    const parent = spawn(process.execPath, [join(HERE, "integration", "orphan-parent.mjs"), dir, join(root, "p.log"), "session-a.jsonl"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const pid = await new Promise<number>((resolve, reject) => {
      parent.stdout.once("data", (data) => resolve(Number(String(data).trim())));
      parent.once("error", reject);
    });
    assert.equal(isAlive(pid), true);

    parent.kill("SIGKILL");
    await new Promise((resolve) => parent.on("close", resolve));
    // EOF is ignored by this child: it survives its coordinator.
    assert.equal(isAlive(pid), true);

    assert.deepEqual(sweepStrayRpcChildren(dir), [pid]);
    for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(isAlive(pid), false);
    assert.deepEqual(readdirSync(dir), []);
  });

  it("leaves the child of a live coordinator alone", async () => {
    const dir = join(root, "live");
    const child = spawnStray("live");
    const pid = child.pid!;
    writeRecord(dir, {
      pid,
      startTime: processStartTime(pid),
      parentPid: process.ppid,
      parentStartTime: processStartTime(process.ppid),
      sessionFile: "s",
    });
    assert.deepEqual(sweepStrayRpcChildren(dir), []);
    assert.equal(isAlive(pid), true);
    await child.stop();
  });

  it("does not kill a reused pid (start time differs) or a process that is not `pi --mode rpc`", async () => {
    const dir = join(root, "reuse");
    const dead = await deadPid();
    const child = spawnStray("reuse");
    const pid = child.pid!;
    // Same pid, wrong recorded start time: a recycled pid.
    writeRecord(dir, { pid, startTime: processStartTime(pid)! + 12345, parentPid: dead, parentStartTime: null, sessionFile: "s" });
    // The test runner: right start time but no `--mode rpc` in its command line.
    writeRecord(dir, { pid: process.pid, startTime: processStartTime(process.pid), parentPid: dead, parentStartTime: null, sessionFile: "s" });
    assert.deepEqual(sweepStrayRpcChildren(dir), []);
    assert.equal(isAlive(pid), true);
    assert.equal(isAlive(process.pid), true);
    assert.deepEqual(readdirSync(dir), []);
    await child.stop();
  });

  it("forgetRpcPid removes only that pid's record", () => {
    const dir = join(root, "forget");
    recordRpcPid(dir, 1, "a");
    recordRpcPid(dir, 2, "b");
    forgetRpcPid(dir, 1);
    assert.deepEqual(readdirSync(dir), ["2.json"]);
  });

  it("the pid directory is private (mode 700)", () => {
    const dir = join(root, "private");
    recordRpcPid(dir, 3, "c");
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });
});

describe("runaway output", () => {
  const root = tempDir("big-line");
  after(() => rmSync(root, { recursive: true, force: true }));

  it("splits an 8 MB line in linear time", () => {
    const lines: string[] = [];
    const splitter = createJsonlSplitter((line) => lines.push(line));
    const chunk = Buffer.alloc(65_536, "x");
    const started = Date.now();
    for (let sent = 0; sent < 8 * 1024 * 1024; sent += chunk.length) splitter.push(chunk);
    splitter.push("\nrest\n");
    assert.equal(lines.length, 2);
    assert.equal(lines[0].length, 8 * 1024 * 1024);
    assert.equal(lines[1], "rest");
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  });

  it("reports a line over the limit once and ignores the rest", () => {
    const lines: string[] = [];
    const overflows: number[] = [];
    const splitter = createJsonlSplitter((line) => lines.push(line), { maxLineChars: 100, onOverflow: (n) => overflows.push(n) });
    splitter.push("ok\n");
    splitter.push("y".repeat(60));
    splitter.push("y".repeat(60));
    splitter.push("y".repeat(60));
    splitter.push("\nafter\n");
    splitter.end();
    assert.deepEqual(lines, ["ok"]);
    assert.equal(overflows.length, 1);
  });

  it("fails the run and kills the child when its line exceeds the limit", async () => {
    const logFile = join(root, "stderr.log");
    const child = spawnRpcChild({
      command: process.execPath,
      args: [FAKE_CHILD],
      env: { ...process.env, FAKE_BIG_LINE: String(2_000_000), FAKE_IGNORE_EOF: "" },
      logFile,
      maxLineChars: 1_000_000,
    });
    const outcome = await child.runPrompts(["SLOW"]);
    assert.equal(outcome.kind, "failed");
    assert.match(outcome.kind === "failed" ? outcome.message : "", /exceeded 1000000 characters/);
    await child.exited;
    assert.equal(child.isAlive(), false);
    assert.match(readFileSync(logFile, "utf8"), /\[rpc error\] Subagent output line exceeded/);
  });
});

describe("spawn failures", () => {
  const root = tempDir("enoent");
  after(() => rmSync(root, { recursive: true, force: true }));

  it("reports ENOENT once", async () => {
    const child = spawnRpcChild({ command: join(root, "no-such-pi"), args: [], env: process.env, logFile: join(root, "l.log") });
    const outcome = await child.runPrompts(["x"]);
    const message = outcome.kind === "failed" ? outcome.message : "";
    assert.equal((message.match(/ENOENT/g) ?? []).length, 1, message);
  });

  it("logs an answer that cannot be delivered", async () => {
    const logFile = join(root, "dropped.log");
    const child = spawnRpcChild({ command: process.execPath, args: [FAKE_CHILD], env: process.env, logFile });
    await child.stop();
    child.answerDialog("ui-1", { value: "late" });
    assert.match(readFileSync(logFile, "utf8"), /\[answer dropped\] dialog ui-1/);
  });
});

// ── End to end through the `subagent` tool with a fake `pi` on PATH ──

describe("subagent tool on the rpc backend", () => {
  const root = tempDir("e2e");
  const binDir = join(root, "bin");
  const globalDir = join(root, "global");
  const projectDir = join(root, "project");
  const sessionsDir = join(root, "sessions");
  const childLog = join(root, "fake-child.jsonl");
  const savedEnv: Record<string, string | undefined> = {};
  const sent: Array<{ message: any; options: any }> = [];
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const events: Array<{ channel: string; data: any }> = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  /** Every dialog the parent TUI was asked to open (must stay empty until /answer runs). */
  const dialogCalls: Array<{ method: string; args: unknown[] }> = [];
  let testApi: any;
  let ctx: any;

  function setEnv(name: string, value: string | undefined) {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  before(async () => {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(globalDir, "agents"), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(binDir, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CHILD}" "$@"\n`);
    chmodSync(join(binDir, "pi"), 0o755);
    writeFileSync(
      join(globalDir, "agents", "scout.md"),
      "---\nname: scout\ndescription: test scout\ntools: read\nauto-exit: true\n---\n\nYou are a test scout.\n",
    );
    writeFileSync(join(sessionsDir, "parent.jsonl"), `${JSON.stringify({ type: "session", id: "parent-1", version: 3 })}\n`);

    // Module-level state (allowlist) is read at import time: set the env first.
    for (const name of ["PI_SUBAGENT_ALLOWED", "PI_SUBAGENT_AGENT", "PI_SUBAGENT_NAME", "PI_SUBAGENT_AUTO_EXIT"]) {
      setEnv(name, undefined);
    }
    setEnv("PI_CODING_AGENT_DIR", globalDir);
    setEnv("PATH", `${binDir}:${process.env.PATH}`);
    setEnv("FAKE_RPC_LOG", childLog);

    const { default: subagentsExtension, __test__ } = await import("../pi-extension/subagents/index.ts");
    testApi = __test__;
    subagentsExtension({
      on(event: string, handler: (event: any, ctx: any) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      registerTool(tool: any) {
        tools.set(tool.name, tool);
      },
      registerCommand(name: string, command: any) {
        commands.set(name, command);
      },
      registerMessageRenderer() {},
      registerShortcut() {},
      sendUserMessage() {},
      sendMessage(message: any, options: any) {
        sent.push({ message, options });
      },
      getAllTools: () => [],
      events: {
        emit(channel: string, data: any) {
          events.push({ channel, data });
        },
        on: () => () => undefined,
      },
    } as any);

    ctx = {
      cwd: projectDir,
      hasUI: false,
      ui: {
        notify() {},
        setWidget() {},
        setStatus() {},
        select: async (...args: unknown[]) => void dialogCalls.push({ method: "select", args }),
        input: async (...args: unknown[]) => void dialogCalls.push({ method: "input", args }),
        editor: async (...args: unknown[]) => void dialogCalls.push({ method: "editor", args }),
        confirm: async (...args: unknown[]) => void dialogCalls.push({ method: "confirm", args }),
      },
      sessionManager: {
        getSessionFile: () => join(sessionsDir, "parent.jsonl"),
        getSessionId: () => "parent-1",
        getSessionDir: () => sessionsDir,
      },
    };
    for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
  });

  after(async () => {
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("launches a pi --mode rpc child with the task as a prompt and reports the result", async () => {
    const result = await tools.get("subagent").execute(
      "call-1",
      { agent: "scout", name: "recon", task: "Find the answer" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.details.status, "started");

    const delivered = await waitFor(() => sent.find((s) => s.message.customType === "subagent_result"), 15_000, "subagent_result");
    assert.equal(delivered.message.details.name, "recon");
    assert.equal(delivered.message.details.exitCode, 0);
    assert.match(delivered.message.content, /done: .*Find the answer/s);
    assert.equal(delivered.options.deliverAs, "steer");

    const [start, ...commands] = readJsonl(childLog);
    assert.deepEqual(start.argv.slice(0, 2), ["--mode", "rpc"]);
    assert.ok(start.argv.includes("--session"));
    assert.ok(start.argv.includes("-e"));
    assert.ok(!start.argv.some((arg: string) => arg.startsWith("@")), "rpc mode rejects @file arguments");
    assert.ok(!start.argv.some((arg: string) => arg.includes("'")), "argv values are raw, not shell-escaped");
    assert.equal(start.env.PI_SUBAGENT_NAME, "recon");
    assert.ok(start.env.PI_SUBAGENT_SESSION.endsWith(".jsonl"));
    const prompt = commands.map((entry) => entry.command).find((command) => command?.type === "prompt");
    assert.match(prompt.message, /You are a test scout\./);
    assert.match(prompt.message, /Find the answer/);
  });

  const startsFor = (name: string) =>
    readJsonl(childLog).filter((entry) => entry.argv && entry.env.PI_SUBAGENT_NAME === name);
  const commandsFor = (name: string) =>
    readJsonl(childLog)
      .filter((entry) => entry.command)
      .map((entry) => entry.command);
  const resultsFor = (name: string) =>
    sent.filter((s) => s.message.customType === "subagent_result" && s.message.details.name === name);
  const textOf = (result: any) => result.content[0].text as string;

  it("keeps the child alive and idle after the result (it is not counted as running)", async () => {
    const [start] = startsFor("recon");
    assert.equal(isAlive(start.pid), true);
  });

  it("a message to a finished rpc subagent reaches the same process, no restart", async () => {
    const [start] = startsFor("recon");
    const reply = await tools.get("subagent_message").execute(
      "call-m1",
      { name: "recon", message: "Second question" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(reply.details.status, "started");
    assert.equal(reply.details.reused, true);

    const second = await waitFor(() => resultsFor("recon")[1], 15_000, "second result");
    assert.match(second.message.content, /done: Second question/);
    assert.equal(startsFor("recon").length, 1, "still one process");
    assert.equal(isAlive(start.pid), true);
  });

  it("steers a running rpc subagent without interrupting or restarting it", async () => {
    await tools.get("subagent").execute(
      "call-s1",
      { agent: "scout", name: "steerme", task: "SLOW work" },
      undefined,
      undefined,
      ctx,
    );
    await waitFor(() => commandsFor("steerme").some((command) => command.type === "prompt" && /SLOW work/.test(command.message)), 10_000, "prompt");

    const reply = await tools.get("subagent_message").execute(
      "call-s2",
      { name: "steerme", message: "change course" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(reply.details.status, "queued");
    assert.doesNotMatch(textOf(reply), /INTERRUPTED/);

    const delivered = await waitFor(() => resultsFor("steerme")[0], 15_000, "steered result");
    assert.match(delivered.message.content, /steered: change course/);
    assert.equal(startsFor("steerme").length, 1);
    assert.ok(readJsonl(childLog).some((entry) => entry.command?.type === "steer" && entry.command.message === "change course"));
  });

  it("follow_up mode sends a follow_up command", async () => {
    await tools.get("subagent").execute(
      "call-f1",
      { agent: "scout", name: "followme", task: "SLOW again" },
      undefined,
      undefined,
      ctx,
    );
    await waitFor(() => commandsFor("followme").some((command) => command.type === "prompt"), 10_000, "prompt");
    const reply = await tools.get("subagent_message").execute(
      "call-f2",
      { name: "followme", message: "afterwards do this", mode: "follow_up" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(reply.details.mode, "follow_up");
    assert.ok(readJsonl(childLog).some((entry) => entry.command?.type === "follow_up"));
    await waitFor(() => resultsFor("followme")[0], 15_000, "followme result");
  });

  it("after the idle TTL the process is gone and a message cold-resumes the same session", async () => {
    setEnv("PI_SUBAGENT_RPC_IDLE_TTL_MS", "200");
    await tools.get("subagent").execute(
      "call-t1",
      { agent: "scout", name: "shortlived", task: "quick job" },
      undefined,
      undefined,
      ctx,
    );
    await waitFor(() => resultsFor("shortlived")[0], 15_000, "first result");
    const [first] = startsFor("shortlived");
    await waitFor(() => !isAlive(first.pid), 8_000, "idle TTL stop");
    setEnv("PI_SUBAGENT_RPC_IDLE_TTL_MS", undefined);

    const reply = await tools.get("subagent_message").execute(
      "call-t2",
      { name: "shortlived", message: "come back" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(reply.details.status, "started");
    assert.notEqual(reply.details.reused, true);

    const second = await waitFor(() => resultsFor("shortlived")[1], 15_000, "cold-resume result");
    assert.match(second.message.content, /done: come back/);
    const starts = startsFor("shortlived");
    assert.equal(starts.length, 2);
    assert.notEqual(starts[1].pid, first.pid);
    assert.equal(starts[1].env.PI_SUBAGENT_SESSION, first.env.PI_SUBAGENT_SESSION, "same session file");
    assert.deepEqual(starts[1].argv.slice(0, 2), ["--mode", "rpc"]);
    assert.ok(!starts[1].argv.some((arg: string) => arg.startsWith("@")));
  });

  it("delivers an error turn as a failed result", async () => {
    const before = sent.length;
    await tools.get("subagent").execute(
      "call-2",
      { agent: "scout", name: "flaky", task: "FAIL now" },
      undefined,
      undefined,
      ctx,
    );
    const delivered = await waitFor(
      () => sent.slice(before).find((s) => s.message.customType === "subagent_result"),
      15_000,
      "error result",
    );
    assert.equal(delivered.message.details.exitCode, 1);
    assert.match(delivered.message.details.errorMessage, /overloaded/);
  });

  // ── Human input ──

  const QUESTION_TITLE = "Which   database?\n  keep this spacing";
  const QUESTION_OPTIONS = ["postgres\n(the default)", "sqlite", "  mysql  "];
  const needsInput = (name: string) => events.filter((e) => e.channel === "subagent:needs_input" && e.data.name === name);
  const resolved = (id: string) => events.filter((e) => e.channel === "subagent:input_resolved" && e.data.id === id);

  /** A parent-side ctx for /answer whose dialogs are scripted and recorded. */
  function answeringCtx(script: { select?: (title: string, options: string[]) => string | undefined }) {
    const calls: Array<{ method: string; args: any[] }> = [];
    const notices: string[] = [];
    return {
      calls,
      notices,
      ctx: {
        ...ctx,
        ui: {
          notify: (message: string) => notices.push(message),
          select: async (title: string, options: string[]) => {
            calls.push({ method: "select", args: [title, options] });
            return script.select?.(title, options);
          },
          confirm: async () => true,
          input: async () => undefined,
          editor: async () => undefined,
        },
      },
    };
  }

  async function launchAsker(name: string, task: string) {
    setEnv("FAKE_ASK_TITLE", QUESTION_TITLE);
    setEnv("FAKE_ASK_OPTIONS", JSON.stringify(QUESTION_OPTIONS));
    await tools.get("subagent").execute("call-ask", { agent: "scout", name, task }, undefined, undefined, ctx);
    return waitFor(() => needsInput(name)[0]?.data, 10_000, `${name} question`);
  }

  it("announces a blocking question verbatim and shows needs_input without opening a dialog", async () => {
    const question = await launchAsker("asker", "ASK now");
    assert.equal(question.question, QUESTION_TITLE);
    assert.deepEqual(question.options, QUESTION_OPTIONS);
    assert.equal(question.kind, "select");

    const running = [...testApi.runningSubagents.values()].find((r: any) => r.name === "asker");
    const snapshot = classifyStatus(running.statusState, Date.now());
    assert.equal(snapshot.kind, "needs_input");
    assert.equal(testApi.formatWidgetRightLabel(snapshot), ` asks: ${"Which database? keep this spacing"} `);

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(dialogCalls, [], "a pending input never opens a dialog by itself");

    // leave it pending for the next test
  });

  it("/answer shows the exact title and options; the answer reaches the same process and session", async () => {
    const [question] = needsInput("asker").map((e) => e.data);
    const startsBefore = startsFor("asker").length;
    const human = answeringCtx({ select: (_title, options) => options[1] });

    await commands.get("answer").handler("asker", human.ctx);

    assert.equal(human.calls.length, 1);
    assert.equal(human.calls[0].args[0], QUESTION_TITLE);
    assert.deepEqual(human.calls[0].args[1].slice(0, QUESTION_OPTIONS.length), QUESTION_OPTIONS);
    assert.match(human.calls[0].args[1].at(-1), /^✗ Decline/);
    assert.deepEqual(human.notices, ['Answered "asker".']);

    const delivered = await waitFor(() => resultsFor("asker")[0], 15_000, "asker result");
    assert.match(delivered.message.content, /answer: sqlite/);
    assert.equal(startsFor("asker").length, startsBefore, "no new process");
    assert.equal(resolved(question.id).length, 1);
  });

  it("cancelling the dialog keeps the question pending; /answer --decline sends cancelled", async () => {
    const question = await launchAsker("asker2", "ASK later");
    const cancelled = answeringCtx({ select: () => undefined });
    await commands.get("answer").handler("asker2", cancelled.ctx);
    assert.equal(resolved(question.id).length, 0, "still pending");

    const read = await tools.get("subagent_answer").execute("call-r", { name: "asker2" });
    assert.match(read.content[0].text, /Which {3}database\?\n {2}keep this spacing/);
    assert.match(read.content[0].text, /1\. postgres\n\(the default\)/);

    const declined = answeringCtx({});
    await commands.get("answer").handler("--decline asker2", declined.ctx);
    const delivered = await waitFor(() => resultsFor("asker2")[0], 15_000, "asker2 result");
    assert.match(delivered.message.content, /answer: \(cancelled\)/);
  });

  it("subagent_answer rejects an option that was not offered and accepts an exact one", async () => {
    await launchAsker("asker3", "ASK tool");
    const wrong = await tools.get("subagent_answer").execute("call-w", { name: "asker3", answer: "mongodb" });
    assert.equal(wrong.details.error, "invalid answer");
    assert.equal(needsInput("asker3").length, 1);

    const ok = await tools.get("subagent_answer").execute("call-o", { name: "asker3", answer: "sqlite" });
    assert.equal(ok.details.answered, true);
    const delivered = await waitFor(() => resultsFor("asker3")[0], 15_000, "asker3 result");
    assert.match(delivered.message.content, /answer: sqlite/);

    const none = await tools.get("subagent_answer").execute("call-n", { name: "asker3", answer: "sqlite" });
    assert.equal(none.details.error, "no pending input");
  });

  it("two simultaneous questions queue oldest first", async () => {
    await launchAsker("qa", "ASK one");
    await launchAsker("qb", "ASK two");
    const human = answeringCtx({ select: (_title, labels) => labels[0] });

    await commands.get("answer").handler("", human.ctx);

    // First dialog is the queue picker, oldest first; second is the chosen question.
    assert.match(human.calls[0].args[1][0], /^1\. qa — /);
    assert.match(human.calls[0].args[1][1], /^2\. qb — /);
    assert.equal(human.calls[1].args[0], QUESTION_TITLE);

    await waitFor(() => resultsFor("qa")[0], 15_000, "qa result");
    await tools.get("subagent_answer").execute("call-qb", { name: "qb", answer: "postgres\n(the default)" });
    await waitFor(() => resultsFor("qb")[0], 15_000, "qb result");
  });

  it("a child that asks two questions in a row has them answered one after the other", async () => {
    await launchAsker("twice", "ASK2 please");
    await tools.get("subagent_answer").execute("c1", { name: "twice", answer: "sqlite" });
    const second = await waitFor(() => needsInput("twice")[1]?.data, 10_000, "second question");
    assert.equal(second.question, `${QUESTION_TITLE} (second)`);
    await tools.get("subagent_answer").execute("c2", { name: "twice", answer: "  mysql  " });
    const delivered = await waitFor(() => resultsFor("twice")[0], 15_000, "twice result");
    assert.match(delivered.message.content, /answer: sqlite \/   mysql  /);
  });

  it("the rpc child's allowlist always gets ask_user_question (unless no-ask), never duplicated", async () => {
    const swapped = testApi.withRpcControlTools({ toolAllowlist: "read,ask_user_question" });
    assert.equal(swapped.toolAllowlist, "read,ask_user_question,report_progress", "no duplicate");
    assert.equal(testApi.withRpcControlTools({ toolAllowlist: "read,bash" }).toolAllowlist, "read,bash,ask_user_question,report_progress");
    assert.equal(testApi.withRpcControlTools({ toolAllowlist: "read", noAsk: true }).toolAllowlist, "read,report_progress", "no-ask opts out of ask_user_question only");
    assert.equal(testApi.withRpcControlTools({ toolAllowlist: null }).toolAllowlist, null);
  });
});
