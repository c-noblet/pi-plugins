/**
 * Shared test harness: the subagents extension loaded into a fake pi, with the
 * fake rpc child (test/integration/fake-rpc-child.mjs) standing in for `pi`.
 * `nested: true` makes this process an rpc subagent itself (a goal-runner).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_CHILD = join(dirname(fileURLToPath(import.meta.url)), "integration", "fake-rpc-child.mjs");

export async function waitFor<T>(probe: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A coordinator (or a nested subagent when `nested`) over the fake child. */
export function harness(nested: boolean) {
  const root = mkdtempSync(join(tmpdir(), "progress-"));
  const childLog = join(root, "fake-child.jsonl");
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
    setEnv("FAKE_RPC_LOG", childLog);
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

  const run = (tool: string, params: Record<string, unknown>) =>
    tools.get(tool).execute("c", params, undefined, undefined, ctx);
  const spawn = (name: string, task: string) =>
    tools.get("subagent").execute("c", { agent: "scout", name, task }, undefined, undefined, ctx);
  const resultFor = (name: string) => sent.find((m) => m.message.customType === "subagent_result" && m.message.details.name === name);

  return { start, stop, spawn, run, resultFor, sent, statuses, childLog, setEnv, api: () => testApi };
}

