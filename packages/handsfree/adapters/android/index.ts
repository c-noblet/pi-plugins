/**
 * Android adapter set: Listener, Speaker and Trigger backed by the companion app over the handsfree-bridge
 * (see protocol.ts). The app owns the mic, VAD/STT, TTS and audio output; this side owns the loop. The
 * PromptSurface is not remote: pi's prompts live in pi's own terminal, so the same stdin-injection surface the
 * desktop uses is passed in (`surface`); the app is only told when a prompt opens/closes (`prompt-state`).
 */
import type {
	Clock, Listener, ListenerEvent, PromptSurface, PromptSurfaceEvent, SpeakJob, Speaker, SpeakerEvent, Trigger, TriggerEvent, Unsubscribe,
} from "../../core/types.ts";
import { createBridgeClient, type BridgeClient, type ConnectionState } from "./client.ts";
import type { Connect } from "./link.ts";
import { toWireChunks, toWirePrompt, type FromApp } from "./protocol.ts";

class Emitter<E> {
	private hs = new Set<(e: E) => void>();
	subscribe = (h: (e: E) => void): Unsubscribe => {
		this.hs.add(h);
		return () => this.hs.delete(h);
	};
	emit(e: E): void {
		for (const h of [...this.hs]) h(e);
	}
}

export interface AndroidAdaptersOptions {
	clock: Clock;
	connect: Connect;
	token: string;
	/** The pi-side prompt surface (stdin injection). Omitted = prompts stay on the keyboard. */
	surface?: PromptSurface;
	/** One-line user-visible bridge messages that are not already an error of a running listen/speak. */
	notify?(message: string, level: "info" | "warning" | "error"): void;
	backoffMs?: number[];
	handshakeTimeoutMs?: number;
}

export interface AndroidAdapters {
	name: string;
	listener: Listener;
	speaker: Speaker;
	trigger: Trigger;
	surface: PromptSurface;
	/** Tell the app the voice loop phase (resent after a reconnect). */
	setStatus(phase: string, detail?: string): void;
	/** One-line diagnostics for /handsfree status. */
	status(): string;
	connection(): ConnectionState;
	/** After a refused connection: try again. */
	retry(): void;
	dispose(): void;
}

const inertSurface = (): PromptSurface => ({
	subscribe: () => () => {},
	submit: async () => {
		throw new Error("voice prompts are not available here");
	},
	release() {},
});

export function createAndroidAdapters(o: AndroidAdaptersOptions): AndroidAdapters {
	const lis = new Emitter<ListenerEvent>();
	const spk = new Emitter<SpeakerEvent>();
	const trig = new Emitter<TriggerEvent>();
	const note = o.notify ?? (() => {});
	let listening = false; // start() sent, no transcript/error/cancel yet
	let activeJob: number | undefined;
	let everReady = false;
	let lastStatus: { phase: string; detail?: string } | undefined;
	let openPrompt: PromptSurfaceEvent & { type: "open" } | undefined;
	let client: BridgeClient;

	const sendState = (): void => {
		if (lastStatus) client.send({ t: "status", ...lastStatus });
		client.send(openPrompt ? { t: "prompt-state", open: true, prompt: toWirePrompt(openPrompt.prompt) } : { t: "prompt-state", open: false });
	};

	const onMessage = (m: FromApp): void => {
		switch (m.t) {
			case "ptt-toggle":
				return trig.emit({ type: "press" });
			case "ptt-cancel":
				return trig.emit({ type: "cancel" });
			case "level":
				return lis.emit({ type: "level", level: m.level });
			case "utterance-end":
				return lis.emit({ type: "utterance-end" });
			case "transcript":
				listening = false;
				return lis.emit({ type: "transcript", transcript: { text: m.text, language: m.language, confidence: m.confidence } });
			case "listen-error":
				listening = false;
				return lis.emit({ type: "error", message: m.message });
			case "speak-started":
				if (m.id === activeJob) spk.emit({ type: "started", jobId: m.id });
				return;
			case "speak-progress":
				if (m.id === activeJob) spk.emit({ type: "chunk-done", jobId: m.id, index: m.index });
				return;
			case "speak-finished":
				if (m.id !== activeJob) return;
				activeJob = undefined;
				return spk.emit({ type: "finished", jobId: m.id });
			case "speak-error":
				if (m.id !== activeJob) return;
				activeJob = undefined;
				return spk.emit({ type: "error", jobId: m.id, message: m.message });
			case "error":
				return note(`handsfree: phone: ${m.message}`, "warning");
		}
	};

	const onState = (s: ConnectionState, prev: ConnectionState, reason?: string): void => {
		if (s === "ready") {
			sendState();
			if (everReady || prev === "disconnected") note("handsfree: voice bridge connected", "info");
			everReady = true;
			return;
		}
		if (s === "refused") return note(`handsfree: voice bridge: ${reason}`, "error");
		if (s !== "disconnected" || prev !== "ready") return;
		// Lost a live connection. A running speak/listen gets ONE clear error (the controller shows it and goes idle);
		// an idle loop gets a plain notice instead.
		const msg = `voice bridge lost (${reason ?? "connection closed"}); reconnecting`;
		if (activeJob !== undefined) {
			const id = activeJob;
			activeJob = undefined;
			listening = false;
			spk.emit({ type: "error", jobId: id, message: msg });
		} else if (listening) {
			listening = false;
			lis.emit({ type: "error", message: msg });
		} else {
			note(`handsfree: ${msg}`, "warning");
		}
	};

	client = createBridgeClient({
		connect: o.connect,
		token: o.token,
		clock: o.clock,
		backoffMs: o.backoffMs,
		handshakeTimeoutMs: o.handshakeTimeoutMs,
		onMessage,
		onState,
	});

	const notReady = (): string => (client.state === "refused" ? `voice bridge refused: ${client.lastReason}` : "voice bridge not connected (the phone app is not reachable)");

	const listener: Listener = {
		start() {
			if (!client.send({ t: "listen-start" })) throw new Error(notReady());
			listening = true;
		},
		stop() {
			client.send({ t: "listen-stop" });
		},
		cancel() {
			listening = false;
			client.send({ t: "listen-cancel" });
		},
		subscribe: lis.subscribe,
	};

	const speaker: Speaker = {
		speak(job: SpeakJob) {
			// Async so the controller has registered the job id before the event arrives.
			const fail = (message: string): void => queueMicrotask(() => spk.emit({ type: "error", jobId: job.id, message }));
			if (job.output?.tap || job.output?.play === false) return fail("rendering to a file is not available through the phone bridge");
			if (!client.send({ t: "speak", id: job.id, chunks: toWireChunks(job.chunks) })) return fail(notReady());
			activeJob = job.id;
		},
		cancel() {
			activeJob = undefined;
			client.send({ t: "speak-cancel" });
		},
		subscribe: spk.subscribe,
	};

	const inner = o.surface ?? inertSurface();
	const surface: PromptSurface = {
		subscribe(h) {
			return inner.subscribe((e) => {
				if (e.type === "open") {
					openPrompt = e;
					client.send({ t: "prompt-state", open: true, prompt: toWirePrompt(e.prompt) });
				} else if (openPrompt?.prompt.id === e.id) {
					openPrompt = undefined;
					client.send({ t: "prompt-state", open: false });
				}
				h(e);
			});
		},
		submit: (id, a) => inner.submit(id, a),
		release: (id) => inner.release(id),
	};

	client.start();

	return {
		name: "android (phone app over the handsfree bridge)",
		listener,
		speaker,
		trigger: { subscribe: trig.subscribe },
		surface,
		setStatus(phase, detail) {
			lastStatus = { phase, detail };
			client.send({ t: "status", phase, detail });
		},
		status: () =>
			client.state === "ready"
				? `phone bridge: connected`
				: `phone bridge: ${client.state}${client.lastReason ? ` (${client.lastReason})` : ""}`,
		connection: () => client.state,
		retry: () => client.retry(),
		dispose: () => client.dispose(),
	};
}
