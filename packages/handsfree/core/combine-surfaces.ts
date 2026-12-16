/**
 * Merge several PromptSurfaces into the one the controller talks to. Prompt ids must be unique across surfaces;
 * `submit` / `release` are routed to the surface that opened the prompt.
 */
import type { PromptAnswer, PromptSurface, PromptSurfaceEvent, Unsubscribe } from "./types.ts";

export function combineSurfaces(surfaces: PromptSurface[]): PromptSurface {
	const owner = new Map<string, PromptSurface>();
	const handlers = new Set<(e: PromptSurfaceEvent) => void>();
	const offs: Unsubscribe[] = [];
	for (const s of surfaces) {
		offs.push(
			s.subscribe((e) => {
				if (e.type === "open") owner.set(e.prompt.id, s);
				for (const h of [...handlers]) h(e);
				if (e.type === "closed") owner.delete(e.id);
			}),
		);
	}
	return {
		subscribe(h): Unsubscribe {
			handlers.add(h);
			return () => handlers.delete(h);
		},
		submit(id: string, answer: PromptAnswer): Promise<void> {
			const s = owner.get(id);
			return s ? s.submit(id, answer) : Promise.reject(new Error("the prompt is no longer open"));
		},
		release(id) {
			owner.get(id)?.release(id);
		},
	};
}
