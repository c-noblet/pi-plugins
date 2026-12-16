/**
 * handsfree — local voice in / voice out for pi.
 *
 * Skeleton: core state machine + four ports wired to fake (sim) adapters.
 * Real desktop/Android adapters, summarizer, answer parser etc. land in later tickets.
 *
 * Desktop (interactive pi): real Listener (mic + VAD + Whisper) and PTT key via ui.onTerminalInput.
 * Anywhere else (tests, no UI hook) or with HANDSFREE_ADAPTER=sim: the fake sim adapters.
 *
 * Collision notes (rpiv-voice coexistence): own command `/handsfree`, own status key
 * "handsfree", own config dir ~/.config/handsfree, no `registerShortcut` (the key is hooked live via
 * onTerminalInput), no `pi.events` channels used, no shared state. The Whisper model dir
 * ~/.pi/models/whisper-base is shared READ-ONLY.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createDesktopAdapters, createPromptSurfaces, type DesktopAdaptersOptions } from "./adapters/desktop/index.ts";
import { createAndroidAdapters } from "./adapters/android/index.ts";
import { connectUnix } from "./adapters/android/link.ts";
import { chooseAdapter } from "./adapters/android/select.ts";
import { formatSpeakerStats } from "./adapters/desktop/speaker.ts";
import { createWavWriter } from "./adapters/desktop/wav-writer.ts";
import { defaultTtsDir, ensureSupertonicDownloaded, findSupertonicModel, type TtsDownloadProgress } from "./adapters/desktop/tts-model.ts";
import { defaultSttDir, ensureWhisperDownloaded, findWhisperModel } from "./adapters/desktop/models.ts";
import { MANIFEST } from "./adapters/desktop/model-manifest.ts";
import { VOICE_PACKS, defaultPackDir, ensurePackDownloaded, } from "./adapters/desktop/sherpa-voices.ts";
import type { KeyLib } from "./adapters/desktop/trigger.ts";
import { createSimAdapters } from "./adapters/sim.ts";

import { formatVoices, parseSay, SAY_USAGE } from "./commands.ts";
import { defaultConfig, loadConfig, loadFileConfig, routerSettings, saveConfig, type HandsfreeConfig } from "./config.ts";
import { createHandsfreeCommand } from "./command-handler.ts";
import { createController, type Controller } from "./core/controller.ts";
import { createLongForm, type LongForm, type PcmSink } from "./core/longform.ts";
import { createSpeechPlanner } from "./core/speech/planner.ts";
import { extractSpokenLine, SPOKEN_INSTRUCTION } from "./core/speech/spoken-line.ts";
import { isSupported } from "./core/speech/language.ts";
import { createAnswerSession } from "./core/answer/session.ts";
import { createToolCallTracker, describeGenericPrompt } from "./core/permission/tool-context.ts";
import { createUiTap } from "./adapters/desktop/ui-prompts/tap.ts";
import { systemClock, type Listener, type PromptSurface, type Speaker, type SpeakChunk, type Trigger, type TtsProvider } from "./core/types.ts";
import { checkInjectable, type Injectable } from "./adapters/desktop/ask-user/bindings.ts";
import type { Bindings } from "./push-to-talk-key.ts";
import { BYTES_PER_MB, rssMb, toMb } from "./units.ts";
import { createBadgeUpdater, DOWNLOAD_STATUS_KEY, SAY_STATUS_KEY, STATUS_KEY } from "./footer.ts";
import { lastAssistantText, stripSpokenFromMessage } from "./reply.ts";

interface Runtime {
	controller: Controller;
	/** The Speaker's live TTS providers (desktop only). */
	providers?: TtsProvider[];
	/** `/say` long reads (own footer slot, cancel via the toggle key or `/say stop`). */
	longform: LongForm;
	/** Plans a whole text for reading aloud (full prose, long-form chunking). */
	planLong: (text: string) => SpeakChunk[];
	/** Last assistant reply (spoken-line block removed); undefined until the first reply of this session. */
	lastReply: string | undefined;
	adapterName: string;
	simCommand: (args: string) => string;
	speakerStats?: () => string;
	askStatus?: () => string | undefined;
	uiStatus?: () => string | undefined;
	promptStart?: (e: { kind: string; title?: string }) => void;
	promptEnd?: (e: { kind: string; title?: string }) => void;
	prepare?: () => void;
	config: HandsfreeConfig;
	/** Most recent planned speech (for /handsfree status). */
	lastPlan: SpeakChunk[] | undefined;
	/** Model-written spoken line of the reply being planned. */
	spokenLine: string | undefined;
	stop: () => void;
}

/** Same shape for sim and desktop so the controller wiring is shared. */
interface AdapterSet {
	name: string;
	listener: Listener;
	speaker: Speaker;
	trigger: Trigger;
	surface: PromptSurface;
	parseAnswer?: import("./core/types.ts").AnswerParser;
	command: (args: string) => string;
	/** One-line speaker diagnostics (desktop only). */
	speakerStats?: () => string;
	/** One-line ask_user_question diagnostics (desktop only). */
	askStatus?: () => string | undefined;
	/** One-line generic ctx.ui prompt diagnostics (desktop only). */
	uiStatus?: () => string | undefined;
	/** pi's ui_prompt_start / ui_prompt_end (desktop only). */
	promptStart?: (e: { kind: string; title?: string }) => void;
	promptEnd?: (e: { kind: string; title?: string }) => void;
	/** Preload the TTS engine (desktop only). */
	prepare?: () => void;
	/** The Speaker's live TTS providers (desktop only). */
	providers?: TtsProvider[];
	/** Incremental WAV output for `/say --wav` (desktop only). */
	openWav?: (path: string) => PcmSink;
	dispose: () => void;
}

export default function handsfree(pi: ExtensionAPI): void {
	let runtime: Runtime | undefined;
	let ctx: ExtensionContext | undefined;
	// Permission-prompt support: what other extensions pass to ctx.ui.select/confirm/input (tap) and the tool calls
	// of the current turn (tracker) so a prompt can be tied to its tool call.
	const tap = createUiTap();
	const tracker = createToolCallTracker({ now: Date.now });

	// pi's key helpers are only resolvable inside pi (jiti alias); load lazily so tests/tsc never need them.
	let keyLib: KeyLib | undefined;
	void import("@earendil-works/pi-tui").then(
		(m) => void (keyLib = m as unknown as KeyLib),
		() => {},
	);

	const notify = (msg: string, level: "info" | "warning" | "error" = "info"): void => {
		try {
			ctx?.ui.notify(msg, level);
		} catch {
			// UI gone (shutdown/reload): nothing to tell
		}
	};

	function start(c: ExtensionContext): Runtime {
		let rt: Runtime;
		ctx = c;
		const loaded = loadConfig();
		if (loaded.warning) notify(loaded.warning, "warning");
		const config = loaded.config;

		const choice = chooseAdapter(process.env);
		const hasTui = c.hasUI !== false && typeof c.ui?.onTerminalInput === "function";
		const useDesktop = choice.kind === "desktop" && hasTui;
		const useAndroid = choice.kind === "android";
		if (choice.kind === "android-misconfigured") notify(choice.message, "error");
		// pi's own prompts (ask_user_question, ctx.ui.confirm/select/input) are answered by injecting keystrokes into pi's
		// terminal; that is independent of where the audio lives, so desktop and Android share this wiring.
		const promptWiring = (): Pick<DesktopAdaptersOptions, "askUser" | "uiPrompts"> => ({
			uiPrompts: {
				inject: stdinInject,
				take: (kind, title) => tap.take(kind, title),
				enabled: () => rt !== undefined && rt.controller.state.phase !== "disabled",
				capability: () => askUserCapability(c),
				notice: (m) => notify(m, "warning"),
				describe: (captured, id) => {
					const content = captured.kind === "confirm" ? captured.message : captured.kind === "select" ? captured.options.join(" ") : "";
					const call = tracker.match(captured.title, content);
					return describeGenericPrompt(captured, { id, call, annotations: call ? annotationsOf(call.name) : undefined, extraWords: rt.config.destructiveWords });
				},
			},
			askUser: !pi.events ? undefined : {
				events: pi.events,
				// Same path real keystrokes take: pi-tui's stdin data handler -> input listeners -> focused dialog.
				inject: stdinInject,
				capability: () => askUserCapability(c),
				notice: (m) => notify(m, "warning"),
			},
		});
		let offInput: (() => void) | undefined;
		let setPhoneStatus: ((phase: string) => void) | undefined;
		const sim: AdapterSet = useAndroid
			? (() => {
					const prompts = hasTui ? createPromptSurfaces({ clock: systemClock, ...promptWiring() }) : undefined;
					const a = createAndroidAdapters({
						clock: systemClock,
						connect: connectUnix(choice.socket),
						token: choice.token,
						surface: prompts?.surface,
						notify,
					});
					setPhoneStatus = (phase) => a.setStatus(phase);
					if (prompts) {
						offInput = c.ui.onTerminalInput((data) => {
							prompts.noteInput(data); // keyboard use cancels a voice prompt; PTT comes from the phone, nothing to consume
							return undefined;
						});
					}
					return {
						name: a.name,
						listener: a.listener,
						speaker: a.speaker,
						trigger: a.trigger,
						surface: a.surface,
						speakerStats: a.status,
						askStatus: prompts?.askStatus,
						uiStatus: prompts?.uiStatus,
						promptStart: prompts?.promptStart,
						promptEnd: prompts?.promptEnd,
						command: () => "sim commands are unavailable with the Android adapters (start pi with HANDSFREE_ADAPTER=sim)",
						dispose: () => {
							offInput?.();
							prompts?.dispose();
							a.dispose();
						},
					};
				})()
			: useDesktop
			? (() => {
					const d = createDesktopAdapters({
						clock: systemClock,
						getKey: () => rt.config.toggleKey,
						getKeyLib: () => keyLib,
						cancellable: () => rt.controller.state.phase === "listening" || rt.controller.state.phase === "transcribing",
						sttDir: config.models.sttDir,
						language: () => rt.config.language,
						numThreads: config.numThreads,
						vadHoldoffMs: () => rt.config.vadHoldoffMs,
						ttsDir: config.models.ttsDir,
						modelDir: (name) => rt.config.models[name],
						notify: (m) => notify(m, "warning"),
						routing: () => routerSettings(rt.config),
						speed: () => rt.config.speed,
						numSteps: () => rt.config.numSteps,
						...promptWiring(),
					});
					offInput = c.ui.onTerminalInput((data) => {
						const r = d.trigger.handleInput(data);
						if (r) return r; // PTT / escape consumed: not a "keypress" for the voice prompt
						d.noteInput(data); // any other key: the user is on the keyboard (cancels a voice prompt)
						return undefined;
					});
					return {
						name: d.name,
						listener: d.listener,
						speaker: d.speaker,
						trigger: d.trigger.trigger,
						surface: d.surface,
						speakerStats: () => formatSpeakerStats(d.speaker.stats()),
						askStatus: d.askStatus,
						uiStatus: d.uiStatus,
						promptStart: d.promptStart,
						promptEnd: d.promptEnd,
						prepare: () => void d.speaker.warmUp().catch(() => {}),
						providers: d.providers,
						openWav: createWavWriter,
						command: () => "sim commands are unavailable with the desktop adapters (start pi with HANDSFREE_ADAPTER=sim)",
						dispose: () => {
							offInput?.();
							d.dispose();
						},
					};
				})()
			: { ...createSimAdapters(systemClock, (m) => notify(m)), dispose: () => {} };
		const planner = createSpeechPlanner({
			takeSpokenLine: () => {
				const l = rt.spokenLine;
				rt.spokenLine = undefined;
				return l;
			},
			languageSetting: () => rt.config.language,
			defaultLanguage: isSupported(config.language) ? config.language : "en",
		});
		const answers = createAnswerSession({
			destructiveWords: config.destructiveWords,
			confirmPhrase: config.confirmPhrase,
			confirmTimeoutMs: config.confirmTimeoutSec * 1000,
		});
		const setSayProgress = (text: string | undefined): void => {
			try {
				ctx?.ui.setStatus(SAY_STATUS_KEY, text);
			} catch {
				// UI gone
			}
		};
		const longform = createLongForm({
			speaker: sim.speaker,
			clock: systemClock,
			rssMb,
			warnRssMb: () => rt.config.longFormWarnRssMb,
			notify: (m, level) => notify(m, level),
			setProgress: setSayProgress,
			openWav: sim.openWav,
		});
		// A toggle-key press during a long read cancels the read (and is not a push-to-talk press: the mic stays closed).
		const trigger: Trigger = {
			subscribe: (h) =>
				sim.trigger.subscribe((e) => {
					if (e.type === "press" && longform.active) {
						longform.cancel();
						return;
					}
					h(e);
				}),
		};
		// The voice loop speaking a reply takes the Speaker over from a long read (tell the read first).
		const loopSpeaker: Speaker = {
			speak: (job) => {
				longform.preempt();
				sim.speaker.speak(job);
			},
			cancel: () => {
				if (!longform.active) sim.speaker.cancel();
			},
			subscribe: (h) => sim.speaker.subscribe(h),
		};
		const controller = createController({
			planSpeech: (text, mode, language) => {
				const plan = planner(text, mode, language);
				rt.lastPlan = plan;
				return plan;
			},
			defaultLanguage: isSupported(config.language) ? config.language : "en",
			languageSetting: () => rt.config.language,
			listener: sim.listener,
			speaker: loopSpeaker,
			trigger,
			surface: sim.surface,
			parseAnswer: answers.parseAnswer,
			describePrompt: answers.describePrompt,
			clock: systemClock,
			sink: {
				send: (text) => {
					const opts = ctx?.isIdle() === false ? { deliverAs: "followUp" as const } : undefined;
					try {
						pi.sendUserMessage(text, opts);
					} catch (e) {
						notify(`handsfree: send failed: ${String(e)}`, "error");
					}
				},
				paste: (text) => ctx?.ui.pasteToEditor(text),
				notify: (m, level) => notify(m, level),
			},
			mode: config.mode,
			autoSend: config.autoSend,
			maxAnswerRetries: config.maxAnswerRetries,
			declineOnGiveUp: config.declineOnGiveUp,
			askAutoListen: config.askAutoListen,
			echoTailMs: config.echoTailMs,
		});
		const update = createBadgeUpdater((key, text) => {
			try {
				ctx?.ui.setStatus(key, text);
			} catch {
				// UI gone
			}
		});
		const off = controller.onState(update);
		const offPhone = setPhoneStatus ? controller.onState((s) => setPhoneStatus?.(s.phase)) : undefined;
		// The ctx.ui tap is only installed while handsfree is on (and only in the interactive TUI): handsfree off =
		// pi's prompts are exactly as without the extension.
		const syncTap = (): void => {
			if (!useDesktop && !(useAndroid && hasTui)) return;
			try {
				const wanted = controller.state.phase !== "disabled" && tapAllowed(c);
				if (!wanted) tap.detach();
				else if (!tap.attach((ctx ?? c).ui) && !tapWarned) {
					tapWarned = true;
					notify("handsfree: could not hook pi's prompts (ctx.ui is read-only); voice answers for permission prompts are off", "warning");
				}
			} catch {
				tap.detach();
			}
		};
		const offTap = controller.onState(syncTap);
		if (config.enabled) controller.enable();
		syncTap();
		rt = {
			controller,
			adapterName: sim.name,
			simCommand: sim.command,
			speakerStats: sim.speakerStats,
			askStatus: sim.askStatus,
			uiStatus: sim.uiStatus,
			promptStart: sim.promptStart,
			promptEnd: sim.promptEnd,
			prepare: sim.prepare,
			providers: sim.providers,
			longform,
			planLong: (text) => planner(text, "full", isSupported(config.language) ? config.language : "en"),
			lastReply: undefined,
			config,
			lastPlan: undefined,
			spokenLine: undefined,
			stop: () => {
				longform.dispose();
				setSayProgress(undefined);
				offTap();
				tap.detach(); // restore ctx.ui exactly as it was
				tracker.clear();
				off();
				offPhone?.();
				controller.dispose();
				sim.dispose();
			},
		};
		return rt;
	}

	const ensure = (c: ExtensionContext): Runtime => {
		ctx = c;
		runtime ??= start(c);
		return runtime;
	};

	pi.on("session_start", (_e, c) => {
		runtime?.stop();
		runtime = undefined;
		ensure(c);
	});

	pi.on("session_shutdown", (_e, c) => {
		runtime?.stop();
		runtime = undefined;
		try {
			c.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// UI gone
		}
	});

	pi.on("agent_start", (_e, c) => {
		const rt = ensure(c);
		rt.controller.dispatch({ type: "agent-start" });
		// Load the TTS engine while the model is thinking so the first sentence starts sooner.
		if (rt.controller.state.phase !== "disabled" && rt.controller.state.mode !== "off") rt.prepare?.();
	});

	// Ask the model for a one-line spoken summary (summary mode only, to save tokens).
	pi.on("before_agent_start", (e, c) => {
		const rt = ensure(c);
		if (rt.controller.state.phase === "disabled" || rt.controller.state.mode !== "summary") return;
		const guidelines = e.systemPromptOptions.promptGuidelines;
		if (!guidelines.includes(SPOKEN_INSTRUCTION)) guidelines.push(SPOKEN_INSTRUCTION);
	});

	// Capture the model-written spoken line and keep it off the on-screen reply.
	pi.on("message_end", (e, c) => {
		const rt = ensure(c);
		const r = stripSpokenFromMessage(e.message as { role?: string; content?: unknown });
		if (e.message.role === "assistant") rt.spokenLine = r.line;
		if (r.changed) return { message: r.message as typeof e.message };
	});

	// Permission-prompt context: tool calls of the current turn. The assistant message_end comes before any tool_call
	// gate runs (tool_call handlers are sequential, a gate registered earlier would already be blocked on its prompt).
	pi.on("message_end", (e) => {
		try {
			const m = e.message as { role?: string; content?: unknown };
			if (m.role !== "assistant" || !Array.isArray(m.content)) return;
			for (const part of m.content as { type?: string; id?: string; name?: string; arguments?: unknown }[]) {
				if (part?.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") tracker.note({ id: part.id, name: part.name, input: part.arguments });
			}
		} catch {
			// context is a bonus: never break message handling
		}
	});
	pi.on("tool_call", (e) => {
		try {
			tracker.note({ id: e.toolCallId, name: e.toolName, input: e.input });
		} catch {
			// same
		}
	});
	pi.on("tool_execution_end", (e) => tracker.end(e.toolCallId));

	// pi announces every blocking ctx.ui prompt (kind + title); the content comes from the ctx.ui tap.
	pi.on("ui_prompt_start", (e) => runtime?.promptStart?.(e));
	pi.on("ui_prompt_end", (e) => runtime?.promptEnd?.(e));

	pi.on("agent_end", (e, c) => {
		tracker.clear();
		const rt = ensure(c);
		const raw = lastAssistantText(e.messages);
		// Normally message_end already stripped the block; handle a surviving one too.
		const split = raw === undefined ? undefined : extractSpokenLine(raw);
		if (split?.line !== undefined) rt.spokenLine = split.line;
		if (split?.text) rt.lastReply = split.text;
		rt.controller.dispatch({ type: "agent-end", reply: split?.text });
		rt.spokenLine = undefined;
	});

	/** Last assistant text of the session (covers a resumed session where no agent_end ran yet). */
	function lastReplyOf(c: ExtensionContext): string | undefined {
		try {
			const entries = (c.sessionManager as { getBranch?: () => { type?: string; message?: unknown }[] } | undefined)?.getBranch?.() ?? [];
			const text = lastAssistantText(entries.filter((e) => e.type === "message").map((e) => e.message));
			return text === undefined ? undefined : extractSpokenLine(text).text || undefined;
		} catch {
			return undefined;
		}
	}

	function interruptLine(rt: Runtime): string {
		const s = rt.controller.interruptStats();
		return s.count === 0 ? "" : ` | PTT interrupt -> mic open: last ${s.lastMs} ms, max ${s.maxMs} ms (${s.count})`;
	}

	function statusExtra(rt: Runtime): string[] {
		if (!rt.speakerStats) return [];
		const ask = rt.askStatus?.();
		const ui = rt.uiStatus?.();
		const reading = rt.longform.progress();
		const configured = Object.entries(rt.config.providers);
		return [`language: ${rt.config.language}`, `voices: ${formatVoices(rt.config.voices)}`, ...(configured.length ? [`providers: ${configured.map(([l, n]) => `${l} ${n}`).join(", ")}`] : []), `speed: ${rt.config.speed}`, `echo tail: ${rt.config.echoTailMs} ms | vad hold-off: ${rt.config.vadHoldoffMs} ms${interruptLine(rt)}`, rt.speakerStats(), ...(ask ? [ask] : []), ...(ui ? [ui] : []), ...(reading ? [reading] : [])];
	}

	let downloading = false;
	const setDownloadStatus = (text: string | undefined): void => {
		try {
			ctx?.ui.setStatus(DOWNLOAD_STATUS_KEY, text);
		} catch {
			// UI gone
		}
	};
	/** One download at a time; per-file progress in the footer, start/end as notifications. `label` names the model in messages. */
	async function runDownload(label: string, install: (onProgress: (p: TtsDownloadProgress) => void) => Promise<string>): Promise<boolean> {
		if (downloading) {
			notify("handsfree: a download is already running", "warning");
			return false;
		}
		downloading = true;
		const mb = (n?: number): string => (n === undefined ? "?" : String(toMb(n)));
		const onProgress = (p: TtsDownloadProgress): void => {
			setDownloadStatus(p.phase === "downloading" ? `⬇ ${label} ${p.percent !== undefined ? `${p.percent}% ` : ""}(${mb(p.bytesReceived)}/${mb(p.totalBytes)} MB)` : `⬇ ${label}: ${p.phase}...`);
		};
		try {
			notify(`handsfree: downloading ${label} model (progress in the footer; an interrupted download resumes next time)`);
			setDownloadStatus(`⬇ ${label} ...`);
			notify(`handsfree: ${label} model ready in ${await install(onProgress)}`);
			return true;
		} catch (e) {
			notify(`handsfree: ${label} download failed: ${e instanceof Error ? e.message : String(e)}`, "error");
			return false;
		} finally {
			setDownloadStatus(undefined);
			downloading = false;
		}
	}

	const sttDirOf = (rt: Runtime): string => rt.config.models.sttDir ?? defaultSttDir();
	const ttsDirOf = (rt: Runtime): string => rt.config.models.ttsDir ?? defaultTtsDir();
	const downloadStt = (rt: Runtime): Promise<boolean> => runDownload("Whisper base", async (onProgress) => (await ensureWhisperDownloaded(sttDirOf(rt), onProgress)).dir);

	const downloadTts = (rt: Runtime): Promise<boolean> =>
		runDownload("Supertonic", async (onProgress) => (await ensureSupertonicDownloaded(ttsDirOf(rt), onProgress)).dir);

	/** First run: when the Whisper / Supertonic models are missing, say so and offer the download (never silent, never automatic). */
	async function offerMissingModels(rt: Runtime, c: ExtensionContext): Promise<void> {
		if (!rt.adapterName.startsWith("desktop")) return;
		const missing = [
			...(findWhisperModel(sttDirOf(rt)) ? [] : [{ what: "speech-to-text (Whisper base)", mb: MANIFEST["whisper-base"]!.sizeBytes, run: downloadStt }]),
			...(findSupertonicModel(ttsDirOf(rt)) ? [] : [{ what: "text-to-speech (Supertonic 3)", mb: MANIFEST.supertonic!.sizeBytes, run: downloadTts }]),
		];
		if (missing.length === 0) return;
		const list = missing.map((m) => `${m.what}, ${toMb(m.mb)} MB`).join(" + ");
		const licences = `licences: Whisper ${MANIFEST["whisper-base"]!.licence}; Supertonic ${MANIFEST.supertonic!.licence}`;
		let yes = false;
		try {
			yes = (await c.ui.confirm?.("handsfree: voice models missing", `Download ${list} from github.com/k2-fsa/sherpa-onnx into ~/.pi/models/ now? (${licences})`)) === true;
		} catch {
			// no dialog available: fall through to the notice
		}
		if (!yes) return notify(`handsfree: voice models missing (${list}); voice will not work until you run /handsfree download${missing.length === 2 ? "" : ` ${missing[0]!.run === downloadStt ? "stt" : "tts"}`}`, "warning");
		for (const m of missing) if (!(await m.run(rt))) return;
	}

	/** Fallback voice packs ("piper-fr", ..., or "fallbacks" = all three), sequentially, into ~/.pi/models/<pack>/ (or `models.<name>`). */
	async function downloadPacks(rt: Runtime, which: string): Promise<void> {
		const packs = which === "fallbacks" ? VOICE_PACKS : VOICE_PACKS.filter((p) => p.name === which);
		if (packs.length === 0) return notify(`handsfree: unknown model "${which}" (supertonic: /handsfree download tts; fallbacks: ${VOICE_PACKS.map((p) => p.name).join(", ")}, or "fallbacks")`, "warning");
		for (const pack of packs) {
			await runDownload(pack.label, async (onProgress) => (await ensurePackDownloaded(pack, rt.config.models[pack.name] ?? defaultPackDir(pack), onProgress)).dir);
		}
	}

	/** Same path real keystrokes take: pi-tui's stdin data handler -> input listeners -> focused dialog. */
	const stdinInject = (data: string): void => void process.stdin.emit("data", data);
	let tapWarned = false;

	/** The ctx.ui tap is only useful (and only installed) in the interactive TUI. */
	function tapAllowed(c: ExtensionContext): boolean {
		const mode = (c as { mode?: string }).mode;
		return (mode === undefined || mode === "tui") && process.stdin.isTTY === true;
	}

	/** MCP-style tool annotations (destructiveHint ...) of a tool, when pi knows them. */
	function annotationsOf(name: string): { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined {
		try {
			return pi.getAllTools().find((t) => t.name === name)?.annotations;
		} catch {
			return undefined;
		}
	}

	/** Can voice answers be injected into ask_user_question here? Only in the interactive TUI, with compatible keys. */
	function askUserCapability(c: ExtensionContext): Injectable {
		const mode = (c as { mode?: string }).mode;
		if (mode !== undefined && mode !== "tui") return { ok: false, reason: `not available in ${mode} mode` };
		if (!process.stdin.isTTY) return { ok: false, reason: "stdin is not a terminal" };
		let bindings: Bindings = {};
		try {
			const m = keyLib as unknown as { getKeybindings?: () => { getResolvedBindings(): Bindings } } | undefined;
			bindings = m?.getKeybindings?.().getResolvedBindings() ?? {};
		} catch {
			// unreadable: assume pi's defaults
		}
		return checkInjectable(bindings);
	}

	/** pi's resolved keybindings (action -> key(s)); empty when unavailable (then only static rules apply). */
	async function loadBindings(): Promise<Bindings> {
		try {
			// pi installs its resolved KeybindingsManager (tui + app actions, user overrides applied) globally.
			const m = (await import("@earendil-works/pi-tui")) as unknown as { getKeybindings(): { getResolvedBindings(): Bindings } };
			return m.getKeybindings().getResolvedBindings();
		} catch (e) {
			notify(`handsfree: could not read pi keybindings (${String(e)}); only static key rules were checked`, "warning");
			return {};
		}
	}

	const resolveUserPath = (p: string, cwd: string): string => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : isAbsolute(p) ? p : resolve(cwd, p));

	const MAX_SAY_FILE_BYTES = 5 * BYTES_PER_MB;
	/** The text to read: a file's contents or the last reply. */
	function readSayText(file: string | undefined, cwd: string, lastReply: string | undefined): { ok: true; text: string; label: string } | { ok: false; reason: string } {
		if (file === undefined) return lastReply ? { ok: true, text: lastReply, label: "the last reply" } : { ok: false, reason: "there is no assistant reply to read yet" };
		const path = resolveUserPath(file, cwd);
		try {
			const st = statSync(path);
			if (!st.isFile()) return { ok: false, reason: `${path} is not a file` };
			if (st.size > MAX_SAY_FILE_BYTES) return { ok: false, reason: `${path} is larger than ${MAX_SAY_FILE_BYTES / BYTES_PER_MB} MB` };
			const text = readFileSync(path, "utf8");
			if (text.includes("\u0000")) return { ok: false, reason: `${path} looks binary` };
			return { ok: true, text, label: file };
		} catch (e) {
			return { ok: false, reason: `cannot read ${path} (${e instanceof Error ? e.message : String(e)})` };
		}
	}

	function persist(rt: Runtime, patch: Partial<HandsfreeConfig>): void {
		rt.config = { ...defaultConfig(), ...rt.config, ...patch };
		try {
			// Persist file-level values + this patch only; env overrides in rt.config must not leak into the JSON.
			saveConfig({ ...loadFileConfig().config, ...patch });
		} catch (e) {
			notify(`handsfree: could not save config: ${String(e)}`, "warning");
		}
	}

	pi.registerCommand("handsfree", createHandsfreeCommand<Runtime, ExtensionContext>({ ensure, notify, persist, statusExtra, offerMissingModels, loadBindings, downloadStt, downloadTts, downloadPacks }));

	pi.registerCommand("say", {
		description: "Read aloud in full: /say (last reply) | /say <file> | add --wav <out.wav> [--play] | /say stop",
		getArgumentCompletions: (prefix) => {
			const items = ["stop", "--wav "].filter((v) => v.startsWith(prefix.trim().toLowerCase()));
			return items.length ? items.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, c) => {
			const rt = ensure(c);
			const cmd = parseSay(args);
			if (cmd.kind === "invalid") return notify(`handsfree: /say: ${cmd.message}. ${SAY_USAGE}`, "warning");
			if (cmd.kind === "stop") {
				if (!rt.longform.cancel()) notify("handsfree: nothing is being read");
				return;
			}
			const phase = rt.controller.state.phase;
			if (phase !== "idle" && phase !== "disabled") return notify(`handsfree: /say needs the voice loop to be idle (it is ${phase}); try again in a moment`, "warning");
			const cwd = (c as { cwd?: string }).cwd ?? process.cwd();
			const read = readSayText(cmd.file, cwd, rt.lastReply ?? lastReplyOf(c));
			if (!read.ok) return notify(`handsfree: /say: ${read.reason}`, "warning");
			let wavPath: string | undefined;
			if (cmd.wav !== undefined) {
				wavPath = resolveUserPath(cmd.wav, cwd);
				if (!existsSync(dirname(wavPath))) return notify(`handsfree: /say: directory ${dirname(wavPath)} does not exist`, "warning");
			}
			const chunks = rt.planLong(read.text);
			const started = rt.longform.start({ chunks, wavPath, play: cmd.play, label: read.label });
			if (!started.ok) return notify(`handsfree: /say: ${started.reason}`, "warning");
			notify(`handsfree: reading ${read.label} (${chunks.length} chunk${chunks.length === 1 ? "" : "s"}, ${read.text.length} characters${wavPath ? `; writing ${wavPath}${cmd.play ? "" : " without playing"}` : ""}); stop with the ${rt.config.toggleKey.toUpperCase()} key or /say stop`);
		},
	});
}
