/** `toolExposure`: direct (default) or deferred, from the environment or config.json. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveToolExposure } from "../pi-extension/subagents/tool-exposure.ts";

describe("resolveToolExposure", () => {
  const dir = mkdtempSync(join(tmpdir(), "exposure-"));
  const config = (value: unknown) => {
    const path = join(dir, `c-${Math.random().toString(16).slice(2)}.json`);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("defaults to direct without a config file or key", () => {
    assert.equal(resolveToolExposure({}, join(dir, "missing.json")), "direct");
    assert.equal(resolveToolExposure({}, config({})), "direct");
  });

  it("reads deferred from config.json", () => {
    assert.equal(resolveToolExposure({}, config({ toolExposure: "deferred" })), "deferred");
  });

  it("the environment wins over config.json", () => {
    assert.equal(resolveToolExposure({ PI_SUBAGENT_TOOL_EXPOSURE: "direct" }, config({ toolExposure: "deferred" })), "direct");
    assert.equal(resolveToolExposure({ PI_SUBAGENT_TOOL_EXPOSURE: "deferred" }, config({})), "deferred");
  });

  it("ignores an invalid value", () => {
    assert.equal(resolveToolExposure({}, config({ toolExposure: "hidden" })), "direct");
    assert.equal(resolveToolExposure({ PI_SUBAGENT_TOOL_EXPOSURE: "codemode" }, config({ toolExposure: "deferred" })), "deferred");
  });

  it("is always direct inside a subagent, whatever the setting", () => {
    assert.equal(resolveToolExposure({ PI_SUBAGENT_NAME: "kid", PI_SUBAGENT_TOOL_EXPOSURE: "deferred" }, config({ toolExposure: "deferred" })), "direct");
  });
});

describe("the extension's tool registrations", () => {
  const saved: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string | undefined) => {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  before(() => {
    setEnv("PI_SUBAGENT_NAME", undefined);
  });
  after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function registered(exposure: string | undefined) {
    setEnv("PI_SUBAGENT_TOOL_EXPOSURE", exposure);
    const { default: extension } = await import("../pi-extension/subagents/index.ts");
    const tools = new Map<string, any>();
    extension({
      on() {},
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand() {},
      registerMessageRenderer() {},
      registerShortcut() {},
      sendUserMessage() {},
      sendMessage() {},
      getAllTools: () => [],
      events: { emit() {}, on: () => () => undefined },
    } as any);
    return tools;
  }

  const NAMES = ["subagent", "subagents_list", "subagent_message", "subagent_answer"];

  it("registers every tool without an exposure by default (direct)", async () => {
    const tools = await registered(undefined);
    assert.deepEqual([...tools.keys()].sort(), [...NAMES].sort());
    for (const tool of tools.values()) assert.equal(tool.exposure, undefined);
  });

  it("registers every tool as deferred, otherwise unchanged", async () => {
    const direct = await registered("direct");
    const tools = await registered("deferred");
    assert.deepEqual([...tools.keys()].sort(), [...NAMES].sort());
    for (const [name, tool] of tools) {
      assert.equal(tool.exposure, "deferred", name);
      assert.equal(tool.description, direct.get(name).description, `${name} keeps its description`);
      assert.equal(typeof tool.execute, "function");
    }
  });
});
