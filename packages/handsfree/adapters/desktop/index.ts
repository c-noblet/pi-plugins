/**
 * Desktop adapter set: real Listener (decibri mic + Silero VAD + sherpa-onnx Whisper), real Trigger
 * (terminal input hook), real Speaker (Supertonic 3 TTS -> system audio player) and the ask_user_question
 * PromptSurface (rpiv events in, injected keystrokes out). Without `askUser` options the surface is inert.
 */
import type { Clock, PromptSurface, Speaker, SpeakerEvent, TtsProvider, Unsubscribe } from "../../core/types.ts";
import { voiceFor, type RouterSettings } from "../../core/speech/router.ts";
import { createDesktopListener, type DesktopListener } from "./listener.ts";
import { createMic } from "./mic-source.ts";
import { detectPlayer } from "./player.ts";
import { createTtsSpeaker, type TtsSpeaker } from "./speaker.ts";
import { createSupertonicProvider } from "./supertonic.ts";
import { createFallbackProviders } from "./sherpa-voices.ts";
import { defaultTtsDir } from "./tts-model.ts";
import { defaultSttDir, requireWhisperModel } from "./models.ts";
import { createSttEngine, type SttEngine } from "./stt-engine.ts";
import { createAskUserSurface, type AskUserSurface, type AskUserSurfaceDeps } from "./ask-user/surface.ts";
import { createInjector } from "./injector.ts";
import { createGenericSurface, type GenericSurface, type GenericSurfaceDeps } from "./ui-prompts/surface.ts";
import { combineSurfaces } from "../../core/combine-surfaces.ts";
import { createTerminalTrigger, type KeyLib, type TerminalTrigger } from "./trigger.ts";

export interface DesktopAdaptersOptions {
	clock: Clock;
	getKey(): string;
	getKeyLib(): KeyLib | undefined;
	cancellable(): boolean;
	/** Whisper model dir (config `models.sttDir`); default ~/.pi/models/whisper-base. */
	sttDir?: string;
	/** "auto" or a language code. */
	language(): string;
	numThreads: number;
	/** End-of-utterance silence (ms), re-read at every mic open. */
	vadHoldoffMs?(): number;
	/** Supertonic model dir (config `models.ttsDir`); default ~/.pi/models/supertonic-3. */
	ttsDir?: string;
	/** Model dir overrides for the fallback voice packs (config `models.<provider name>`). */
	modelDir?(providerName: string): string | undefined;
	/** One-line user-visible message when a provider falls back at run time (once per language/provider pair). */
	notify?(message: string): void;
	/** Language routing settings (per-language voices + preferred providers), re-read for every chunk. */
	routing(): RouterSettings;
	speed(): number;
	numSteps(): number;
	/** Wiring for the ask_user_question surface (events bus, key injection, capability check). Omitted = inert surface. */
	askUser?: Pick<AskUserSurfaceDeps, "events" | "inject" | "capability" | "notice">;
	/** Wiring for generic ctx.ui.confirm/select/input prompts (permission gates). Omitted = not handled. */
	uiPrompts?: Pick<GenericSurfaceDeps, "take" | "describe" | "capability" | "enabled" | "notice"> & { inject(data: string): void };
}

export interface DesktopAdapters {
	name: string;
	listener: DesktopListener;
	speaker: TtsSpeaker;
	/** The Speaker's LIVE provider list: Supertonic first, then the fallbacks (Piper fr/de, Kokoro ja); a future local-HTTP provider is pushed here. */
	providers: TtsProvider[];
	surface: PromptSurface;
	trigger: TerminalTrigger;
	/** One-line ask_user_question diagnostics (undefined when the surface is inert). */
	askStatus(): string | undefined;
	/** One-line generic-prompt diagnostics (undefined when not wired). */
	uiStatus(): string | undefined;
	/** pi's `ui_prompt_start` / `ui_prompt_end` events (forwarded to the generic prompt surface). */
	promptStart(e: { kind: string; title?: string }): void;
	promptEnd(e: { kind: string; title?: string }): void;
	/** Pass every terminal input unit here that the trigger did not consume (keyboard = cancels the voice prompt). */
	noteInput(data: string): void;
	dispose(): void;
}

/** Silent Speaker: reports started+finished immediately, speaks nothing (kept for tests that need no audio). */
export function createSilentSpeaker(): Speaker {
	const hs = new Set<(e: SpeakerEvent) => void>();
	return {
		speak(job) {
			// Async so the controller has registered the job id before the events arrive.
			queueMicrotask(() => {
				for (const h of [...hs]) {
					h({ type: "started", jobId: job.id });
					h({ type: "finished", jobId: job.id });
				}
			});
		},
		cancel() {},
		subscribe(h): Unsubscribe {
			hs.add(h);
			return () => hs.delete(h);
		},
	};
}

/** Placeholder PromptSurface: never opens a prompt, so pi questions stay on the keyboard. */
export function createInertSurface(): PromptSurface {
	return {
		subscribe: () => () => {},
		submit: async () => {
			throw new Error("voice prompts are not available yet");
		},
		release() {},
	};
}

export function createDesktopAdapters(o: DesktopAdaptersOptions): DesktopAdapters {
	const dir = o.sttDir ?? defaultSttDir();
	let engine: Promise<SttEngine> | undefined;
	let engineLang: string | undefined;
	const getStt = (): Promise<SttEngine> => {
		const lang = o.language();
		if (engine && engineLang !== lang) engine = undefined; // `/handsfree lang` changed: Whisper's language is fixed at creation
		engineLang = lang;
		engine ??= (async () => {
			const m = requireWhisperModel(dir);
			return createSttEngine({
				encoderPath: m.encoderPath,
				decoderPath: m.decoderPath,
				tokensPath: m.tokensPath,
				numThreads: o.numThreads,
				language: lang === "auto" ? undefined : lang,
			});
		})();
		engine.catch(() => (engine = undefined)); // a failed load can be retried (e.g. after the model was added)
		return engine;
	};
	const listener = createDesktopListener({
		clock: o.clock,
		openMic: () => createMic({ holdoffMs: o.vadHoldoffMs?.() }),
		getStt,
		preflight: () => void requireWhisperModel(dir),
	});
	const providers: TtsProvider[] = [createSupertonicProvider({ dir: o.ttsDir ?? defaultTtsDir(), numThreads: () => o.numThreads, numSteps: o.numSteps }),
		...createFallbackProviders({ numThreads: () => o.numThreads, modelDir: o.modelDir }),
	];
	const speaker = createTtsSpeaker({
		providers,
		preferredProvider: (language) => o.routing().providers[language],
		clock: o.clock,
		detectPlayer: () => detectPlayer({ forced: process.env.HANDSFREE_PLAYER || undefined }),
		voice: (language, provider) => voiceFor(language, provider, o.routing()),
		speed: o.speed,
		notify: o.notify,
	});
	const prompts = createPromptSurfaces(o);
	const trigger = createTerminalTrigger({ clock: o.clock, getKey: o.getKey, getLib: o.getKeyLib, cancellable: o.cancellable });
	return {
		name: "desktop (decibri mic + sherpa-onnx whisper, supertonic tts)",
		listener,
		speaker,
		providers,
		surface: prompts.surface,
		trigger,
		noteInput: prompts.noteInput,
		promptStart: prompts.promptStart,
		promptEnd: prompts.promptEnd,
		uiStatus: prompts.uiStatus,
		askStatus: prompts.askStatus,
		dispose: () => {
			prompts.dispose();
			speaker.cancel(); // never leave a player process behind when the session ends
			listener.dispose();
		},
	};
}

export type PromptSurfacesOptions = Pick<DesktopAdaptersOptions, "clock" | "askUser" | "uiPrompts">;

export interface PromptSurfaces {
	surface: PromptSurface;
	askStatus(): string | undefined;
	uiStatus(): string | undefined;
	promptStart(e: { kind: string; title?: string }): void;
	promptEnd(e: { kind: string; title?: string }): void;
	noteInput(data: string): void;
	dispose(): void;
}

/**
 * The pi-side prompt surfaces (ask_user_question + generic ctx.ui prompts): rpiv events in, injected keystrokes
 * out. Independent of the audio adapters, so the Android adapter set reuses them (pi's prompts live in pi's own
 * terminal on the phone too).
 */
export function createPromptSurfaces(o: PromptSurfacesOptions): PromptSurfaces {
	const injectFn = o.askUser?.inject ?? o.uiPrompts?.inject;
	// ONE injector for all surfaces: its own-key memory must be shared or one surface would take the other's echoes for user keys.
	const injector = injectFn ? createInjector({ clock: o.clock, inject: injectFn }) : undefined;
	const ask: AskUserSurface | undefined = o.askUser && injector ? createAskUserSurface({ ...o.askUser, clock: o.clock, injector }) : undefined;
	const generic: GenericSurface | undefined =
		o.uiPrompts && injector
			? createGenericSurface({ ...o.uiPrompts, clock: o.clock, injector, suppressed: () => ask?.dialogOpen() === true })
			: undefined;
	const surfaces = [ask, generic].filter((s): s is AskUserSurface | GenericSurface => s !== undefined);
	const surface = surfaces.length === 0 ? createInertSurface() : surfaces.length === 1 ? surfaces[0]! : combineSurfaces(surfaces);
	return {
		surface,
		noteInput: (data) => {
			if (injector?.classify(data) !== "user") return; // our own key or terminal chatter
			ask?.keyPressed();
			generic?.keyPressed();
		},
		promptStart: (e) => generic?.promptStart(e),
		promptEnd: (e) => generic?.promptEnd(e),
		uiStatus: () => {
			if (!generic || !o.uiPrompts) return undefined;
			const cap = o.uiPrompts.capability();
			const s = generic.stats();
			return `pi prompts (confirm/select/input): ${cap.ok ? "voice answers on" : `voice answers off (${cap.reason})`}, ${s.handled} handled, ${s.unreadable} not readable`;
		},
		askStatus: () => {
			if (!ask || !o.askUser) return undefined;
			const cap = o.askUser.capability();
			const n = ask.stats().dialogs;
			return `ask_user_question: ${cap.ok ? "voice answers on" : `voice answers off (${cap.reason})`}, ${n} voice dialog${n === 1 ? "" : "s"} so far`;
		},
		dispose: () => {
			ask?.dispose();
			generic?.dispose();
		},
	};
}
