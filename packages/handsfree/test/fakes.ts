import type {
	Clock, Listener, ListenerEvent, PromptSurface, PromptSurfaceEvent, PromptAnswer, SpeakJob, Speaker, SpeakerEvent, Trigger,
	TriggerEvent, Unsubscribe,
} from "../core/types.ts";

export class FakeClock implements Clock {
	t = 1_000;
	private timers: { id: number; at: number; fn: () => void }[] = [];
	private next = 1;
	now = () => this.t;
	setTimeout = (fn: () => void, ms: number): (() => void) => {
		const id = this.next++;
		this.timers.push({ id, at: this.t + ms, fn });
		return () => {
			this.timers = this.timers.filter((x) => x.id !== id);
		};
	};
	advance(ms: number): void {
		const target = this.t + ms;
		for (;;) {
			const due = this.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
			if (!due) break;
			this.timers = this.timers.filter((x) => x !== due);
			this.t = Math.max(this.t, due.at);
			due.fn();
		}
		this.t = target;
	}
	get pending(): number {
		return this.timers.length;
	}
}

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

export class FakeListener extends Emitter<ListenerEvent> implements Listener {
	calls: string[] = [];
	capturing = false;
	start(): void {
		this.calls.push("start");
		this.capturing = true;
	}
	stop(): void {
		this.calls.push("stop");
		this.capturing = false;
	}
	cancel(): void {
		this.calls.push("cancel");
		this.capturing = false;
	}
	say(text: string, language = "en", confidence = 0.9): void {
		this.capturing = false;
		this.emit({ type: "transcript", transcript: { text, language, confidence } });
	}
}

export class FakeSpeaker extends Emitter<SpeakerEvent> implements Speaker {
	jobs: SpeakJob[] = [];
	cancels = 0;
	active = false;
	speak(job: SpeakJob): void {
		this.jobs.push(job);
		this.active = true;
	}
	cancel(): void {
		this.cancels++;
		this.active = false;
	}
	get last(): SpeakJob {
		return this.jobs[this.jobs.length - 1]!;
	}
	finish(): void {
		this.active = false;
		this.emit({ type: "finished", jobId: this.last.id });
	}
	fail(message: string): void {
		this.active = false;
		this.emit({ type: "error", jobId: this.last.id, message });
	}
}

export class FakeTrigger extends Emitter<TriggerEvent> implements Trigger {
	press(): void {
		this.emit({ type: "press" });
	}
	cancel(): void {
		this.emit({ type: "cancel" });
	}
}

export class FakeSurface extends Emitter<PromptSurfaceEvent> implements PromptSurface {
	submitted: { id: string; answer: PromptAnswer }[] = [];
	released: string[] = [];
	failSubmit = false;
	async submit(id: string, answer: PromptAnswer): Promise<void> {
		if (this.failSubmit) throw new Error("prompt gone");
		this.submitted.push({ id, answer });
	}
	release(id: string): void {
		this.released.push(id);
	}
}

export const flush = (): Promise<void> => new Promise((r) => setImmediate(r));
