/**
 * Dev-only fake adapters: drive the loop by typing `/handsfree sim ...` in pi,
 * no audio hardware needed. Also the only adapter set until the desktop and
 * Android adapter tickets land.
 */
import type {
	AnswerParser, Clock, Listener, ListenerEvent, PromptAnswer, PromptDescriptor, PromptSurface, PromptSurfaceEvent, SpeakJob,
	Speaker, SpeakerEvent, Trigger, TriggerEvent, Unsubscribe,
} from "../core/types.ts";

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

export const SIM_USAGE =
	"sim commands: press | cancel | say <text> | silence | finish | error <msg> | prompt <question> | <opt> | <opt> | close";

export interface SimAdapters {
	name: string;
	listener: Listener;
	speaker: Speaker;
	trigger: Trigger;
	surface: PromptSurface;
	parseAnswer: AnswerParser;
	/** Handles the text after `/handsfree sim`. Returns a message to show the user. */
	command(args: string): string;
}

export function createSimAdapters(clock: Clock, say: (msg: string) => void, speakMs = 1500): SimAdapters {
	const trig = new Emitter<TriggerEvent>();
	const lis = new Emitter<ListenerEvent>();
	const spk = new Emitter<SpeakerEvent>();
	const srf = new Emitter<PromptSurfaceEvent>();
	let capturing = false;
	let job: SpeakJob | undefined;
	let cancelFinish: (() => void) | undefined;
	let prompt: PromptDescriptor | undefined;

	const listener: Listener = {
		start: () => void (capturing = true),
		stop: () => void (capturing = false),
		cancel: () => void (capturing = false),
		subscribe: lis.subscribe,
	};

	const finish = (): void => {
		cancelFinish?.();
		cancelFinish = undefined;
		if (!job) return;
		const id = job.id;
		job = undefined;
		spk.emit({ type: "finished", jobId: id });
	};

	const speaker: Speaker = {
		speak(j) {
			job = j;
			say(`🔊 ${j.chunks.map((c) => c.text).join(" ")}`);
			spk.emit({ type: "started", jobId: j.id });
			if (speakMs > 0) cancelFinish = clock.setTimeout(finish, speakMs);
		},
		cancel() {
			cancelFinish?.();
			cancelFinish = undefined;
			job = undefined;
		},
		subscribe: spk.subscribe,
	};

	const surface: PromptSurface = {
		subscribe: srf.subscribe,
		async submit(id, answer: PromptAnswer) {
			if (!prompt || prompt.id !== id) throw new Error("prompt is not open");
			say(`⌨ sim prompt answered: ${JSON.stringify(answer)}`);
			prompt = undefined;
		},
		release(id) {
			if (prompt?.id === id) prompt = undefined;
		},
	};

	const parseAnswer: AnswerParser = (t, p) => {
		const w = t.text.trim().toLowerCase().replace(/[.!?]$/, "");
		if (w === "yes") return { kind: "accept", answer: { kind: "yes" } };
		if (w === "no") return { kind: "accept", answer: { kind: "no" } };
		const n = Number(w);
		if (Number.isInteger(n) && n >= 1 && n <= p.options.length) return { kind: "accept", answer: { kind: "options", indices: [n - 1] } };
		return { kind: "unclear" };
	};

	function command(args: string): string {
		const [verb = "", ...rest] = args.trim().split(/\s+/);
		const text = rest.join(" ");
		switch (verb.toLowerCase()) {
			case "press":
				trig.emit({ type: "press" });
				return "sim: press";
			case "cancel":
				trig.emit({ type: "cancel" });
				return "sim: cancel";
			case "say":
				if (!capturing) return "sim: mic is not open (press first)";
				capturing = false;
				lis.emit({ type: "transcript", transcript: { text, language: "en", confidence: 0.9 } });
				return `sim: transcript "${text}"`;
			case "silence":
				if (!capturing) return "sim: mic is not open (press first)";
				capturing = false;
				lis.emit({ type: "utterance-end" });
				return "sim: utterance ended (VAD)";
			case "finish":
				finish();
				return "sim: playback finished";
			case "error":
				lis.emit({ type: "error", message: text || "sim error" });
				return "sim: listener error";
			case "prompt": {
				const [question = "", ...opts] = text.split("|").map((s) => s.trim()).filter(Boolean);
				if (!question) return "sim: usage: prompt <question> | <opt> | <opt>";
				prompt = { id: `sim-${clock.now()}`, kind: "question", text: question, options: opts.map((label) => ({ label })) };
				srf.emit({ type: "open", prompt });
				return "sim: prompt opened";
			}
			case "close":
				if (!prompt) return "sim: no prompt open";
				srf.emit({ type: "closed", id: prompt.id });
				prompt = undefined;
				return "sim: prompt closed";
			default:
				return SIM_USAGE;
		}
	}

	return { name: "sim (fake adapters, no audio)", listener, speaker, trigger: { subscribe: trig.subscribe }, surface, parseAnswer, command };
}
