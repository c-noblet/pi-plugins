/**
 * Keystroke injector shared by every desktop PromptSurface (ask_user_question, generic ctx.ui prompts).
 *
 * Keys are emitted one input unit at a time through `inject` (desktop: `process.stdin.emit("data", unit)`, the
 * path real keystrokes take) and remembered, because pi's terminal-input hook sees them too. `classify` tells the
 * hook whether a unit it just received is one of ours ("own": ignore), terminal chatter that is not a keypress
 * ("chatter": ignore) or the user on the keyboard ("user": voice must back off - the keyboard always wins).
 * One injector instance must be shared by all surfaces: otherwise surface B would take surface A's echoes for
 * user keys.
 */
import type { Clock } from "../../core/types.ts";

export type InputKind = "own" | "chatter" | "user";

export interface Injector {
	/**
	 * Emit `units` paced; before each unit `check()` may return an error message to abort with (the user took
	 * over, the prompt closed). Rejects with that message.
	 */
	send(units: string[], check: () => string | undefined): Promise<void>;
	classify(data: string): InputKind;
	sleep(ms: number): Promise<void>;
	/** Forget remembered keys (prompt ended: a stray echo must not be mistaken for... anything). */
	reset(): void;
}

export interface InjectorDeps {
	clock: Clock;
	inject(data: string): void;
	/** Gap between injected keys (default 8 ms). */
	paceMs?: number;
}

const OWN_KEY_MAX_AGE_MS = 1_500;

/** Terminal chatter that is not the user pressing a key. */
export function isNotAKeypress(data: string): boolean {
	return (
		data === "\x1b[I" || // focus in
		data === "\x1b[O" || // focus out
		data.startsWith("\x1b[<") || // mouse
		data.startsWith("\x1b[?") || // terminal replies
		data.startsWith("\x1b]") ||
		data.startsWith("\x1bP") ||
		/^\x1b\[[\d;:]*:3[\dA-Za-z~]?$/.test(data) // kitty key-release event
	);
}

export function createInjector(deps: InjectorDeps): Injector {
	const { clock } = deps;
	const paceMs = deps.paceMs ?? 8;
	let own: { data: string; at: number }[] = [];
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => void clock.setTimeout(resolve, ms));
	const purge = (): void => {
		const cutoff = clock.now() - OWN_KEY_MAX_AGE_MS;
		own = own.filter((k) => k.at >= cutoff);
	};
	return {
		sleep,
		reset: () => void (own = []),
		async send(units, check) {
			for (const k of units) {
				const problem = check();
				if (problem !== undefined) throw new Error(problem);
				own.push({ data: k, at: clock.now() });
				deps.inject(k);
				await sleep(paceMs);
			}
		},
		classify(data) {
			purge();
			const i = own.findIndex((k) => k.data === data);
			if (i === 0) {
				own.shift();
				return "own";
			}
			if (i > 0) {
				own.splice(0, i + 1); // earlier units were swallowed (coalesced): still ours
				return "own";
			}
			return isNotAKeypress(data) ? "chatter" : "user";
		},
	};
}
