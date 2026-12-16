/**
 * Desktop Speaker: TtsProvider(s) -> system player process, chunk by chunk.
 *
 * One speak() job = one player process fed a continuous PCM stream. Synthesis of chunk N+1 starts as soon as
 * chunk N has been synthesized (so it overlaps with playback of N); playback starts on the first PCM the
 * provider delivers. `pauseAfterMs` is written as silence into the same stream. Synthesis jobs are
 * serialized (one engine, one request at a time) even across cancel: a new job waits for the cancelled
 * one's synthesis to wind down (<= one internal chunk, a few seconds worst case) while audio stops at once.
 *
 * Events follow the Speaker port: started (first audio queued), chunk-done (chunk synthesized), finished
 * (player drained), error. `cancel()` emits nothing. All timing/process dependencies are injected.
 */
import type {
	Clock, Language, PcmChunk, SpeakJob, Speaker, SpeakerEvent, TtsProvider, Unsubscribe,
} from "../../core/types.ts";
import { providerChain } from "../../core/speech/router.ts";
import type { VoiceId } from "../../core/speech/router.ts";
import { Int16LinearResampler } from "./resampler.ts";
import { NO_PLAYER_MESSAGE, floatToS16le, silenceS16le, startPlayer, type PlayerProcess, type PlayerSpec, type SpawnFn } from "./player.ts";

export interface SpeakerStats {
	player: string | undefined;
	providers: string[];
	/** Latest finished/cancelled job. */
	/** Latest run-time fallback ("fake -> fallback for fr: reason"), if any happened this session. */
	lastFallback?: string;
	last?: { firstAudioMs: number | undefined; audioSeconds: number; synthSeconds: number; rtf: number | undefined };
	peakRssMb: number;
}

export interface TtsSpeaker extends Speaker {
	stats(): SpeakerStats;
	/** Preload the engine of the first ready provider so the first reply starts faster. */
	warmUp(): Promise<void>;
}

export interface TtsSpeakerDeps {
	providers: TtsProvider[];
	clock: Clock;
	/** Returns the player to use, or undefined when none is installed. */
	detectPlayer(): PlayerSpec | undefined;
	spawn?: SpawnFn;
	/** Voice for a chunk: called per chunk with its language and the provider that will synthesize it (undefined = provider default). */
	voice(language: Language, provider: string | undefined): VoiceId | undefined;
	/** Preferred provider name for a language (config `providers.{lang}`); undefined = first ready one. */
	preferredProvider?(language: Language): string | undefined;
	speed(): number;
	/** One-line, user-visible message (status line / log): run-time fallbacks. Each (language, from -> to) pair is said once per session. */
	notify?(message: string): void;
	/** Do not start synthesizing the next chunk while more than this much audio is queued ahead. */
	maxLeadSeconds?: number;
	/** Peak RSS in MB (injectable for tests). */
	peakRssMb?(): number;
	killGraceMs?: number;
}

const failureMessage = (run: { failures: { name: string; reason: string }[] }): string =>
	`handsfree: speech synthesis failed (${run.failures.length === 1 ? run.failures[0]!.reason : run.failures.map((f) => `${f.name}: ${f.reason}`).join("; ")})`;

interface Run {
	job: SpeakJob;
	abort: AbortController;
	cancelled: boolean;
	failed: boolean;
	player?: PlayerProcess;
	playerRate?: number;
	failures: { name: string; reason: string }[];
	/** Resamplers for providers whose rate differs from the player's (one player process = one rate). */
	resamplers: Map<number, Int16LinearResampler>;
	/** Providers that already failed in this job: not retried for its later chunks. */
	failedProviders: Set<string>;
	started: boolean;
	startedAt: number;
	firstAudioAt?: number;
	/** Seconds of audio written to the player, and when playback is assumed to have begun (clock ms). */
	queuedSeconds: number;
	playbackStart?: number;
	synthSeconds: number;
	audioSeconds: number;
	wake?: () => void;
}

const defaultPeak = (): number => Math.round(process.resourceUsage().maxRSS / 1024);

export function createTtsSpeaker(deps: TtsSpeakerDeps): TtsSpeaker {
	const { clock, providers } = deps;
	const maxLead = deps.maxLeadSeconds ?? 20;
	const handlers = new Set<(e: SpeakerEvent) => void>();
	let current: Run | undefined;
	let chain: Promise<void> = Promise.resolve();
	let lastStats: SpeakerStats["last"];
	let playerName: string | undefined;
	let lastFallback: string | undefined;
	const said = new Set<string>();

	const emit = (e: SpeakerEvent): void => {
		for (const h of [...handlers]) h(e);
	};

	function fail(run: Run, message: string): void {
		if (run.cancelled || run.failed) return;
		run.failed = true;
		run.abort.abort();
		run.player?.kill();
		if (current === run) current = undefined;
		emit({ type: "error", jobId: run.job.id, message });
	}

	/** Says a fallback once per session and (language, from -> to) pair; remembered in the stats either way. */
	function noteFallback(language: Language, from: string, to: string, reason: string): void {
		lastFallback = `${from} -> ${to} for ${language}: ${reason}`;
		const key = `${language}:${from}>${to}`;
		if (said.has(key)) return;
		said.add(key);
		deps.notify?.(`handsfree: ${reason.replace(/handsfree:\s*/g, "")}; using ${to} for ${language}`);
	}

	/** Resolves after `ms` or when the run is cancelled/failed. */
	function sleep(run: Run, ms: number): Promise<void> {
		return new Promise((resolve) => {
			const cancel = clock.setTimeout(() => resolve(), ms);
			run.wake = () => {
				cancel();
				resolve();
			};
			run.abort.signal.addEventListener("abort", run.wake, { once: true });
		});
	}

	async function throttle(run: Run): Promise<void> {
		while (!run.abort.signal.aborted && run.playbackStart !== undefined) {
			const lead = run.queuedSeconds - (clock.now() - run.playbackStart) / 1000;
			if (lead <= maxLead) return;
			await sleep(run, Math.max(100, (lead - maxLead) * 1000));
		}
	}

	function onPcm(run: Run, spec: PlayerSpec | undefined, pcm: PcmChunk): void {
		if (run.cancelled || run.failed) return;
		const play = run.job.output?.play !== false;
		if (run.playerRate === undefined) run.playerRate = pcm.sampleRate;
		if (play && !run.player && spec) {
			run.player = startPlayer(spec, pcm.sampleRate, deps.spawn, { killGraceMs: deps.killGraceMs });
			void run.player.closed.then((r) => {
				if (!r.ok) fail(run, `handsfree: audio playback failed (${r.error})`);
			});
		}
		const seconds = pcm.samples.length / pcm.sampleRate;
		let bytes = floatToS16le(pcm.samples);
		if (run.playerRate !== undefined && pcm.sampleRate !== run.playerRate) {
			let rs = run.resamplers.get(pcm.sampleRate);
			if (!rs) run.resamplers.set(pcm.sampleRate, (rs = new Int16LinearResampler(pcm.sampleRate, run.playerRate)));
			bytes = rs.process(bytes);
		}
		run.player?.write(bytes);
		run.job.output?.tap?.(bytes, run.playerRate);
		run.queuedSeconds += seconds;
		run.audioSeconds += seconds;
		if (!run.started) {
			run.started = true;
			run.firstAudioAt = clock.now();
			if (play) run.playbackStart = run.firstAudioAt;
			emit({ type: "started", jobId: run.job.id });
		}
	}

	async function execute(run: Run): Promise<void> {
		const jobId = run.job.id;
		if (run.cancelled) return;
		const silent = run.job.output?.play === false;
		const spec = silent ? undefined : deps.detectPlayer();
		if (!silent) playerName = spec?.name;
		if (!spec && !silent) return fail(run, NO_PLAYER_MESSAGE);
		const { chunks } = run.job;
		for (let i = 0; i < chunks.length; i++) {
			if (run.cancelled || run.failed) return;
			const chunk = chunks[i]!;
			const preferred = deps.preferredProvider?.(chunk.language);
			const chain = providerChain(providers, chunk.language, preferred).filter((p) => !run.failedProviders.has(p.name));
			if (chain.length === 0) {
				// Nothing ready: show the reason of the first provider that supports the language (usually the missing model).
				const supporting = providers.find((p) => p.supports(chunk.language) && !run.failedProviders.has(p.name));
				if (supporting) return fail(run, supporting.notReadyMessage());
				return fail(run, run.failures.length > 0 ? failureMessage(run) : `handsfree: no text-to-speech provider supports language "${chunk.language}"`);
			}
			await throttle(run);
			if (run.cancelled || run.failed) return;
			// Preferred provider is configured but cannot speak right now (model missing): say so once, then use the chain.
			const wanted = preferred ? providers.find((p) => p.name === preferred && p.supports(chunk.language)) : undefined;
			if (wanted && chain[0] !== wanted && !wanted.isReady() && !run.failedProviders.has(wanted.name)) {
				noteFallback(chunk.language, wanted.name, chain[0]!.name, `${wanted.name} is not ready (${wanted.notReadyMessage()})`);
			}
			let spoken = false;
			for (const [n, provider] of chain.entries()) {
				const before = run.audioSeconds;
				try {
					const r = await provider.synthesize(
						{ text: chunk.text, language: chunk.language, voice: chunk.voice !== undefined && provider.name.startsWith("supertonic") ? chunk.voice : deps.voice(chunk.language, provider.name), speed: deps.speed() },
						(pcm) => onPcm(run, spec!, pcm),
						run.abort.signal,
					);
					run.synthSeconds += r.synthMs / 1000;
					spoken = true;
					for (const k of said) if (k.startsWith(`${chunk.language}:${provider.name}>`)) said.delete(k); // it works again: report a future failure anew
					break;
				} catch (e) {
					if (run.cancelled || run.failed) return;
					const reason = e instanceof Error ? e.message : String(e);
					run.failures.push({ name: provider.name, reason });
					run.failedProviders.add(provider.name);
					const next = chain[n + 1];
					// Audio of this chunk already reached the player: retrying elsewhere would repeat it. Report instead.
					if (run.audioSeconds > before || !next) return fail(run, failureMessage(run));
					noteFallback(chunk.language, provider.name, next.name, `${provider.name} failed for ${chunk.language} (${reason})`);
				}
			}
			if (!spoken) return;
			if (run.cancelled || run.failed) return;
			emit({ type: "chunk-done", jobId, index: i });
			if (chunk.pauseAfterMs && i < chunks.length - 1 && run.playerRate && (run.player || silent)) {
				const pause = silenceS16le(chunk.pauseAfterMs, run.playerRate);
				run.player?.write(pause);
				run.job.output?.tap?.(pause, run.playerRate);
				run.queuedSeconds += chunk.pauseAfterMs / 1000;
			}
		}
		if (run.cancelled || run.failed) return;
		if (!run.player) {
			// Silent job, or nothing audible was produced (e.g. only whitespace chunks): done.
			if (current === run) current = undefined;
			return emit({ type: "finished", jobId });
		}
		run.player.end();
		const result = await run.player.closed;
		if (run.cancelled || run.failed) return;
		if (current === run) current = undefined;
		if (!result.ok) return emit({ type: "error", jobId, message: `handsfree: audio playback failed (${result.error})` });
		emit({ type: "finished", jobId });
	}

	function recordStats(run: Run): void {
		lastStats = {
			firstAudioMs: run.firstAudioAt === undefined ? undefined : Math.round(run.firstAudioAt - run.startedAt),
			audioSeconds: Math.round(run.audioSeconds * 100) / 100,
			synthSeconds: Math.round(run.synthSeconds * 100) / 100,
			rtf: run.audioSeconds > 0 && !run.cancelled ? Math.round((run.synthSeconds / run.audioSeconds) * 1000) / 1000 : undefined,
		};
	}

	const cancel = (): void => {
		const run = current;
		if (!run) return;
		current = undefined;
		run.cancelled = true;
		run.abort.abort();
		run.player?.kill();
	};

	return {
		speak(job) {
			if (current) cancel();
			const run: Run = {
				job, abort: new AbortController(), cancelled: false, failed: false, started: false, resamplers: new Map(), failedProviders: new Set(), failures: [],
				startedAt: clock.now(), queuedSeconds: 0, synthSeconds: 0, audioSeconds: 0,
			};
			current = run;
			chain = chain
				.then(() => execute(run))
				.catch((e) => fail(run, `handsfree: speech failed (${e instanceof Error ? e.message : String(e)})`))
				.finally(() => recordStats(run));
		},
		cancel,
		subscribe(h): Unsubscribe {
			handlers.add(h);
			return () => handlers.delete(h);
		},
		stats: () => ({
			player: playerName ?? deps.detectPlayer()?.name,
			providers: providers.map((p) => `${p.name}${p.isReady() ? "" : " (not ready)"}`),
			last: lastStats,
			lastFallback,
			peakRssMb: (deps.peakRssMb ?? defaultPeak)(),
		}),
		async warmUp() {
			const p = providers.find((x) => x.isReady() && x.warmUp);
			await p?.warmUp?.();
		},
	};
}

export function formatSpeakerStats(s: SpeakerStats): string {
	const l = s.last;
	const last = l
		? `last: first audio ${l.firstAudioMs === undefined ? "n/a" : `${(l.firstAudioMs / 1000).toFixed(1)} s`}, ${l.audioSeconds} s audio, RTF ${l.rtf ?? "n/a"}`
		: "no speech yet";
	return `tts: ${s.providers.join(", ") || "none"} | player: ${s.player ?? "NONE FOUND"} | ${last}${s.lastFallback ? ` | fallback: ${s.lastFallback}` : ""} | peak RSS ${s.peakRssMb} MB`;
}
