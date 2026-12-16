/** The `/handsfree` slash command: parses the subcommand (commands.ts) and applies it to the live runtime. */
import { packByName, VOICE_PACKS } from "./adapters/desktop/sherpa-voices.ts";
import { SIM_USAGE } from "./adapters/sim.ts";
import { formatStatus, formatVoices, NUM_VOICES, parseCommand, SAMPLE_TEXT, USAGE } from "./commands.ts";
import type { HandsfreeConfig } from "./config.ts";
import type { Controller } from "./core/controller.ts";
import type { LongForm } from "./core/longform.ts";
import { isSupported, SUPPORTED_LANGUAGES, type SupportedLanguage } from "./core/speech/language.ts";
import { resolveProviderName } from "./core/speech/router.ts";
import type { SpeakChunk, TtsProvider } from "./core/types.ts";
import { checkToggleKey, type Bindings } from "./push-to-talk-key.ts";

/** The slice of the extension's runtime the command reads and drives. */
export interface CommandRuntime {
	controller: Controller;
	providers?: TtsProvider[];
	longform: LongForm;
	lastPlan: SpeakChunk[] | undefined;
	adapterName: string;
	simCommand: (args: string) => string;
	config: HandsfreeConfig;
}

type NotifyLevel = "info" | "warning" | "error";

export interface CommandDeps<R extends CommandRuntime, C> {
	ensure: (c: C) => R;
	notify: (msg: string, level?: NotifyLevel) => void;
	persist: (rt: R, patch: Partial<HandsfreeConfig>) => void;
	statusExtra: (rt: R) => string[];
	offerMissingModels: (rt: R, c: C) => Promise<void>;
	loadBindings: () => Promise<Bindings>;
	downloadStt: (rt: R) => Promise<boolean>;
	downloadTts: (rt: R) => Promise<boolean>;
	downloadPacks: (rt: R, which: string) => Promise<void>;
}

export function createHandsfreeCommand<R extends CommandRuntime, C>(deps: CommandDeps<R, C>) {
	const { ensure, notify, persist, statusExtra, offerMissingModels, loadBindings, downloadStt, downloadTts, downloadPacks } = deps;

	/** "fr: piper-fr (ready) | de: auto -> ..." plus the providers that could serve each language. */
	function describeProviders(rt: R, language?: SupportedLanguage): string {
		const langs = language ? [language] : SUPPORTED_LANGUAGES;
		const ps = rt.providers ?? [];
		const lines = langs.map((l) => {
			const chosen = rt.config.providers[l];
			const options = ps.filter((p) => p.supports(l)).map((p) => `${p.name}${p.isReady() ? "" : " (model missing)"}`);
			return `${l}: ${chosen ?? "auto"} [${options.join(", ") || "none"}]`;
		});
		return `providers ${lines.join(" | ")} (change: /handsfree provider <lang> <name|auto>)`;
	}

	/** Shared shape of the single-value settings: invalid input warns, no value shows the current setting, otherwise apply and confirm. */
	function adjust<T>(cmd: { invalid?: string }, value: T | undefined, show: string, apply: (v: T) => string): void {
		if (cmd.invalid) return notify(`handsfree: ${cmd.invalid}`, "warning");
		notify(value === undefined ? show : apply(value));
	}

	return {
		description: "Voice loop: /handsfree on|off|status|mode summary|full|off|key <key>|lang auto|en|fr|de|ja|voice [<lang>] <0-9>|speed <x>|send auto|paste|provider <lang> <name>|download stt|tts|piper-fr|piper-de|kokoro-ja",
		getArgumentCompletions: (prefix: string) => {
			const items = ["on", "off", "status", "mode summary", "mode full", "mode off", "key ", "send auto", "send paste", "lang auto", "lang en", "lang fr", "lang de", "lang ja", "voice list", "voice sample ", "voice ", "voice fr ", "voice ja ", "voice de ", "voice en ", "speed ", "provider ", "provider fr piper-fr", "provider de piper-de", "provider ja kokoro-ja", "provider fr auto", "provider de auto", "provider ja auto", "provider voice kokoro-ja ", "download stt", "download all", "download tts", "download piper-fr", "download piper-de", "download kokoro-ja", "download fallbacks"].filter((v) => v.startsWith(prefix.trim().toLowerCase()));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args: string, c: C) => {
			const rt = ensure(c);
			const cmd = parseCommand(args);
			switch (cmd.kind) {
				case "on":
					rt.controller.enable();
					persist(rt, { enabled: true });
					notify(formatStatus(rt.controller.state, rt.adapterName, rt.lastPlan, rt.config.toggleKey, statusExtra(rt)));
					await offerMissingModels(rt, c);
					return;
				case "off":
					rt.controller.disable();
					persist(rt, { enabled: false });
					notify("handsfree: off");
					return;
				case "status":
					notify(formatStatus(rt.controller.state, rt.adapterName, rt.lastPlan, rt.config.toggleKey, statusExtra(rt)));
					return;
				case "mode":
					if (cmd.mode === undefined) {
						notify(`handsfree: mode ${rt.controller.state.mode} (summary|full|off)`);
						return;
					}
					rt.controller.configure({ mode: cmd.mode });
					persist(rt, { mode: cmd.mode });
					notify(`handsfree: mode ${cmd.mode}`);
					return;
				case "key": {
					if (cmd.key === undefined) {
						notify(`handsfree: toggle key is ${rt.config.toggleKey} (change: /handsfree key <key> [--force])`);
						return;
					}
					const check = checkToggleKey(cmd.key, await loadBindings(), { force: cmd.force });
					if (!check.ok) {
						notify(`handsfree: key not changed: ${check.reason}`, "warning");
						return;
					}
					persist(rt, { toggleKey: check.key });
					notify(`handsfree: toggle key is now ${check.key}${check.warning ? ` (${check.warning})` : ""}`, check.warning ? "warning" : "info");
					return;
				}
				case "send":
					if (cmd.autoSend === undefined) {
						notify(`handsfree: ${rt.controller.state.autoSend ? "auto-send" : "paste into the editor"} (change: /handsfree send auto|paste)`);
						return;
					}
					rt.controller.configure({ autoSend: cmd.autoSend });
					persist(rt, { autoSend: cmd.autoSend });
					notify(`handsfree: transcripts will be ${cmd.autoSend ? "sent to pi automatically" : "pasted into the editor"}`);
					return;
				case "lang":
					if (cmd.invalid) return notify(`handsfree: ${cmd.invalid}`, "warning");
					if (cmd.language === undefined) {
						notify(`handsfree: language ${rt.config.language} (change: /handsfree lang auto|${SUPPORTED_LANGUAGES.join("|")}); voices: ${formatVoices(rt.config.voices)}`);
						return;
					}
					persist(rt, { language: cmd.language });
					notify(`handsfree: language ${cmd.language}${cmd.language === "auto" ? " (replies are spoken in their detected language; the last thing you said breaks ties)" : " (forced for speech and for recognition)"}`);
					return;
				case "voiceList": {
					const cur = rt.config.voices;
					const langs = (v: number): string => SUPPORTED_LANGUAGES.filter((l) => cur[l] === v).join(",");
					const lines = Array.from({ length: NUM_VOICES }, (_, v) => `${v}${langs(v) ? ` (current: ${langs(v)})` : ""}`);
					return notify(`handsfree: Supertonic voices ${lines.join(" | ")}. Hear one: /handsfree voice sample [<lang>] <n>; choose: /handsfree voice [<lang>] <n>; speed ${rt.config.speed} (/handsfree speed 0.5-2)`);
				}
				case "voiceSample": {
					const phase = rt.controller.state.phase;
					if (phase !== "idle" && phase !== "disabled") return notify(`handsfree: a voice sample needs the voice loop to be idle (it is ${phase})`, "warning");
					if (!rt.adapterName.startsWith("desktop")) return notify("handsfree: voice samples need the desktop adapters", "warning");
					const lang = cmd.language ?? (isSupported(rt.config.language) ? rt.config.language : "en");
					const voice = cmd.voice ?? Number(rt.config.voices[lang]);
					const started = rt.longform.start({ chunks: [{ text: SAMPLE_TEXT[lang], language: lang, voice: Number.isInteger(voice) ? voice : undefined }], play: true, label: `${lang} voice ${voice} sample` });
					if (!started.ok) return notify(`handsfree: voice sample: ${started.reason}`, "warning");
					return notify(`handsfree: playing ${lang} sample with voice ${voice} (not saved; choose with /handsfree voice ${lang} ${voice})`);
				}
				case "voice": {
					if (cmd.invalid) return notify(`handsfree: ${cmd.invalid}`, "warning");
					if (cmd.language !== undefined) {
						if (cmd.voice === undefined) {
							notify(`handsfree: ${cmd.language} voice ${rt.config.voices[cmd.language]} (change: /handsfree voice ${cmd.language} 0-${NUM_VOICES - 1})`);
							return;
						}
						persist(rt, { voices: { ...rt.config.voices, [cmd.language]: cmd.voice } });
						const other = rt.config.providers[cmd.language];
						const note = other && !other.startsWith("supertonic") ? `; ${cmd.language} is currently spoken by ${other}, which ignores Supertonic voice numbers: /handsfree provider voice ${other} <voice>` : "";
						notify(`handsfree: ${cmd.language} voice ${cmd.voice} (used from the next ${cmd.language} reply)${note}`);
						return;
					}
					if (cmd.voice === undefined) {
						notify(`handsfree: voices ${formatVoices(rt.config.voices)} (change: /handsfree voice <lang> 0-${NUM_VOICES - 1}, or /handsfree voice 0-${NUM_VOICES - 1} for all languages)`);
						return;
					}
					persist(rt, { voice: cmd.voice, voices: Object.fromEntries(SUPPORTED_LANGUAGES.map((l) => [l, cmd.voice])) as HandsfreeConfig["voices"] });
					notify(`handsfree: voice ${cmd.voice} for all languages (used from the next spoken reply)`);
					return;
				}
				case "tail":
					return adjust(cmd, cmd.ms, `handsfree: echo tail ${rt.config.echoTailMs} ms (change: /handsfree tail <ms>|headset|speakers)`, (ms) => {
						rt.controller.configure({ echoTailMs: ms });
						persist(rt, { echoTailMs: ms });
						return `handsfree: echo tail ${ms} ms${ms === 0 ? " (headset: only use this when pi's voice cannot reach the mic)" : ""}`;
					});
				case "vad":
					return adjust(cmd, cmd.ms, `handsfree: end-of-utterance silence ${rt.config.vadHoldoffMs} ms (change: /handsfree vad <200-3000>)`, (ms) => {
						persist(rt, { vadHoldoffMs: ms });
						return `handsfree: end-of-utterance silence ${ms} ms (from the next capture)`;
					});
				case "speed":
					return adjust(cmd, cmd.speed, `handsfree: speed ${rt.config.speed} (change: /handsfree speed 0.5-2)`, (speed) => {
						persist(rt, { speed });
						return `handsfree: speed ${speed} (used from the next spoken reply)`;
					});
				case "provider": {
					if (cmd.invalid) return notify(`handsfree: ${cmd.invalid}`, "warning");
					if (cmd.language === undefined) return notify(`handsfree: ${describeProviders(rt)}`);
					if (cmd.provider === undefined) return notify(`handsfree: ${describeProviders(rt, cmd.language)}`);
					if (!rt.providers) return notify("handsfree: choosing a TTS provider needs the desktop adapters", "warning");
					if (cmd.provider === "auto" || cmd.provider === "default") {
						const { [cmd.language]: _gone, ...rest } = rt.config.providers;
						persist(rt, { providers: rest });
						return notify(`handsfree: ${cmd.language}: automatic provider choice (first ready one; Supertonic first)`);
					}
					const name = resolveProviderName(cmd.provider, cmd.language, rt.providers);
					if (!name) return notify(`handsfree: no provider "${cmd.provider}" for ${cmd.language}. ${describeProviders(rt, cmd.language)}`, "warning");
					persist(rt, { providers: { ...rt.config.providers, [cmd.language]: name } });
					const p = rt.providers.find((x) => x.name === name);
					notify(
						p?.isReady()
							? `handsfree: ${cmd.language} is now spoken by ${name} (from the next ${cmd.language} reply; if it fails, the next ready provider takes over and you are told)`
							: `handsfree: ${cmd.language} provider set to ${name}, but its model is missing: Supertonic is used until you run /handsfree download ${name}`,
						p?.isReady() ? "info" : "warning",
					);
					return;
				}
				case "providerVoice": {
					const pack = rt.providers ? packByName(cmd.provider) : undefined;
					if (!pack || !rt.providers?.some((p) => p.name === pack.name)) return notify(`handsfree: provider voices apply to ${VOICE_PACKS.map((p) => p.name).join(", ")} (Supertonic uses /handsfree voice)`, "warning");
					if (cmd.voice === undefined) return notify(`handsfree: ${pack.name} voice ${rt.config.providerVoices[pack.name] ?? `${pack.defaultVoice} (default)`}${pack.voiceNames ? `; names: ${Object.keys(pack.voiceNames).join(", ")}` : ""}`);
					if (cmd.voice === "auto") {
						const { [pack.name]: _gone, ...rest } = rt.config.providerVoices;
						persist(rt, { providerVoices: rest });
						return notify(`handsfree: ${pack.name} voice reset to its default`);
					}
					const ok = typeof cmd.voice === "number" ? cmd.voice < pack.numSpeakers : pack.voiceNames?.[cmd.voice] !== undefined;
					if (!ok) return notify(`handsfree: ${pack.name} voice must be ${pack.numSpeakers > 1 ? `0-${pack.numSpeakers - 1}${pack.voiceNames ? ` or one of ${Object.keys(pack.voiceNames).join(", ")}` : ""}` : "0 (single voice)"}`, "warning");
					persist(rt, { providerVoices: { ...rt.config.providerVoices, [pack.name]: cmd.voice } });
					return notify(`handsfree: ${pack.name} voice ${cmd.voice} (used from the next reply it speaks)`);
				}
				case "download":
					if (cmd.target === "pack") {
						await downloadPacks(rt, cmd.pack ?? "");
						return;
					}
					if (cmd.target === "stt" || cmd.target === "all") await downloadStt(rt);
					if (cmd.target === "tts" || cmd.target === "all") await downloadTts(rt);
					return;
				case "sim":
					notify(rt.controller.state.phase === "disabled" ? "handsfree is off: /handsfree on first" : rt.simCommand(cmd.args || SIM_USAGE));
					return;
				case "unknown":
					notify(`handsfree: unknown subcommand "${cmd.input}". ${USAGE}`, "warning");
					return;
			}
		},
	};
}
