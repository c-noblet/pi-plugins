/**
 * Bridge client: keeps one authenticated connection to the app, reconnecting with backoff. Knows the handshake
 * and framing, nothing about listeners or speakers.
 */
import type { Clock } from "../../core/types.ts";
import { PROTOCOL, parseFromApp, parseHandshakeReply, parseLine, type FromApp, type ToApp } from "./protocol.ts";
import type { Connect, Link } from "./link.ts";

export type ConnectionState = "disconnected" | "connecting" | "ready" | "refused";

export interface BridgeClientOptions {
	connect: Connect;
	token: string;
	clock: Clock;
	/** Delays between reconnect attempts (the last one repeats). */
	backoffMs?: number[];
	handshakeTimeoutMs?: number;
	onMessage(msg: FromApp): void;
	/** `reason` = why the connection was lost / refused. Fires on every state change. */
	onState(state: ConnectionState, previous: ConnectionState, reason?: string): void;
}

export interface BridgeClient {
	readonly state: ConnectionState;
	/** Why the last connection ended (diagnostics). */
	readonly lastReason: string | undefined;
	/** Lines that were not valid protocol messages (diagnostics). */
	readonly badLines: number;
	start(): void;
	/** False when not ready: nothing is queued, a stale command must not replay after a reconnect. */
	send(msg: ToApp): boolean;
	/** After `refused`: try again (e.g. the user fixed the env). */
	retry(): void;
	dispose(): void;
}

export function createBridgeClient(o: BridgeClientOptions): BridgeClient {
	const backoff = o.backoffMs ?? [250, 500, 1000, 2000, 5000];
	const handshakeMs = o.handshakeTimeoutMs ?? 3000;
	let state: ConnectionState = "disconnected";
	let link: Link | undefined;
	let lastReason: string | undefined;
	let badLines = 0;
	let attempt = 0;
	let cancelTimer: (() => void) | undefined;
	let disposed = false;
	let generation = 0;

	const setState = (s: ConnectionState, reason?: string): void => {
		if (s === state) return;
		const prev = state;
		state = s;
		if (reason !== undefined) lastReason = reason;
		o.onState(s, prev, reason);
	};
	const isConnecting = (): boolean => state === "connecting";
	const clearTimer = (): void => {
		cancelTimer?.();
		cancelTimer = undefined;
	};

	function scheduleReconnect(): void {
		if (disposed || state === "refused") return;
		clearTimer();
		const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 1000;
		attempt++;
		cancelTimer = o.clock.setTimeout(() => {
			cancelTimer = undefined;
			open();
		}, delay);
	}

	function open(): void {
		if (disposed || state === "connecting" || state === "ready") return;
		const gen = ++generation;
		setState("connecting");
		let mine: Link | undefined;
		let done = false;
		const lost = (reason?: string): void => {
			if (gen !== generation || done) return; // a stale link, or already reported
			done = true;
			clearTimer();
			link = undefined;
			if (state === "refused") return;
			setState("disconnected", reason ?? "connection closed");
			scheduleReconnect();
		};
		const refuse = (reason: string): void => {
			done = true;
			clearTimer();
			setState("refused", reason);
			mine?.close();
		};
		mine = o.connect({
			onLine(line) {
				if (gen !== generation) return;
				const obj = parseLine(line);
				if (!obj) return void badLines++;
				if (state === "connecting") {
					const r = parseHandshakeReply(obj);
					if (!r) return void badLines++;
					if (r.t === "refused") return refuse(`the app refused the connection: ${r.reason}`);
					if (r.proto !== PROTOCOL) return refuse(`protocol mismatch: the app speaks "${r.proto}", this extension speaks "${PROTOCOL}"`);
					clearTimer();
					attempt = 0;
					setState("ready");
					return;
				}
				const msg = parseFromApp(obj);
				if (!msg) return void badLines++;
				o.onMessage(msg);
			},
			onClose: lost,
			onRefuse: (reason) => refuse(reason),
		});
		link = done ? undefined : mine;
		if (gen !== generation || done) return;
		mine.write({ t: "hello", proto: PROTOCOL, token: o.token });
		if (!done && isConnecting()) {
			cancelTimer = o.clock.setTimeout(() => {
				cancelTimer = undefined;
				if (gen !== generation || done || !isConnecting()) return;
				lost("handshake timed out");
				mine?.close();
			}, handshakeMs);
		}
	}

	return {
		get state() {
			return state;
		},
		get lastReason() {
			return lastReason;
		},
		get badLines() {
			return badLines;
		},
		start: open,
		send(msg) {
			if (state !== "ready" || !link) return false;
			link.write(msg);
			return true;
		},
		retry() {
			if (state !== "refused") return;
			state = "disconnected";
			attempt = 0;
			open();
		},
		dispose() {
			disposed = true;
			generation++;
			clearTimer();
			const l = link;
			link = undefined;
			l?.close();
			state = state === "refused" ? "refused" : "disconnected";
		},
	};
}
