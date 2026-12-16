/** Stale-extension alert: stamp of the files, warning once, launch line. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STALE_MESSAGE, computeStamp, createStaleWatch } from "../pi-extension/subagents/stale.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "stale-"));
  const src = join(dir, "src");
  mkdirSync(src);
  writeFileSync(join(src, "a.ts"), "a");
  writeFileSync(join(src, "notes.md"), "ignored");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }));
  const touch = (file: string, seconds: number) => utimesSync(join(src, file), seconds, seconds);
  touch("a.ts", 1000);
  return { dir, src, pkg: join(dir, "package.json"), touch, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("stamp", () => {
  it("is version plus the newest .ts mtime; non-.ts files are ignored; never throws", () => {
    const f = fixture();
    try {
      assert.equal(computeStamp(f.src, f.pkg), "1.0.0@1000000");
      f.touch("notes.md", 5000);
      assert.equal(computeStamp(f.src, f.pkg), "1.0.0@1000000");
      writeFileSync(join(f.src, "b.ts"), "b");
      f.touch("b.ts", 2000);
      assert.equal(computeStamp(f.src, f.pkg), "1.0.0@2000000");
      assert.equal(computeStamp(join(f.dir, "missing"), join(f.dir, "none.json")), "?@0");
    } finally {
      f.clean();
    }
  });
});

describe("watch", () => {
  it("is silent until the files change, then warns with both stamps; reverting clears it", () => {
    const f = fixture();
    try {
      const watch = createStaleWatch(() => computeStamp(f.src, f.pkg));
      assert.equal(watch.check(), undefined);
      f.touch("a.ts", 3000);
      const warning = watch.check();
      assert.ok(warning?.startsWith(STALE_MESSAGE));
      assert.match(warning!, /loaded 1\.0\.0@1000000, on disk 1\.0\.0@3000000/);
      f.touch("a.ts", 1000);
      assert.equal(watch.check(), undefined);
      writeFileSync(f.pkg, JSON.stringify({ version: "1.1.0" }));
      assert.match(watch.check()!, /on disk 1\.1\.0@/);
    } finally {
      f.clean();
    }
  });

  it("throttled checks reuse the last answer instead of touching the disk", () => {
    let calls = 0;
    let stamp = "v1";
    let clock = 0;
    const watch = createStaleWatch(() => (calls++, stamp), () => clock);
    assert.equal(calls, 1, "baseline");
    watch.check(1000);
    stamp = "v2";
    clock = 500;
    assert.equal(watch.check(1000), undefined, "within the interval: cached");
    assert.equal(calls, 2);
    clock = 1500;
    assert.match(watch.check(1000)!, /on disk v2/);
    assert.equal(watch.check(), watch.check(), "an unthrottled check always reads");
  });
});

describe("in the extension", () => {
  it("a spawn warns once in the parent and writes STALE on the child's launch line", async () => {
    const root = mkdtempSync(join(tmpdir(), "stale-ext-"));
    const saved = { dir: process.env.PI_CODING_AGENT_DIR, path: process.env.PATH, backend: process.env.PI_SUBAGENT_BACKEND };
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "pi"), "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
      mkdirSync(join(root, "global", "agents"), { recursive: true });
      writeFileSync(join(root, "global", "agents", "tester.md"), "---\nname: tester\ndescription: t\ntools: read\nauto-exit: true\n---\n\nT.\n");
      mkdirSync(join(root, "sessions"), { recursive: true });
      mkdirSync(join(root, "project"));
      process.env.PI_CODING_AGENT_DIR = join(root, "global");
      process.env.PATH = `${bin}:${process.env.PATH}`;
      const mod: any = await import("../pi-extension/subagents/index.ts");
      const api = mod.__test__;
      const tools = new Map<string, any>();
      const handlers = new Map<string, any[]>();
      mod.default({
        on: (e: string, h: any) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand() {},
        registerMessageRenderer() {},
        registerShortcut() {},
        sendUserMessage() {},
        sendMessage() {},
        getAllTools: () => [],
        getActiveTools: () => [],
        setActiveTools() {},
        events: { emit() {}, on: () => () => undefined },
      });
      const notices: string[] = [];
      const ctx: any = {
        cwd: join(root, "project"),
        hasUI: true,
        mode: "tui",
        ui: { notify: (m: string) => notices.push(m), setWidget() {}, setStatus() {}, select: async () => undefined, confirm: async () => false, input: async () => undefined, editor: async () => undefined },
        sessionManager: { getSessionFile: () => join(root, "sessions", "parent.jsonl"), getSessionId: () => "p1", getSessionDir: () => join(root, "sessions") },
      };
      process.env.PI_SUBAGENT_BACKEND = "ghostty";
      for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
      for (const h of handlers.get("session_start") ?? []) await h({}, ctx);
      assert.equal(notices.filter((n) => /ghostty support was removed/.test(n)).length, 1, "the backend notice shows once per process");

      let changed = false;
      api.resetStaleWatch(createStaleWatch(() => (changed ? "v2" : "v1")));
      const spawn = (name: string) => tools.get("subagent").execute("c", { agent: "tester", name, task: "x" }, undefined, undefined, ctx);
      await spawn("fresh");
      assert.equal(notices.filter((n) => n.startsWith(STALE_MESSAGE)).length, 0);
      changed = true;
      await spawn("old1");
      await spawn("old2");
      assert.equal(notices.filter((n) => n.startsWith(STALE_MESSAGE)).length, 1, "one warning per change, not per spawn");
      const logs = join(root, "sessions", "artifacts", "p1", "subagent-logs");
      const read = (prefix: string) => readFileSync(join(logs, readdirSync(logs).find((f) => f.startsWith(prefix))!), "utf8");
      assert.ok(!read("fresh").includes("STALE"));
      assert.match(read("old1"), /\[subagent launch\] STALE: installed interactive-subagents changed/);
      for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
    } finally {
      for (const [k, v] of Object.entries({ PI_CODING_AGENT_DIR: saved.dir, PATH: saved.path, PI_SUBAGENT_BACKEND: saved.backend })) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
