/**
 * Desktop Trigger: push-to-talk via pi's raw terminal input hook (ui.onTerminalInput).
 *
 * Why not pi.registerShortcut: shortcuts are collected once at load, so `/handsfree key <key>` could not
 * take effect without /reload. The input hook is consulted live, and lets us consume the key so it never
 * reaches the editor. The key lib (pi-tui's matchesKey/isKeyRelease) is injected.
 *
 * - toggle key: emits `press` (debounced: terminals auto-repeat a held key; kitty also sends release events).
 * - escape: emits `cancel` only while `cancellable()` (mic open / transcribing); otherwise passes through
 *   so pi's own escape handling keeps working.
 */
import type { Clock, Trigger, TriggerEvent, Unsubscribe } from "../../core/types.ts";

export interface KeyLib {
	matchesKey(data: string, key: string): boolean;
	isKeyRelease(data: string): boolean;
}

export interface TerminalTriggerDeps {
	clock: Clock;
	/** Resolved lazily: the key can change at runtime and the lib may still be loading. */
	getKey(): string;
	getLib(): KeyLib | undefined;
	cancellable(): boolean;
	debounceMs?: number;
}

export interface TerminalTrigger {
	trigger: Trigger;
	/** Pass to ui.onTerminalInput. */
	handleInput(data: string): { consume: true } | undefined;
}

export function createTerminalTrigger(deps: TerminalTriggerDeps): TerminalTrigger {
	const handlers = new Set<(e: TriggerEvent) => void>();
	const debounce = deps.debounceMs ?? 300;
	let lastPress = -Infinity;
	const emit = (e: TriggerEvent): void => {
		for (const h of [...handlers]) h(e);
	};
	return {
		trigger: {
			subscribe(h): Unsubscribe {
				handlers.add(h);
				return () => handlers.delete(h);
			},
		},
		handleInput(data) {
			const lib = deps.getLib();
			if (!lib) return undefined;
			if (lib.matchesKey(data, deps.getKey())) {
				if (lib.isKeyRelease(data)) return { consume: true };
				const now = deps.clock.now();
				if (now - lastPress >= debounce) {
					lastPress = now;
					emit({ type: "press" });
				}
				return { consume: true };
			}
			if (lib.matchesKey(data, "escape") && deps.cancellable()) {
				if (!lib.isKeyRelease(data)) emit({ type: "cancel" });
				return { consume: true };
			}
			return undefined;
		},
	};
}
