/** Loading the real tool of another extension without registering it twice, and the proxy tool registry. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRealTools } from "../pi-extension/subagents/real-tools.ts";
import { configureProxyTools, isProxyToolName, parseProxyEnv, proxyEntryPath, proxyToolsFor } from "../pi-extension/subagents/proxy.ts";

describe("loadRealTools", () => {
  const makePi = () => {
    const calls: string[] = [];
    const pi = {
      cwdLabel: "real",
      getActiveTools: function () {
        return ["read"];
      },
      registerTool: () => calls.push("registerTool(real)"),
      on: () => calls.push("on(real)"),
      registerCommand: () => calls.push("registerCommand(real)"),
      registerShortcut: () => calls.push("registerShortcut(real)"),
    };
    return { pi, calls };
  };

  it("records every tool the extension registers and drops all its other registrations", async () => {
    const { pi, calls } = makePi();
    let seen: string[] = [];
    const loaded = await loadRealTools(pi, "/ext/index.ts", async () => ({
      default: (api: any) => {
        api.on("session_start", () => {});
        api.registerCommand("x", {});
        api.registerShortcut("a", {});
        seen = api.getActiveTools();
        api.registerTool({ name: "t1", execute: async () => ({ content: [] }) });
        api.registerTool({ name: "t2", execute: async () => ({ content: [] }) });
      },
    }));
    assert.ok(loaded.ok);
    assert.deepEqual([...(loaded.ok ? loaded.tools.keys() : [])], ["t1", "t2"]);
    assert.deepEqual(calls, [], "nothing reached the real pi: no handler, command or tool was registered twice");
    assert.deepEqual(seen, ["read"], "read-only getters still work during setup");
  });

  it("awaits an async setup", async () => {
    const { pi } = makePi();
    const loaded = await loadRealTools(pi, "/ext/index.ts", async () => ({
      default: async (api: any) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        api.registerTool({ name: "late", execute: async () => ({}) });
      },
    }));
    assert.ok(loaded.ok && loaded.tools.has("late"));
  });

  it("reports why, never throws: import error, no default export, no tool", async () => {
    const { pi } = makePi();
    const boom = await loadRealTools(pi, "/ext/a.ts", async () => {
      throw new Error("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING");
    });
    assert.deepEqual(boom, { ok: false, reason: "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING" });
    const none = await loadRealTools(pi, "/ext/b.ts", async () => ({}));
    assert.match(none.ok ? "" : none.reason, /no default export/);
    const empty = await loadRealTools(pi, "/ext/c.ts", async () => ({ default: () => {} }));
    assert.match(empty.ok ? "" : empty.reason, /registered no tool/);
  });
});

describe("proxy tool registry", () => {
  it("defaults cover ask_user_question and review_findings; config.json proxyTools adds any other tool", () => {
    assert.deepEqual(proxyToolsFor("read, ask_user_question,review_findings,my_tool"), ["ask_user_question", "review_findings"]);
    const dir = mkdtempSync(join(tmpdir(), "proxy-cfg-"));
    try {
      const config = join(dir, "config.json");
      writeFileSync(config, JSON.stringify({ proxyTools: { my_tool: "extensions/my-tool/index.ts", "bad name": "x", num: 3 } }));
      configureProxyTools(config);
      assert.equal(isProxyToolName("my_tool"), true);
      assert.equal(isProxyToolName("bad name"), false);
      assert.equal(isProxyToolName("num"), false);
      assert.deepEqual(proxyToolsFor("read,my_tool"), ["my_tool"]);
      assert.equal(proxyEntryPath("my_tool", "/agent"), "/agent/extensions/my-tool/index.ts");
      assert.equal(proxyEntryPath("ask_user_question", "/agent"), "/agent/npm/node_modules/@juicesharp/rpiv-ask-user-question/index.ts");
      assert.equal(proxyEntryPath("read", "/agent"), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a child trusts the names its coordinator sent", () => {
    assert.deepEqual(parseProxyEnv("a, b,,c"), ["a", "b", "c"]);
    assert.deepEqual(parseProxyEnv(undefined), []);
  });
});
