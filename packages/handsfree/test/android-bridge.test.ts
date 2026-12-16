import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createController, type Controller } from "../core/controller.ts";
import { createAndroidAdapters, type AndroidAdapters } from "../adapters/android/index.ts";
import { checkSocketPath, connectUnix, memoryConnect, wrapSocket, type SocketCheckDeps } from "../adapters/android/link.ts";
import { createLineSplitter, ENV_SOCKET, ENV_TOKEN, MAX_LINE_BYTES, PROTOCOL, parseFromApp, parseLine } from "../adapters/android/protocol.ts";
import { chooseAdapter } from "../adapters/android/select.ts";
import { createFakeCompanion, type FakeCompanion } from "../scripts/fake-companion.ts";
import { FakeClock, FakeSurface } from "./fakes.ts";

interface Rig {
	clock: FakeClock;
	companion: FakeCompanion;
	android: AndroidAdapters;
	c: Controller;
	surface: FakeSurface;
	notes: string[];
	bridgeNotes: string[];
}

function memRig(): Rig {
	const clock = new FakeClock();
	const companion = createFakeCompanion({ token: "tok" });
	const surface = new FakeSurface();
	const bridgeNotes: string[] = [];
	const android = createAndroidAdapters({ clock, connect: memoryConnect(companion.acceptor), token: "tok", surface, notify: (m) => void bridgeNotes.push(m) });
	const notes: string[] = [];
	const c = createController({
		listener: android.listener,
		speaker: android.speaker,
		trigger: android.trigger,
		surface: android.surface,
		clock,
		sink: { send: () => {}, paste: () => {}, notify: (m) => void notes.push(m) },
		echoTailMs: 400,
	});
	return { clock, companion, android, c, surface, notes, bridgeNotes };
}

// ---------------------------------------------------------------- protocol

test("line splitter: UTF-8 split across chunks, CRLF, blank lines", () => {
	const got: string[] = [];
	const s = createLineSplitter((l) => got.push(l), () => assert.fail("overflow"));
	const bytes = Buffer.from('{"t":"x","v":"héllo 日本"}\r\n\n{"t":"y"}\n');
	s.push(bytes.subarray(0, 14)); // inside "é"
	s.push(bytes.subarray(14, 30));
	s.push(bytes.subarray(30));
	assert.deepEqual(got, ['{"t":"x","v":"héllo 日本"}', '{"t":"y"}']);
});

test("line splitter: an endless line is reported once and then ignored", () => {
	let overflows = 0;
	const lines: string[] = [];
	const s = createLineSplitter((l) => lines.push(l), () => overflows++);
	s.push(Buffer.alloc(MAX_LINE_BYTES + 1, 0x61));
	s.push(Buffer.from("\n{}\n"));
	assert.equal(overflows, 1);
	assert.deepEqual(lines, []);
});

test("parseFromApp validates, clamps and ignores unknown messages", () => {
	const p = (s: string) => {
		const o = parseLine(s);
		return o ? parseFromApp(o) : undefined;
	};
	assert.deepEqual(p('{"t":"ptt-toggle"}'), { t: "ptt-toggle" });
	assert.deepEqual(p('{"t":"level","level":7}'), { t: "level", level: 1 });
	assert.equal(p('{"t":"level","level":"loud"}'), undefined);
	assert.deepEqual(p('{"t":"transcript","text":"hi"}'), { t: "transcript", text: "hi", language: "en", confidence: 0 });
	assert.equal(p('{"t":"transcript"}'), undefined);
	assert.equal(p('{"t":"speak-finished","id":"1"}'), undefined);
	assert.equal(p('{"t":"from-the-future"}'), undefined);
	assert.equal(p("not json"), undefined);
	assert.equal(p("[1]"), undefined);
});

// ---------------------------------------------------------------- adapter selection

test("chooseAdapter: sim override, companion spawn env, missing token", () => {
	assert.deepEqual(chooseAdapter({}), { kind: "desktop" });
	assert.deepEqual(chooseAdapter({ HANDSFREE_ADAPTER: "sim", [ENV_SOCKET]: "/s", [ENV_TOKEN]: "t" }), { kind: "sim" });
	assert.deepEqual(chooseAdapter({ [ENV_SOCKET]: "/s", [ENV_TOKEN]: "t" }), { kind: "android", socket: "/s", token: "t" });
	assert.deepEqual(chooseAdapter({ HANDSFREE_ADAPTER: "android", [ENV_SOCKET]: "/s", [ENV_TOKEN]: "t" }), { kind: "android", socket: "/s", token: "t" });
	const noToken = chooseAdapter({ [ENV_SOCKET]: "/s" });
	assert.equal(noToken.kind, "android-misconfigured");
	assert.match((noToken as { message: string }).message, /HANDSFREE_BRIDGE_TOKEN/);
	assert.equal(chooseAdapter({ HANDSFREE_ADAPTER: "android" }).kind, "android-misconfigured");
	assert.deepEqual(chooseAdapter({ HANDSFREE_ADAPTER: "desktop", [ENV_SOCKET]: "/s", [ENV_TOKEN]: "t" }), { kind: "desktop" });
});

// ---------------------------------------------------------------- token / handshake (in memory)

test("wrong token: refused, reported once, never retried", () => {
	const clock = new FakeClock();
	const companion = createFakeCompanion({ token: "right" });
	const notes: string[] = [];
	const a = createAndroidAdapters({ clock, connect: memoryConnect(companion.acceptor), token: "wrong", notify: (m) => void notes.push(m) });
	assert.equal(a.connection(), "refused");
	assert.deepEqual(companion.refusals, ["bad or missing token"]);
	assert.equal(notes.length, 1);
	assert.match(notes[0]!, /refused.*bad or missing token/);
	clock.advance(60_000);
	assert.equal(companion.refusals.length, 1); // no retry loop
	assert.equal(companion.connected(), false);
	assert.throws(() => a.listener.start(), /refused/);
});

test("empty token and a missing hello are refused by the app", () => {
	const companion = createFakeCompanion({ token: "right" });
	const lines: string[] = [];
	const closed: boolean[] = [];
	const h = companion.acceptor();
	h.attach({ write: (m) => void lines.push(JSON.stringify(m)), close: () => void closed.push(true) });
	h.onLine(JSON.stringify({ t: "hello", proto: PROTOCOL, token: "" }));
	assert.match(lines[0]!, /refused/);
	const h2 = companion.acceptor();
	h2.attach({ write: (m) => void lines.push(JSON.stringify(m)), close: () => void closed.push(true) });
	h2.onLine(JSON.stringify({ t: "ptt-toggle" })); // talking before the handshake
	assert.match(lines[1]!, /hello required/);
	assert.equal(closed.length, 2);
	assert.equal(companion.connected(), false);
});

test("protocol mismatch from the app is refused client-side", () => {
	const clock = new FakeClock();
	const notes: string[] = [];
	const a = createAndroidAdapters({
		clock,
		token: "t",
		notify: (m) => void notes.push(m),
		connect: (h) => ({
			write: () => h.onLine(JSON.stringify({ t: "welcome", proto: "handsfree-bridge/9" })),
			close: () => h.onClose(),
		}),
	});
	assert.equal(a.connection(), "refused");
	assert.match(notes[0]!, /protocol mismatch/);
});

// ---------------------------------------------------------------- loss + reconnect (in memory)

test("bridge lost mid-speech: one clear error, back to idle; reconnect works", () => {
	const r = memRig();
	r.c.enable();
	r.c.dispatch({ type: "agent-start" });
	r.c.dispatch({ type: "agent-end", reply: "A long answer" });
	assert.equal(r.c.state.phase, "speaking");
	r.companion.drop();
	assert.equal(r.c.state.phase, "idle");
	assert.equal(r.notes.length, 1);
	assert.match(r.notes[0]!, /voice bridge lost/);
	assert.deepEqual(r.bridgeNotes, []); // the controller already said it: no second message

	r.clock.advance(250); // first backoff
	assert.equal(r.android.connection(), "ready");
	assert.deepEqual(r.bridgeNotes, ["handsfree: voice bridge connected"]);
	r.c.dispatch({ type: "agent-start" });
	r.c.dispatch({ type: "agent-end", reply: "again" });
	assert.equal(r.companion.speaker.jobs.length, 2);
	r.companion.speaker.finish();
	assert.equal(r.c.state.phase, "idle");
});

test("bridge lost mid-utterance: one clear error, back to idle; reconnect works", () => {
	const r = memRig();
	r.c.enable();
	r.companion.trigger.press();
	assert.equal(r.c.state.phase, "listening");
	r.companion.drop();
	assert.equal(r.c.state.phase, "idle");
	assert.equal(r.notes.length, 1);
	assert.match(r.notes[0]!, /voice bridge lost/);
	r.clock.advance(250);
	r.companion.trigger.press();
	assert.equal(r.c.state.phase, "listening");
	r.companion.listener.say("hello after reconnect");
	assert.equal(r.c.state.phase, "sent");
});

test("bridge lost while transcribing (stop sent, transcript not yet back)", () => {
	const r = memRig();
	r.c.enable();
	r.companion.trigger.press();
	r.companion.trigger.press();
	assert.equal(r.c.state.phase, "transcribing");
	r.companion.drop();
	assert.equal(r.c.state.phase, "idle");
	assert.equal(r.notes.length, 1);
});

test("bridge lost while idle: one warning, no controller error; backoff grows and a late app is picked up", () => {
	const r = memRig();
	r.c.enable();
	r.companion.drop();
	assert.equal(r.c.state.phase, "idle");
	assert.deepEqual(r.notes, []);
	assert.equal(r.bridgeNotes.length, 1);
	assert.match(r.bridgeNotes[0]!, /voice bridge lost.*reconnecting/);
	r.clock.advance(250);
	assert.equal(r.android.connection(), "ready");
});

test("press while the bridge is down: a clear error, idle again", () => {
	const clock = new FakeClock();
	const companion = createFakeCompanion({ token: "tok" });
	let up = false;
	const connect = memoryConnect(companion.acceptor);
	const a = createAndroidAdapters({ clock, token: "tok", connect: (h) => (up ? connect(h) : (queueMicrotask(() => h.onClose("ECONNREFUSED")), { write() {}, close() {} })) });
	const notes: string[] = [];
	const c = createController({ listener: a.listener, speaker: a.speaker, trigger: a.trigger, surface: a.surface, clock, sink: { send() {}, paste() {}, notify: (m) => void notes.push(m) } });
	c.enable();
	assert.equal(a.connection(), "connecting");
	assert.throws(() => a.listener.start(), /not connected/);
	up = true;
	clock.advance(10_000);
	assert.equal(a.connection(), "ready");
	a.listener.start();
	assert.equal(companion.listener.calls[0], "start");
	assert.deepEqual(notes, []);
});

test("speak while the bridge is down fails with one error event", async () => {
	const clock = new FakeClock();
	const a = createAndroidAdapters({ clock, token: "t", connect: (h) => (queueMicrotask(() => h.onClose("ECONNREFUSED")), { write() {}, close() {} }) });
	const events: unknown[] = [];
	a.speaker.subscribe((e) => events.push(e));
	a.speaker.speak({ id: 5, chunks: [{ text: "x", language: "en" }] });
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(events.length, 1);
	assert.deepEqual({ ...(events[0] as object), message: "m" }, { type: "error", jobId: 5, message: "m" });
});

test("speak output taps (render to file) are refused: not available through the bridge", async () => {
	const r = memRig();
	const events: { type: string; message?: string }[] = [];
	r.android.speaker.subscribe((e) => events.push(e as never));
	r.android.speaker.speak({ id: 1, chunks: [{ text: "x", language: "en" }], output: { play: false, tap: () => {} } });
	await Promise.resolve();
	assert.equal(events[0]?.type, "error");
	assert.match(events[0]!.message!, /not available/);
	assert.equal(r.companion.speaker.jobs.length, 0);
});

test("stale speak events of a cancelled job never reach the loop", () => {
	const r = memRig();
	r.c.enable();
	r.c.dispatch({ type: "agent-start" });
	r.c.dispatch({ type: "agent-end", reply: "x" });
	const id = r.companion.speaker.last.id;
	r.companion.trigger.cancel();
	assert.equal(r.c.state.phase, "idle");
	r.companion.sendRaw({ t: "speak-error", id, message: "late" });
	r.companion.sendRaw({ t: "speak-finished", id });
	assert.deepEqual(r.notes, []);
});

// ---------------------------------------------------------------- state pushed to the app

test("prompt-state and status reach the app, and are resent after a reconnect", () => {
	const r = memRig();
	r.c.enable();
	r.android.setStatus("idle");
	assert.deepEqual(r.companion.status, { phase: "idle", detail: undefined });
	r.c.dispatch({ type: "agent-start" });
	r.surface.emit({
		type: "open",
		prompt: { id: "p1", kind: "question", text: "Which?", options: [{ label: "A" }, { label: "Delete", destructive: true }] },
	});
	assert.deepEqual(r.companion.prompt, {
		open: true,
		prompt: { id: "p1", kind: "question", text: "Which?", options: ["A", "Delete"], destructive: true },
	});
	r.companion.drop();
	r.clock.advance(250);
	const msgs = r.companion.received.slice(-2).map((m) => m.t);
	assert.deepEqual(msgs, ["status", "prompt-state"]);
	assert.equal(r.companion.prompt?.open, true);
	r.surface.emit({ type: "closed", id: "p1" });
	assert.equal(r.companion.prompt?.open, false);
});

test("unknown and malformed app messages are ignored", () => {
	const r = memRig();
	r.c.enable();
	r.companion.sendRaw({ t: "from-the-future", x: 1 });
	r.companion.sendRaw({ t: "level", level: "loud" });
	r.companion.sendRaw({ nope: true });
	assert.equal(r.c.state.phase, "idle");
	assert.deepEqual(r.notes, []);
});

test("app-level `error` is shown once and changes no state", () => {
	const r = memRig();
	r.c.enable();
	r.companion.sendRaw({ t: "error", message: "model missing" });
	assert.deepEqual(r.bridgeNotes, ["handsfree: phone: model missing"]);
	assert.equal(r.c.state.phase, "idle");
});

// ---------------------------------------------------------------- real Unix socket

const sockDir = (): string => mkdtempSync(join(tmpdir(), "hf-bridge-"));
const until = async (pred: () => boolean, ms = 2000): Promise<void> => {
	const end = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 5));
	}
};
const realClock = { now: () => Date.now(), setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); } };

test("unix socket: token ok -> ready, both directions work, socket file is private", async () => {
	const dir = sockDir();
	const path = join(dir, "hf.sock");
	const companion = createFakeCompanion({ token: "sekrit" });
	await companion.listenUnix(path);
	const a = createAndroidAdapters({ clock: realClock, connect: connectUnix(path), token: "sekrit", backoffMs: [20] });
	try {
		await until(() => a.connection() === "ready");
		assert.equal(statSync(path).mode & 0o077, 0);
		const presses: string[] = [];
		a.trigger.subscribe((e) => presses.push(e.type));
		companion.trigger.press();
		await until(() => presses.length === 1);
		a.listener.start();
		await until(() => companion.listener.calls.includes("start"));
		const got: string[] = [];
		a.listener.subscribe((e) => e.type === "transcript" && got.push(`${e.transcript.text}|${e.transcript.language}`));
		companion.listener.say("héllo 日本", "ja");
		await until(() => got.length === 1);
		assert.deepEqual(got, ["héllo 日本|ja"]);
	} finally {
		a.dispose();
		await companion.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unix socket: a raw connection without the token (or without hello) is refused and closed", async () => {
	const dir = sockDir();
	const path = join(dir, "hf.sock");
	const companion = createFakeCompanion({ token: "sekrit" });
	await companion.listenUnix(path);
	try {
		for (const first of [{ t: "hello", proto: PROTOCOL }, { t: "hello", proto: PROTOCOL, token: "nope" }, { t: "ptt-toggle" }]) {
			const lines: string[] = [];
			let closed = false;
			const sock = net.connect({ path });
			const link = wrapSocket(sock, { onLine: (l) => void lines.push(l), onClose: () => void (closed = true) });
			link.write(first);
			await until(() => closed);
			assert.equal(JSON.parse(lines[0]!).t, "refused");
		}
		assert.equal(companion.connected(), false);
		assert.equal(companion.refusals.length, 3);
	} finally {
		await companion.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unix socket: wrong token -> refused, no reconnect loop", async () => {
	const dir = sockDir();
	const path = join(dir, "hf.sock");
	const companion = createFakeCompanion({ token: "sekrit" });
	await companion.listenUnix(path);
	const a = createAndroidAdapters({ clock: realClock, connect: connectUnix(path), token: "guess", backoffMs: [10] });
	try {
		await until(() => a.connection() === "refused");
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(companion.refusals.length, 1);
		assert.match(a.status(), /refused/);
	} finally {
		a.dispose();
		await companion.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unix socket: app not up yet -> keeps retrying, connects when it appears; app restart -> reconnects", async () => {
	const dir = sockDir();
	const path = join(dir, "hf.sock");
	const a = createAndroidAdapters({ clock: realClock, connect: connectUnix(path), token: "t", backoffMs: [10, 20] });
	let companion = createFakeCompanion({ token: "t" });
	try {
		await new Promise((r) => setTimeout(r, 60));
		assert.notEqual(a.connection(), "ready");
		await companion.listenUnix(path);
		await until(() => a.connection() === "ready");
		await companion.close(); // app dies
		await until(() => a.connection() !== "ready");
		companion = createFakeCompanion({ token: "t" });
		await companion.listenUnix(path);
		await until(() => a.connection() === "ready");
		a.listener.start();
		await until(() => companion.listener.calls.includes("start"));
	} finally {
		a.dispose();
		await companion.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- socket path trust (before the token is sent)

type St = ReturnType<SocketCheckDeps["lstat"]>;
const st = (o: { socket?: boolean; dir?: boolean; uid?: number; mode: number }): St => ({ isSocket: () => o.socket === true, isDirectory: () => o.dir === true, uid: o.uid ?? 1000, mode: o.mode });
const fakeStat = (sock: St | "ENOENT", dir: St): SocketCheckDeps => ({
	uid: 1000,
	lstat: (p) => {
		if (p.endsWith(".sock")) {
			if (sock === "ENOENT") throw Object.assign(new Error("nope"), { code: "ENOENT" });
			return sock;
		}
		return dir;
	},
});
const goodSock = st({ socket: true, mode: 0o140600 });
const goodDir = st({ dir: true, mode: 0o40700 });

test("socket trust: private socket in a private dir of ours is accepted", () => {
	assert.equal(checkSocketPath("/d/hf.sock", fakeStat(goodSock, goodDir)), undefined);
});

test("socket trust: every violation is refused with one clear reason", () => {
	const bad = (sock: St, dir: St): string => {
		const r = checkSocketPath("/d/hf.sock", fakeStat(sock, dir));
		assert.ok(r && !r.transient);
		assert.match(r.reason, /^refusing to send the bridge token: /);
		return r.reason;
	};
	assert.match(bad(st({ mode: 0o100600 }), goodDir), /not a socket/); // regular file / symlink
	assert.match(bad(st({ socket: true, mode: 0o140660 }), goodDir), /group\/other/);
	assert.match(bad(st({ socket: true, mode: 0o140606 }), goodDir), /group\/other/);
	assert.match(bad(st({ socket: true, uid: 0, mode: 0o140600 }), goodDir), /socket .* not owned/);
	assert.match(bad(goodSock, st({ dir: true, uid: 0, mode: 0o40700 })), /directory .* not owned/);
	assert.match(bad(goodSock, st({ dir: true, mode: 0o40770 })), /directory .* writable by group\/other/);
	assert.match(bad(goodSock, st({ dir: true, mode: 0o40777 })), /directory .* writable by group\/other/);
	assert.match(bad(goodSock, st({ mode: 0o100700 })), /not a directory/);
});

test("socket trust: a missing socket is transient (the app may still be starting)", () => {
	const r = checkSocketPath("/d/hf.sock", fakeStat("ENOENT", goodDir));
	assert.equal(r?.transient, true);
});

test("an untrustworthy socket is refused without connecting: the token is never sent, no retry loop", async () => {
	const dir = sockDir();
	const path = join(dir, "hf.sock");
	const companion = createFakeCompanion({ token: "sekrit" });
	await companion.listenUnix(path);
	chmodSync(path, 0o666); // group/other accessible
	const a = createAndroidAdapters({ clock: realClock, connect: connectUnix(path), token: "sekrit", backoffMs: [10] });
	try {
		await until(() => a.connection() === "refused");
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(a.connection(), "refused");
		assert.equal(companion.connected(), false, "nothing ever connected to the app");
	} finally {
		a.dispose();
		await companion.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a symlink to a real socket is refused (lstat, not stat)", async () => {
	const dir = sockDir();
	const real = join(dir, "real.sock");
	const link = join(dir, "hf.sock");
	const companion = createFakeCompanion({ token: "t" });
	await companion.listenUnix(real);
	symlinkSync(real, link);
	const a = createAndroidAdapters({ clock: realClock, connect: connectUnix(link), token: "t", backoffMs: [10] });
	try {
		await until(() => a.connection() === "refused");
		assert.equal(companion.connected(), false);
	} finally {
		a.dispose();
		await companion.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a group/other-writable directory is refused", async () => {
	const dir = sockDir();
	const path = join(dir, "hf.sock");
	const companion = createFakeCompanion({ token: "t" });
	await companion.listenUnix(path);
	chmodSync(dir, 0o770);
	const a = createAndroidAdapters({ clock: realClock, connect: connectUnix(path), token: "t", backoffMs: [10] });
	try {
		await until(() => a.connection() === "refused");
		assert.equal(companion.connected(), false);
	} finally {
		a.dispose();
		await companion.close();
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});
