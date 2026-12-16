import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate config before the extension resolves ~ (os.homedir reads $HOME).
const home = mkdtempSync(join(tmpdir(), "hf-home-"));
process.env.HOME = home;
const { default: handsfree } = await import("../index.ts");

function load() {
	const handlers = new Map<string, ((e: any, c: any) => any)[]>();
	const commands = new Map<string, any>();
	const shortcuts: string[] = [];
	const sentMessages: string[] = [];
	const pi: any = {
		on: (ev: string, h: any) => void (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(h),
		registerCommand: (n: string, o: any) => void commands.set(n, o),
		registerShortcut: (k: string) => void shortcuts.push(k),
		registerFlag: () => {},
		registerTool: () => {},
		sendUserMessage: (t: string) => void sentMessages.push(t),
	};
	const notes: string[] = [];
	const status: Record<string, string | undefined> = {};
	const ctx: any = {
		isIdle: () => true,
		ui: {
			notify: (m: string) => void notes.push(m),
			setStatus: (k: string, t: string | undefined) => void (status[k] = t),
			pasteToEditor: () => {},
		},
	};
	handsfree(pi);
	const emit = async (ev: string, e: any = {}) => {
		const results: any[] = [];
		for (const h of handlers.get(ev) ?? []) results.push(await h({ type: ev, ...e }, ctx));
		return results;
	};
	const run = (args: string) => commands.get("handsfree").handler(args, ctx);
	return { commands, shortcuts, notes, status, emit, run, sentMessages, ctx };
}

test("registers only /handsfree and /say, no shortcuts (no collisions with rpiv-voice's /voice)", () => {
	const t = load();
	assert.deepEqual([...t.commands.keys()], ["handsfree", "say"]);
	assert.deepEqual(t.shortcuts, []);
});

test("/handsfree on|status|off end to end against the sim adapters", async () => {
	const t = load();
	await t.emit("session_start");
	await t.run("status");
	assert.match(t.notes.at(-1)!, /handsfree: disabled.*adapter: sim/);
	assert.equal(t.status.handsfree, undefined);

	await t.run("on");
	assert.equal(t.status.handsfree, "🎙 idle");
	assert.match(t.notes.at(-1)!, /handsfree: idle/);

	await t.run("sim press");
	assert.equal(t.status.handsfree, "🎙 listening");
	await t.run("sim say hello pi");
	assert.deepEqual(t.sentMessages, ["hello pi"]);
	assert.equal(t.status.handsfree, "🎙 sent");

	await t.emit("agent_start");
	assert.equal(t.status.handsfree, "🎙 thinking");
	await t.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "Done." }] }] });
	assert.equal(t.status.handsfree, "🎙 speaking");
	assert.ok(t.notes.some((n) => n.includes("🔊 Done.")));
	await t.run("sim finish");
	assert.equal(t.status.handsfree, "🎙 idle");

	await t.run("sim press");
	await t.run("off");
	assert.equal(t.status.handsfree, undefined);
	assert.equal(JSON.parse(readFileSync(join(home, ".config/handsfree/handsfree.json"), "utf8")).enabled, false);
	await t.emit("session_shutdown");
});

test("sim is refused while disabled; unknown subcommand warns", async () => {
	const t = load();
	await t.emit("session_start");
	await t.run("sim press");
	assert.match(t.notes.at(-1)!, /off/);
	await t.run("frobnicate");
	assert.match(t.notes.at(-1)!, /unknown subcommand/);
	await t.emit("session_shutdown");
});

test("/handsfree key: shows, sets, persists; refuses typing keys and bad input; send auto|paste persists", async () => {
	const t = load();
	await t.emit("session_start");
	const cfg = () => JSON.parse(readFileSync(join(home, ".config/handsfree/handsfree.json"), "utf8"));
	await t.run("key");
	assert.match(t.notes.at(-1)!, /toggle key is f9/);
	await t.run("key Ctrl+T");
	assert.match(t.notes.at(-1)!, /now ctrl\+t/);
	assert.equal(cfg().toggleKey, "ctrl+t");
	await t.run("key a");
	assert.match(t.notes.at(-1)!, /key not changed.*typing/);
	await t.run("key banana");
	assert.match(t.notes.at(-1)!, /key not changed.*not a valid key/);
	assert.equal(cfg().toggleKey, "ctrl+t", "refused changes are not persisted");
	await t.run("status");
	assert.match(t.notes.at(-1)!, /key: ctrl\+t/);

	await t.run("send paste");
	assert.equal(cfg().autoSend, false);
	await t.run("send");
	assert.match(t.notes.at(-1)!, /paste into the editor/);
	await t.run("send auto");
	assert.equal(cfg().autoSend, true);
	await t.run("send sometimes");
	assert.match(t.notes.at(-1)!, /unknown subcommand/);
	await t.run("key f9");
	await t.emit("session_shutdown");
});

test("desktop adapters are used when pi offers the terminal-input hook; hook is removed on shutdown", async () => {
	const handlers = new Map<string, ((e: any, c: any) => any)[]>();
	const commands = new Map<string, any>();
	const pi: any = {
		on: (ev: string, h: any) => void (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(h),
		registerCommand: (n: string, o: any) => void commands.set(n, o),
		registerShortcut: () => assert.fail("must not register shortcuts"),
		sendUserMessage: () => {},
		events: {
			on: (ch: string, h: any) => {
				(bus.get(ch) ?? bus.set(ch, new Set()).get(ch)!).add(h);
				return () => void bus.get(ch)!.delete(h);
			},
		},
	};
	const bus = new Map<string, Set<(p: unknown) => void>>();
	const notes: string[] = [];
	let hooks = 0;
	let removed = 0;
	const ctx: any = {
		isIdle: () => true,
		ui: {
			notify: (m: string) => void notes.push(m),
			setStatus: () => {},
			pasteToEditor: () => {},
			onTerminalInput: () => {
				hooks++;
				return () => void removed++;
			},
		},
	};
	handsfree(pi);
	for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
	assert.equal(hooks, 1);
	assert.equal(bus.get("rpiv:ask-user:prompt")?.size, 1, "listens for rpiv-ask-user-question prompts");
	assert.equal(bus.get("rpiv:ask-user:blocked")?.size, 1);
	await commands.get("handsfree").handler("status", ctx);
	assert.match(notes.at(-1)!, /adapter: desktop/);
	await commands.get("handsfree").handler("sim press", ctx);
	assert.match(notes.at(-1)!, /off|unavailable/);
	await commands.get("handsfree").handler("on", ctx);
	await commands.get("handsfree").handler("sim press", ctx);
	assert.match(notes.at(-1)!, /unavailable with the desktop adapters/);
	for (const h of handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, ctx);
	assert.equal(removed, 1);
	assert.equal(bus.get("rpiv:ask-user:prompt")?.size, 0, "event listeners are removed on shutdown");
	assert.equal(bus.get("rpiv:ask-user:blocked")?.size, 0);
});

const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const REPLY = "I renamed the helper. All tests pass.\n\n```ts\nconst a = 1;\n```";

test("/handsfree mode persists to config and changes the planned speech", async () => {
	const t = load();
	await t.emit("session_start");
	await t.run("on");

	const speak = async (text: string) => {
		await t.emit("agent_start");
		await t.emit("agent_end", { messages: [assistant(text)] });
		await t.run("status");
		const status = t.notes.at(-1)!;
		await t.run("sim finish");
		return status;
	};

	assert.match(await speak(REPLY), /last plan: \[en, 2 chunks\] I renamed the helper\. \| All tests pass\. And one more line of code\./);

	await t.run("mode full");
	assert.match(t.notes.at(-1)!, /mode full/);
	assert.equal(JSON.parse(readFileSync(join(home, ".config/handsfree/handsfree.json"), "utf8")).mode, "full");
	assert.match(await speak(REPLY), /\[en, 2 chunks\] I renamed the helper\. \| All tests pass\.$/);

	await t.run("mode off");
	await t.emit("agent_start");
	await t.emit("agent_end", { messages: [assistant(REPLY)] });
	assert.match(t.status.handsfree ?? "", / idle$/, "mode off: nothing is spoken");

	await t.run("mode");
	assert.match(t.notes.at(-1)!, /mode off/);
	await t.run("mode loud");
	assert.match(t.notes.at(-1)!, /unknown subcommand/);
	await t.run("mode summary");
	await t.emit("session_shutdown");
});

test("model-written <spoken> line: instruction injected in summary mode, line stripped on screen and spoken", async () => {
	const t = load();
	await t.emit("session_start");
	await t.run("on");

	const options = { promptGuidelines: [] as string[] };
	await t.emit("before_agent_start", { systemPromptOptions: options });
	await t.emit("before_agent_start", { systemPromptOptions: options });
	assert.equal(options.promptGuidelines.length, 1, "injected once");
	assert.match(options.promptGuidelines[0]!, /<spoken>/);

	await t.emit("agent_start");
	const msg = assistant(`${REPLY}\n<spoken>Renamed it, tests pass.</spoken>`);
	const [res] = await t.emit("message_end", { message: msg });
	assert.deepEqual(res.message.content, [{ type: "text", text: REPLY }]);
	await t.emit("agent_end", { messages: [res.message] });
	await t.run("status");
	assert.match(t.notes.at(-1)!, /last plan: \[en, 1 chunk\] Renamed it, tests pass\./);
	await t.run("sim finish");

	// Next reply has no line: rule-based fallback (the line must not leak across replies).
	await t.emit("agent_start");
	await t.emit("agent_end", { messages: [assistant(REPLY)] });
	await t.run("status");
	assert.match(t.notes.at(-1)!, /I renamed the helper\./);
	await t.run("sim finish");

	await t.run("mode full");
	const full = { promptGuidelines: [] as string[] };
	await t.emit("before_agent_start", { systemPromptOptions: full });
	assert.equal(full.promptGuidelines.length, 0, "no instruction outside summary mode");
	await t.run("mode summary");
	await t.emit("session_shutdown");
});

// ---- ticket 09: /handsfree lang and voice <lang> <id> (temp HOME above: the user's config is never touched)
const saved = () => JSON.parse(readFileSync(join(home, ".config", "handsfree", "handsfree.json"), "utf8"));

test("/handsfree lang persists, auto is the default, invalid values are refused", async () => {
	const t = load();
	await t.emit("session_start");
	await t.run("lang");
	assert.match(t.notes.at(-1)!, /language auto/);
	await t.run("lang fr");
	assert.match(t.notes.at(-1)!, /language fr/);
	assert.equal(saved().language, "fr");
	await t.run("lang klingon");
	assert.match(t.notes.at(-1)!, /auto, en, fr, de, ja/);
	assert.equal(saved().language, "fr");
	await t.run("lang auto");
	assert.equal(saved().language, "auto");
	// a later session reads it back
	await t.run("lang ja");
	const t2 = load();
	await t2.emit("session_start");
	await t2.run("lang");
	assert.match(t2.notes.at(-1)!, /language ja/);
	await t2.run("lang auto");
});

test("/handsfree voice <lang> <id> sets one language; bare id sets all; both persist", async () => {
	const t = load();
	await t.emit("session_start");
	await t.run("voice fr 2");
	assert.deepEqual(saved().voices, { en: 6, fr: 2, de: 6, ja: 6 });
	await t.run("voice ja 9");
	assert.deepEqual(saved().voices, { en: 6, fr: 2, de: 6, ja: 9 });
	await t.run("voice fr");
	assert.match(t.notes.at(-1)!, /fr voice 2/);
	await t.run("voice");
	assert.match(t.notes.at(-1)!, /en 6, fr 2, de 6, ja 9/);
	await t.run("voice fr 11");
	assert.match(t.notes.at(-1)!, /0-9/);
	assert.equal(saved().voices.fr, 2);
	await t.run("voice 4");
	assert.deepEqual(saved().voices, { en: 4, fr: 4, de: 4, ja: 4 });
	await t.run("voice 6");
});

// ---- ticket 10: /handsfree provider ... with the desktop adapters (temp HOME: no models installed, nothing downloaded)

test("/handsfree provider <lang> <name>: validates against the live providers, persists, warns when the model is missing; auto clears; provider voice", async () => {
	const handlers = new Map<string, ((e: any, c: any) => any)[]>();
	const commands = new Map<string, any>();
	const pi: any = {
		on: (ev: string, h: any) => void (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(h),
		registerCommand: (n: string, o: any) => void commands.set(n, o),
		registerShortcut: () => {},
		sendUserMessage: () => {},
	};
	const notes: { m: string; level?: string }[] = [];
	const ctx: any = {
		isIdle: () => true,
		ui: { notify: (m: string, level?: string) => void notes.push({ m, level }), setStatus: () => {}, pasteToEditor: () => {}, onTerminalInput: () => () => {} },
	};
	handsfree(pi);
	for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
	const run = (a: string) => commands.get("handsfree").handler(a, ctx);
	const last = () => notes.at(-1)!;
	const file = () => JSON.parse(readFileSync(join(home, ".config", "handsfree", "handsfree.json"), "utf8"));

	await run("provider");
	assert.match(last().m, /fr: auto \[supertonic-3 \(model missing\), piper-fr \(model missing\)\]/);
	assert.match(last().m, /ja: auto \[supertonic-3 \(model missing\), kokoro-ja \(model missing\)\]/);
	await run("provider fr piper");
	assert.deepEqual(file().providers, { fr: "piper-fr" });
	assert.equal(last().level, "warning");
	assert.match(last().m, /model is missing: Supertonic is used until you run \/handsfree download piper-fr/);
	await run("provider ja piper");
	assert.match(last().m, /no provider "piper" for ja/);
	assert.deepEqual(file().providers, { fr: "piper-fr" }, "unchanged");
	await run("provider de kokoro");
	assert.match(last().m, /no provider "kokoro" for de/);
	await run("provider ja kokoro-ja");
	assert.deepEqual(file().providers, { fr: "piper-fr", ja: "kokoro-ja" });
	await run("provider voice kokoro-ja jm_kumo");
	assert.deepEqual(file().providerVoices, { "kokoro-ja": "jm_kumo" });
	await run("provider voice kokoro-ja 99");
	assert.match(last().m, /must be 0-53/);
	await run("provider voice piper-fr 0");
	assert.deepEqual(file().providerVoices, { "kokoro-ja": "jm_kumo", "piper-fr": 0 });
	await run("provider voice supertonic-3 3");
	assert.match(last().m, /provider voices apply to piper-fr, piper-de, kokoro-ja/);
	await run("voice fr 3");
	assert.match(last().m, /fr is currently spoken by piper-fr, which ignores Supertonic voice numbers/);
	await run("provider fr auto");
	assert.deepEqual(file().providers, { ja: "kokoro-ja" });
	await run("provider voice kokoro-ja auto");
	assert.deepEqual(file().providerVoices, { "piper-fr": 0 });
	await run("status");
	assert.match(last().m, /providers: ja kokoro-ja/);
	await run("download nope-xx");
	assert.match(last().m, /unknown model "nope-xx"/);
	for (const h of handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, ctx);
});

// ---- ticket 11: /say (sim adapters: no audio; temp HOME)

test("/say reads the last reply in full, shows progress in its own footer slot, /say stop cancels", async () => {
	const t = load();
	await t.emit("session_start");
	const run = (a: string) => t.commands.get("say").handler(a, t.ctx);
	await run("");
	assert.match(t.notes.at(-1)!, /no assistant reply to read yet/);
	await t.run("mode off"); // the loop stays silent: only /say speaks
	await t.emit("agent_start");
	await t.emit("agent_end", { messages: [assistant("I renamed the helper. All tests pass. Nothing else changed.\n\n```ts\nconst a = 1;\n```")] });
	await run("");
	assert.match(t.notes.at(-2)!, /🔊 I renamed the helper\. All tests pass\. Nothing else changed\.$/, "the full cleaned reply, not the summary");
	assert.match(t.notes.at(-1)!, /reading the last reply \(\d+ chunks?, \d+ characters\); stop with the F9 key or \/say stop/);
	assert.match(t.status["handsfree-say"] ?? "", /reading the last reply: 0\/\d+/);
	await run("");
	assert.match(t.notes.at(-1)!, /already reading the last reply/);
	await run("stop");
	assert.match(t.notes.at(-1)!, /stopped reading the last reply/);
	assert.equal(t.status["handsfree-say"], undefined);
	await run("stop");
	assert.match(t.notes.at(-1)!, /nothing is being read/);
	await t.run("mode summary");
	await t.emit("session_shutdown");
});

test("/say <file>: reads it; refuses missing, huge-looking binary, existing --wav targets, bad usage; --wav needs the desktop adapters", async () => {
	const t = load();
	await t.emit("session_start");
	const run = (a: string) => t.commands.get("say").handler(a, t.ctx);
	const dir = mkdtempSync(join(tmpdir(), "hf-say-"));
	const file = join(dir, "notes.md");
	writeFileSync(file, "# Title\n\nFirst paragraph here. Second sentence follows.\n\n```js\nconst x = 1;\n```\n");
	await run(`"${file}"`);
	assert.match(t.notes.at(-2)!, /First paragraph here\. Second sentence follows\./);
	assert.doesNotMatch(t.notes.at(-2)!, /const x/);
	await run("stop");
	await run(join(dir, "missing.md"));
	assert.match(t.notes.at(-1)!, /cannot read/);
	writeFileSync(join(dir, "bin.dat"), Buffer.from([65, 0, 66]));
	await run(join(dir, "bin.dat"));
	assert.match(t.notes.at(-1)!, /looks binary/);
	// changed: the "already exists" refusal moved from an existsSync pre-check (racy) into the O_EXCL open of the WAV
	// writer (see wav-writer.test.ts and the longform test); the sim adapters here have no WAV writer.
	await run(`"${file}" --wav "${join(dir, "nodir", "o.wav")}"`);
	assert.match(t.notes.at(-1)!, /does not exist/);
	await run(`"${file}" --wav "${join(dir, "o.wav")}"`);
	assert.match(t.notes.at(-1)!, /WAV output is not available here/);
	await run("--bogus");
	assert.match(t.notes.at(-1)!, /unknown option --bogus. Usage: \/say/);
	await t.emit("session_shutdown");
});

test("the toggle key cancels a long read instead of opening the mic; a spoken reply takes over with one notice", async () => {
	const t = load();
	await t.emit("session_start");
	await t.run("on");
	await t.run("mode summary");
	await t.emit("agent_start");
	await t.emit("agent_end", { messages: [assistant(REPLY)] });
	await t.run("sim finish");
	const run = (a: string) => t.commands.get("say").handler(a, t.ctx);
	await run("");
	assert.ok(t.status["handsfree-say"]);
	await t.run("sim press");
	assert.ok(t.notes.some((n) => /stopped reading the last reply/.test(n)));
	assert.equal(t.status["handsfree-say"], undefined);
	assert.equal(t.status.handsfree, "🎙 idle", "the press was the cancel, not push-to-talk");
	await run("");
	await t.emit("agent_start");
	await run("");
	assert.match(t.notes.at(-1)!, /needs the voice loop to be idle \(it is thinking\)/);
	await t.emit("agent_end", { messages: [assistant("Done. Everything works.")] });
	assert.ok(t.notes.some((n) => /a spoken reply took over/.test(n)));
	assert.equal(t.status["handsfree-say"], undefined);
	assert.equal(t.status.handsfree, "🎙 speaking");
	await t.emit("session_shutdown");
});

// ---- ticket 13: voice list/sample, first-run download offer (desktop adapters, temp HOME: no models, nothing downloaded)

test("/handsfree voice list; /handsfree on with missing models offers the download (never silent, never automatic)", async () => {
	const handlers = new Map<string, ((e: any, c: any) => any)[]>();
	const commands = new Map<string, any>();
	const pi: any = {
		on: (ev: string, h: any) => void (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(h),
		registerCommand: (n: string, o: any) => void commands.set(n, o),
		registerShortcut: () => {},
		sendUserMessage: () => {},
	};
	const notes: { m: string; level?: string }[] = [];
	const confirms: string[] = [];
	const ctx: any = {
		isIdle: () => true,
		ui: {
			notify: (m: string, level?: string) => void notes.push({ m, level }),
			setStatus: () => {},
			pasteToEditor: () => {},
			onTerminalInput: () => () => {},
			confirm: async (_t: string, msg: string) => (confirms.push(msg), false),
		},
	};
	handsfree(pi);
	for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
	const run = (a: string) => commands.get("handsfree").handler(a, ctx);
	await run("voice list");
	assert.match(notes.at(-1)!.m, /Supertonic voices 0 \| 1 \| 2 \| 3 .*6 \(current: en,de,ja\)/);
	assert.match(notes.at(-1)!.m, /voice sample/);
	await run("on");
	assert.equal(confirms.length, 1);
	assert.match(confirms[0]!, /Whisper base\), 198 MB \+ text-to-speech \(Supertonic 3\), 123 MB.*MIT.*OpenRAIL/);
	assert.match(notes.at(-1)!.m, /voice models missing .*\/handsfree download$/);
	assert.equal(notes.at(-1)!.level, "warning");
	for (const h of handlers.get("session_shutdown") ?? []) await h({ type: "session_shutdown" }, ctx);
});

// ---- ticket 14: Android bridge selected by the companion spawn env

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
	const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
	Object.assign(process.env, vars);
	try {
		return await fn();
	} finally {
		for (const [k, v] of Object.entries(old)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}
const waitFor = async (pred: () => boolean, ms = 2000): Promise<void> => {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 5));
	}
};

test("HANDSFREE_BRIDGE_SOCKET/TOKEN select the Android adapters: phone PTT drives the loop, speech goes to the phone", async () => {
	const { createFakeCompanion } = await import("../scripts/fake-companion.ts");
	const dir = mkdtempSync(join(tmpdir(), "hf-idx-"));
	const path = join(dir, "hf.sock");
	const companion = createFakeCompanion({ token: "tkn" });
	await companion.listenUnix(path);
	await withEnv({ HANDSFREE_BRIDGE_SOCKET: path, HANDSFREE_BRIDGE_TOKEN: "tkn" }, async () => {
		const t = load();
		await t.emit("session_start");
		await waitFor(() => companion.connected());
		await t.run("on");
		await t.run("status");
		assert.match(t.notes.at(-1)!, /adapter: android.*phone bridge: connected/);
		await waitFor(() => companion.status?.phase === "idle");

		companion.trigger.press();
		await waitFor(() => t.status.handsfree === "🎙 listening");
		companion.listener.say("hello from the phone", "en");
		await waitFor(() => t.sentMessages.length === 1);
		assert.deepEqual(t.sentMessages, ["hello from the phone"]);

		await t.emit("agent_start");
		await t.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "Done." }] }] });
		await waitFor(() => companion.speaker.jobs.length === 1);
		assert.equal(companion.speaker.last.chunks[0]!.text, "Done.");
		companion.speaker.finish();
		await waitFor(() => t.status.handsfree === "🎙 idle");
		await waitFor(() => companion.status?.phase === "idle");
		await t.emit("session_shutdown");
	});
	await companion.close();
	rmSync(dir, { recursive: true, force: true });
});

test("Android requested without a token: one error, falls back to the sim adapters", async () => {
	await withEnv({ HANDSFREE_ADAPTER: "android", HANDSFREE_BRIDGE_SOCKET: "/nonexistent/hf.sock" }, async () => {
		delete process.env.HANDSFREE_BRIDGE_TOKEN;
		const t = load();
		await t.emit("session_start");
		await t.run("status");
		assert.ok(t.notes.some((n) => /HANDSFREE_BRIDGE_TOKEN is not set/.test(n)));
		assert.match(t.notes.at(-1)!, /adapter: sim/);
		await t.emit("session_shutdown");
	});
});
